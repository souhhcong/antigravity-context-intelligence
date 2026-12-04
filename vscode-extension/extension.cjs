'use strict';

const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs');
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
  const base = snap?.modelContextLimit || 200_000;
  const peak = snap?.cache?.peakContext || snap?.currentContext || 0;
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
function describeTtl(ttl) {
  const n = Number(ttl?.sampleCount) || 0;
  const gaps = `${n} gap${n === 1 ? '' : 's'}`;
  if (!ttl || ttl.source === 'prior') return `default ~5m (learning, ${gaps})`;
  if (ttl.source === 'lower-bound') return `≥ ${fmtDurationShort(ttl.longestWarmMs)} (no cold miss yet)`;
  if (ttl.regime === 'variable') return `LRU ~${fmtDurationShort(ttl.ttlMs)} (${gaps})`;
  return `~${fmtDurationShort(ttl.ttlMs)} learned (${gaps})`;
}

/**
 * Live cache warmth for the active model, mirroring the webview: a countdown
 * for fixed TTLs, a warm probability for variable (LRU-like) caches.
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

/** Turns until the window is full at the recent growth rate, or null when that would be noise. */
function turnsUntilFull(snap, limit) {
  const g = snap?.growth;
  if (!g || snap.compactedPending) return null;
  if ((g.turnsSinceCompact || 0) < 3 || (g.sampleTurns || 0) < 2 || !(g.perTurn > 0)) return null;
  const ctx = snap.currentContext || 0;
  if (!(limit > ctx)) return null;
  const turns = Math.ceil((limit - ctx) / g.perTurn);
  return turns > 200 ? null : turns;
}

const CACHE_ICONS = { warm: '$(database)', expiring: '$(watch)', cold: '$(database)' };

/**
 * Everything the status bar shows for a snapshot, as plain data: `text`,
 * `tooltip` (Markdown), and `warning` (true when context is at or above
 * `warnAtPercent`, or about three turns from full at the current rate).
 */
