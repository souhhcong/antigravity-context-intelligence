'use strict';

const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const DEFAULT_POLL_MS = 1500;
const AUTO_TIERS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];

function fmtTok(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

function fmtLimit(n) {
  const v = Number(n) || 200_000;
  if (v >= 1_000_000) {
    const m = v / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(v / 1_000)}K`;
}

function resolveAutoLimit(snap) {
  // Same as the panel: Antigravity compacts on its own at this point, unless
  // context ran well past it (then it did not apply to this session).
  const autoCompact = Number(snap?.autoCompactLimit) || 0;
  const peak = snap?.cache?.peakContext || snap?.currentContext || 0;
  if (autoCompact > 0 && peak <= autoCompact * 1.1) return autoCompact; // AUTO_COMPACT_SLACK in parser.mjs
  const base = snap?.modelContextLimit || 200_000;
  if (peak <= base) return base;
  for (const tier of AUTO_TIERS) {
    if (peak <= tier) return tier;
  }
  return AUTO_TIERS[AUTO_TIERS.length - 1];
}

function formatRelTime(mtimeMs) {
  const sec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const DEFAULT_TTL_MS = 300_000;
const DEFAULT_WARN_AT_PERCENT = 85;

function fmtDurationShort(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.round((totalSec % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function fmtClock(ms) {
  const totalSec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}

/** Describe the learned (or default) cache TTL profile in a few words. */
const MISS_FIELDS = { ttl_expired: 'ttlExpired', likely_ttl_expired: 'likelyTtlExpired', cache_evicted: 'evicted', cache_miss: 'unknown' };

/**
 * With the panel's manual TTL override, re-classify unattributed cache misses
 * against it, as the panel does (mirrors applyManualTtl in app.js).
 */
function applyManualTtl(snap, ttlSetting) {
  const manualMs = ttlSetting && ttlSetting !== 'auto' ? Number(ttlSetting) : 0;
  if (!(manualMs > 0) || !Array.isArray(snap?.turns)) return snap;
  const busts = snap.cache?.busts || {};
  const counts = { ttlExpired: busts.ttlExpired || 0, likelyTtlExpired: busts.likelyTtlExpired || 0, evicted: busts.evicted || 0, unknown: busts.unknown || 0 };
  const turns = snap.turns.map((t) => {
    if (!t?.missUnattributed) return t;
    const gap = t.gapMs;
    const cacheEvent =
      gap == null || !Number.isFinite(gap) ? 'cache_miss' : gap >= manualMs ? 'ttl_expired' : gap >= manualMs * 0.8 ? 'likely_ttl_expired' : 'cache_evicted';
    if (MISS_FIELDS[t.cacheEvent]) counts[MISS_FIELDS[t.cacheEvent]] = Math.max(0, counts[MISS_FIELDS[t.cacheEvent]] - 1);
    counts[MISS_FIELDS[cacheEvent]] += 1;
    return { ...t, cacheEvent, missTtlMs: manualMs, missTtlSource: 'manual' };
  });
  return { ...snap, turns, cache: { ...(snap.cache || {}), busts: { ...busts, ...counts } } };
}

// Status bar wording per cache-drop event; uncertain causes say so.
const DROP_REASONS = {
  ttl_expired: 'TTL expired',
  likely_ttl_expired: 'likely TTL expired',
  cache_evicted: 'evicted before the TTL (cause uncertain)',
  cache_miss: 'cause unknown',
  prefix_mutated: 'prefix changed',
};

function describeTtl(ttl) {
  const n = Number(ttl?.sampleCount) || 0;
  const gaps = `${n} gap${n === 1 ? '' : 's'}`;
  if (!ttl || ttl.source === 'prior') return `default ~5m (learning, ${gaps})`;
  if (ttl.source === 'lower-bound') return `≥ ${fmtDurationShort(ttl.longestWarmMs)} (no cold miss yet)`;
  if (ttl.regime === 'variable') return `~${fmtDurationShort(ttl.ttlMs)} (${gaps})`;
  return `~${fmtDurationShort(ttl.ttlMs)} learned (${gaps})`;
}

/**
 * Live cache warmth for the active model, mirroring the webview: a countdown
 * for fixed TTLs, a warm probability for caches evicted at varying times.
 */
function cacheWarmth(snap, nowMs = Date.now()) {
  const cache = snap?.cache || {};
  if (cache.compacted) return { state: 'reset', short: '', label: 'reset after compact' };
  const last = Number(cache.lastTurnMs) || 0;
  if (!last) return null;
  const ttl = cache.ttl || {};
  const ttlMs = Math.max(1, Number(ttl.ttlMs) || DEFAULT_TTL_MS);
  const elapsedMs = Math.max(0, nowMs - last);
  if (ttl.regime === 'variable') {
    const k = Math.max(0.5, Number(ttl.sharpness) || 2);
    const pct = Math.round(100 / (1 + Math.pow(elapsedMs / ttlMs, k)));
    if (pct >= 35) {
      return { state: pct >= 70 ? 'warm' : 'expiring', short: `~${pct}%`, label: `~${pct}% likely warm` };
    }
    return { state: 'cold', short: 'cold', label: `likely cold · ${fmtDurationShort(elapsedMs)} idle` };
  }
  const remMs = ttlMs - elapsedMs;
  if (remMs > 0) {
    const warnMs = Math.min(60_000, ttlMs * 0.2);
    return {
      state: remMs > warnMs ? 'warm' : 'expiring',
      short: fmtClock(remMs),
      label: `warm · ~${fmtClock(remMs)} left`,
    };
  }
  return { state: 'cold', short: 'cold', label: `cold · ${fmtDurationShort(elapsedMs)} idle` };
}

/**
 * Turns until the first model's context reaches `target` at its recent rate
 * (mirrors estimateTurnsToTarget in the shared parser), or null when noise.
 */
function turnsToTarget(growth, target) {
  if (!growth || !(target > 0) || (growth.turnsSinceCompact || 0) < 3) return null;
  const models = Array.isArray(growth.models) ? growth.models : [];
  let best = null;
  for (const m of models) {
    if (!(m.contextTokens < target)) return null;
    if ((m.sampleTurns || 0) < 2 || !(m.perTurn > 0)) continue;
    const turns = Math.ceil((target - m.contextTokens) / m.perTurn);
    if (!best || turns < best.turns) best = { turns, perTurn: m.perTurn, modelName: m.modelName };
  }
  if (!best || best.turns > 200) return null;
  return { ...best, multiModel: models.length > 1 };
}

const CACHE_ICONS = { warm: '$(database)', expiring: '$(watch)', cold: '$(database)' };

// Settings the webview keeps in its own storage; it mirrors them here so the
// status bar uses the same window limit and compact alert as the panel.
const UI_SETTING_KEYS = { limit: 'agy-ctx-limit', compactAt: 'agy-ctx-compact-at', ttl: 'agy-ctx-ttl' };
const TTL_SETTINGS = new Set(['auto', '300000', '600000', '900000', '1800000', '3600000']);

function sanitizeUiSetting(key, value) {
  const v = String(value ?? '');
  if (key === UI_SETTING_KEYS.limit) {
    const n = Number(v);
    return v === 'auto' || (Number.isFinite(n) && n > 0 && n <= 10_000_000) ? v : null;
  }
  if (key === UI_SETTING_KEYS.ttl) return TTL_SETTINGS.has(v) ? v : null;
  if (key === UI_SETTING_KEYS.compactAt) {
    if (v === 'off' || v === 'auto') return v;
    const pct = /^pct:(\d{1,3})$/.exec(v);
    if (pct) return Number(pct[1]) > 0 && Number(pct[1]) <= 100 ? v : null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 && n <= 10_000_000 ? v : null;
  }
  return null;
}

/** The window limit the panel shows: the user's custom limit, else the auto tier. */
function resolveLimit(snap, limitSetting) {
  const n = Number(limitSetting);
  if (limitSetting && limitSetting !== 'auto' && Number.isFinite(n) && n > 0) return n;
  return resolveAutoLimit(snap);
}

/**
 * The learned compaction plan fitted to the window in use. Mirrors
 * clampCompactionPlan in parser.mjs (keep in sync).
 */
function clampCompactionPlan(plan, limit) {
  if (!plan || !(plan.target > 0)) return null;
  const cap = limit > 0 ? Math.round(limit * 0.85) : Infinity;
  const out = { ...plan, capped: plan.target > cap, floorAboveCap: plan.floor >= cap };
  if (!out.capped) return { ...out, hi: Math.min(plan.hi, cap) };
  out.target = cap;
  out.hi = cap;
  if (out.floorAboveCap) {
    out.lo = cap;
  } else if (plan.lo >= cap) {
    const p = plan.params || {};
    // Dollar-weighted plans carry g and K; older ones are token-weighted.
    const g = Number.isFinite(p.K) ? p.g || 0 : 0;
    const K = Number.isFinite(p.K) ? p.K : p.SUMM + p.P * p.S;
    const cost = (T) => {
      const n = (T - p.S) / p.D;
      return n > p.P ? (n * ((p.S + T) / 2 + g) + T + K) / (n - p.P) : Infinity;
    };
    const level = cost(cap) * 1.1;
    if (!Number.isFinite(level)) {
      // No params, or the cap sits between the rounded floor and the true one.
      out.lo = cap;
    } else {
      let a = plan.floor;
      let b = cap;
      for (let i = 0; i < 50; i++) {
        const m = (a + b) / 2;
        if (cost(m) > level) a = m;
        else b = m;
      }
      out.lo = Math.round(b / 1000) * 1000;
    }
  }
  return out;
}

/** The panel's compact alert threshold in tokens, or null when off. */
function resolveCompactTarget(compactSetting, limit, snap = null) {
  const s = String(compactSetting || 'auto');
  if (s === 'off') return null;
  if (s === 'auto') return clampCompactionPlan(snap?.compactionPlan, limit)?.target ?? null;
  if (s.startsWith('pct:')) {
    const pct = Number(s.slice(4));
    return Number.isFinite(pct) && pct > 0 && limit > 0 ? Math.round((limit * pct) / 100) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Everything the status bar shows for a snapshot, as plain data: `text`,
 * `tooltip` (Markdown), and `warning` (true when context is at or above
 * `warnAtPercent`, has reached the panel's compact alert, or is about three
 * turns from it — or from full when the alert is off).
 */
function buildStatusBarView(
  rawSnap,
  { title = '', pinned = false, nowMs = Date.now(), config = {}, uiSettings = {} } = {},
) {
  const snap = applyManualTtl(rawSnap, uiSettings[UI_SETTING_KEYS.ttl]);
  const warnAtPercent = Number.isFinite(config.warnAtPercent) ? config.warnAtPercent : DEFAULT_WARN_AT_PERCENT;
  const warnings = config.statusBarWarnings !== false;
  if (!snap || !snap.hasData) {
    return { text: '$(pulse) Context', tooltip: null, warning: false };
  }
  const limit = resolveLimit(snap, uiSettings[UI_SETTING_KEYS.limit]);
  const compactTarget = resolveCompactTarget(uiSettings[UI_SETTING_KEYS.compactAt], limit, snap);
  const ctx = snap.currentContext || 0;
  const pct = limit > 0 ? Math.round((ctx / limit) * 100) : 0;
  const cache = snap.cache || {};
  const cachePct = Math.round((cache.cacheRate || 0) * 100);
  const warmth = cacheWarmth(snap, nowMs);
  const compactSetting = uiSettings[UI_SETTING_KEYS.compactAt] || 'auto';
  const autoPlan = compactSetting === 'auto' ? clampCompactionPlan(snap.compactionPlan, limit) : null;
  // A window below the compaction floor makes Auto's target a safety cap, not a
  // cheap moment to compact (matches the panel's "Window < floor").
  const belowFloor = Boolean(autoPlan?.floorAboveCap);
  const compactReached = compactTarget != null && ctx >= compactTarget && !belowFloor;
  // Below the floor, Auto's target is only a safety cap: count down to full, not to compact.
  const countdownTarget = belowFloor ? null : compactTarget;
  const turnsLeft = snap.compactedPending ? null : turnsToTarget(snap.growth, countdownTarget || limit);
  const warning =
    warnings && (pct >= warnAtPercent || compactReached || (turnsLeft != null && turnsLeft.turns <= 3));

  let text = `${warning ? '$(warning)' : '$(pulse)'} ${pct}% · ${fmtTok(ctx)}/${fmtLimit(limit)}`;
  if (config.showCacheIndicator && warmth && warmth.short) {
    text += ` · ${CACHE_ICONS[warmth.state]} ${warmth.short}`;
  }

  const lines = [`**Antigravity Context & Cache Monitor**${pinned ? ' *(pinned)*' : ''}`];
  if (title) lines.push(`Session: \`${title.replace(/`/g, '')}\``);
  if (snap.modelName) lines.push(`Model: ${snap.modelName}`);
  let ctxLine = `Context: **${fmtTok(ctx)} / ${fmtLimit(limit)}** (${pct}%)`;
  if (turnsLeft != null) {
    const n = turnsLeft.turns;
    const who = turnsLeft.multiModel && turnsLeft.modelName ? ` (${turnsLeft.modelName})` : '';
    ctxLine += ` · ~${n} turn${n === 1 ? '' : 's'} to ${countdownTarget ? 'compact' : 'full'} at +${fmtTok(turnsLeft.perTurn)}/turn${who}`;
  }
  if (warning) ctxLine = `$(warning) ${ctxLine}`;
  lines.push(ctxLine);
  if (compactTarget != null) {
    const plan = autoPlan;
    const basis = plan ? `${plan.params?.source === 'learned' ? 'learned' : 'estimated'}, ${plan.params?.weighting === 'dollar' ? 'dollar' : 'token'}-weighted` : '';
    if (belowFloor) {
      lines.push(
        `Compact alert: ${fmtTok(compactTarget)} (Auto · safety cap: window below the ~${fmtTok(snap.compactionPlan?.floor ?? plan.floor)} floor, compacting costs more than it saves)${ctx >= compactTarget ? ' — **at cap**' : ''}`,
      );
    } else {
      const band = plan && plan.hi > plan.lo ? ` (Auto · band ${fmtTok(plan.lo)}–${fmtTok(plan.hi)} · ${basis})` : plan ? ` (Auto · ${basis})` : '';
      lines.push(`Compact alert: ${fmtTok(compactTarget)}${band}${compactReached ? ' — **reached**' : ''}`);
    }
  }
  lines.push(`Cache: **${cachePct}%** · Turns: **${snap.turnCount || 0}**`);
  const ttlParts = [describeTtl(cache.ttl)];
  if (warmth) ttlParts.push(warmth.label);
  lines.push(`Cache TTL: ${ttlParts.join(' · ')}`);

  const busts = cache.busts || {};
  const drops = ['ttlExpired', 'likelyTtlExpired', 'evicted', 'unknown', 'prefixMutated'].reduce((a, k) => a + (busts[k] || 0), 0);
  if (drops > 0) {
    let dropLine = `Cache drops: **${drops}×**`;
    if (busts.wastedTokens > 0) dropLine += ` · ${fmtTok(busts.wastedTokens)} re-prefilled`;
    const turns = Array.isArray(snap.turns) ? snap.turns : [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      const why = DROP_REASONS[t.cacheEvent];
      if (why) {
        const gap = t.gapMs != null ? ` after ${fmtDurationShort(t.gapMs)}` : '';
        dropLine += ` · last: turn ${t.turn}, ${why}${gap}`;
        break;
      }
    }
    lines.push(dropLine);
  }
  lines.push('*Click to open Context Monitor*');
  return { text, tooltip: lines.join('\n\n'), warning };
}

