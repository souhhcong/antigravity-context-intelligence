// Shared by every UI file: constants, the page state, saved settings, number formatting, fetching from the host, and tab switching.

const POLL_VISIBLE_MS = 1500;
const POLL_HIDDEN_MS = 5000;
// Sessions per page in the session picker (the hosts list the same number by
// default).
const SESSION_PAGE = 20;
// Deadline for one /api/context request, body included. A request that never
// answers would otherwise hold the poll loop (which only reschedules once a
// poll settles) and leave the last snapshot on screen indefinitely.
const CONTEXT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const LIMIT_STORAGE_KEY = 'agy-ctx-limit';
const COMPACT_STORAGE_KEY = 'agy-ctx-compact-at';
const TTL_STORAGE_KEY = 'agy-ctx-ttl';
const LIMIT_PRESETS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
// How far past the auto-compact point context may run before that point is
// taken not to apply (observed compactions land within ~2% of it). Same rule
// as effectiveContextLimit in parser.mjs.
const AUTO_COMPACT_SLACK = 1.1;
const AUTO_TIERS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
const TTL_PRESETS = new Set(['auto', '300000', '600000', '900000', '1800000', '3600000']);
const COMPACT_PRESETS = new Set([
  'off',
  'auto',
  '128000',
  '150000',
  '200000',
  '250000',
  '400000',
  '512000',
  'pct:75',
  'pct:80',
  'pct:85',
]);
const MODEL_PALETTE_DARK = ['#4c8bf5', '#f97316', '#a855f7', '#22c55e', '#06b6d4'];
const MODEL_PALETTE_LIGHT = ['#3b82f6', '#ea580c', '#9333ea', '#16a34a', '#0891b2'];
const SVG_NS = 'http://www.w3.org/2000/svg';
const SPIKE_MIN_TOKENS = 1_000;

const CATEGORIES = [
  { dataKey: 'files', cat: 'files', label: 'Files' },
  { dataKey: 'skills', cat: 'skills', label: 'Skills' },
  { dataKey: 'terminal', cat: 'terminal', label: 'Terminal' },
  { dataKey: 'web', cat: 'web', label: 'Web' },
  { dataKey: 'mcpTools', cat: 'mcp', label: 'MCP tools' },
  { dataKey: 'systemPrompt', cat: 'system', label: 'System prompt' },
  { dataKey: 'summary', cat: 'summary', label: 'Summary' },
  { dataKey: 'thinking', cat: 'thinking', label: 'Thinking' },
  { dataKey: 'assistant', cat: 'assistant', label: 'Assistant' },
  { dataKey: 'userMessages', cat: 'user', label: 'User messages' },
];

const CAT_SHORT = Object.fromEntries(CATEGORIES.map((c) => [c.dataKey, c.cat]));

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const tabParam = params.get('tab');
const initialTab = tabParam === 'history' ? 'history' : tabParam === 'cache' ? 'cache' : tabParam === 'settings' || tabParam === 'beta' ? 'settings' : 'overview';

const SURVIVAL_BANDS = [
  { id: '0-1m', label: '0–1m', minMs: 0, maxMs: 60_000, startFrac: 0, endFrac: 0.115 },
  { id: '1-2m', label: '1–2m', minMs: 60_000, maxMs: 120_000, startFrac: 0.115, endFrac: 0.23 },
  { id: '2-3m', label: '2–3m', minMs: 120_000, maxMs: 180_000, startFrac: 0.23, endFrac: 0.345 },
  { id: '3-4m', label: '3–4m', minMs: 180_000, maxMs: 240_000, startFrac: 0.345, endFrac: 0.46 },
  { id: '4-5m', label: '4–5m', minMs: 240_000, maxMs: 300_000, startFrac: 0.46, endFrac: 0.575 },
  { id: '5-10m', label: '5–10m', minMs: 300_000, maxMs: 600_000, startFrac: 0.575, endFrac: 0.715 },
  { id: '10-15m', label: '10–15m', minMs: 600_000, maxMs: 900_000, startFrac: 0.715, endFrac: 0.855 },
  { id: '>15m', label: '>15m', minMs: 900_000, maxMs: Infinity, startFrac: 0.88, endFrac: 1.0 },
];