function buildStatusBarView(snap, { title = '', pinned = false, nowMs = Date.now(), config = {} } = {}) {
  const warnAtPercent = Number.isFinite(config.warnAtPercent) ? config.warnAtPercent : DEFAULT_WARN_AT_PERCENT;
  const warnings = config.statusBarWarnings !== false;
  if (!snap || !snap.hasData) {
    return { text: '$(pulse) Context', tooltip: null, warning: false };
  }
  const limit = resolveAutoLimit(snap);
  const ctx = snap.currentContext || 0;
  const pct = limit > 0 ? Math.round((ctx / limit) * 100) : 0;
  const cache = snap.cache || {};
  const cachePct = Math.round((cache.cacheRate || 0) * 100);
  const warmth = cacheWarmth(snap, nowMs);
  const turnsLeft = turnsUntilFull(snap, limit);
  const warning = warnings && (pct >= warnAtPercent || (turnsLeft != null && turnsLeft <= 3));

  let text = `${warning ? '$(warning)' : '$(pulse)'} ${pct}% · ${fmtTok(ctx)}/${fmtLimit(limit)}`;
  if (config.showCacheIndicator && warmth && warmth.short) {
    text += ` · ${CACHE_ICONS[warmth.state]} ${warmth.short}`;
  }

  const lines = [`**Antigravity Context & Cache Monitor**${pinned ? ' *(pinned)*' : ''}`];
  if (title) lines.push(`Session: \`${title.replace(/`/g, '')}\``);
  if (snap.modelName) lines.push(`Model: ${snap.modelName}`);
  let ctxLine = `Context: **${fmtTok(ctx)} / ${fmtLimit(limit)}** (${pct}%)`;
  if (turnsLeft != null) ctxLine += ` · ~${turnsLeft} turn${turnsLeft === 1 ? '' : 's'} to full at +${fmtTok(snap.growth.perTurn)}/turn`;
  if (warning) ctxLine = `$(warning) ${ctxLine}`;
  lines.push(ctxLine);
  lines.push(`Cache: **${cachePct}%** · Turns: **${snap.turnCount || 0}**`);
  const ttlParts = [describeTtl(cache.ttl)];
  if (warmth) ttlParts.push(warmth.label);
  lines.push(`Cache TTL: ${ttlParts.join(' · ')}`);

  const busts = cache.busts || {};
  const drops = (busts.ttlExpired || 0) + (busts.prefixMutated || 0);
  if (drops > 0) {
    let dropLine = `Cache drops: **${drops}×**`;
    if (busts.wastedTokens > 0) dropLine += ` · ${fmtTok(busts.wastedTokens)} re-prefilled`;
    const turns = Array.isArray(snap.turns) ? snap.turns : [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      if (t.cacheEvent === 'ttl_expired' || t.cacheEvent === 'prefix_mutated') {
        const why = t.cacheEvent === 'ttl_expired' ? 'TTL expired' : 'prefix changed';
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

function buildBridgeScript() {
  return `(() => {
    const vscode = acquireVsCodeApi();
    let reqSeq = 0;
    const pending = new Map();
    const refreshHandlers = [];

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'fetchContextResult') {
        const entry = pending.get(msg.reqId);
        if (!entry) return;
        pending.delete(msg.reqId);
        if (msg.error) entry.reject(new Error(msg.error));
        else entry.resolve(msg.data);
      } else if (msg.type === 'forceRefresh') {
        for (const cb of refreshHandlers) {
          try { cb(); } catch {}
        }
      }
    });

    const memState = Object.assign({}, vscode.getState() || {});
    window.sidecar = {
      conversationId: 'auto',
      storage: {
        getItem(key) {
          const v = memState[key];
          return v == null ? null : String(v);
        },
        setItem(key, val) {
          memState[key] = String(val);
          vscode.setState(memState);
        },
      },
      onRefresh(cb) {
        if (typeof cb === 'function') refreshHandlers.push(cb);
      },
      fetch(url) {
        return new Promise((resolve, reject) => {
          const reqId = ++reqSeq;
          let etag = '';
          try {
            const parsed = new URL(url, 'https://sidecar.local');
            etag = parsed.searchParams.get('etag') || '';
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

  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}';">`;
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
    .replace(/<link\b[^>]*fonts\.(?:googleapis|gstatic)\.com[^>]*>\s*/gi, '')
    .replace('<head>', `<head>\n  ${csp}\n  ${themeVars}`)
    .replace('<script src="/preload.js"></script>', `<script nonce="${nonce}">${buildBridgeScript()}</script>`)
    .replace('<link rel="stylesheet" href="/styles.css">', `<link rel="stylesheet" href="${stylesUri}">`)
    .replace('<script src="/app.js" defer></script>', `<script nonce="${nonce}" src="${appUri}" defer></script>`);
}

let pollTimer = null;

function activate(context) {
  const parserUrl = pathToFileURL(path.join(context.extensionPath, 'shared', 'parser.mjs')).href;
  const parserReady = import(parserUrl);

  let pinnedConvId = null;
  let lastServedConvId = '';
  let lastStatusConvId = '';
  let lastStatusEtag = '';
  let lastStatusMeta = null;
  let webviewViewRef = null;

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
    return { showStatusBar, pollIntervalMs, showCacheIndicator, statusBarWarnings, warnAtPercent };
  }

  const themeColor = (id) => (typeof vscode.ThemeColor === 'function' ? new vscode.ThemeColor(id) : undefined);

  function resolveActiveSession(parser) {
    if (pinnedConvId) {
      const found = parser.findTranscriptFile(pinnedConvId);
      if (found) {
        return { id: pinnedConvId, title: parser.extractConversationTitle(found.path) };
      }
      pinnedConvId = null;
    }
    const latest = parser.listRecentConversations({ limit: 1 })[0];
    if (!latest) return { id: '', title: '' };
    return { id: latest.id, title: latest.title || '' };
  }

  function applyStatusBar(snap, sessionTitle = '') {
    const config = getConfig();
    if (!config.showStatusBar) {
      statusBarItem.hide();
      return;
    }
    const view = buildStatusBarView(snap, { title: sessionTitle, pinned: Boolean(pinnedConvId), config });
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

  async function refreshStatusBar(force = false) {
    const { showStatusBar } = getConfig();
    if (!showStatusBar) {
      statusBarItem.hide();
      return;
    }
    try {
      const parser = await parserReady;
      const session = resolveActiveSession(parser);
      if (!session.id) {
        lastStatusConvId = '';
        lastStatusEtag = '';
        lastStatusMeta = null;
        applyStatusBar(null, '');
        return;
      }
      const etag = force || session.id !== lastStatusConvId ? '' : lastStatusEtag;
      const snap = parser.readContextSnapshot(session.id, { etag });
      lastStatusConvId = session.id;
      if (snap.etag) lastStatusEtag = snap.etag;
      if (!snap.unchanged) {
        lastStatusMeta = { snap, title: session.title };
        applyStatusBar(snap, session.title);
      } else if (lastStatusMeta) {
        applyStatusBar(lastStatusMeta.snap, session.title);
      }
    } catch {
      // Ignore transient read/parse errors during active transcript writes.
    }
  }

  function startStatusBarPolling() {
    if (pollTimer) clearInterval(pollTimer);
    const { pollIntervalMs } = getConfig();
    pollTimer = setInterval(() => {
      refreshStatusBar(false);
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
        if (!msg || msg.type !== 'fetchContext') return;
        try {
          const parser = await parserReady;
          const session = resolveActiveSession(parser);
          if (!session.id) {
            lastServedConvId = '';
            applyStatusBar(null, '');
            webviewView.webview.postMessage({
              type: 'fetchContextResult',
              reqId: msg.reqId,
              data: { conversationId: '', etag: 'empty', hasData: false },
            });
            return;
          }
          const etag = session.id === lastServedConvId && typeof msg.etag === 'string' ? msg.etag : '';
          lastServedConvId = session.id;
          const data = parser.readContextSnapshot(session.id, { etag });
          if (!data.unchanged) {
            lastStatusConvId = session.id;
            if (data.etag) lastStatusEtag = data.etag;
            lastStatusMeta = { snap: data, title: session.title };
            applyStatusBar(data, session.title);
          }
          webviewView.webview.postMessage({
            type: 'fetchContextResult',
            reqId: msg.reqId,
            data,
          });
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
      lastStatusEtag = '';
      await refreshStatusBar(true);
      webviewViewRef?.webview.postMessage({ type: 'forceRefresh' });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityContextMonitor.selectSession', async () => {
      const parser = await parserReady;
      const sessions = parser.listRecentConversations({ limit: 20 });
      const items = [
        {
          id: '',
          label: `${!pinnedConvId ? '$(check) ' : ''}Auto (follow latest session)`,
          description: 'Automatically tracks whichever Antigravity conversation updated last',
        },
        ...sessions.map((s) => ({
          id: s.id,
          label: `${pinnedConvId === s.id ? '$(check) ' : ''}${s.title || s.id.slice(0, 8)}`,
          description: `${s.appName} · ${formatRelTime(s.mtimeMs)} · ${formatBytes(s.size)}`,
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
      lastServedConvId = '';
      lastStatusEtag = '';
      await refreshStatusBar(true);
      webviewViewRef?.webview.postMessage({ type: 'forceRefresh' });
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('antigravityContextMonitor')) {
        refreshStatusBar(true);
        startStatusBarPolling();
      }
    }),
  );

  refreshStatusBar(true);
  startStatusBarPolling();
}

function deactivate() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = {
  activate,
  deactivate,
  // Pure helpers, exported for tests.
  buildStatusBarView,
  cacheWarmth,
  describeTtl,
};