// Exported chart cards: a 2x PNG of a 640px card is well under 1 MB; refuse
// anything far beyond that rather than write arbitrary payloads to disk.
const EXPORT_MAX_BYTES = 8 * 1024 * 1024;
const EXPORT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(png|svg)$/;
const EXPORT_MIME = { png: 'image/png', svg: 'image/svg+xml' };
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Validate a webview `saveExport` request. Returns `{ filename, ext, bytes }`
 * or `{ error }`; never trusts the webview's filename beyond a plain basename.
 */
function validateExportRequest(msg) {
  if (!msg || typeof msg !== 'object') return { error: 'Invalid request' };
  const { filename, mime, data } = msg;
  if (typeof filename !== 'string' || !EXPORT_NAME_RE.test(filename) || filename.includes('..')) {
    return { error: 'Invalid filename' };
  }
  const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  if (mime != null && mime !== EXPORT_MIME[ext]) return { error: 'Type does not match filename' };
  if (typeof data !== 'string' || data.length === 0) return { error: 'Empty export' };
  if (data.length > Math.ceil((EXPORT_MAX_BYTES * 4) / 3) + 4) return { error: 'Export too large' };
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { error: 'Invalid encoding' };
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0 || bytes.length > EXPORT_MAX_BYTES) return { error: 'Export too large' };
  if (ext === 'png' && !bytes.subarray(0, 8).equals(PNG_MAGIC)) return { error: 'Not a PNG image' };
  if (ext === 'svg' && !/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/.test(bytes.subarray(0, 256).toString('utf-8'))) {
    return { error: 'Not an SVG image' };
  }
  return { filename, ext, bytes };
}