const state = {
  wasteOpen: false,
  dropsOpen: false,
  convId: '',
  resolvedConvId: '',
  // Session picker: the id the user chose ('' = follow the current session),
  // the listed sessions, the host's current one, and whether the host keeps
  // the choice (the VS Code extension pins it, so its status bar agrees).
  // The list holds the sessions loaded so far for `sessionsListQuery`, the
  // search they match, newest first; `sessionsQuery` is the one typed, which
  // differs while its first page loads. `sessionsLimit` counts the pages
  // asked for (in sessions). Paging state is apart from what is shown (see
  // pageSessionChoices in parser.mjs): `sessionsSince` is the host's `asOf`
  // for the list, `sessionsCursor` the last untouched session reached and
  // `sessionsMovedAfter` the last written one received; `sessionsHasMore`
  // and `sessionsMovedMore` say the host has more of each.
  pickedConv: '',
  sessions: [],
  sessionTitles: new Map(),
  sessionsLimit: SESSION_PAGE,
  sessionsQuery: '',
  sessionsListQuery: '',
  sessionsSince: null,
  sessionsCursor: '',
  sessionsMovedAfter: '',
  sessionsHasMore: false,
  sessionsMovedMore: false,
  hostConvId: '',
  hostPinsSession: false,
  // Refreshes and "Show more" pages are sequenced apart, so a page never
  // overtakes a refresh. `sessionsGen` counts replies applied to the list:
  // one asked for before another landed is not merged.
  sessionsSeq: 0,
  sessionsMoreSeq: 0,
  // The refresh in flight, which "Show more" waits for before it carries on.
  sessionsRefreshing: null,
  sessionsGen: 0,
  sessionsLoaded: false,
  etag: '',
  snapshot: null,
  rawSnapshot: null,
  tab: initialTab,
  limitSetting: loadLimitSetting(),
  compactSetting: loadCompactSetting(),
  ttlSetting: loadTtlSetting(),
  hoverTurnIdx: null,
  chartModelFilter: undefined,
  chartPoints: [],
  chartWidth: 320,
  curveModelName: null,
  curveHoverBinIdx: null,
  curveHoverDot: null,
  curveHoverX: null,
  curveWidth: 320,
  curvePlotGeom: null,
  curveDotCoords: [],
  pollTimer: null,
  // Bumped by every context poll and pushed snapshot; a fetch whose number is
  // no longer current was superseded and its reply is dropped.
  contextSeq: 0,
};

function storageGet(key) {
  try {
    const bridgeVal = window.sidecar?.storage?.getItem?.(key);
    if (bridgeVal != null) return bridgeVal;
  } catch {
    // Ignore unavailable bridge storage.
  }
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, val) {
  try {
    window.sidecar?.storage?.setItem?.(key, val);
  } catch {
    // Ignore unavailable bridge storage.
  }
  try {
    localStorage.setItem(key, val);
  } catch {
    // Ignore unavailable storage.
  }
}

function loadLimitSetting() {
  const saved = storageGet(LIMIT_STORAGE_KEY);
  if (saved === 'auto') return 'auto';
  const n = Number(saved);
  if (LIMIT_PRESETS.includes(n)) return String(n);
  return 'auto';
}

function saveLimitSetting(val) {
  state.limitSetting = val;
  storageSet(LIMIT_STORAGE_KEY, val);
}

function loadCompactSetting() {
  const paramVal = params.get('compact');
  if (paramVal && COMPACT_PRESETS.has(paramVal)) return paramVal;
  const saved = storageGet(COMPACT_STORAGE_KEY);
  if (saved && COMPACT_PRESETS.has(saved)) return saved;
  return 'auto';
}

function saveCompactSetting(val) {
  state.compactSetting = COMPACT_PRESETS.has(val) ? val : 'auto';
  storageSet(COMPACT_STORAGE_KEY, state.compactSetting);
}

function loadTtlSetting() {
  const saved = storageGet(TTL_STORAGE_KEY);
  if (saved && TTL_PRESETS.has(saved)) return saved;
  return 'auto';
}