/**
 * Handle a webview `saveExport` request: validate, ask where to save, write.
 * Resolves `{ ok: true, path }`, `{ canceled: true }` or `{ error }`.
 */
async function saveExportFile(msg, { window: win, Uri, writeFile = fs.writeFileSync, defaultDir = os.homedir() } = {}) {
  const req = validateExportRequest(msg);
  if (req.error) return { error: req.error };
  const target = await win.showSaveDialog({
    defaultUri: Uri.file(path.join(defaultDir, req.filename)),
    filters: req.ext === 'png' ? { 'PNG image': ['png'] } : { 'SVG image': ['svg'] },
    saveLabel: 'Save chart',
  });
  if (!target) return { canceled: true };
  try {
    writeFile(target.fsPath, req.bytes);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, path: target.fsPath };
}

function buildBridgeScript() {
  return `(() => {
    const vscode = acquireVsCodeApi();
    let reqSeq = 0;
    const pending = new Map();
    const refreshHandlers = [];
    const snapshotHandlers = [];

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'saveExportResult') {
        const entry = pending.get(msg.reqId);
        if (!entry) return;
        pending.delete(msg.reqId);
        entry.resolve(msg.result || { error: 'No result' });
      } else if (msg.type === 'fetchContextResult' || msg.type === 'betaConfigResult') {
        const entry = pending.get(msg.reqId);
        if (!entry) return;
        pending.delete(msg.reqId);
        if (msg.error) entry.reject(new Error(msg.error));
        else entry.resolve(msg.data);
      } else if (msg.type === 'snapshot') {
        for (const cb of snapshotHandlers) {
          try { cb(msg.data); } catch {}
        }
      } else if (msg.type === 'forceRefresh') {
        for (const cb of refreshHandlers) {
          try { cb(); } catch {}
        }
      }
    });

    const memState = Object.assign({}, vscode.getState() || {});
    const MIRRORED = ${JSON.stringify(Object.values(UI_SETTING_KEYS))};
    for (const key of MIRRORED) {
      if (memState[key] != null) vscode.postMessage({ type: 'uiSetting', key, value: String(memState[key]) });
    }
    window.sidecar = {
      conversationId: 'auto',
      // The IDE updates this extension from the Marketplace / Open VSX, so the
      // pane hides the plugin's update check here.
      host: 'vscode',
      storage: {
        getItem(key) {
          const v = memState[key];
          return v == null ? null : String(v);
        },
        setItem(key, val) {
          memState[key] = String(val);
          vscode.setState(memState);
          if (MIRRORED.includes(key)) vscode.postMessage({ type: 'uiSetting', key, value: String(val) });
        },
      },
      saveExport(payload) {
        return new Promise((resolve) => {
          const reqId = ++reqSeq;
          pending.set(reqId, { resolve, reject: (err) => resolve({ error: String(err) }) });
          const p = payload || {};
          vscode.postMessage({ type: 'saveExport', reqId, filename: p.filename, mime: p.mime, data: p.data });
        });
      },
      onRefresh(cb) {
        if (typeof cb === 'function') refreshHandlers.push(cb);
      },
      // The extension host polls once (at antigravityContextMonitor.pollIntervalMs)
      // and pushes changed snapshots here, so the page runs no poll loop of its own.
      onSnapshot(cb) {
        if (typeof cb === 'function') snapshotHandlers.push(cb);
      },
      fetch(url, init) {
        return new Promise((resolve, reject) => {
          const reqId = ++reqSeq;
          let etag = '';
          let pathname = '';
          try {
            const parsed = new URL(url, 'https://sidecar.local');
            etag = parsed.searchParams.get('etag') || '';
            pathname = parsed.pathname;
          } catch {}
          const timer = setTimeout(() => {
            if (pending.has(reqId)) {
              pending.delete(reqId);
              reject(new Error('Context fetch timed out'));
            }
          }, 5000);
          pending.set(reqId, {
            resolve(data) {
              clearTimeout(timer);
              resolve({ ok: true, status: 200, async json() { return data; } });
            },
            reject(err) {
              clearTimeout(timer);
              reject(err);
            },
          });
          if (pathname === '/api/beta-config') {
            const method = String((init && init.method) || 'GET').toUpperCase();
            let body = null;
            try { body = init && init.body ? JSON.parse(init.body) : null; } catch {}
            vscode.postMessage({ type: 'betaConfig', reqId, method, body });
            return;
          }
          vscode.postMessage({ type: 'fetchContext', reqId, etag });
        });
      },
    };
  })();`;
}

function buildWebviewHtml(context, webview) {
  const mediaDir = path.join(context.extensionPath, 'media');
  const rawHtml = fs.readFileSync(path.join(mediaDir, 'index.html'), 'utf-8');
  const stylesUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'styles.css'));
  const appUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'app.js'));
  const nonce = crypto.randomBytes(16).toString('base64');

  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}';">`;
  const themeVars = `<style>
    :root {
      --background: var(--vscode-sideBar-background, var(--vscode-editor-background, #1e1e1e));
      --card: var(--vscode-editorWidget-background, var(--vscode-sideBar-background, #252526));
      --foreground: var(--vscode-foreground, #cccccc);
      --secondary-foreground: var(--vscode-descriptionForeground, var(--vscode-foreground, #9d9d9d));
      --muted-foreground: var(--vscode-descriptionForeground, #858585);
      --border: var(--vscode-panel-border, var(--vscode-widget-border, rgba(128, 128, 128, 0.2)));
      --card-border: var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25)));
      --secondary: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.2));
      --primary: var(--vscode-focusBorder, #007acc);
      --font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      --editor-font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
    }
  </style>`;

  return rawHtml
    .replace('<head>', `<head>\n  ${csp}\n  ${themeVars}`)
    .replace('<script src="/preload.js"></script>', `<script nonce="${nonce}">${buildBridgeScript()}</script>`)
    .replace('<link rel="stylesheet" href="/styles.css">', `<link rel="stylesheet" href="${stylesUri}">`)
    .replace('<script src="/app.js" defer></script>', `<script nonce="${nonce}" src="${appUri}" defer></script>`);
}