function saveTtlSetting(val) {
  state.ttlSetting = TTL_PRESETS.has(val) ? val : 'auto';
  storageSet(TTL_STORAGE_KEY, state.ttlSetting);
}

function syncScheme() {
  let theme = '';
  const cls = document.body?.classList;
  if (cls?.contains('vscode-light') || cls?.contains('vscode-high-contrast-light')) {
    theme = 'light';
  } else if (cls?.contains('vscode-dark') || cls?.contains('vscode-high-contrast')) {
    theme = 'dark';
  } else {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    theme = lum < 0.5 ? 'dark' : 'light';
  }
  if (document.documentElement.dataset.theme !== theme) {
    document.documentElement.dataset.theme = theme;
  }
}
syncScheme();
const themeObserver = new MutationObserver(() => {
  syncScheme();
  if (state.snapshot?.hasData) {
    renderCacheSection(state.snapshot);
    renderChart(state.snapshot);
    if (state.tab === 'cache') renderCacheTab(state.snapshot);
  }
});
themeObserver.observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style'],
});
if (document.body) {
  themeObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['class'],
  });
}

function fmtTok(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

function fmtSignedTok(n) {
  const v = Math.round(Number(n) || 0);
  return `${v < 0 ? '-' : '+'}${fmtTok(Math.abs(v))}`;
}

function fmtLimit(n) {
  const v = Number(n) || 128_000;
  if (v >= 1_000_000) {
    const m = v / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  const k = Math.round(v / 1_000);
  return `${k}K`;
}

function fmtPct(part, total) {
  if (!total || total <= 0) return '0.0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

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

function fmtTtlCompact(ms) {
  const mins = Math.max(1, Math.round((Number(ms) || DEFAULT_TTL_MS) / 60_000));
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function resolveAutoLimit(snap) {
  // Antigravity compacts on its own at this point (512K for Gemini 4, whose
  // window is 1M), so it is the room actually available. Context runs a turn
  // past it before the compaction lands; well past it, the session did not
  // compact there (an override set elsewhere, an older transcript), so the
  // model's window applies.
  const autoCompact = Number(snap?.autoCompactLimit) || 0;
  const peak = snap?.cache?.peakContext || snap?.currentContext || 0;
  if (autoCompact > 0 && peak <= autoCompact * AUTO_COMPACT_SLACK) return autoCompact;
  const base = snap?.modelContextLimit || 200_000;
  if (peak <= base) return base;
  for (const tier of AUTO_TIERS) {
    if (peak <= tier) return tier;
  }
  return AUTO_TIERS[AUTO_TIERS.length - 1];
}

function resolveLimit(snap) {
  if (state.limitSetting !== 'auto') {
    const n = Number(state.limitSetting);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return resolveAutoLimit(snap);
}

/**
 * The learned compaction plan fitted to the window in use (null when there
 * is none). Mirrors clampCompactionPlan in parser.mjs: target and band are
 * clamped to 85% of `limit`; when the whole band lies above the cap, the band
 * becomes the stretch below the cap costing within 10% of it.
 */
function compactionPlanFor(snap, limit) {
  const plan = snap?.compactionPlan;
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

/** What the Auto alert's target means for the user, and what it was learned from. */
function compactionPlanText(plan) {
  if (!plan) return '';
  const p = plan.params || {};
  const plural = (n, w) => `${Number(n).toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;
  const parts = [];
  if (plan.floorAboveCap) {
    // No point in this window pays off: say so rather than call it cheapest.
    parts.push(
      `This window is too small to compact profitably: even at 85% of it (${fmtLimit(plan.target)}) you're below ~${fmtLimit(plan.floor)}, where compacting starts to save more than it costs. Compact only to avoid running out.`,
    );
  } else {
    parts.push(
      `Compacting around ${fmtLimit(plan.target)} is cheapest for how you work: later, every turn re-reads more context; earlier, you pay to rebuild what the summary dropped.`,
    );
    if (plan.lo > 0 && plan.hi > plan.lo) {
      parts.push(`Anywhere in ${fmtLimit(plan.lo)}–${fmtLimit(plan.hi)} costs about the same.`);
    }
    if (plan.capped) parts.push('Held at 85% of the window to leave room.');
  }
  if (p.source === 'prior') {
    parts.push("Based on typical sessions until you've compacted a few times.");
  } else {
    const from = `${plural(p.compactions, 'compaction')} in ${plural(p.sessions, 'session')}`;
    parts.push(p.source === 'learned' ? `Learned from ${from}.` : `Still learning: ${from} so far.`);
  }
  parts.push('It only alerts you; it never compacts for you.');
  return parts.join(' ');
}

function resolveCompactTarget(limit, snap = state.snapshot) {
  const s = state.compactSetting;
  if (!s || s === 'off') return null;
  if (s === 'auto') return compactionPlanFor(snap, limit)?.target ?? null;
  if (s.startsWith('pct:')) {
    const pct = Number(s.slice(4));
    if (Number.isFinite(pct) && pct > 0 && limit > 0) {
      return Math.round((limit * pct) / 100);
    }
    return null;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function formatCompactLabel(limit, snap = state.snapshot) {
  const s = state.compactSetting;
  if (!s || s === 'off') return 'Off';
  if (s === 'auto') {
    const plan = compactionPlanFor(snap, limit);
    return plan ? `Auto · ${fmtLimit(plan.target)}` : 'Auto';
  }
  if (s.startsWith('pct:')) return `${s.slice(4)}%`;
  return fmtLimit(Number(s));
}

/**
 * The session to ask /api/context for: the one picked in the session picker,
 * else the one the page was handed, else the current session the host
 * reported through /api/sessions (a sidecar that only has it in its config).
 */
function currentConv() {
  return state.pickedConv || window.sidecar?.conversationId || params.get('conversationId') || state.hostConvId || '';
}

function apiFetch() {
  return window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
}

/** Rejects with a TypeError ("timed out", read as unreachable) after `ms`. */
function withTimeout(promise, ms) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TypeError('timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchContext(convId, etag) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const q = new URLSearchParams();
  if (convId) q.set('conversationId', convId);
  if (etag) q.set('etag', etag);
  // Only the page's own fetch gets an abort signal: host bridges may forward
  // `init` across a message channel, where a signal cannot be cloned.
  const ctrl = !window.sidecar?.fetch && typeof AbortController === 'function' ? new AbortController() : null;
  const init = ctrl ? { method: 'GET', signal: ctrl.signal } : { method: 'GET' };
  try {
    return await withTimeout(
      (async () => {
        const res = await f(`/api/context?${q.toString()}`, init);
        if (!res.ok) throw new Error(`/api/context: ${res.status}`);
        return res.json();
      })(),
      CONTEXT_FETCH_TIMEOUT_MS,
    );
  } finally {
    ctrl?.abort();
  }
}

const DATA_TABS = ['overview', 'history', 'cache'];

function switchTab(tabName) {
  state.tab = ['history', 'cache', 'settings'].includes(tabName) ? tabName : 'overview';
  const tabs = ['overview', 'history', 'cache', 'settings'];
  for (const name of tabs) {
    const active = state.tab === name;
    $(`tabbtn-${name}`).classList.toggle('active', active);
    $(`tabbtn-${name}`).setAttribute('aria-selected', String(active));
    $(`tab-${name}`).classList.toggle('hidden', !active);
  }

  if (state.snapshot?.hasData) {
    if (state.tab === 'history') {
      requestAnimationFrame(() => renderChart(state.snapshot));
    } else if (state.tab === 'cache') {
      requestAnimationFrame(() => renderCacheTab(state.snapshot));
    }
  }
}

/** Where the Auto limit comes from, for its tooltips. */
function autoLimitText(snap, limit) {
  const auto = Number(snap?.autoCompactLimit) || 0;
  if (auto > 0 && auto === limit) {
    const windowTokens = Number(snap?.modelContextLimit) || 0;
    const why =
      snap?.autoCompactSource === 'override'
        ? 'set by AGY_CLI_AUTO_COMPACT_OVERRIDE'
        : `Antigravity's default${windowTokens > auto ? ` (the model's window is ${fmtLimit(windowTokens)})` : ''}`;
    return `Auto (${fmtLimit(limit)}): Antigravity compacts on its own here, ${why}`;
  }
  return `Auto (${fmtLimit(limit)} model max)`;
}