let pollTimer = null;
let usageAbort = null;

// Per poll, how long the extension host may spend reading other recent
// transcripts: first to spot subagents (so Auto stays on the parent), then for
// cross-session learning. The active session is served right away; the rest
// are read a batch per poll instead of blocking a cold load.
const SIBLING_BUDGET_MS = 25;
const EMPTY_SNAPSHOT = Object.freeze({ conversationId: '', etag: 'empty', hasData: false });

function activate(context) {
  usageAbort?.abort();
  usageAbort = typeof AbortController === 'function' ? new AbortController() : null;
  const parserUrl = pathToFileURL(path.join(context.extensionPath, 'shared', 'parser.mjs')).href;
  const parserReady = import(parserUrl);

  let pinnedConvId = null;
  // The one poll's latest result, shared by the status bar and the webview:
  // `snap` is the last full snapshot, `etag` the newest etag seen for it.
  let latest = null;
  let webviewViewRef = null;
  const uiSettings = { ...(context.globalState?.get?.('uiSettings') || {}) };

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'antigravityContextMonitor.open';
  statusBarItem.text = '$(pulse) Context';
  statusBarItem.tooltip = 'Open Antigravity Context & Cache Monitor';
  context.subscriptions.push(statusBarItem);

  function getConfig() {
    const cfg = vscode.workspace.getConfiguration('antigravityContextMonitor');
    const showStatusBar = cfg.get('showStatusBar', true);
    const pollIntervalMs = Math.max(500, Math.min(30000, Number(cfg.get('pollIntervalMs', DEFAULT_POLL_MS)) || DEFAULT_POLL_MS));
    const showCacheIndicator = cfg.get('showCacheIndicator', false) === true;
    const statusBarWarnings = cfg.get('statusBarWarnings', true) !== false;
    const rawWarn = Number(cfg.get('warnAtPercent', DEFAULT_WARN_AT_PERCENT));
    const warnAtPercent = Number.isFinite(rawWarn) ? Math.max(50, Math.min(100, rawWarn)) : DEFAULT_WARN_AT_PERCENT;
    const rawPricing = cfg.get('modelPricing', {});
    const modelPricing = rawPricing && typeof rawPricing === 'object' && !Array.isArray(rawPricing) ? rawPricing : {};
    return { showStatusBar, pollIntervalMs, showCacheIndicator, statusBarWarnings, warnAtPercent, modelPricing };
  }

  /** Pricing for cost estimates: the pricing file, with the `modelPricing` setting on top. */
  function snapshotPricing(parser) {
    const fromFile = typeof parser.loadPricingOverrides === 'function' ? parser.loadPricingOverrides() : {};
    const fromSettings = getConfig().modelPricing;
    return Object.keys(fromSettings).length ? { ...fromFile, ...fromSettings } : fromFile;
  }

  const themeColor = (id) => (typeof vscode.ThemeColor === 'function' ? new vscode.ThemeColor(id) : undefined);

  function resolveActiveSession(parser, budgetMs = Infinity) {
    if (pinnedConvId) {
      const found = parser.findTranscriptFile(pinnedConvId);
      if (found) {
        return { id: pinnedConvId, title: parser.extractConversationTitle(found.path) };
      }
      pinnedConvId = null;
    }
    // Subagent transcripts are excluded so Auto stays on the parent session.
    const latestConv = parser.listRecentConversations({ limit: 1, excludeSubagents: true, budgetMs })[0];
    if (!latestConv) return { id: '', title: '' };
    return { id: latestConv.id, title: latestConv.title || '' };
  }

  function applyStatusBar(snap, sessionTitle = '') {
    const config = getConfig();
    if (!config.showStatusBar) {
      statusBarItem.hide();
      return;
    }
    const view = buildStatusBarView(snap, { title: sessionTitle, pinned: Boolean(pinnedConvId), config, uiSettings });
    statusBarItem.text = view.text;
    if (view.tooltip == null) {
      statusBarItem.tooltip = 'Waiting for Antigravity session data — click to open';
    } else {
      const md = new vscode.MarkdownString();
      md.supportThemeIcons = true;
      md.appendMarkdown(view.tooltip);
      statusBarItem.tooltip = md;
    }
    statusBarItem.backgroundColor = view.warning ? themeColor('statusBarItem.warningBackground') : undefined;
    statusBarItem.show();
  }

  const webviewVisible = () => Boolean(webviewViewRef && webviewViewRef.visible !== false);

  /** Send a changed snapshot to the open webview; a hidden one asks again when shown. */
  function pushSnapshot(snap) {
    if (webviewVisible()) webviewViewRef.webview.postMessage({ type: 'snapshot', data: snap });
  }

  /**
   * The single poll behind both the status bar and the webview. Skipped when
   * neither is showing, unless `always` (a webview request) or `force`.
   * `push: false` (a webview request, answered with the result) sends no
   * separate snapshot message.
   */
  async function runTick({ force = false, always = false, push = true } = {}) {
    const { showStatusBar } = getConfig();
    if (!showStatusBar) statusBarItem.hide();
    if (!showStatusBar && !webviewVisible() && !force && !always) return;
    const send = (snap) => {
      if (push) pushSnapshot(snap);
    };
    try {
      const parser = await parserReady;
      parser.refreshAccountUsage?.({ force, signal: usageAbort?.signal });
      // One budget per poll, shared by subagent detection and sibling learning.
      const startMs = performance.now();
      const session = resolveActiveSession(parser, SIBLING_BUDGET_MS);
      if (!session.id) {
        const changed = !latest || latest.convId !== '';
        latest = { convId: '', title: '', snap: EMPTY_SNAPSHOT, etag: EMPTY_SNAPSHOT.etag, at: Date.now() };
        applyStatusBar(null, '');
        if (changed || force) send(EMPTY_SNAPSHOT);
        return;
      }
      const sameSession = latest && latest.convId === session.id;
      const etag = force || !sameSession ? '' : latest.etag;
      const snap = parser.readContextSnapshot(session.id, {
        etag,
        pricing: snapshotPricing(parser),
        siblingBudgetMs: Math.max(0, SIBLING_BUDGET_MS - (performance.now() - startMs)),
      });
      if (snap.unchanged && sameSession) {
        latest.title = session.title;
        latest.at = Date.now();
        if (snap.etag) latest.etag = snap.etag;
      } else if (!snap.unchanged) {
        latest = { convId: session.id, title: session.title, snap, etag: snap.etag || '', at: Date.now() };
        send(snap);
      }
      if (latest) applyStatusBar(latest.snap, latest.title);
    } catch {
      // Ignore transient read/parse errors during active transcript writes.
    }
  }

  // Concurrent ticks coalesce: a caller joins the one in flight, and a forced
  // tick runs once more after it so it never reuses a stale etag.
  let inFlight = null;
  function tick(opts = {}) {
    if (inFlight) {
      if (!opts.force) return inFlight;
      return inFlight.then(() => tick(opts));
    }
    inFlight = runTick(opts).finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    const { pollIntervalMs } = getConfig();
    pollTimer = setInterval(() => {
      tick();
    }, pollIntervalMs);
  }

  const provider = {
    resolveWebviewView(webviewView) {
      webviewViewRef = webviewView;
      webviewView.webview.options = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      };
      webviewView.webview.html = buildWebviewHtml(context, webviewView.webview);

      webviewView.onDidDispose(() => {
        if (webviewViewRef === webviewView) webviewViewRef = null;
      });

      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) {
          webviewView.webview.postMessage({ type: 'forceRefresh' });
        }
      });

      webviewView.webview.onDidReceiveMessage(async (msg) => {
        if (msg && msg.type === 'uiSetting') {
          const value = sanitizeUiSetting(msg.key, msg.value);
          if (value != null && uiSettings[msg.key] !== value) {
            uiSettings[msg.key] = value;
            context.globalState?.update?.('uiSettings', { ...uiSettings });
            if (latest) applyStatusBar(latest.convId ? latest.snap : null, latest.title);
          }
          return;
        }
        if (msg && msg.type === 'saveExport') {
          let result;
          try {
            result = await saveExportFile(msg, { window: vscode.window, Uri: vscode.Uri });
          } catch (err) {
            result = { error: err instanceof Error ? err.message : String(err) };
          }
          webviewView.webview.postMessage({ type: 'saveExportResult', reqId: msg.reqId, result });
          return;
        }
        if (msg && msg.type === 'betaConfig') {
          // Same file the sidecar's /api/beta-config and the plugin's hooks use.
          try {
            const parser = await parserReady;
            const data = msg.method === 'POST' ? parser.saveBetaConfig(msg.body) : parser.loadBetaConfig();
            webviewView.webview.postMessage({ type: 'betaConfigResult', reqId: msg.reqId, data });
          } catch (err) {
            webviewView.webview.postMessage({
              type: 'betaConfigResult',
              reqId: msg.reqId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (!msg || msg.type !== 'fetchContext') return;
        // Answered from the shared poll's latest snapshot; only re-read when
        // that is older than one poll interval (e.g. after polling paused
        // while both the status bar and the view were hidden).
        try {
          if (!latest || Date.now() - latest.at > getConfig().pollIntervalMs) {
            await tick({ always: true, push: false });
          }
          if (!latest) throw new Error('No context snapshot available');
          const data =
            typeof msg.etag === 'string' && msg.etag && msg.etag === latest.etag && latest.convId
              ? { conversationId: latest.convId, unchanged: true, etag: latest.etag }
              : latest.snap;
          webviewView.webview.postMessage({ type: 'fetchContextResult', reqId: msg.reqId, data });
        } catch (err) {
          webviewView.webview.postMessage({
            type: 'fetchContextResult',
            reqId: msg.reqId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('antigravityContextMonitor.view', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityContextMonitor.open', async () => {
      await vscode.commands.executeCommand('antigravityContextMonitor.view.focus');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityContextMonitor.refresh', async () => {
      await tick({ force: true });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityContextMonitor.selectSession', async () => {
      const parser = await parserReady;
      // Subagents stay pickable here (they are only excluded from Auto).
      const sessions = parser.listRecentConversations({ limit: 20, excludeSubagents: false });
      const items = [
        {
          id: '',
          label: `${!pinnedConvId ? '$(check) ' : ''}Auto (follow latest session)`,
          description: 'Automatically tracks whichever Antigravity conversation updated last (subagents excluded)',
        },
        ...sessions.map((s) => ({
          id: s.id,
          label: `${pinnedConvId === s.id ? '$(check) ' : ''}${s.title || s.id.slice(0, 8)}`,
          description: `${s.isSubagent ? 'subagent · ' : ''}${s.appName} · ${formatRelTime(s.mtimeMs)} · ${formatBytes(s.size)}`,
          detail: s.id,
        })),
      ];
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select an Antigravity conversation to monitor',
        matchOnDescription: true,
        matchOnDetail: true,
      });
      if (!picked) return;
      pinnedConvId = picked.id || null;
      await tick({ force: true });
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('antigravityContextMonitor')) {
        tick({ force: true });
        startPolling();
      }
    }),
  );

  tick({ force: true });
  startPolling();
}

function deactivate() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  usageAbort?.abort();
  usageAbort = null;
}

module.exports = {
  clampCompactionPlan,
  activate,
  deactivate,
  // Pure helpers, exported for tests.
  resolveAutoLimit,
  buildStatusBarView,
  buildBridgeScript,
  cacheWarmth,
  turnsToTarget,
  describeTtl,
  validateExportRequest,
  saveExportFile,
};
