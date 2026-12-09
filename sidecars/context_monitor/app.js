(() => {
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

  function updateLimitMenuUI(snap = state.snapshot) {
    const menu = $('limit-menu');
    const autoLimit = resolveAutoLimit(snap);
    for (const opt of menu.querySelectorAll('.limit-opt')) {
      if (opt.dataset.limit === 'auto') {
        opt.textContent = `Auto (${fmtLimit(autoLimit)})`;
        opt.title = autoLimitText(snap, autoLimit);
      }
      opt.classList.toggle('active', opt.dataset.limit === state.limitSetting);
    }
  }

  function updateCompactMenuUI(limit = resolveLimit(state.snapshot), snap = state.snapshot) {
    const menu = $('compact-menu');
    for (const opt of menu.querySelectorAll('.limit-opt')) {
      opt.classList.toggle('active', opt.dataset.compact === state.compactSetting);
      if (opt.dataset.compact === 'auto') {
        const plan = snap ? compactionPlanFor(snap, limit) : null;
        opt.textContent = plan ? `Auto (~${fmtLimit(plan.target)})` : 'Auto';
        opt.title = plan ? compactionPlanText(plan) : 'Learn the cheapest compaction point from your transcripts';
      }
    }
  }

  /** Signals that make now a cheap moment to compact, inside the band. */
  function goodWindowReasons(snap, ctx) {
    const reasons = [];
    const cache = snap?.cache || {};
    const ttlState = formatTTLState({ lastTurnMs: cache.lastTurnMs, ttlProfile: cache.ttl });
    if (Number(cache.lastTurnMs) > 0 && ttlState.dotClass.includes('cold')) reasons.push('cache is already cold');
    const dead = Number(snap?.deadWeight?.totalTokens) || 0;
    if (ctx > 0 && dead / ctx >= 0.15) reasons.push(`~${fmtTok(dead)} of it is reclaimable`);
    return reasons;
  }

  function renderCompactControl(ctx, limit, snap = state.snapshot) {
    const target = resolveCompactTarget(limit, snap);
    const btn = $('compact-btn');
    const statusEl = $('compact-status');
    const marker = $('compact-marker');
    const band = $('compact-band');
    const auto = state.compactSetting === 'auto';
    const plan = compactionPlanFor(snap, limit);

    btn.textContent = formatCompactLabel(limit, snap);
    updateCompactMenuUI(limit, snap);
    statusEl.title = '';
    statusEl.classList.remove('window');

    if (auto && plan) {
      btn.title = compactionPlanText(plan);
    } else if (target && plan && target < plan.floor) {
      btn.title = `Below the learned floor (~${fmtTok(plan.floor)}): compacting this early costs more than it saves. Auto suggests ~${fmtTok(plan.target)}`;
    } else {
      btn.title = 'Set compact alert threshold';
    }

    if (band) {
      if (auto && plan && limit > 0 && plan.hi > plan.lo) {
        const left = Math.min(100, (plan.lo / limit) * 100);
        const width = Math.max(0, Math.min(100, (plan.hi / limit) * 100) - left);
        band.style.left = `${left.toFixed(2)}%`;
        band.style.width = `${width.toFixed(2)}%`;
        band.classList.remove('hidden');
      } else {
        band.classList.add('hidden');
      }
    }

    if (!target) {
      renderCompactLabel(null);
      statusEl.textContent = '';
      statusEl.classList.add('hidden');
      statusEl.classList.remove('reached');
      marker.classList.add('hidden');
      marker.classList.remove('reached');
      return;
    }

    // When the whole window sits below the floor, Auto's target is only the
    // safety cap: reaching it is not a cheap moment to compact.
    const belowFloor = Boolean(auto && plan?.floorAboveCap);
    const reached = ctx >= target && !belowFloor;
    const reasons = auto && plan && !reached && !belowFloor && ctx >= plan.lo && !snap?.compactedPending ? goodWindowReasons(snap, ctx) : [];
    if (belowFloor && ctx >= target) {
      statusEl.textContent = 'Window < floor';
      statusEl.title = `At the 85% safety cap (${fmtTok(target)}), but this window is below the learned floor (~${fmtTok(snap?.compactionPlan?.floor ?? plan.floor)}): compacting costs more than it saves. Compact only to avoid running out, or raise the context limit`;
      statusEl.classList.remove('hidden', 'reached');
      statusEl.classList.add('window');
    } else if (reached) {
      statusEl.textContent = 'Compact ready';
      statusEl.classList.remove('hidden');
      statusEl.classList.add('reached');
    } else if (reasons.length) {
      statusEl.textContent = 'Cheap to compact';
      statusEl.title = `Inside the near-optimal band and ${reasons.join(' and ')}: compacting now costs little`;
      statusEl.classList.remove('hidden', 'reached');
      statusEl.classList.add('window');
    } else if (!auto && plan && target < plan.floor) {
      statusEl.textContent = 'Too early';
      statusEl.title = `This alert is below the learned floor (~${fmtTok(plan.floor)}): compacting this early costs more than it saves. Auto suggests ~${fmtTok(plan.target)}`;
      statusEl.classList.remove('hidden', 'reached');
      statusEl.classList.add('window');
    } else {
      statusEl.textContent = '';
      statusEl.classList.add('hidden');
      statusEl.classList.remove('reached');
    }

    if (limit > 0 && target < limit) {
      const pct = Math.min(100, Math.max(0, (target / limit) * 100));
      marker.style.left = `${pct.toFixed(2)}%`;
      marker.title = belowFloor
        ? `Safety cap at ${fmtTok(target)} (${Math.round(pct)}%): this window is below the compaction floor`
        : `Compact alert at ${fmtTok(target)} (${Math.round(pct)}%)`;
      marker.classList.remove('hidden');
      marker.classList.toggle('reached', reached);
      renderCompactLabel(pct, target, auto && plan && plan.hi > plan.lo ? plan : null);
    } else {
      marker.classList.add('hidden');
      marker.classList.remove('reached');
      renderCompactLabel(null);
    }
  }

  /**
   * The words under the usage bar that say what the marker (and band) mean,
   * anchored at the marker and kept inside the bar's width.
   */
  function renderCompactLabel(pct, target, plan = null) {
    const scale = $('compact-scale');
    const label = $('compact-scale-label');
    if (!scale || !label) return;
    if (pct == null) {
      scale.classList.add('hidden');
      return;
    }
    label.textContent = plan
      ? `compact ~${fmtLimit(target)} · best ${fmtLimit(plan.lo)}–${fmtLimit(plan.hi)}`
      : `compact at ${fmtLimit(target)}`;
    label.style.left = `${pct.toFixed(2)}%`;
    label.style.transform = pct < 20 ? 'translateX(-4px)' : pct > 80 ? 'translateX(calc(-100% + 4px))' : 'translateX(-50%)';
    scale.classList.remove('hidden');
  }

  /**
   * Turns until the first model's context reaches `target` at its recent
   * rate (mirrors estimateTurnsToTarget in parser.mjs). Null when that would
   * be noise: < 3 turns since the last compact, nothing growing, a model
   * already at the target, or > 200 turns away.
   */
  function turnsToTarget(growth, target) {
    if (!growth || !(target > 0) || (growth.turnsSinceCompact || 0) < 3) return null;
    const models = Array.isArray(growth.models) ? growth.models : [];
    let best = null;
    for (const m of models) {
      if (!(m.contextTokens < target)) return null;
      if ((m.sampleTurns || 0) < 2 || !(m.perTurn > 0)) continue;
      const turns = Math.ceil((target - m.contextTokens) / m.perTurn);
      if (!best || turns < best.turns) {
        best = { turns, perTurn: m.perTurn, sampleTurns: m.sampleTurns, modelName: m.modelName };
      }
    }
    if (!best || best.turns > 200) return null;
    return { ...best, multiModel: models.length > 1 };
  }

  /** Turns until the compact alert (or the window limit when the alert is off). */
  function estimateTurnsLeft(snap, limit) {
    if (!snap || snap.compactedPending) return null;
    // A below-floor window's Auto target is only a safety cap: count down to full instead.
    const belowFloor = state.compactSetting === 'auto' && Boolean(compactionPlanFor(snap, limit)?.floorAboveCap);
    const compactTarget = belowFloor ? null : resolveCompactTarget(limit, snap);
    const target = compactTarget || limit;
    const est = turnsToTarget(snap.growth, target);
    return est ? { ...est, target, toCompact: Boolean(compactTarget) } : null;
  }

  function renderBurnHint(snap, limit) {
    const el = $('burn-hint');
    if (!el) return;
    const est = estimateTurnsLeft(snap, limit);
    if (!est) {
      el.textContent = '';
      el.title = '';
      el.classList.add('hidden');
      el.classList.remove('soon');
      return;
    }
    const n = est.turns;
    el.textContent = `~${n} turn${n === 1 ? '' : 's'} to ${est.toCompact ? 'compact' : 'full'}`;
    const who = est.multiModel && est.modelName ? `${est.modelName} growing` : 'Growing';
    el.title = `${who} ~${fmtTok(est.perTurn)}/turn (median of last ${est.sampleTurns}) · ${
      est.toCompact ? 'compact alert' : 'limit'
    } at ${fmtTok(est.target)}`;
    el.classList.toggle('soon', n <= 3);
    el.classList.remove('hidden');
  }

  const WASTE_MIN_TOKENS = 1_000;

  /** Quiet "reclaimable" caption for file reads a later edit or re-read superseded. */
  function wasteHintText(dw) {
    if (!dw || !(Number(dw.totalTokens) >= WASTE_MIN_TOKENS)) return null;
    const parts = [];
    if (dw.staleCount > 0) parts.push(`${dw.staleCount} stale`);
    if (dw.duplicateCount > 0) parts.push(`${dw.duplicateCount} duplicate`);
    const reads = parts.length ? ` · ${parts.join(', ')} read${dw.staleCount + dw.duplicateCount === 1 ? '' : 's'}` : '';
    const items = (Array.isArray(dw.topItems) ? dw.topItems : [])
      .map((it) => `${it.label} (${it.reason}${it.count > 1 ? ` ×${it.count}` : ''}, ~${fmtTok(it.tokens)})`)
      .join(', ');
    return {
      text: `~${fmtTok(dw.totalTokens)} reclaimable${reads}`,
      title: `File reads superseded by a later edit (stale) or re-read (duplicate)${items ? `: ${items}` : ''}`,
    };
  }

  function fmtTurnList(turns, max = 3) {
    const list = (Array.isArray(turns) ? turns : []).map((n) => `T${n}`);
    return list.length > max ? `${list.slice(0, max).join(', ')} +${list.length - max}` : list.join(', ');
  }

  function fmtUsd(n) {
    const v = Number(n) || 0;
    const a = Math.abs(v);
    const sign = v < 0 ? '−' : '';
    if (a === 0) return '$0';
    if (a < 0.01) return `${sign}<$0.01`;
    if (a < 10) return `${sign}$${a.toFixed(2)}`;
    if (a < 100) return `${sign}$${a.toFixed(1)}`;
    if (a < 1000) return `${sign}$${Math.round(a)}`;
    return `${sign}$${(a / 1000).toFixed(1)}K`;
  }

  /** "412K → 18K (−96%)" and "3 files re-read (+19K)" for a compaction. */
  function compactionText(c) {
    if (!c) return null;
    const before = Number(c.beforeTokens) || 0;
    const after = Number(c.afterTokens) || 0;
    const pct = before > 0 ? Math.round((1 - after / before) * 100) : 0;
    const head = `${fmtTok(before)} → ${c.pending ? '~' : ''}${fmtTok(after)} (${pct >= 0 ? '−' : '+'}${Math.abs(pct)}%)`;
    let reread = '';
    if (c.pending) {
      reread = 're-reads tracked from the next turn';
    } else if (c.reReadFiles > 0) {
      reread = `${c.reReadFiles} file${c.reReadFiles === 1 ? '' : 's'} re-read (+${fmtTok(c.reReadTokens)})`;
    } else if (c.windowTurns > 0) {
      reread = 'no re-reads';
    }
    if (reread && !c.pending && c.windowTurns < c.windowSize) {
      reread += ` · ${c.windowTurns}/${c.windowSize} turns so far`;
    }
    const files = Array.isArray(c.files) && c.files.length ? `: ${c.files.join(', ')}` : '';
    const recovery =
      c.recoveryTurns != null
        ? `. Recovery: context grew ~${c.recoveryTurns} turn${c.recoveryTurns === 1 ? '' : 's'}' worth faster than usual over the next ${c.recoveryWindow} turns`
        : '';
    const title = c.pending
      ? `Context before → estimated after compaction`
      : `Context before → after compaction. Files the agent read again within ${c.windowSize} turns that it had already read before compacting${files || ' (none)'}${recovery}`;
    return { head, reread, title };
  }

  const BREAK_KIND_NAMES = {
    rewind: 'rewind',
    skill: 'skill loaded',
    tools: 'tool set changed',
    system_message: 'harness injection',
    reprompt: 'harness re-prompt',
    user: 'new user message',
    plan_mode: 'plan mode toggled',
    error: 'API retry',
    unknown: 'no visible cause',
  };

  // Cache misses with no visible prefix change are classified by their gap
  // against the effective TTL (mirrors classifyUnattributedMiss in parser.mjs).
  const LIKELY_TTL_FRACTION = 0.8;
  const MISS_FIELDS = { ttl_expired: 'ttlExpired', likely_ttl_expired: 'likelyTtlExpired', cache_evicted: 'evicted', cache_miss: 'unknown' };
  const DROP_EVENTS = new Set([...Object.keys(MISS_FIELDS), 'prefix_mutated']);
  const isCacheDrop = (t) => DROP_EVENTS.has(t?.cacheEvent);

  function classifyMiss(gapMs, ttlMs) {
    if (gapMs == null || !Number.isFinite(gapMs)) return 'cache_miss';
    const ttl = ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
    if (gapMs >= ttl) return 'ttl_expired';
    if (gapMs >= ttl * LIKELY_TTL_FRACTION) return 'likely_ttl_expired';
    return 'cache_evicted';
  }

  /** With a manual TTL override, re-classify unattributed misses against it. */
  function applyManualTtl(snap) {
    const manualMs = state.ttlSetting !== 'auto' ? Number(state.ttlSetting) : 0;
    if (!manualMs || !snap?.hasData || !Array.isArray(snap.turns)) return snap;
    const busts = snap.cache?.busts || {};
    const counts = { ttlExpired: busts.ttlExpired || 0, likelyTtlExpired: busts.likelyTtlExpired || 0, evicted: busts.evicted || 0, unknown: busts.unknown || 0 };
    const turns = snap.turns.map((t) => {
      if (!t?.missUnattributed) return t;
      const cacheEvent = classifyMiss(t.gapMs, manualMs);
      // Move the turn between counts rather than recount (turns may be a window).
      if (MISS_FIELDS[t.cacheEvent]) counts[MISS_FIELDS[t.cacheEvent]] = Math.max(0, counts[MISS_FIELDS[t.cacheEvent]] - 1);
      counts[MISS_FIELDS[cacheEvent]] += 1;
      return { ...t, cacheEvent, missTtlMs: manualMs, missTtlSource: 'manual' };
    });
    const cache = snap.cache ? { ...snap.cache, busts: { ...busts, ...counts } } : snap.cache;
    return { ...snap, turns, cache };
  }

  /** Hover tag for a cache drop, saying how sure the cause is. */
  function cacheDropTag(t) {
    const gap = t.gapMs != null ? fmtDurationShort(t.gapMs) : '';
    const ttlWord = { manual: 'manual TTL', learned: 'learned TTL' }[t.missTtlSource] || 'default TTL';
    const ttl = t.missTtlMs ? `${ttlWord} ~${fmtDurationShort(t.missTtlMs)}` : '';
    switch (t.cacheEvent) {
      case 'ttl_expired':
        return gap ? `TTL expired (${gap}${ttl ? ` ≥ ${ttl}` : ''})` : 'TTL expired';
      case 'likely_ttl_expired':
        return `Likely TTL expired (${gap}${ttl ? `, near ${ttl}` : ''})`;
      case 'cache_evicted':
        return `Cache evicted? (${gap}${ttl ? ` < ${ttl}` : ''}, no visible cause)`;
      case 'cache_miss':
        return 'Cache miss (cause unknown, no timestamps)';
      default:
        return '';
    }
  }

  function cacheBreakTitle(b) {
    if (!b) return '';
    const also = Array.isArray(b.others) && b.others.length ? ` · Also: ${b.others.join(', ')}` : '';
    const missed = b.missedTokens > 0 ? ` · ${fmtTok(b.missedTokens)} re-prefilled` : '';
    return `${b.label}: ${b.detail || ''}${also}${missed}`;
  }

  /** Where a superseded read sits: "Read T4, T6 · edited T9" / "Read T3 · re-read T8". */
  function wasteWhereText(item) {
    const read = item.turns?.length ? `Read ${fmtTurnList(item.turns)}` : 'Read earlier';
    const verb = item.reason === 'stale' ? 'edited' : 're-read';
    const when = item.supersededTurn != null ? `T${item.supersededTurn}` : 'just now';
    return `${read} · ${verb} ${when}`;
  }

  function renderWasteHint(snap) {
    const el = $('waste-hint');
    const listEl = $('waste-list');
    if (!el || !listEl) return;
    const hint = snap && !snap.compactedPending ? wasteHintText(snap.deadWeight) : null;
    el.querySelector('.waste-text').textContent = hint ? hint.text : '';
    el.title = hint ? `${hint.title}. Click for details` : '';
    el.classList.toggle('hidden', !hint);
    const open = Boolean(hint && state.wasteOpen);
    el.setAttribute('aria-expanded', String(open));
    listEl.innerHTML = '';
    listEl.classList.toggle('hidden', !open);
    if (!open) return;

    const turnNumbers = new Set((snap.turns || []).filter((t) => !t.isCheckpoint).map((t) => t.turn));
    for (const item of snap.deadWeight.topItems || []) {
      const target = (item.turns || []).find((n) => turnNumbers.has(n));
      const row = document.createElement(target != null ? 'button' : 'div');
      row.className = 'waste-row';
      if (target != null) {
        row.type = 'button';
        row.dataset.turn = String(target);
      }
      row.title = `${item.detail || item.label}${target != null ? ` · Show T${target} in History` : ''}`;

      const dot = document.createElement('span');
      dot.className = 'waste-dot';
      dot.dataset.reason = item.reason;

      const name = document.createElement('span');
      name.className = 'waste-name';
      name.textContent = item.label;

      const tag = document.createElement('span');
      tag.className = 'waste-tag';
      tag.textContent = `${item.reason}${item.count > 1 ? ` ×${item.count}` : ''}`;

      const tok = document.createElement('span');
      tok.className = 'waste-tok num';
      tok.textContent = fmtTok(item.tokens);

      const where = document.createElement('span');
      where.className = 'waste-where num';
      where.textContent = wasteWhereText(item);

      row.append(dot, name, tag, tok, where);
      if (target != null) row.addEventListener('click', () => jumpToTurn(target));
      listEl.appendChild(row);
    }
  }

  /** Open History with turn number `n` selected, so its detail names what it added. */
  function jumpToTurn(n) {
    const snap = state.snapshot;
    const turns = snap?.turns || [];
    const idx = turns.findIndex((t) => t.turn === n && !t.isCheckpoint);
    if (idx < 0) return;
    // Show every model unless the active (or default, still undecided) filter
    // already includes this turn.
    if (state.chartModelFilter !== null && turns[idx].modelName !== state.chartModelFilter) {
      state.chartModelFilter = null;
    }
    state.hoverTurnIdx = idx;
    switchTab('history');
    renderTurnDetail(snap);
  }

  // What the headline and breakdown measure, shown as tooltips: the total is
  // exact, the split across categories is not.
  const HEADLINE_NOTE =
    "Input tokens of the last recorded model request (cached + new). Tool results the model hasn't been sent yet count from the next request.";
  const BREAKDOWN_NOTE =
    'Estimated share: tokens are attributed to categories heuristically, then scaled so the categories add up to the exact total of the last request.';

  function renderBreakdown(bd, limit, free) {
    const segBar = $('seg-bar');
    const breakdownEl = $('breakdown');
    segBar.innerHTML = '';
    breakdownEl.innerHTML = '';
    delete segBar.dataset.hover;
    segBar.title = BREAKDOWN_NOTE;
    breakdownEl.title = BREAKDOWN_NOTE;

    const active = CATEGORIES
      .map((meta) => ({ ...meta, tokens: bd[meta.dataKey] || 0 }))
      .filter((item) => item.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens);

    for (const item of active) {
      const seg = document.createElement('div');
      seg.className = 'seg';
      seg.dataset.cat = item.cat;
      const pct = limit > 0 ? Math.min(100, (item.tokens / limit) * 100) : 0;
      seg.style.width = `${pct.toFixed(3)}%`;

      const row = document.createElement('div');
      row.className = 'bd-row';
      row.dataset.cat = item.cat;

      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.dataset.cat = item.cat;

      const label = document.createElement('span');
      label.className = 'bd-label';
      label.textContent = item.label;

      const val = document.createElement('span');
      val.className = 'bd-val num';
      val.textContent = fmtTok(item.tokens);

      const pctEl = document.createElement('span');
      pctEl.className = 'bd-pct num';
      pctEl.textContent = fmtPct(item.tokens, limit);

      row.append(swatch, label, val, pctEl);
      row.title = `${item.label}: ~${fmtTok(item.tokens)} (estimated share of the last request's input)`;

      const onEnter = () => {
        segBar.dataset.hover = item.cat;
        row.classList.add('is-hover');
      };
      const onLeave = () => {
        delete segBar.dataset.hover;
        row.classList.remove('is-hover');
      };
      row.addEventListener('mouseenter', onEnter);
      row.addEventListener('mouseleave', onLeave);
      seg.addEventListener('mouseenter', onEnter);
      seg.addEventListener('mouseleave', onLeave);

      segBar.appendChild(seg);
      breakdownEl.appendChild(row);
    }

    const freeRow = document.createElement('div');
    freeRow.className = 'bd-row bd-row-free';
    freeRow.dataset.cat = 'free';

    const freeSwatch = document.createElement('span');
    freeSwatch.className = 'swatch';
    freeSwatch.dataset.cat = 'free';

    const freeLabel = document.createElement('span');
    freeLabel.className = 'bd-label';
    freeLabel.textContent = 'Free space';

    const freeVal = document.createElement('span');
    freeVal.className = 'bd-val num';
    freeVal.textContent = fmtTok(free);

    const freePct = document.createElement('span');
    freePct.className = 'bd-pct num';
    freePct.textContent = fmtPct(free, limit);

    freeRow.append(freeSwatch, freeLabel, freeVal, freePct);
    freeRow.title = "Window limit minus the last request's input tokens";
    breakdownEl.appendChild(freeRow);
  }

  function formatTtlTooltip(ttlProfile, manualMs, modelLabel) {
    if (manualMs > 0) {
      return `Manual ${fmtDurationShort(manualMs)} TTL · Click to change`;
    }
    return `${modelLabel ? `${modelLabel}: ` : ''}${autoTtlEstimateText(ttlProfile)}`;
  }

  /** `Auto (…)` with the TTL Auto is estimating from one profile. */
  function autoTtlLabel(ttl) {
    const learned = ttl?.source === 'learned' || ttl?.source === 'lower-bound';
    return `Auto (~${fmtTtlCompact(learned ? ttl.ttlMs : DEFAULT_TTL_MS)})`;
  }

  /** What the Auto TTL in `autoTtlLabel` means for the user, and what it was learned from. */
  function autoTtlEstimateText(ttl) {
    const n = Number(ttl?.sampleCount) || 0;
    const pauses = `${n.toLocaleString('en-US')} pause${n === 1 ? '' : 's'}`;
    const after = 'after, the next turn re-reads the whole context at full price.';
    if (!ttl || ttl.source === 'prior') {
      return `Assuming the cache lasts ~${fmtTtlCompact(DEFAULT_TTL_MS)} (a common default) until your sessions have enough pauses to learn from (${n} so far). Reply within that to reuse it; ${after}`;
    }
    const est = `~${fmtTtlCompact(ttl.ttlMs)}`;
    if (ttl.source === 'lower-bound') {
      // Only the longest cached pause is observed; Auto's estimate extrapolates past it.
      const seen = Number(ttl.longestWarmMs) > 0 ? `${fmtTtlCompact(ttl.longestWarmMs)}` : est;
      return `Cache lasted at least ${seen} after a turn: it hasn't expired in any pause yet, so Auto estimates ${est}. Reply within that to reuse it; ${after} Learned from ${pauses}.`;
    }
    const varies = ttl.regime === 'variable' ? ' Varies: some pauses stayed cached longer, some expired sooner.' : '';
    return `Cache usually lasts ${est} after a turn. Reply within that to reuse it; ${after}${varies} Learned from ${pauses}.`;
  }

  /**
   * The multi-model `TTL window` button on Auto: one label when the models'
   * estimates agree, otherwise one line per model, marked with its color.
   */
  function renderAutoTtlMulti(btn, snap) {
    const models = Array.isArray(snap?.cache?.models) ? snap.cache.models : [];
    const labels = models.map((m) => autoTtlLabel(m.ttl));
    btn.innerHTML = '';
    if (new Set(labels).size <= 1) {
      btn.classList.remove('ttl-multi-lines');
      btn.textContent = labels[0] || autoTtlLabel(snap?.cache?.ttl);
      return;
    }
    btn.classList.add('ttl-multi-lines');
    const colorMap = buildModelColorMap(snap);
    const fallback = colorMap.values().next().value || '#4c8bf5';
    models.forEach((m, i) => {
      const line = document.createElement('span');
      line.className = 'ttl-line';
      line.title = `${m.modelName || 'Model'}: ${autoTtlEstimateText(m.ttl)}`;
      const dot = document.createElement('span');
      dot.className = 'cache-model-dot';
      dot.style.background = colorMap.get(m.modelName) || fallback;
      dot.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span');
      text.textContent = labels[i];
      line.append(dot, text);
      btn.appendChild(line);
    });
  }

  function updateTtlMenuUI(snap = state.snapshot) {
    const ttl = snap?.cache?.ttl;
    const autoLabel = autoTtlLabel(ttl);
    for (const menuId of ['ttl-menu', 'ttl-multi-menu']) {
      const menu = $(menuId);
      if (!menu) continue;
      for (const opt of menu.querySelectorAll('.limit-opt')) {
        if (opt.dataset.ttl === 'auto') {
          opt.textContent = autoLabel;
          opt.title = autoTtlEstimateText(ttl);
        }
        opt.classList.toggle('active', opt.dataset.ttl === state.ttlSetting);
      }
    }
    const multiBtn = $('ttl-multi-btn');
    if (multiBtn) {
      if (state.ttlSetting === 'auto') {
        renderAutoTtlMulti(multiBtn, snap);
      } else {
        multiBtn.classList.remove('ttl-multi-lines');
        multiBtn.textContent = fmtTtlCompact(Number(state.ttlSetting));
      }
      multiBtn.title = multiBtn.classList.contains('ttl-multi-lines')
        ? 'Each model learns its own TTL: hover a line for what it means'
        : formatTtlTooltip(ttl, state.ttlSetting !== 'auto' ? Number(state.ttlSetting) : 0, '');
    }
  }

  function formatTTLState({ compacted, turnCount, cachedPrefix, lastTurnMs, allowWarming, ttlProfile }) {
    if (compacted) {
      return { dotClass: 'ttl-dot cold', text: 'Reset' };
    }
    // A first turn that read nothing from cache has just written it: "Warming"
    // while the TTL says it is still warm, then the usual expiring/cold states.
    const firstWrite = allowWarming && (turnCount || 0) <= 1 && (cachedPrefix || 0) === 0;
    const warming = { dotClass: 'ttl-dot warm', text: 'Warming' };
    const ts = Number(lastTurnMs || 0);
    if (!ts) {
      return firstWrite ? warming : { dotClass: 'ttl-dot', text: '—' };
    }
    const elapsedMs = Math.max(0, Date.now() - ts);
    const manualMs = state.ttlSetting !== 'auto' ? Number(state.ttlSetting) : 0;

    if (!manualMs && ttlProfile?.regime === 'variable') {
      const ttlMs = Math.max(1, Number(ttlProfile.ttlMs) || DEFAULT_TTL_MS);
      const k = Math.max(0.5, Number(ttlProfile.sharpness) || 2);
      const prob = 1 / (1 + Math.pow(elapsedMs / ttlMs, k));
      const pct = Math.round(prob * 100);
      if (pct >= 70) {
        return firstWrite ? warming : { dotClass: 'ttl-dot warm', text: `~${pct}% warm` };
      }
      if (pct >= 35) {
        return { dotClass: 'ttl-dot expiring', text: `~${pct}% warm` };
      }
      if (elapsedMs < 60_000) {
        return { dotClass: 'ttl-dot cold', text: 'Likely cold' };
      }
      const agoMin = Math.max(1, Math.floor(elapsedMs / 60_000));
      return { dotClass: 'ttl-dot cold', text: `Cold · ${agoMin}m ago` };
    }

    const ttlMs = manualMs || ttlProfile?.ttlMs || DEFAULT_TTL_MS;
    const remMs = ttlMs - elapsedMs;
    if (remMs > 0) {
      const warnMs = Math.min(60_000, ttlMs * 0.2);
      if (firstWrite && remMs > warnMs) return warming;
      const totalSec = Math.ceil(remMs / 1000);
      let text;
      if (totalSec >= 3600) {
        const hrs = Math.floor(totalSec / 3600);
        const mins = Math.floor((totalSec % 3600) / 60);
        text = mins > 0 ? `~${hrs}h ${mins}m left` : `~${hrs}h left`;
      } else {
        const mins = Math.floor(totalSec / 60);
        const secs = String(totalSec % 60).padStart(2, '0');
        text = `~${mins}:${secs} left`;
      }
      return {
        dotClass: remMs > warnMs ? 'ttl-dot warm' : 'ttl-dot expiring',
        text,
      };
    }
    const agoMin = Math.max(1, Math.floor(elapsedMs / 60_000));
    return { dotClass: 'ttl-dot cold', text: `Cold · ${agoMin}m ago` };
  }

  function renderCacheTTL(snap = state.snapshot) {
    const manualMs = state.ttlSetting !== 'auto' ? Number(state.ttlSetting) : 0;
    const models = Array.isArray(snap?.cache?.models) ? snap.cache.models : [];
    if (models.length > 1) {
      const container = $('cache-models');
      if (!container) return;
      for (let i = 0; i < models.length; i++) {
        const m = models[i];
        const dotEl = container.querySelector(`[data-model-ttl-dot="${i}"]`);
        const textEl = container.querySelector(`[data-model-ttl-text="${i}"]`);
        if (!dotEl || !textEl) continue;
        const { dotClass, text } = formatTTLState({
          compacted: m.compacted,
          turnCount: m.turnCount,
          cachedPrefix: m.cachedPrefix,
          lastTurnMs: m.lastTurnMs,
          allowWarming: false,
          ttlProfile: m.ttl,
        });
        dotEl.className = dotClass;
        textEl.textContent = text;
        const ttlWrap = textEl.parentElement;
        if (ttlWrap) {
          ttlWrap.title = formatTtlTooltip(m.ttl, manualMs, m.modelName);
        }
      }
      return;
    }

    const dotEl = $('kv-ttl-dot');
    const btnEl = $('ttl-btn');
    if (!dotEl || !btnEl) return;

    if (!snap || !snap.hasData) {
      dotEl.className = 'ttl-dot';
      btnEl.textContent = '—';
      btnEl.title = 'Configure cache TTL estimation';
      return;
    }

    const cache = snap.cache || {};
    const { dotClass, text } = formatTTLState({
      compacted: cache.compacted,
      turnCount: snap.turnCount,
      cachedPrefix: cache.cachedPrefix,
      lastTurnMs: cache.lastTurnMs,
      allowWarming: true,
      ttlProfile: cache.ttl,
    });
    dotEl.className = dotClass;
    btnEl.textContent = text;
    btnEl.title = formatTtlTooltip(cache.ttl, manualMs, snap.modelName);
  }

  function renderCacheSection(snap) {
    const cache = snap?.cache || {};
    const models = Array.isArray(cache.models) ? cache.models : [];
    const singleEl = $('cache-single');
    const modelsEl = $('cache-models');
    const multiTtlRow = $('cache-ttl-mode-row');

    $('cache-rate').textContent = `${Math.round((cache.cacheRate || 0) * 100)}% cached`;

    if (models.length > 1) {
      singleEl.classList.add('hidden');
      modelsEl.classList.remove('hidden');
      multiTtlRow.classList.remove('hidden');
      modelsEl.innerHTML = '';

      const colorMap = buildModelColorMap(snap);
      const fallbackColor = colorMap.values().next().value || '#4c8bf5';

      models.forEach((m, idx) => {
        const block = document.createElement('div');
        block.className = 'cache-model';

        const head = document.createElement('div');
        head.className = 'cache-model-head';

        const nameWrap = document.createElement('span');
        nameWrap.className = 'cache-model-name';

        const modelDot = document.createElement('span');
        modelDot.className = 'cache-model-dot';
        modelDot.style.background = colorMap.get(m.modelName) || fallbackColor;

        const nameText = document.createElement('span');
        nameText.textContent = m.modelName || 'Model';
        nameWrap.append(modelDot, nameText);

        const ttlVal = document.createElement('span');
        ttlVal.className = 'kv-val ttl-val num';

        const ttlDot = document.createElement('span');
        ttlDot.className = 'ttl-dot';
        ttlDot.setAttribute('aria-hidden', 'true');
        ttlDot.dataset.modelTtlDot = String(idx);

        const ttlText = document.createElement('span');
        ttlText.dataset.modelTtlText = String(idx);
        ttlText.textContent = '—';

        ttlVal.append(ttlDot, ttlText);
        head.append(nameWrap, ttlVal);

        const sub = document.createElement('div');
        sub.className = 'cache-model-sub';
        sub.textContent = m.compacted
          ? 'Reset after compact'
          : `${fmtTok(m.cachedPrefix)} cached (${Math.round((m.cacheRate || 0) * 100)}%) · ${fmtTok(m.newInput)} new`;

        block.append(head, sub);
        modelsEl.appendChild(block);
      });
    } else {
      modelsEl.classList.add('hidden');
      multiTtlRow.classList.add('hidden');
      modelsEl.innerHTML = '';
      singleEl.classList.remove('hidden');
      $('kv-cached').textContent = fmtTok(cache.cachedPrefix);
      $('kv-new').textContent = fmtTok(cache.newInput);
    }

    const totalCachedRow = $('kv-total-cached-row');
    const totalCachedEl = $('kv-total-cached');
    const dropsRow = $('kv-drops-row');
    const dropsEl = $('kv-drops');
    const totalCacheRead = cache.totalCacheRead || 0;
    const busts = cache.busts || { ttlExpired: 0, prefixMutated: 0, wastedTokens: 0 };

    if (totalCacheRead > 0) {
      totalCachedRow.classList.remove('hidden');
      totalCachedEl.textContent = fmtTok(totalCacheRead);
      const totalCachedTitle = 'Cumulative cached input tokens read across all turns';
      totalCachedEl.title = totalCachedTitle;
      totalCachedRow.title = totalCachedTitle;
    } else {
      totalCachedRow.classList.add('hidden');
      totalCachedRow.title = '';
    }

    const ttlExpired = busts.ttlExpired || 0;
    const prefixMutated = busts.prefixMutated || 0;
    const likelyTtl = busts.likelyTtlExpired || 0;
    const evicted = busts.evicted || 0;
    const unknownMiss = busts.unknown || 0;
    const totalDrops = ttlExpired + prefixMutated + likelyTtl + evicted + unknownMiss;
    if (totalDrops > 0) {
      dropsRow.classList.remove('hidden');
      dropsEl.textContent =
        busts.wastedTokens > 0 ? `${totalDrops}× · ${fmtTok(busts.wastedTokens)}` : `${totalDrops}×`;
      const detailParts = [];
      if (ttlExpired > 0) detailParts.push(`${ttlExpired} TTL expired`);
      if (likelyTtl > 0) detailParts.push(`${likelyTtl} likely TTL expired (just under the TTL)`);
      if (evicted > 0) detailParts.push(`${evicted} evicted before the TTL (uncertain: no visible cause)`);
      if (unknownMiss > 0) detailParts.push(`${unknownMiss} cause unknown (no timestamps)`);
      if (prefixMutated > 0) {
        const causes = Object.entries(busts.causes || {})
          .filter(([, n]) => n > 0)
          .sort((a, b) => b[1] - a[1])
          .map(([kind, n]) => `${n} ${BREAK_KIND_NAMES[kind] || kind}`);
        detailParts.push(`${prefixMutated} prefix mutated${causes.length ? ` (${causes.join(', ')})` : ''}`);
      }
      const dropsTitle =
        detailParts.join(', ') +
        (busts.wastedTokens > 0 ? ` · ${fmtTok(busts.wastedTokens)} tokens re-prefilled` : '');
      dropsEl.title = dropsTitle;
      dropsRow.title = dropsTitle;
    } else {
      dropsRow.classList.add('hidden');
      dropsRow.title = '';
    }

    updateTtlMenuUI(snap);
    renderCacheTTL(snap);
  }

  function renderOutputSection(snap) {
    const cache = snap?.cache || {};
    const metaEl = $('output-meta');
    if (metaEl) metaEl.textContent = `${fmtTok(cache.totalOutput)} tok`;
    const lastEl = $('kv-last-out');
    if (lastEl) lastEl.textContent = fmtTok(cache.lastOutput);
    const totalEl = $('kv-total-out');
    if (totalEl) totalEl.textContent = fmtTok(cache.totalOutput);
  }

  function pricingLine(m) {
    const p = m.pricing || {};
    const rate = (v) => `$${Number(v || 0).toFixed(Number(v) < 1 ? 3 : 2).replace(/\.?0+$/, '')}`;
    return `${m.modelName}: ${fmtUsd(m.cost)} over ${m.turns} turn${m.turns === 1 ? '' : 's'} (${rate(p.input)} in / ${rate(p.cachedInput)} cached / ${rate(p.output)} out per MTok${p.estimated ? ', estimated' : p.source === 'override' ? ', override' : ''})`;
  }

  function fmtQuotaPct(share) {
    if (!(share > 0)) return '';
    const pct = share * 100;
    if (pct < 0.5) return '<1%';
    if (pct < 10) return `${pct.toFixed(1).replace(/\.0$/, '')}%`;
    return `${Math.round(pct)}%`;
  }

  function fmtResetIn(resetTimeMs, nowMs = Date.now()) {
    if (!Number.isFinite(resetTimeMs)) return '';
    const diff = resetTimeMs - nowMs;
    if (diff <= 0) return 'now';
    const mins = Math.round(diff / 60_000);
    if (mins < 1) return '<1m';
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) {
      const remM = mins % 60;
      return remM > 0 ? `${hours}h ${remM}m` : `${hours}h`;
    }
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  function quotaTooltipLines(quota) {
    if (!quota) return [];
    const lines = [];
    const h5 = quota.fiveHour;
    const wk = quota.weekly;
    const hasCal = h5?.source === 'calibrated' || wk?.source === 'calibrated';
    const hasCached = h5?.source === 'cached' || wk?.source === 'cached';
    const hasOvr = h5?.source === 'override' || wk?.source === 'override';
    const sourceLabel = hasOvr
      ? 'manual limit override'
      : hasCal
        ? 'auto-calibrated from agy usage'
        : hasCached
          ? 'saved calibration'
          : 'agy usage';
    lines.push(`${quota.groupName || 'Account'} quota (${sourceLabel}):`);

    const sParts = [];
    if (h5?.sessionShare > 0) {
      const tilde = h5.source === 'override' ? '' : '~';
      sParts.push(`${tilde}${fmtQuotaPct(h5.sessionShare)} of 5h limit`);
    }
    if (wk?.sessionShare > 0) {
      const tilde = wk.source === 'override' ? '' : '~';
      sParts.push(`${tilde}${fmtQuotaPct(wk.sessionShare)} of weekly limit`);
    }
    if (sParts.length) lines.push(`  This session: ${sParts.join(' · ')}`);

    const fmtWin = (label, w) => {
      if (!w) return '';
      const bits = [];
      if (w.expired) {
        bits.push('balance unavailable (reset since the last reading)');
      } else if (w.remainingFraction != null) {
        const usedPct = Math.round((w.usedFraction || 0) * 100);
        const remPct = Math.round(w.remainingFraction * 100);
        bits.push(`${usedPct}% used (${remPct}% left)`);
      }
      if (w.resetTimeMs != null) {
        const left = fmtResetIn(w.resetTimeMs);
        if (left) bits.push(`resets in ${left}`);
      }
      if (w.windowSpend > 0) {
        bits.push(`${fmtUsd(w.windowSpend)} rolling spend`);
      }
      if (w.budgetUsd > 0) {
        const tilde = w.source === 'override' ? '' : '~';
        bits.push(`${tilde}${fmtUsd(w.budgetUsd)} cap`);
      }
      return bits.length ? `  ${label}: ${bits.join(' · ')}` : '';
    };
    const h5Line = fmtWin('5h window', h5);
    const wkLine = fmtWin('Weekly window', wk);
    if (h5Line) lines.push(h5Line);
    if (wkLine) lines.push(wkLine);
    return lines;
  }

  function renderCost(snap) {
    const cost = snap?.cost;
    const costSec = $('sec-cost');
    const costMeta = $('cost-meta');
    const costRow = $('kv-cost-row');
    const savedRow = $('kv-cache-saved-row');
    const delegRow = $('kv-delegation-row');
    if (!costRow || !savedRow || !delegRow) return;
    const models = Array.isArray(cost?.models) ? cost.models : [];
    if (!cost || !models.length || !(cost.total > 0)) {
      costSec?.classList.add('hidden');
      if (costMeta) {
        costMeta.textContent = '';
        costMeta.title = '';
      }
      costRow.classList.add('hidden');
      savedRow.classList.add('hidden');
      delegRow.classList.add('hidden');
      return;
    }
    const approx = cost.estimated ? '~' : '';
    const overrideHint = 'Prices: built-in table; override in ~/.gemini/context-monitor-pricing.json';
    costSec?.classList.remove('hidden');
    costRow.classList.remove('hidden');
    const costEl = $('kv-cost');
    costEl.textContent = '';
    costEl.append(document.createTextNode(`${approx}${fmtUsd(cost.total)}`));
    const quota = cost.quota;
    if (quota) {
      const qParts = [];
      if (quota.fiveHour?.sessionShare > 0) {
        const tilde = quota.fiveHour.source === 'override' ? '' : '~';
        qParts.push(`${tilde}${fmtQuotaPct(quota.fiveHour.sessionShare)} 5h`);
      }
      if (quota.weekly?.sessionShare > 0) {
        const tilde = quota.weekly.source === 'override' ? '' : '~';
        qParts.push(`${tilde}${fmtQuotaPct(quota.weekly.sessionShare)} wk`);
      }
      if (qParts.length) {
        const qSpan = document.createElement('span');
        qSpan.className = 'cost-quota';
        qSpan.textContent = ` (${qParts.join(' · ')})`;
        costEl.append(qSpan);
      }
    }
    const qLines = quotaTooltipLines(quota);
    costEl.title = [
      ...models.map(pricingLine),
      ...qLines,
      cost.estimated ? 'Some rates are estimates. ' + overrideHint : overrideHint,
    ].join('\n');
    costRow.title = costEl.title;
    if (costMeta) {
      costMeta.textContent = `${approx}${fmtUsd(cost.total)}`;
      costMeta.title = costEl.title;
    }

    if (cost.saved > 0 || cost.lost > 0) {
      savedRow.classList.remove('hidden');
      const savedEl = $('kv-cache-saved');
      savedEl.textContent = cost.lost > 0
        ? `${approx}${fmtUsd(cost.saved)} saved · ${fmtUsd(cost.lost)} lost`
        : `${approx}${fmtUsd(cost.saved)} saved`;
      savedEl.title =
        `Cache hits billed at the cached rate instead of full input: ${fmtUsd(cost.saved)} saved` +
        (cost.lost > 0 ? `. Cache drops (TTL expired, prefix mutated) re-billed at full rate: ${fmtUsd(cost.lost)}` : '');
      savedRow.title = savedEl.title;
    } else {
      savedRow.classList.add('hidden');
      savedRow.title = '';
    }

    const d = cost.delegation;
    if (d && d.executorTurns > 0) {
      delegRow.classList.remove('hidden');
      const who = d.executors.length === 1 ? d.executors[0] : 'Executors';
      const planners = Array.isArray(d.orchestrators) && d.orchestrators.length > 1 ? d.orchestrators : null;
      const el = $('kv-delegation');
      el.textContent = d.saved >= 0 ? `${approx}${fmtUsd(d.saved)} saved` : `${approx}${fmtUsd(-d.saved)} extra`;
      const delegTitle =
        `Delegation runs routine execution turns on a cheaper model.\n` +
        `${who} ran ${d.executorTurns} turn${d.executorTurns === 1 ? '' : 's'} for ${fmtUsd(d.executorCost)}; ` +
        (planners
          ? `on the planners that delegated them (${planners.join(', ')}) the same tokens would cost ${fmtUsd(d.executorAtOrchestratorCost)}. ` +
            `Those planners themselves: ${fmtUsd(d.orchestratorCost)}`
          : `on ${d.orchestrator} the same tokens would cost ${fmtUsd(d.executorAtOrchestratorCost)}. ` +
            `${d.orchestrator} itself: ${fmtUsd(d.orchestratorCost)}`);
      el.title = delegTitle;
      delegRow.title = delegTitle;
    } else {
      delegRow.classList.add('hidden');
      delegRow.title = '';
    }
  }

  function renderSubagents(snap) {
    const sec = $('sec-subagents');
    const listEl = $('subagents-list');
    if (!sec || !listEl) return;
    const sub = snap?.subagents;
    const items = Array.isArray(sub?.items) ? sub.items : [];
    sec.classList.toggle('hidden', !items.length);
    listEl.innerHTML = '';
    if (!items.length) return;
    // Totals only cover the children read when the rollup was capped: mark them as lower bounds.
    const truncated = Boolean(sub.truncated);
    const atLeast = truncated ? '≥' : '';
    const metaParts = [truncated ? `${sub.count} (first ${sub.shown ?? items.length} shown)` : String(sub.count)];
    if (sub.found > 0) {
      metaParts.push(`${atLeast}${fmtTok(sub.totalTokens)} tok`, `${Math.round((sub.cacheRate || 0) * 100)}% cached`);
      // A capped, estimated cost is both a lower bound and an estimate.
      if (sub.cost > 0) metaParts.push(`${atLeast}${sub.costEstimated ? '~' : ''}${fmtUsd(sub.cost)}`);
    }
    $('subagents-meta').textContent = metaParts.join(' · ');
    $('subagents-meta').title =
      `${sub.count} subagent${sub.count === 1 ? '' : 's'} · ${atLeast}${fmtTok(sub.inputTokens)} input (${fmtTok(sub.cachedTokens)} cached) · ${atLeast}${fmtTok(sub.outputTokens)} output across ${atLeast}${sub.turns} turns` +
      (truncated ? ` · totals cover only the first ${sub.shown ?? items.length} subagents, so they are lower bounds` : '');

    const turnNumbers = new Set((snap.turns || []).filter((t) => !t.isCheckpoint).map((t) => t.turn));
    for (const it of items) {
      const target = it.turn != null && turnNumbers.has(it.turn) ? it.turn : null;
      const row = document.createElement(target != null ? 'button' : 'div');
      row.className = 'waste-row sub-row';
      if (target != null) {
        row.type = 'button';
        row.dataset.turn = String(target);
      }
      const name = it.role || it.type || it.id.slice(0, 8);
      const warn = [
        it.heavyStart ? `started at ${fmtTok(it.startContext)}: it inherited a large context and re-reads it every turn (a fresh subagent starts ~30K)` : '',
        it.longRun ? `${it.turns} turns: longer than 90% of subagent runs, each paying for its whole context` : '',
      ].filter(Boolean);
      row.title = `${name} · ${it.id}${warn.length ? ` · ${warn.join('; ')}` : ''}${target != null ? ` · Show T${target} (spawned) in History` : ''}`;
      if (warn.length) row.classList.add('sub-heavy');

      const dot = document.createElement('span');
      dot.className = 'waste-dot';
      dot.dataset.reason = !it.found ? 'subagent-missing' : warn.length ? 'subagent-heavy' : 'subagent';

      const nameEl = document.createElement('span');
      nameEl.className = 'waste-name';
      nameEl.textContent = name;

      const tag = document.createElement('span');
      tag.className = 'waste-tag';
      tag.textContent = [it.type, it.modelName].filter(Boolean).join(' · ');

      const tok = document.createElement('span');
      tok.className = 'waste-tok num';
      tok.textContent = it.found ? fmtTok((it.inputTokens || 0) + (it.outputTokens || 0)) : '—';

      const where = document.createElement('span');
      where.className = 'waste-where num';
      where.textContent = it.found
        ? [
            `${it.turns} turn${it.turns === 1 ? '' : 's'}`,
            `${Math.round((it.cacheRate || 0) * 100)}% cached`,
            it.cost > 0 ? `${it.costEstimated ? '~' : ''}${fmtUsd(it.cost)}` : '',
            it.turn != null ? `spawned T${it.turn}` : '',
            it.heavyStart ? `starts at ${fmtTok(it.startContext)}` : '',
            it.longRun ? 'long run' : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : 'Transcript not found';

      row.append(dot, nameEl, tag, tok, where);
      if (target != null) row.addEventListener('click', () => jumpToTurn(target));
      listEl.appendChild(row);
    }
  }

  function renderHogs(snap) {
    const listEl = $('hogs-list');
    const metaEl = $('hogs-meta');
    const hogs = Array.isArray(snap?.topHogs) ? snap.topHogs : [];
    metaEl.textContent = String(hogs.length);
    listEl.innerHTML = '';

    if (!hogs.length) {
      const empty = document.createElement('div');
      empty.className = 'hog-empty';
      empty.textContent = 'No large items yet';
      listEl.appendChild(empty);
      return;
    }

    for (const h of hogs) {
      const row = document.createElement('div');
      row.className = 'hog-row';
      if (h.detail) row.title = `${h.detail} (Turn ${h.turn})`;

      const dot = document.createElement('span');
      dot.className = 'hog-dot';
      dot.dataset.cat = CAT_SHORT[h.category] || 'files';

      const label = document.createElement('span');
      label.className = 'hog-label';
      label.textContent = h.label || h.tool || 'Item';

      const turn = document.createElement('span');
      turn.className = 'hog-turn num';
      turn.textContent = `T${h.turn}`;

      const tok = document.createElement('span');
      tok.className = 'hog-tokens num';
      tok.textContent = fmtTok(h.tokens);

      row.append(dot, label, turn, tok);
      row.dataset.turn = String(h.turn);
      row.addEventListener('mouseenter', () => previewHogTurn(h.turn));
      row.addEventListener('mouseleave', () => previewHogTurn(null));
      listEl.appendChild(row);
    }
    syncHogHighlight(snap);
  }

  /**
   * Hovering a hog selects its turn in Turn history, as hovering the chart
   * does. If the legend is filtered to another model (an Orchestrator session
   * opens on the Orchestrator), it switches to the turn's model while the
   * pointer stays on the hog, then goes back.
   */
  function previewHogTurn(n) {
    const snap = state.snapshot;
    if (!snap?.hasData) return;
    const turns = snap.turns || [];
    const i = n == null ? -1 : turns.findIndex((t) => t.turn === n && !t.isCheckpoint);
    if (n != null && i < 0) return;
    if (state.hogFilter) {
      state.chartModelFilter = state.hogFilter.saved;
      state.hogFilter = null;
    }
    if (i >= 0) {
      const model = turns[i].modelName;
      if (state.chartModelFilter !== null && model && model !== state.chartModelFilter) {
        state.hogFilter = { saved: state.chartModelFilter };
        state.chartModelFilter = model;
      }
    }
    state.hoverTurnIdx = i >= 0 ? i : null;
    renderTurnDetail(snap);
    renderChart(snap);
  }

  /** Marks the hogs added by the turn selected in Turn history. */
  function syncHogHighlight(snap) {
    const t = state.hoverTurnIdx != null ? snap?.turns?.[state.hoverTurnIdx] : null;
    const n = t && !t.isCheckpoint ? String(t.turn) : '';
    for (const row of document.querySelectorAll('#hogs-list .hog-row')) {
      row.classList.toggle('is-linked', n !== '' && row.dataset.turn === n);
    }
  }

  function buildModelColorMap(snap) {
    const palette =
      document.documentElement.dataset.theme === 'light' ? MODEL_PALETTE_LIGHT : MODEL_PALETTE_DARK;
    const map = new Map();
    const assign = (name) => {
      if (!name || map.has(name)) return;
      map.set(name, palette[map.size % palette.length]);
    };
    if (snap?.plannerModelName) assign(snap.plannerModelName);
    if (snap?.executorModelName) assign(snap.executorModelName);
    for (const t of snap?.turns || []) {
      if (t.modelName) assign(t.modelName);
    }
    if (map.size === 0) map.set('Model', palette[0]);
    return map;
  }

  function renderChartLegend(colorMap, snap) {
    const legendEl = $('chart-legend');
    legendEl.innerHTML = '';
    if (colorMap.size <= 1) {
      state.chartModelFilter = undefined;
      legendEl.classList.add('hidden');
      return;
    }
    if (typeof state.chartModelFilter === 'string' && !colorMap.has(state.chartModelFilter)) {
      state.chartModelFilter = undefined;
    }
    if (state.chartModelFilter === undefined) {
      const orchKey = [...colorMap.keys()].find((k) => k === 'Orchestrator' || k.startsWith('Orchestrator ('));
      if (orchKey) {
        state.chartModelFilter = orchKey;
      } else if (snap?.plannerModelName && snap?.executorModelName && colorMap.has(snap.plannerModelName)) {
        state.chartModelFilter = snap.plannerModelName;
      } else {
        state.chartModelFilter = null;
      }
    }
    legendEl.classList.remove('hidden');
    for (const [name, color] of colorMap.entries()) {
      const isActive = state.chartModelFilter === name;
      const isDimmed = Boolean(state.chartModelFilter && !isActive);

      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'legend-item';
      if (isActive) item.classList.add('is-active');
      if (isDimmed) item.classList.add('is-dimmed');
      item.setAttribute('aria-pressed', String(isActive));
      item.title = isActive ? 'Click to show all models' : 'Click to isolate this model';

      const dot = document.createElement('span');
      dot.className = 'legend-dot';
      dot.style.background = color;
      const text = document.createElement('span');
      text.textContent = name;
      item.append(dot, text);

      item.addEventListener('click', () => {
        state.chartModelFilter = isActive ? null : name;
        if (state.hoverTurnIdx != null && state.chartModelFilter) {
          const hovered = state.snapshot?.turns?.[state.hoverTurnIdx];
          if (hovered && !hovered.isCheckpoint && hovered.modelName !== state.chartModelFilter) {
            state.hoverTurnIdx = null;
          }
        }
        if (state.snapshot) {
          renderTurnDetail(state.snapshot);
          renderChart(state.snapshot);
        }
      });

      legendEl.appendChild(item);
    }
  }

  function renderTurnDetail(snap) {
    renderTurnDetailBox(snap);
    syncHogHighlight(snap);
    const chartEl = $('history-chart');
    const turns = snap?.turns || [];
    const t = state.hoverTurnIdx != null ? turns[state.hoverTurnIdx] : null;
    chartEl.setAttribute('aria-valuemin', '1');
    chartEl.setAttribute('aria-valuemax', String(Math.max(1, turns.length)));
    chartEl.setAttribute('aria-valuenow', String(t ? state.hoverTurnIdx + 1 : Math.max(1, turns.length)));
    chartEl.setAttribute('aria-valuetext', t ? describeDetail('turn-detail') : `${snap?.turnCount || 0} turns`);
  }

  function describeDetail(prefix) {
    return [$(`${prefix}-title`), $(`${prefix}-secondary`), $(`${prefix}-cause`)]
      .map((el) => (el && !el.classList.contains('hidden') ? el.textContent : ''))
      .filter(Boolean)
      .join(' · ');
  }

  function renderTurnDetailBox(snap) {
    const box = $('turn-detail');
    const dotEl = $('turn-detail-dot');
    const titleEl = $('turn-detail-title');
    const secondary = $('turn-detail-secondary');
    const causeEl = $('turn-detail-cause');
    const turns = snap?.turns || [];
    causeEl.textContent = '';
    causeEl.title = '';
    causeEl.classList.add('hidden');
    secondary.title = '';
    if (state.hoverTurnIdx == null || !turns[state.hoverTurnIdx]) {
      dotEl.classList.add('hidden');
      titleEl.textContent = 'Hover a turn for details';
      secondary.textContent = '';
      box.classList.remove('active');
      return;
    }
    const t = turns[state.hoverTurnIdx];
    const limit = resolveLimit(snap);
    const pct = limit > 0 ? ((t.contextTokens / limit) * 100).toFixed(1) : '0.0';
    if (t.isCheckpoint) {
      dotEl.classList.add('hidden');
      titleEl.textContent = 'Compacted';
      const roi = compactionText(t.compaction);
      secondary.textContent = roi
        ? `${roi.head} · summary ${fmtTok(t.outputTokens)}`
        : `~${fmtTok(t.contextTokens)} (${pct}%) · ${fmtSignedTok(t.deltaTokens)} · summary ${fmtTok(t.outputTokens)}`;
      if (roi) secondary.title = roi.title;
      box.classList.add('active');
      return;
    }
    const colorMap = buildModelColorMap(snap);
    if (colorMap.size > 1 && t.modelName && colorMap.has(t.modelName)) {
      dotEl.style.background = colorMap.get(t.modelName);
      dotEl.classList.remove('hidden');
    } else {
      dotEl.classList.add('hidden');
    }

    let deltaPart = fmtSignedTok(t.deltaTokens);
    // Growth this model's own context saw (null when it has no earlier turn).
    let ownDelta = t.deltaTokens;
    if (colorMap.size > 1 && t.modelName) {
      let prevSame = null;
      for (let j = state.hoverTurnIdx - 1; j >= 0; j--) {
        if (!turns[j].isCheckpoint && turns[j].modelName === t.modelName) {
          prevSame = turns[j];
          break;
        }
      }
      if (prevSame) {
        const d = t.contextTokens - prevSame.contextTokens;
        deltaPart = fmtSignedTok(d);
        ownDelta = d;
      } else if (state.hoverTurnIdx > 0) {
        deltaPart = '';
        ownDelta = null;
      }
    }

    const cachePct = Math.round((t.cacheRate || 0) * 100);
    let eventTag = '';
    if (t.compacted) {
      eventTag = 'compacted';
    } else if (MISS_FIELDS[t.cacheEvent]) {
      eventTag = cacheDropTag(t);
    } else if (t.cacheEvent === 'prefix_mutated') {
      eventTag = t.gapMs != null ? `Prefix mutated (${fmtDurationShort(t.gapMs)})` : 'Prefix mutated';
      if (t.cacheBreak?.label) eventTag += `: ${t.cacheBreak.label}`;
    } else if (!t.cacheEvent && t.cacheBreak?.label) {
      eventTag = `Cache reset: ${t.cacheBreak.label}`;
    } else if (t.cacheEvent === 'effort_switch') {
      eventTag = 'Effort switch';
    } else if (t.cacheEvent === 'model_switch') {
      eventTag = 'Model switch';
    }
    titleEl.textContent = `Turn ${t.turn}${t.modelName ? ` · ${t.modelName}` : ''}`;
    const top = Array.isArray(t.topContributors) ? t.topContributors[0] : null;
    if (top && ownDelta != null && ownDelta >= SPIKE_MIN_TOKENS && top.tokens > 0) {
      causeEl.textContent = `${top.label} ~${fmtTok(top.tokens)}`;
      causeEl.title = `Largest additions this turn: ${t.topContributors
        .map((c) => `${c.label} (~${fmtTok(c.tokens)})`)
        .join(', ')}`;
      causeEl.classList.remove('hidden');
    }
    const roi = t.compacted ? compactionText(t.compaction) : null;
    if (roi) {
      if (!causeEl.textContent && roi.reread) {
        // The re-read cost is the headline for a compaction turn.
        causeEl.textContent = roi.reread;
        causeEl.title = roi.title;
        causeEl.classList.remove('hidden');
      }
      secondary.textContent = [roi.head, causeEl.textContent === roi.reread ? '' : roi.reread, `${cachePct}% cached`]
        .filter(Boolean)
        .join(' · ');
      secondary.title = roi.title;
    } else {
      secondary.textContent = [
        `${fmtTok(t.contextTokens)} (${pct}%)`,
        deltaPart,
        `${cachePct}% cached`,
        `${fmtTok(t.outputTokens)} out`,
        eventTag,
      ]
        .filter(Boolean)
        .join(' · ');
      if (t.cacheBreak && (t.cacheEvent === 'prefix_mutated' || !t.cacheEvent)) secondary.title = cacheBreakTitle(t.cacheBreak);
    }
    box.classList.add('active');
  }

  function niceAxisMax(val) {
    const v = Math.max(Number(val) || 0, 100);
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const frac = v / exp;
    const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    for (const s of steps) {
      if (frac <= s) return s * exp;
    }
    return 10 * exp;
  }

  function fmtAxisTok(n) {
    if (n <= 0) return '0';
    if (n >= 1e6) return `${Number((n / 1e6).toFixed(1))}M`;
    if (n >= 1e3) {
      const k = n / 1e3;
      return `${Number(k.toFixed(k < 20 ? 1 : 0))}K`;
    }
    return String(Math.round(n));
  }

  function renderChart(snap) {
    const turns = snap?.turns || [];
    const chartEl = $('history-chart');
    const gridEl = $('chart-grid');
    const areaEl = $('chart-area');
    const compactLineEl = $('chart-compact-line');
    const segsEl = $('chart-segments');
    const dotsEl = $('chart-dots');
    const activeDot = $('chart-active-dot');
    const crosshair = $('chart-crosshair');
    const axisEl = $('chart-axis');

    if (gridEl) gridEl.innerHTML = '';
    if (axisEl) axisEl.innerHTML = '';
    segsEl.innerHTML = '';
    dotsEl.innerHTML = '';
    state.chartPoints = [];

    const colorMap = buildModelColorMap(snap);
    renderChartLegend(colorMap, snap);
    const fallbackColor = colorMap.values().next().value || '#4c8bf5';
    const colorOf = (t) => {
      if (t?.isCheckpoint) {
        return document.documentElement.dataset.theme === 'light' ? '#d97706' : '#f59e0b';
      }
      return (t?.modelName && colorMap.get(t.modelName)) || fallbackColor;
    };

    if (!turns.length) {
      areaEl.setAttribute('d', '');
      compactLineEl.classList.add('hidden');
      activeDot.classList.add('hidden');
      crosshair.classList.add('hidden');
      return;
    }

    const W = Math.max(180, Math.round(chartEl.clientWidth || state.chartWidth || 320));
    const H = 132;
    state.chartWidth = W;
    chartEl.setAttribute('viewBox', `0 0 ${W} ${H}`);

    const plotLeft = 36;
    const plotRight = W - 8;
    const plotW = Math.max(80, plotRight - plotLeft);
    const padTop = 12;
    const baseY = H - 20;
    const usableH = baseY - padTop;
    crosshair.setAttribute('y1', String(padTop));
    crosshair.setAttribute('y2', String(baseY));

    const allItems = turns.map((t, i) => ({
      idx: i,
      x: turns.length === 1 ? plotLeft + plotW : plotLeft + (i / (turns.length - 1)) * plotW,
      turn: t,
      modelName: t.modelName || '',
      isCheckpoint: Boolean(t.isCheckpoint),
      color: colorOf(t),
    }));

    const visibleItems = state.chartModelFilter
      ? allItems.filter((it) => it.isCheckpoint || it.modelName === state.chartModelFilter)
      : allItems;

    if (!visibleItems.length) {
      areaEl.setAttribute('d', '');
      compactLineEl.classList.add('hidden');
      activeDot.classList.add('hidden');
      crosshair.classList.add('hidden');
      return;
    }

    let maxVal = 1;
    for (const it of visibleItems) {
      const v = it.turn.contextTokens;
      if (v > maxVal) maxVal = v;
    }
    const yBottom = 0;
    const yTop = niceAxisMax(maxVal * 1.06);
    const span = Math.max(yTop, 1);

    if (gridEl) {
      for (const [val, y] of [
        [yTop, padTop],
        [yTop / 2, padTop + usableH / 2],
        [0, baseY],
      ]) {
        gridEl.appendChild(
          svgEl('line', {
            x1: plotLeft,
            y1: y.toFixed(1),
            x2: plotRight,
            y2: y.toFixed(1),
            class: 'curve-grid-line',
          }),
        );
        const txt = svgEl('text', {
          x: plotLeft - 4,
          y: (y + 3).toFixed(1),
          'text-anchor': 'end',
          class: 'curve-axis-text',
        });
        txt.textContent = fmtAxisTok(val);
        gridEl.appendChild(txt);
      }
    }

    const pts = visibleItems.map((it) => {
      const ratio = Math.min(1, Math.max(0, (it.turn.contextTokens - yBottom) / span));
      const y = padTop + (1 - ratio) * usableH;
      return {
        idx: it.idx,
        x: Number(it.x.toFixed(2)),
        y: Number(y.toFixed(2)),
        modelName: it.modelName,
        isCheckpoint: it.isCheckpoint,
        color: it.color,
      };
    });
    state.chartPoints = pts;

    const seriesMap = new Map();
    for (const p of pts) {
      if (p.isCheckpoint) continue;
      const key = p.modelName || '__default__';
      let arr = seriesMap.get(key);
      if (!arr) {
        arr = [];
        seriesMap.set(key, arr);
      }
      arr.push(p);
    }

    const gradStops = chartEl.querySelectorAll('#ctx-area-grad stop');
    if (seriesMap.size <= 1) {
      const seriesColor = seriesMap.values().next().value?.[0]?.color || fallbackColor;
      for (const st of gradStops) st.style.stopColor = seriesColor;
      const lineCmds = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ');
      const areaCmds =
        pts.length === 1
          ? `M${plotLeft} ${pts[0].y} L${pts[0].x} ${pts[0].y} L${pts[0].x} ${baseY} L${plotLeft} ${baseY} Z`
          : `${lineCmds} L${pts[pts.length - 1].x} ${baseY} L${pts[0].x} ${baseY} Z`;
      areaEl.setAttribute('d', areaCmds);
    } else {
      for (const st of gradStops) st.style.stopColor = '';
      areaEl.setAttribute('d', '');
    }

    const limit = resolveLimit(snap);
    const compactTarget = resolveCompactTarget(limit);
    const bandEl = $('chart-compact-band');
    const bandPlan = state.compactSetting === 'auto' ? compactionPlanFor(snap, limit) : null;
    if (bandEl && bandPlan && bandPlan.hi > bandPlan.lo && bandPlan.lo < yTop && bandPlan.hi > yBottom) {
      const yOf = (v) => padTop + (1 - Math.min(1, Math.max(0, (v - yBottom) / span))) * usableH;
      const yHi = yOf(bandPlan.hi);
      const yLo = yOf(bandPlan.lo);
      bandEl.setAttribute('x', String(plotLeft));
      bandEl.setAttribute('width', String(Math.max(0, plotRight - plotLeft)));
      bandEl.setAttribute('y', yHi.toFixed(2));
      bandEl.setAttribute('height', Math.max(0, yLo - yHi).toFixed(2));
      bandEl.classList.remove('hidden');
    } else if (bandEl) {
      bandEl.classList.add('hidden');
    }
    if (compactTarget && compactTarget >= yBottom && compactTarget <= yTop) {
      const cRatio = Math.min(1, Math.max(0, (compactTarget - yBottom) / span));
      const cy = Number((padTop + (1 - cRatio) * usableH).toFixed(2));
      compactLineEl.setAttribute('x1', String(plotLeft));
      compactLineEl.setAttribute('x2', String(plotRight));
      compactLineEl.setAttribute('y1', String(cy));
      compactLineEl.setAttribute('y2', String(cy));
      compactLineEl.classList.remove('hidden');
      const lineLabel = $('chart-compact-label');
      if (lineLabel) {
        const banded = bandEl && !bandEl.classList.contains('hidden');
        lineLabel.textContent = `compact ${fmtAxisTok(compactTarget)}${banded ? ' (cheapest range shaded)' : ''}`;
        // Left end: context usually starts low, so the curve rarely crosses here.
        lineLabel.setAttribute('x', String(plotLeft + 4));
        // Above the line, or below it when the line hugs the top of the plot.
        lineLabel.setAttribute('y', (cy - 3 < padTop + 6 ? cy + 10 : cy - 3).toFixed(2));
        lineLabel.classList.remove('hidden');
      }
    } else {
      compactLineEl.classList.add('hidden');
      $('chart-compact-label')?.classList.add('hidden');
    }

    for (const seriesPts of seriesMap.values()) {
      if (seriesPts.length === 1 && pts.length === 1) {
        const seg = document.createElementNS(SVG_NS, 'line');
        seg.setAttribute('class', 'chart-seg');
        seg.setAttribute('x1', String(plotLeft));
        seg.setAttribute('y1', String(seriesPts[0].y));
        seg.setAttribute('x2', String(seriesPts[0].x));
        seg.setAttribute('y2', String(seriesPts[0].y));
        seg.setAttribute('stroke', seriesPts[0].color);
        segsEl.appendChild(seg);
      } else {
        for (let j = 1; j < seriesPts.length; j++) {
          const a = seriesPts[j - 1];
          const b = seriesPts[j];
          const seg = document.createElementNS(SVG_NS, 'line');
          seg.setAttribute('class', 'chart-seg');
          seg.setAttribute('x1', String(a.x));
          seg.setAttribute('y1', String(a.y));
          seg.setAttribute('x2', String(b.x));
          seg.setAttribute('y2', String(b.y));
          seg.setAttribute('stroke', b.color);
          segsEl.appendChild(seg);
        }
      }
    }

    if (axisEl) {
      const addXTick = (tx, label, anchor = 'middle') => {
        axisEl.appendChild(
          svgEl('line', {
            x1: tx.toFixed(1),
            y1: baseY,
            x2: tx.toFixed(1),
            y2: baseY + 3,
            class: 'curve-grid-line',
          }),
        );
        const txt = svgEl('text', {
          x: tx.toFixed(1),
          y: baseY + 13,
          'text-anchor': anchor,
          class: 'curve-axis-text',
        });
        txt.textContent = label;
        axisEl.appendChild(txt);
      };

      const maxIdx = turns.length - 1;
      const labels = turns.map((t, idx) => `T${t.turn || idx + 1}`);
      if (maxIdx === 0) {
        addXTick(plotRight, labels[0], 'end');
      } else {
        for (const idx of pickTurnTicks(labels, plotLeft, plotRight)) {
          const tx = plotLeft + (idx / maxIdx) * plotW;
          addXTick(tx, labels[idx], idx === maxIdx ? 'end' : 'middle');
        }
      }
    }

    const lastPt = pts[pts.length - 1];
    if (lastPt.isCheckpoint && pts.length > 1) {
      const prevPt = pts[pts.length - 2];
      const seg = document.createElementNS(SVG_NS, 'line');
      seg.setAttribute('class', 'chart-seg chart-seg-compact');
      seg.setAttribute('x1', String(prevPt.x));
      seg.setAttribute('y1', String(prevPt.y));
      seg.setAttribute('x2', String(lastPt.x));
      seg.setAttribute('y2', String(lastPt.y));
      seg.setAttribute('stroke', lastPt.color);
      segsEl.appendChild(seg);
    }

    const dotR = pts.length <= 24 ? 2.4 : pts.length <= 45 ? 1.9 : 1.5;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const t = turns[p.idx];
      const isBust = isCacheDrop(t);
      const c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('cx', String(p.x));
      c.setAttribute('cy', String(p.y));
      if (isBust) {
        c.setAttribute('class', 'chart-dot chart-dot-bust');
        c.setAttribute('data-bust', t.cacheEvent);
        c.setAttribute('r', String(Math.max(dotR + 0.6, 2.5)));
      } else {
        c.setAttribute('class', 'chart-dot');
        c.setAttribute('r', String(dotR));
        c.setAttribute('fill', p.color);
      }
      dotsEl.appendChild(c);
    }

    const hoveredPt = state.hoverTurnIdx != null ? pts.find((p) => p.idx === state.hoverTurnIdx) : null;
    const fp = hoveredPt || pts[pts.length - 1];
    activeDot.setAttribute('cx', String(fp.x));
    activeDot.setAttribute('cy', String(fp.y));
    activeDot.setAttribute('r', '4');
    activeDot.setAttribute('fill', fp.color);
    activeDot.style.filter = `drop-shadow(0 0 4px ${fp.color})`;
    activeDot.classList.remove('hidden');

    if (hoveredPt) {
      crosshair.setAttribute('x1', String(fp.x));
      crosshair.setAttribute('x2', String(fp.x));
      crosshair.classList.remove('hidden');
    } else {
      crosshair.classList.add('hidden');
    }
  }

  /**
   * Indices of the turn labels to draw on an X axis spanning plotLeft..plotRight:
   * the first and last always, nice steps between. Middle ticks are centred and
   * the last is end-anchored; every label stays clear of its neighbours.
   */
  function pickTurnTicks(labels, plotLeft, plotRight) {
    const maxIdx = labels.length - 1;
    if (maxIdx <= 0) return maxIdx === 0 ? [0] : [];
    const plotW = Math.max(80, plotRight - plotLeft);
    const maxTicks = Math.max(2, Math.min(6, Math.floor(plotW / 48) + 1));
    const niceSteps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500];
    let step = niceSteps[niceSteps.length - 1];
    for (const s of niceSteps) {
      if (Math.ceil(maxIdx / s) <= maxTicks - 1) {
        step = s;
        break;
      }
    }
    const xOf = (idx) => plotLeft + (idx / maxIdx) * plotW;
    const lastLeft = plotRight - axisLabelWidth(labels[maxIdx]);
    const indices = [0];
    let prevRight = xOf(0) + axisLabelWidth(labels[0]) / 2;
    for (let idx = step; idx < maxIdx; idx += step) {
      const half = axisLabelWidth(labels[idx]) / 2;
      const tx = xOf(idx);
      if (tx - half >= prevRight + 4 && tx + half <= lastLeft - 4) {
        indices.push(idx);
        prevRight = tx + half;
      }
    }
    indices.push(maxIdx);
    return indices;
  }

  // Approximate rendered width of a 10px tabular-number axis label.
  function axisLabelWidth(text) {
    return String(text).length * 6;
  }

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  function mapGapToX(gapMs, plotLeft, plotW) {
    const ms = Math.max(0, Number(gapMs) || 0);
    if (ms >= 900_000) {
      const ov = SURVIVAL_BANDS[7];
      return plotLeft + ((ov.startFrac + ov.endFrac) / 2) * plotW;
    }
    for (let i = 0; i < 7; i++) {
      const b = SURVIVAL_BANDS[i];
      if (ms >= b.minMs && ms < b.maxMs) {
        const local = (ms - b.minMs) / (b.maxMs - b.minMs);
        return plotLeft + (b.startFrac + local * (b.endFrac - b.startFrac)) * plotW;
      }
    }
    return plotLeft;
  }

  function resolveCurveContext(snap) {
    const cache = snap?.cache || {};
    const models = Array.isArray(cache.models) ? cache.models : [];
    let selected = null;
    if (models.length > 0) {
      if (state.curveModelName) {
        selected = models.find((m) => m.modelName === state.curveModelName) || null;
      }
      if (!selected) {
        selected = models.find((m) => m.model === snap?.rawModel) || models[models.length - 1];
        state.curveModelName = selected?.modelName || null;
      }
    } else {
      state.curveModelName = null;
    }

    const ttlProfile = selected?.ttl || cache.ttl || {
      ttlMs: DEFAULT_TTL_MS,
      source: 'prior',
      regime: 'fixed',
      sharpness: 8,
      sampleCount: 0,
      warmCount: 0,
      coldCount: 0,
      longestWarmMs: 0,
      shortestColdMs: 0,
      points: [],
    };
    const survival = selected?.survival || cache.survival || {
      totalCalls: 0,
      hits: 0,
      misses: 0,
      bins: SURVIVAL_BANDS.map((b) => ({ ...b, hits: 0, misses: 0, total: 0, rate: null })),
      longestHit: null,
      selfEvictions: { count: 0, minRunMs: 0, maxRunMs: 0, wastedTokens: 0, gapsMs: [] },
      effortSwitches: { count: 0, missedCount: 0, samples: [] },
      excludedCompactions: 0,
      dots: [],
    };
    const manualMs = state.ttlSetting !== 'auto' ? Number(state.ttlSetting) : 0;
    const effectiveTtlMs = manualMs || ttlProfile.ttlMs || DEFAULT_TTL_MS;
    const effectiveK = manualMs ? 16 : ttlProfile.sharpness || 8;
    return {
      models,
      modelName: selected?.modelName || snap?.modelName || 'Model',
      ttlProfile,
      survival,
      lastTurnMs: selected ? selected.lastTurnMs : cache.lastTurnMs,
      compacted: selected ? selected.compacted : cache.compacted,
      manualMs,
      effectiveTtlMs,
      effectiveK,
      points: Array.isArray(ttlProfile.points) ? ttlProfile.points : [],
    };
  }

  function renderCurveModelTabs(snap, ctx) {
    const el = $('curve-model-tabs');
    if (!el) return;
    el.innerHTML = '';
    if (ctx.models.length <= 1) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    const colorMap = buildModelColorMap(snap);
    const fallbackColor = colorMap.values().next().value || '#4c8bf5';
    for (const m of ctx.models) {
      const isActive = m.modelName === ctx.modelName;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'legend-item' + (isActive ? ' is-active' : ' is-dimmed');
      btn.setAttribute('aria-pressed', String(isActive));
      const dot = document.createElement('span');
      dot.className = 'legend-dot';
      dot.style.background = colorMap.get(m.modelName) || fallbackColor;
      const text = document.createElement('span');
      text.textContent = m.modelName || 'Model';
      btn.append(dot, text);
      btn.addEventListener('click', () => {
        state.curveModelName = m.modelName;
        state.curveHoverBinIdx = null;
        state.curveHoverDot = null;
        state.curveHoverX = null;
        if (state.snapshot) renderCacheTab(state.snapshot);
      });
      el.appendChild(btn);
    }
  }

  function renderCurveDetail(snap) {
    renderCurveDetailBox(snap);
    const svg = $('curve-chart');
    if (!svg) return;
    svg.setAttribute('aria-valuemin', '0');
    svg.setAttribute('aria-valuemax', String(SURVIVAL_BANDS.length - 1));
    if (state.curveHoverBinIdx != null) {
      svg.setAttribute('aria-valuenow', String(state.curveHoverBinIdx));
      svg.setAttribute('aria-valuetext', describeDetail('curve-detail'));
    } else {
      svg.removeAttribute('aria-valuenow');
      svg.setAttribute('aria-valuetext', 'No interval selected');
    }
  }

  function renderCurveDetailBox(snap) {
    const box = $('curve-detail');
    const dotEl = $('curve-detail-dot');
    const titleEl = $('curve-detail-title');
    const subEl = $('curve-detail-secondary');
    if (!box || !titleEl || !subEl) return;

    const ctx = resolveCurveContext(snap);
    if (state.curveHoverDot) {
      const d = state.curveHoverDot;
      dotEl.classList.remove('hidden');
      if (d.kind === 'effort') {
        dotEl.style.background = 'var(--c-ttl-bust)';
        titleEl.textContent = `Effort switch · ${d.fromEffort} → ${d.toEffort}`;
        subEl.textContent = [
          `${fmtDurationShort(d.gapMs)} elapsed`,
          d.idleMs != null ? `${fmtDurationShort(d.idleMs)} idle` : '',
          d.missed ? `missed${d.missedTokens ? ` (${fmtTok(d.missedTokens)})` : ''}` : 'warm',
        ]
          .filter(Boolean)
          .join(' · ');
      } else {
        dotEl.style.background = d.warm ? 'var(--c-files)' : 'var(--c-ttl-bust)';
        titleEl.textContent = `${d.warm ? 'Cache hit' : 'Cache miss'} · ${fmtDurationShort(d.gapMs)}`;
        const retPct = Math.min(100, Math.max(0, Math.round((d.retention || 0) * 100)));
        subEl.textContent = `${retPct}% prefix retained${d.runMs ? ` · prev ran ${fmtDurationShort(d.runMs)}` : ''}`;
      }
      box.classList.add('active');
      return;
    }

    if (state.curveHoverBinIdx != null && ctx.survival.bins[state.curveHoverBinIdx]) {
      const b = ctx.survival.bins[state.curveHoverBinIdx];
      dotEl.classList.add('hidden');
      titleEl.textContent = `${b.label} interval`;
      subEl.textContent =
        b.total > 0
          ? `${b.hits} hit${b.hits === 1 ? '' : 's'}, ${b.misses} miss${b.misses === 1 ? '' : 'es'}`
          : 'No calls in this interval yet';
      box.classList.add('active');
      return;
    }

    if (!ctx.compacted && ctx.lastTurnMs > 0) {
      const elapsedMs = Math.max(0, Date.now() - ctx.lastTurnMs);
      const prob = 1 / (1 + Math.pow(elapsedMs / Math.max(1, ctx.effectiveTtlMs), ctx.effectiveK));
      const pct = Math.round(prob * 100);
      dotEl.classList.remove('hidden');
      dotEl.style.background =
        pct >= 70 ? 'var(--c-ttl-warm)' : pct >= 35 ? 'var(--c-ttl-warn)' : 'var(--cm-fg-muted)';
      titleEl.textContent = `Now · ${fmtDurationShort(elapsedMs)} elapsed`;
      subEl.textContent = `~${pct}% warm`;
      box.classList.remove('active');
      return;
    }

    dotEl.classList.add('hidden');
    titleEl.textContent = ctx.compacted ? 'Cache reset after compact' : 'Hover a bin or call for details';
    subEl.textContent = `${ctx.survival.totalCalls} recorded calls`;
    box.classList.remove('active');
  }

  function renderCurveNowMarker(snap) {
    const nowLine = $('curve-now-line');
    const nowDot = $('curve-now-dot');
    const geom = state.curvePlotGeom;
    if (!nowLine || !nowDot || !geom) return;

    const ctx = resolveCurveContext(snap);
    if (ctx.compacted || !ctx.lastTurnMs) {
      nowLine.classList.add('hidden');
      nowDot.classList.add('hidden');
      return;
    }

    const elapsedMs = Math.max(0, Date.now() - ctx.lastTurnMs);
    const x = mapGapToX(elapsedMs, geom.plotLeft, geom.plotW);
    const prob = 1 / (1 + Math.pow(elapsedMs / Math.max(1, ctx.effectiveTtlMs), ctx.effectiveK));
    const y = geom.padTop + (1 - prob) * geom.usableH;
    const pct = Math.round(prob * 100);
    const clsState = pct >= 70 ? '' : pct >= 35 ? ' is-expiring' : ' is-cold';

    nowLine.setAttribute('x1', x.toFixed(2));
    nowLine.setAttribute('x2', x.toFixed(2));
    nowLine.setAttribute('y1', String(geom.padTop));
    nowLine.setAttribute('y2', String(geom.baseY));
    nowLine.setAttribute('class', `curve-now-line${clsState}`);

    nowDot.setAttribute('cx', x.toFixed(2));
    nowDot.setAttribute('cy', y.toFixed(2));
    nowDot.setAttribute('class', `curve-now-dot${clsState}`);
  }

  function renderSurvivalChart(snap) {
    const svg = $('curve-chart');
    if (!svg) return;
    const ctx = resolveCurveContext(snap);
    const { survival, ttlProfile, manualMs } = ctx;

    const callsEl = $('curve-stat-calls');
    if (callsEl) {
      callsEl.textContent = survival.totalCalls > 0 ? survival.totalCalls.toLocaleString() : '—';
      callsEl.title = 'Model calls whose cache hit or miss this chart is fitted from';
    }

    const W = Math.max(200, Math.round(svg.clientWidth || state.curveWidth || 320));
    const H = 148;
    state.curveWidth = W;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    const plotLeft = 30;
    const plotRight = W - 6;
    const plotW = Math.max(80, plotRight - plotLeft);
    const padTop = 14;
    const baseY = H - 20;
    const usableH = baseY - padTop;
    state.curvePlotGeom = { plotLeft, plotRight, plotW, padTop, baseY, usableH };

    const ovBgEl = $('curve-overflow-bg');
    const gridEl = $('curve-grid');
    const areaEl = $('curve-area');
    const stepEl = $('curve-step-line');
    const labelsEl = $('curve-bin-labels');
    const markersEl = $('curve-markers');
    const obsEl = $('curve-obs');
    const axisEl = $('curve-axis');
    const crosshair = $('curve-crosshair');

    ovBgEl.innerHTML = '';
    gridEl.innerHTML = '';
    labelsEl.innerHTML = '';
    markersEl.innerHTML = '';
    obsEl.innerHTML = '';
    axisEl.innerHTML = '';
    state.curveDotCoords = [];

    const bandX = (idx, edge) => {
      const b = SURVIVAL_BANDS[idx];
      return plotLeft + (edge === 'start' ? b.startFrac : b.endFrac) * plotW;
    };

    // >15m overflow background & active bin highlight
    const ovLeft = bandX(7, 'start');
    const ovRight = bandX(7, 'end');
    ovBgEl.appendChild(
      svgEl('rect', {
        x: ovLeft.toFixed(1),
        y: padTop,
        width: (ovRight - ovLeft).toFixed(1),
        height: usableH,
        rx: 2,
        class: 'curve-overflow-bg',
      }),
    );
    if (state.curveHoverBinIdx != null && SURVIVAL_BANDS[state.curveHoverBinIdx]) {
      const hx1 = bandX(state.curveHoverBinIdx, 'start');
      const hx2 = bandX(state.curveHoverBinIdx, 'end');
      ovBgEl.appendChild(
        svgEl('rect', {
          x: hx1.toFixed(1),
          y: padTop,
          width: (hx2 - hx1).toFixed(1),
          height: usableH,
          class: 'curve-bin-active',
        }),
      );
    }

    // Y gridlines (100%, 50%, 0%)
    for (const [val, label] of [
      [1, '100%'],
      [0.5, '50%'],
      [0, '0%'],
    ]) {
      const y = padTop + (1 - val) * usableH;
      gridEl.appendChild(
        svgEl('line', {
          x1: plotLeft,
          y1: y.toFixed(1),
          x2: bandX(6, 'end').toFixed(1),
          y2: y.toFixed(1),
          class: 'curve-grid-line',
        }),
      );
      const txt = svgEl('text', {
        x: plotLeft - 4,
        y: (y + 3).toFixed(1),
        'text-anchor': 'end',
        class: 'curve-axis-text',
      });
      txt.textContent = label;
      gridEl.appendChild(txt);
    }

    // Empirical step function & area across bins 0..6
    const bins = survival.bins || [];
    const stepCmds = [];
    const areaCmds = [];
    let runStartX = null;
    let runLastX = null;
    let runPts = [];

    const flushAreaRun = () => {
      if (runPts.length > 0 && runStartX != null && runLastX != null) {
        const lineStr = runPts.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');
        areaCmds.push(`${lineStr} L${runLastX.toFixed(1)} ${baseY} L${runStartX.toFixed(1)} ${baseY} Z`);
      }
      runStartX = null;
      runLastX = null;
      runPts = [];
    };

    for (let i = 0; i < 7; i++) {
      const b = bins[i];
      if (!b || b.total <= 0 || b.rate == null) {
        flushAreaRun();
        continue;
      }
      const x1 = bandX(i, 'start');
      const x2 = bandX(i, 'end');
      const y = padTop + (1 - b.rate) * usableH;
      if (runPts.length === 0) {
        runStartX = x1;
        stepCmds.push(`M${x1.toFixed(1)} ${y.toFixed(1)} L${x2.toFixed(1)} ${y.toFixed(1)}`);
      } else {
        stepCmds.push(`L${x1.toFixed(1)} ${y.toFixed(1)} L${x2.toFixed(1)} ${y.toFixed(1)}`);
      }
      runPts.push({ x: x1, y }, { x: x2, y });
      runLastX = x2;

      if (x2 - x1 >= 24) {
        const cx = (x1 + x2) / 2;
        const pctLabel = b.rate === 1 || b.rate === 0 ? `${Math.round(b.rate * 100)}%` : `${(b.rate * 100).toFixed(0)}%`;
        let labelY = y <= baseY - 30 ? y + 12 : y - 14;
        labelY = Math.max(padTop + 14, Math.min(baseY - 18, labelY));

        const pctTxt = svgEl('text', {
          x: cx.toFixed(1),
          y: labelY.toFixed(1),
          'text-anchor': 'middle',
          class: 'curve-bin-pct',
        });
        pctTxt.textContent = pctLabel;
        labelsEl.appendChild(pctTxt);

        const nTxt = svgEl('text', {
          x: cx.toFixed(1),
          y: (labelY + 9).toFixed(1),
          'text-anchor': 'middle',
          class: 'curve-bin-n',
        });
        nTxt.textContent = `n=${b.total}`;
        labelsEl.appendChild(nTxt);
      }
    }
    flushAreaRun();
    stepEl.setAttribute('d', stepCmds.join(' '));
    areaEl.setAttribute('d', areaCmds.join(' '));

    // 5m reference line + longest hit stem
    const x5m = mapGapToX(300_000, plotLeft, plotW);
    markersEl.appendChild(
      svgEl('line', {
        x1: x5m.toFixed(1),
        y1: padTop,
        x2: x5m.toFixed(1),
        y2: baseY,
        class: 'curve-ref-line',
      }),
    );
    const lbl5m = svgEl('text', {
      x: x5m.toFixed(1),
      y: padTop - 4,
      'text-anchor': 'middle',
      class: 'curve-axis-text',
    });
    lbl5m.textContent = '5m';
    markersEl.appendChild(lbl5m);

    if (survival.longestHit && survival.longestHit.gapMs <= 900_000) {
      const xL = mapGapToX(survival.longestHit.gapMs, plotLeft, plotW);
      markersEl.appendChild(
        svgEl('line', {
          x1: xL.toFixed(1),
          y1: padTop - 4,
          x2: xL.toFixed(1),
          y2: padTop + 3,
          stroke: 'var(--c-files)',
          'stroke-width': '1.25',
        }),
      );
    }

    // Empirical call dots in main bins + >15m dot grid + effort switch diamonds
    const ovHits = [];
    const ovMisses = [];
    const dots = survival.dots || [];
    for (let i = 0; i < dots.length; i++) {
      const d = dots[i];
      if (d.binId === '>15m') {
        if (d.warm) ovHits.push(d);
        else ovMisses.push(d);
        continue;
      }
      const x = mapGapToX(d.gapMs, plotLeft, plotW);
      const jitter = (((i * 37 + d.gapMs) % 7) - 3) * 1.1;
      const y = d.warm
        ? Math.max(padTop - 2, Math.min(padTop + 7, padTop + 2 + jitter))
        : Math.max(baseY - 7, Math.min(baseY + 2, baseY - 2 + jitter));
      const cls = d.warm ? 'curve-obs-warm' : 'curve-obs-cold';
      obsEl.appendChild(svgEl('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: 2.3, class: cls }));
      state.curveDotCoords.push({ x, y, dot: { kind: 'call', ...d } });
    }

    // >15m overflow grid
    const ovCols = 4;
    const ovInnerW = Math.max(12, ovRight - ovLeft - 8);
    const colStep = ovCols > 1 ? ovInnerW / (ovCols - 1) : 0;
    const renderOvGrid = (list, fromTop) => {
      for (let i = 0; i < list.length; i++) {
        const col = i % ovCols;
        const row = Math.floor(i / ovCols);
        const x = ovLeft + 4 + col * colStep;
        const y = fromTop ? padTop + 4 + row * 6 : baseY - 4 - row * 6;
        if (y < padTop + 2 || y > baseY - 2) continue;
        const d = list[i];
        obsEl.appendChild(
          svgEl('circle', {
            cx: x.toFixed(1),
            cy: y.toFixed(1),
            r: 2.1,
            class: d.warm ? 'curve-obs-warm' : 'curve-obs-cold',
          }),
        );
        state.curveDotCoords.push({ x, y, dot: { kind: 'call', ...d } });
      }
    };
    renderOvGrid(ovHits, true);
    renderOvGrid(ovMisses, false);

    const ovBin = bins[7];
    if (ovBin && ovBin.misses > 0) {
      const missRows = Math.min(4, Math.ceil(ovMisses.length / ovCols));
      const lblY = Math.max(padTop + 14, baseY - 8 - missRows * 6);
      const lbl = svgEl('text', {
        x: ((ovLeft + ovRight) / 2).toFixed(1),
        y: lblY.toFixed(1),
        'text-anchor': 'middle',
        class: 'curve-bin-n',
      });
      // In slim sidebars the centred label would run off the chart's right edge:
      // drop the word and keep the count.
      const missText = `${ovBin.misses} miss`;
      lbl.textContent = axisLabelWidth(missText) / 2 <= W - (ovLeft + ovRight) / 2 ? missText : String(ovBin.misses);
      labelsEl.appendChild(lbl);
    }

    // Effort switch hollow red diamonds
    const effortSamples = survival.effortSwitches?.samples || [];
    for (const s of effortSamples) {
      if (s.gapMs >= 900_000) continue;
      const x = mapGapToX(s.gapMs, plotLeft, plotW);
      const y = baseY;
      const r = 3.2;
      obsEl.appendChild(
        svgEl('polygon', {
          points: `${x.toFixed(1)},${(y - r).toFixed(1)} ${(x + r).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + r).toFixed(1)} ${(x - r).toFixed(1)},${y.toFixed(1)}`,
          class: 'curve-obs-effort',
        }),
      );
      state.curveDotCoords.push({ x, y, dot: { kind: 'effort', ...s } });
    }

    // X-axis ticks
    const tickSpecs = [
      [bandX(0, 'start'), '0'],
      [bandX(1, 'start'), '1'],
      [bandX(2, 'start'), '2'],
      [bandX(3, 'start'), '3'],
      [bandX(4, 'start'), '4'],
      [bandX(5, 'start'), '5'],
      [bandX(6, 'start'), '10'],
      [bandX(6, 'end'), '15'],
      [(ovLeft + ovRight) / 2, '>15m'],
    ];
    const ovCenter = (ovLeft + ovRight) / 2;
    const fifteenRoom = ovCenter - bandX(6, 'end');
    const dropFifteen = fifteenRoom < (axisLabelWidth('>15m') + axisLabelWidth('15')) / 2 + 2;
    for (const [tx, label] of tickSpecs) {
      if (label !== '>15m') {
        axisEl.appendChild(
          svgEl('line', {
            x1: tx.toFixed(1),
            y1: baseY,
            x2: tx.toFixed(1),
            y2: baseY + 3,
            class: 'curve-grid-line',
          }),
        );
      }
      if (label === '15' && dropFifteen) continue;
      const txt = svgEl('text', {
        x: tx.toFixed(1),
        y: baseY + 13,
        'text-anchor': 'middle',
        class: 'curve-axis-text',
      });
      txt.textContent = label;
      axisEl.appendChild(txt);
    }

    if (state.curveHoverX != null) {
      crosshair.setAttribute('x1', state.curveHoverX.toFixed(1));
      crosshair.setAttribute('x2', state.curveHoverX.toFixed(1));
      crosshair.setAttribute('y1', String(padTop));
      crosshair.setAttribute('y2', String(baseY));
      crosshair.classList.remove('hidden');
    } else {
      crosshair.classList.add('hidden');
    }

    renderCurveNowMarker(snap);

    // Callouts (effort switches)
    const calloutsEl = $('curve-callouts');
    if (calloutsEl) {
      calloutsEl.innerHTML = '';
      const es = survival.effortSwitches || { count: 0, samples: [] };
      if (es.count > 0 && es.samples.length > 0) {
        const s = es.samples[0];
        const item = document.createElement('div');
        item.className = 'curve-callout-item';
        const strong = document.createElement('span');
        strong.className = 'curve-callout-strong';
        strong.textContent = `${es.count} effort switch${es.count === 1 ? '' : 'es'}`;
        item.append(
          strong,
          document.createTextNode(
            ` (${s.fromEffort} → ${s.toEffort}${s.missed ? ', missed' : ''}) · excluded from curve`,
          ),
        );
        calloutsEl.appendChild(item);
      }
      calloutsEl.classList.toggle('hidden', calloutsEl.children.length === 0);
    }

    // Compact fit stats rows
    const ttlEl = $('curve-stat-ttl');
    if (ttlEl) {
      if (manualMs > 0) {
        ttlEl.textContent = `Manual ${fmtDurationShort(manualMs)}`;
      } else if (ttlProfile.source === 'prior') {
        ttlEl.textContent = 'Default 5m';
      } else {
        const modeTag = ttlProfile.regime === 'variable' ? '' : ttlProfile.source === 'lower-bound' ? ' (lower bound)' : ' (fixed)';
        ttlEl.textContent = `~${fmtDurationShort(ttlProfile.ttlMs)}${modeTag}`;
      }
      ttlEl.parentElement.title = manualMs > 0 ? `Manual ${fmtDurationShort(manualMs)} TTL` : autoTtlEstimateText(ttlProfile);
    }
    const rangeEl = $('curve-stat-range');
    if (rangeEl) {
      const parts = [];
      if (ttlProfile.longestWarmMs > 0) parts.push(`warm ≤ ${fmtDurationShort(ttlProfile.longestWarmMs)}`);
      if (ttlProfile.coldCount > 0 && ttlProfile.shortestColdMs > 0) {
        parts.push(`cold ≥ ${fmtDurationShort(ttlProfile.shortestColdMs)}`);
      }
      rangeEl.textContent = parts.length > 0 ? parts.join(' · ') : '—';
      const exParts = [];
      if (survival.excludedCompactions > 0) {
        exParts.push(`${survival.excludedCompactions} compaction${survival.excludedCompactions === 1 ? '' : 's'}`);
      }
      if ((survival.effortSwitches?.count || 0) > 0) {
        exParts.push(`${survival.effortSwitches.count} effort switch${survival.effortSwitches.count === 1 ? '' : 'es'}`);
      }
      rangeEl.title = exParts.length > 0 ? `Excluded: ${exParts.join(' · ')}` : '';
    }
  }

  function renderCacheTab(snap) {
    if (!snap || !snap.hasData) return;
    const ctx = resolveCurveContext(snap);
    renderCurveModelTabs(snap, ctx);
    renderSurvivalChart(snap);
    renderCurveDetail(snap);
  }

  function render(rawSnap) {
    state.rawSnapshot = rawSnap;
    const snap = applyManualTtl(rawSnap);
    state.snapshot = snap;
    const modelEl = $('model-name');
    if (!snap || !snap.hasData) {
      modelEl.textContent = '';
      modelEl.title = '';
      // Settings (the update check's opt-out, Beta) needs no transcript, so it
      // stays reachable; the data tabs wait for the first turn.
      const settingsOnly = state.tab === 'settings';
      $('empty-state').classList.toggle('hidden', settingsOnly);
      $('content').classList.toggle('hidden', !settingsOnly);
      for (const name of DATA_TABS) $(`tabbtn-${name}`).classList.add('hidden');
      return;
    }

    $('empty-state').classList.add('hidden');
    $('content').classList.remove('hidden');
    for (const name of DATA_TABS) $(`tabbtn-${name}`).classList.remove('hidden');

    const limit = resolveLimit(snap);
    const ctx = snap.currentContext || 0;
    const bd = snap.breakdown || {};
    const free = Math.max(0, limit - ctx);

    modelEl.textContent = snap.modelName || snap.rawModel || '';
    if (snap.plannerModelName && snap.executorModelName && snap.plannerModelName !== snap.executorModelName) {
      modelEl.title = `Plan: ${snap.plannerModelName} · Execute: ${snap.executorModelName}`;
    } else {
      modelEl.title = snap.rawModel || snap.modelName || '';
    }
    const usedPct = limit > 0 ? Math.round((ctx / limit) * 100) : 0;
    $('used-pct').textContent = `${usedPct}% used`;
    $('used-tokens').textContent = fmtTok(ctx);
    const headlineTitle = snap.compactedPending ? 'Estimated after compaction (exact on next turn)' : HEADLINE_NOTE;
    $('used-tokens').title = headlineTitle;
    $('used-pct').title = headlineTitle;
    const limitBtn = $('limit-btn');
    limitBtn.textContent = fmtLimit(limit);
    limitBtn.title =
      state.limitSetting === 'auto'
        ? `${autoLimitText(snap, limit)} · Click to change`
        : `Custom limit (${fmtLimit(limit)}) · Click to change`;
    updateLimitMenuUI(snap);

    renderBreakdown(bd, limit, free);
    renderCompactControl(ctx, limit);
    renderBurnHint(snap, limit);
    renderWasteHint(snap);
    renderCacheSection(snap);
    renderCost(snap);
    renderOutputSection(snap);
    renderSubagents(snap);
    renderHogs(snap);

    const turnStr = String(snap.turnCount || 0);
    $('tab-turn-badge').textContent = turnStr;

    if (state.hoverTurnIdx != null && state.hoverTurnIdx >= (snap.turns?.length || 0)) {
      state.hoverTurnIdx = null;
    }
    renderTurnDetail(snap);
    if (state.tab === 'history') {
      renderChart(snap);
    } else if (state.tab === 'cache') {
      renderCacheTab(snap);
    }
  }

  async function poll() {
    const convId = currentConv();
    if (convId !== state.convId) {
      state.convId = convId;
      state.resolvedConvId = '';
      state.etag = '';
      state.hoverTurnIdx = null;
      state.chartModelFilter = undefined;
      state.curveModelName = null;
      state.curveHoverBinIdx = null;
      state.curveHoverDot = null;
      state.curveHoverX = null;
      // The picker label must not keep naming the session tracked before.
      renderSessionPicker();
    }
    if (!convId) {
      render(null);
      return;
    }
    const seq = ++state.contextSeq;
    try {
      const data = await fetchContext(convId, state.etag);
      // A newer poll or push has started since: this reply is stale.
      if (seq !== state.contextSeq) return;
      applySnapshot(data);
    } catch {
      // Keep last good render during transient errors and timeouts.
    }
  }

  /** Render a fetched or pushed snapshot (an `unchanged` reply only updates the etag). */
  function applySnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (!data.conversationId && !data.unchanged && state.resolvedConvId) {
      // No session any more (in VS Code: the last transcript went away, and
      // the host dropped its pin with it). The picker follows right away.
      state.resolvedConvId = '';
      state.hoverTurnIdx = null;
      state.chartModelFilter = undefined;
      state.curveModelName = null;
      state.curveHoverBinIdx = null;
      state.curveHoverDot = null;
      state.curveHoverX = null;
      renderSessionPicker();
      if (state.sessionsLoaded && state.hostPinsSession) requestSessions();
    }
    if (data.conversationId && data.conversationId !== state.resolvedConvId) {
      if (state.resolvedConvId) {
        state.hoverTurnIdx = null;
        state.chartModelFilter = undefined;
        state.curveModelName = null;
        state.curveHoverBinIdx = null;
        state.curveHoverDot = null;
        state.curveHoverX = null;
      }
      state.resolvedConvId = data.conversationId;
      // The label follows it. Once the list has loaded, refresh it
      // for a session not listed yet (just started) or when the host keeps
      // the pin (its own Select Session command may have moved it).
      renderSessionPicker();
      if (state.sessionsLoaded && (state.hostPinsSession || !state.sessions.some((s) => s.id === data.conversationId))) {
        requestSessions();
      }
    }
    if (data.etag) state.etag = data.etag;
    if (data.unchanged) return;
    render(data);
  }

  window.sidecar?.onRefresh?.(() => {
    state.etag = '';
    poll();
    requestSessions();
  });

  // Hosts that poll on their own (the VS Code extension, at its
  // pollIntervalMs setting) push each changed snapshot instead; the page then
  // runs no timer of its own and only fetches on load, refresh and re-show.
  const hostPushes = typeof window.sidecar?.onSnapshot === 'function';
  if (hostPushes) {
    window.sidecar.onSnapshot((data) => {
      state.contextSeq += 1;
      try {
        applySnapshot(data);
      } catch {
        // Keep last good render if a pushed snapshot fails to render.
      }
    });
  }

  function schedulePoll() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (hostPushes) return;
    const delay = document.hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS;
    state.pollTimer = setTimeout(async () => {
      await poll();
      schedulePoll();
    }, delay);
  }

  // Tab switching
  $('tabbtn-overview').addEventListener('click', () => switchTab('overview'));
  $('tabbtn-history').addEventListener('click', () => switchTab('history'));
  $('tabbtn-cache').addEventListener('click', () => switchTab('cache'));
  $('tabbtn-settings').addEventListener('click', () => switchTab('settings'));
  $('empty-settings')?.addEventListener('click', () => {
    switchTab('settings');
    render(state.rawSnapshot);
  });
  switchTab(state.tab);

  // Collapsible sections
  // ---- Shareable chart cards ------------------------------------------------
  // Standalone SVGs built only from chart numbers and model names: never the
  // session title, conversation id, paths or file/tool labels. Every colour is
  // a literal so the card renders the same outside this page.

  const CARD_WIDTH = 640;
  const CARD_PAD = 24;
  const CARD_FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
  const CARD_ATTRIBUTION = 'Antigravity Context Intelligence';
  const CARD_PALETTES = {
    dark: {
      bg: '#18181b',
      border: 'rgba(255, 255, 255, 0.1)',
      fg: '#f4f4f5',
      fg2: '#d4d4d8',
      muted: '#8a8a93',
      grid: 'rgba(255, 255, 255, 0.1)',
      overflowBg: 'rgba(244, 244, 245, 0.04)',
      ref: 'rgba(138, 138, 147, 0.45)',
      accent: '#4c8bf5',
      warn: '#f59e0b',
      bust: '#ef4444',
      mutated: '#f472b6',
      models: MODEL_PALETTE_DARK,
    },
    light: {
      bg: '#ffffff',
      border: 'rgba(0, 0, 0, 0.08)',
      fg: '#1d1f21',
      fg2: '#3d4348',
      muted: '#5d676f',
      grid: 'rgba(0, 0, 0, 0.08)',
      overflowBg: 'rgba(29, 31, 33, 0.04)',
      ref: 'rgba(93, 103, 111, 0.45)',
      accent: '#3b82f6',
      warn: '#d97706',
      bust: '#dc2626',
      mutated: '#be185d',
      models: MODEL_PALETTE_LIGHT,
    },
  };

  function currentTheme() {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  function escXml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
  }

  /** One SVG element as a string; attributes with null/undefined values are dropped. */
  function svgStr(tag, attrs = {}, inner = '') {
    const a = Object.entries(attrs)
      .filter(([, v]) => v != null)
      .map(([k, v]) => ` ${k}="${escXml(typeof v === 'number' ? Number(v.toFixed(2)) : v)}"`)
      .join('');
    return inner === '' ? `<${tag}${a}/>` : `<${tag}${a}>${inner}</${tag}>`;
  }

  function cardText(x, y, text, attrs = {}) {
    return svgStr('text', { x, y, ...attrs }, escXml(text) || ' ');
  }

  function cardFrame({ height, pal, title, subtitle, footer = '', defs = '', body }) {
    const W = CARD_WIDTH;
    const footY = height - 16;
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}"`,
      ` font-family="${escXml(CARD_FONT)}" style="font-variant-numeric: tabular-nums">`,
      defs ? `<defs>${defs}</defs>` : '',
      svgStr('rect', { x: 0.5, y: 0.5, width: W - 1, height: height - 1, rx: 12, fill: pal.bg, stroke: pal.border }),
      cardText(CARD_PAD, 36, title, { 'font-size': 16, 'font-weight': 600, fill: pal.fg }),
      cardText(CARD_PAD, 56, subtitle, { 'font-size': 12, fill: pal.muted }),
      body,
      svgStr('line', { x1: CARD_PAD, y1: height - 36, x2: W - CARD_PAD, y2: height - 36, stroke: pal.grid }),
      footer ? cardText(CARD_PAD, footY, footer, { 'font-size': 11, fill: pal.fg2 }) : '',
      cardText(W - CARD_PAD, footY, CARD_ATTRIBUTION, { 'font-size': 10.5, fill: pal.muted, 'text-anchor': 'end', opacity: 0.8 }),
      '</svg>',
    ].join('');
  }

  function cardGradient(id, color, top, bottom) {
    return svgStr(
      'linearGradient',
      { id, x1: 0, y1: 0, x2: 0, y2: 1 },
      svgStr('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': top }) +
        svgStr('stop', { offset: '100%', 'stop-color': color, 'stop-opacity': bottom }),
    );
  }

  /** Width/height of a card built by the builders below. */
  function cardSize(svg) {
    const m = /<svg[^>]*\swidth="(\d+)"[^>]*\sheight="(\d+)"/.exec(String(svg));
    return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: CARD_WIDTH, height: 320 };
  }

  /** Standalone "Turn history" card: context per turn, busts, compactions and model legend. */
  function buildHistoryCardSvg(snap, { theme = currentTheme(), modelFilter = state.chartModelFilter } = {}) {
    const pal = CARD_PALETTES[theme] || CARD_PALETTES.dark;
    const turns = Array.isArray(snap?.turns) ? snap.turns : [];
    const W = CARD_WIDTH;
    const colorMap = new Map();
    const assign = (name) => {
      if (name && !colorMap.has(name)) colorMap.set(name, pal.models[colorMap.size % pal.models.length]);
    };
    assign(snap?.plannerModelName);
    assign(snap?.executorModelName);
    for (const t of turns) assign(t.modelName);
    const fallback = pal.models[0];
    const colorOf = (t) => (t?.isCheckpoint ? pal.warn : (t?.modelName && colorMap.get(t.modelName)) || fallback);
    const activeFilter = typeof modelFilter === 'string' && colorMap.has(modelFilter) ? modelFilter : null;
    const activeItems = turns
      .map((t, idx) => ({ t, idx }))
      .filter((it) => !activeFilter || it.t.isCheckpoint || it.t.modelName === activeFilter);
    const activeTurns = activeItems.map((it) => it.t);
    const multi = !activeFilter && colorMap.size > 1;

    const model = activeFilter || snap?.modelName || snap?.rawModel || 'Model';
    const realTurns = activeTurns.filter((t) => !t.isCheckpoint).length;
    const peak = activeFilter
      ? Math.max(...activeTurns.map((t) => t.contextTokens || 0), 0)
      : Math.max(snap?.cache?.peakContext || 0, ...turns.map((t) => t.contextTokens || 0), 0);
    const subtitle = `${realTurns.toLocaleString()} turn${realTurns === 1 ? '' : 's'} · Peak ${fmtTok(peak)}`;

    const parts = [];
    let top = 76;
    if (multi) {
      let lx = CARD_PAD;
      for (const [name, color] of colorMap) {
        parts.push(svgStr('circle', { cx: lx + 4, cy: top - 4, r: 4, fill: color }));
        parts.push(cardText(lx + 13, top, name, { 'font-size': 11.5, fill: pal.fg2 }));
        lx += 13 + String(name).length * 6.2 + 16;
      }
      top += 14;
    }
    const plotLeft = CARD_PAD + 36;
    const plotRight = W - CARD_PAD - 4;
    const plotW = plotRight - plotLeft;
    const padTop = top + 8;
    const baseY = top + 176;
    const usableH = baseY - padTop;
    const height = baseY + 22 + 50;

    let maxVal = 1;
    for (const t of activeTurns) if (t.contextTokens > maxVal) maxVal = t.contextTokens;
    const yTop = niceAxisMax(maxVal * 1.06);
    const yOf = (v) => padTop + (1 - Math.min(1, Math.max(0, v / yTop))) * usableH;

    for (const [val, y] of [
      [yTop, padTop],
      [yTop / 2, padTop + usableH / 2],
      [0, baseY],
    ]) {
      parts.push(svgStr('line', { x1: plotLeft, y1: y, x2: plotRight, y2: y, stroke: pal.grid }));
      parts.push(cardText(plotLeft - 6, y + 3.5, fmtAxisTok(val), { 'font-size': 10.5, fill: pal.muted, 'text-anchor': 'end' }));
    }

    let defs = '';
    if (activeItems.length) {
      const pts = activeItems.map(({ t, idx }) => ({
        t,
        x: turns.length === 1 ? plotRight : plotLeft + (idx / (turns.length - 1)) * plotW,
        y: yOf(t.contextTokens || 0),
        color: colorOf(t),
      }));
      const series = new Map();
      for (const p of pts) {
        if (p.t.isCheckpoint) continue;
        const k = p.t.modelName || '__default__';
        if (!series.has(k)) series.set(k, []);
        series.get(k).push(p);
      }
      const f = (n) => Number(n.toFixed(2));
      if (series.size <= 1 && (pts.length > 1 || turns.length === 1)) {
        const color = series.values().next().value?.[0]?.color || fallback;
        defs = cardGradient('card-hist-grad', color, 0.24, 0.03);
        const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${f(p.x)} ${f(p.y)}`).join(' ');
        const d =
          pts.length === 1
            ? `M${plotLeft} ${f(pts[0].y)} L${f(pts[0].x)} ${f(pts[0].y)} L${f(pts[0].x)} ${baseY} L${plotLeft} ${baseY} Z`
            : `${line} L${f(pts[pts.length - 1].x)} ${baseY} L${f(pts[0].x)} ${baseY} Z`;
        parts.push(svgStr('path', { d, fill: 'url(#card-hist-grad)' }));
      }
      for (const sp of series.values()) {
        if (sp.length === 1 && turns.length > 1) continue;
        const d =
          sp.length === 1 && turns.length === 1
            ? `M${plotLeft} ${f(sp[0].y)} L${f(sp[0].x)} ${f(sp[0].y)}`
            : sp.map((p, i) => `${i === 0 ? 'M' : 'L'}${f(p.x)} ${f(p.y)}`).join(' ');
        parts.push(
          svgStr('path', { d, fill: 'none', stroke: sp[0].color, 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
        );
      }
      const last = pts[pts.length - 1];
      if (last.t.isCheckpoint && pts.length > 1) {
        const prev = pts[pts.length - 2];
        parts.push(
          svgStr('line', { x1: prev.x, y1: prev.y, x2: last.x, y2: last.y, stroke: pal.warn, 'stroke-width': 2, 'stroke-dasharray': '3 3', opacity: 0.8 }),
        );
      }
      const dotR = pts.length <= 24 ? 2.8 : pts.length <= 60 ? 2.1 : 1.6;
      for (const p of pts) {
        const ev = p.t.cacheEvent;
        if (isCacheDrop(p.t)) {
          // Uncertain causes get a dashed, muted ring.
          const uncertain = ev === 'cache_evicted' || ev === 'cache_miss' || ev === 'likely_ttl_expired';
          parts.push(
            svgStr('circle', {
              cx: p.x,
              cy: p.y,
              r: Math.max(dotR + 0.8, 3),
              fill: pal.bg,
              stroke: ev === 'prefix_mutated' ? pal.mutated : ev === 'ttl_expired' || ev === 'likely_ttl_expired' ? pal.bust : pal.muted,
              'stroke-width': 1.75,
              ...(uncertain ? { 'stroke-dasharray': '2 1.5' } : {}),
            }),
          );
        } else if (p.t.compacted) {
          parts.push(svgStr('line', { x1: p.x, y1: padTop, x2: p.x, y2: baseY, stroke: pal.warn, 'stroke-dasharray': '2 3', opacity: 0.55 }));
          parts.push(svgStr('circle', { cx: p.x, cy: p.y, r: Math.max(dotR + 0.6, 3), fill: pal.warn, stroke: pal.bg, 'stroke-width': 1.5 }));
        } else {
          parts.push(svgStr('circle', { cx: p.x, cy: p.y, r: dotR, fill: p.color }));
        }
      }
      const labels = turns.map((t, i) => `T${t.turn || i + 1}`);
      const ticks = pickTurnTicks(labels, plotLeft, plotRight);
      for (const idx of ticks) {
        const tx = turns.length === 1 ? plotRight : plotLeft + (idx / (turns.length - 1)) * plotW;
        const anchor = idx === turns.length - 1 ? 'end' : 'middle';
        parts.push(svgStr('line', { x1: tx, y1: baseY, x2: tx, y2: baseY + 3, stroke: pal.grid }));
        parts.push(cardText(tx, baseY + 15, labels[idx], { 'font-size': 10.5, fill: pal.muted, 'text-anchor': anchor }));
      }
    }

    const busts = activeTurns.filter(isCacheDrop).length;
    const compactions = activeTurns.filter((t) => t.compacted).length;
    const nowCtx = activeFilter ? activeTurns[activeTurns.length - 1]?.contextTokens || 0 : snap?.currentContext || 0;
    const footer = [
      `Now ${fmtTok(nowCtx)}`,
      busts ? `${busts} cache drop${busts === 1 ? '' : 's'}` : '',
      compactions ? `${compactions} compaction${compactions === 1 ? '' : 's'}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    return cardFrame({ height, pal, title: `${model} · Turn history`, subtitle, footer, defs, body: parts.join('') });
  }

  /** Standalone "Cache survival" card for the model selected on the Cache tab. */
  function buildCacheCardSvg(snap, { theme = currentTheme() } = {}) {
    const pal = CARD_PALETTES[theme] || CARD_PALETTES.dark;
    const ctx = resolveCurveContext(snap);
    const { survival, ttlProfile, manualMs, effectiveTtlMs } = ctx;
    const W = CARD_WIDTH;
    const calls = survival.totalCalls || 0;
    const ttlText =
      manualMs > 0
        ? `Manual TTL ${fmtDurationShort(manualMs)}`
        : ttlProfile.source === 'prior'
          ? `Default TTL ${fmtDurationShort(effectiveTtlMs)}`
          : `Learned TTL ~${fmtDurationShort(ttlProfile.ttlMs)}`;
    const subtitle = `${calls.toLocaleString()} call${calls === 1 ? '' : 's'} · ${ttlText}`;

    const top = 76;
    const plotLeft = CARD_PAD + 34;
    const plotRight = W - CARD_PAD - 6;
    const plotW = plotRight - plotLeft;
    const padTop = top + 14;
    const baseY = top + 196;
    const usableH = baseY - padTop;
    const height = baseY + 22 + 50;
    const bandX = (idx, edge) => plotLeft + (edge === 'start' ? SURVIVAL_BANDS[idx].startFrac : SURVIVAL_BANDS[idx].endFrac) * plotW;
    const ovLeft = bandX(7, 'start');
    const ovRight = bandX(7, 'end');
    const parts = [];

    parts.push(svgStr('rect', { x: ovLeft, y: padTop, width: ovRight - ovLeft, height: usableH, rx: 3, fill: pal.overflowBg }));
    for (const [val, label] of [
      [1, '100%'],
      [0.5, '50%'],
      [0, '0%'],
    ]) {
      const y = padTop + (1 - val) * usableH;
      parts.push(svgStr('line', { x1: plotLeft, y1: y, x2: bandX(6, 'end'), y2: y, stroke: pal.grid }));
      parts.push(cardText(plotLeft - 6, y + 3.5, label, { 'font-size': 10.5, fill: pal.muted, 'text-anchor': 'end' }));
    }

    const bins = survival.bins || [];
    const step = [];
    const areas = [];
    let run = [];
    const flush = () => {
      if (run.length) {
        const line = run.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
        areas.push(`${line} L${run[run.length - 1].x.toFixed(1)} ${baseY} L${run[0].x.toFixed(1)} ${baseY} Z`);
      }
      run = [];
    };
    const labels = [];
    for (let i = 0; i < 7; i++) {
      const b = bins[i];
      if (!b || b.total <= 0 || b.rate == null) {
        flush();
        continue;
      }
      const x1 = bandX(i, 'start');
      const x2 = bandX(i, 'end');
      const y = padTop + (1 - b.rate) * usableH;
      step.push(`${run.length ? 'L' : 'M'}${x1.toFixed(1)} ${y.toFixed(1)} L${x2.toFixed(1)} ${y.toFixed(1)}`);
      run.push({ x: x1, y }, { x: x2, y });
      const cx = (x1 + x2) / 2;
      let ly = y <= baseY - 34 ? y + 14 : y - 16;
      ly = Math.max(padTop + 16, Math.min(baseY - 20, ly));
      labels.push(cardText(cx, ly, `${Math.round(b.rate * 100)}%`, { 'font-size': 11, 'font-weight': 600, fill: pal.fg, 'text-anchor': 'middle' }));
      labels.push(cardText(cx, ly + 11, `n=${b.total}`, { 'font-size': 9.5, fill: pal.muted, 'text-anchor': 'middle' }));
    }
    flush();
    const defs = cardGradient('card-curve-grad', pal.accent, 0.22, 0.02);
    if (areas.length) parts.push(svgStr('path', { d: areas.join(' '), fill: 'url(#card-curve-grad)' }));
    if (step.length) {
      parts.push(
        svgStr('path', { d: step.join(' '), fill: 'none', stroke: pal.accent, 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
      );
    }
    parts.push(...labels);

    const x5m = mapGapToX(300_000, plotLeft, plotW);
    parts.push(svgStr('line', { x1: x5m, y1: padTop, x2: x5m, y2: baseY, stroke: pal.ref, 'stroke-dasharray': '3 3' }));
    parts.push(cardText(x5m, padTop - 5, '5m', { 'font-size': 10.5, fill: pal.muted, 'text-anchor': 'middle' }));
    if (survival.longestHit && survival.longestHit.gapMs <= 900_000) {
      const xL = mapGapToX(survival.longestHit.gapMs, plotLeft, plotW);
      parts.push(svgStr('line', { x1: xL, y1: padTop - 5, x2: xL, y2: padTop + 4, stroke: pal.accent, 'stroke-width': 1.5 }));
    }

    const ovHits = [];
    const ovMisses = [];
    const dots = survival.dots || [];
    for (let i = 0; i < dots.length; i++) {
      const d = dots[i];
      if (d.binId === '>15m') {
        (d.warm ? ovHits : ovMisses).push(d);
        continue;
      }
      const x = mapGapToX(d.gapMs, plotLeft, plotW);
      const jitter = (((i * 37 + d.gapMs) % 7) - 3) * 1.2;
      const y = d.warm
        ? Math.max(padTop - 2, Math.min(padTop + 8, padTop + 2 + jitter))
        : Math.max(baseY - 8, Math.min(baseY + 2, baseY - 2 + jitter));
      parts.push(svgStr('circle', { cx: x, cy: y, r: 2.6, fill: d.warm ? pal.accent : pal.bust }));
    }
    const ovCols = 5;
    const colStep = Math.max(12, ovRight - ovLeft - 10) / (ovCols - 1);
    const ovGrid = (list, fromTop) => {
      for (let i = 0; i < list.length; i++) {
        const x = ovLeft + 5 + (i % ovCols) * colStep;
        const row = Math.floor(i / ovCols);
        const y = fromTop ? padTop + 5 + row * 7 : baseY - 5 - row * 7;
        if (y < padTop + 2 || y > baseY - 2) continue;
        parts.push(svgStr('circle', { cx: x, cy: y, r: 2.4, fill: list[i].warm ? pal.accent : pal.bust }));
      }
    };
    ovGrid(ovHits, true);
    ovGrid(ovMisses, false);
    const ovBin = bins[7];
    if (ovBin && ovBin.misses > 0) {
      const rows = Math.min(4, Math.ceil(ovMisses.length / ovCols));
      parts.push(
        cardText((ovLeft + ovRight) / 2, Math.max(padTop + 16, baseY - 10 - rows * 7), `${ovBin.misses} miss`, {
          'font-size': 9.5,
          fill: pal.muted,
          'text-anchor': 'middle',
        }),
      );
    }
    if (ovBin && ovBin.hits > 0) {
      const rows = Math.min(4, Math.ceil(ovHits.length / ovCols));
      parts.push(
        cardText((ovLeft + ovRight) / 2, Math.min(baseY - 20, padTop + 16 + rows * 7), `${ovBin.hits} hit`, {
          'font-size': 9.5,
          fill: pal.muted,
          'text-anchor': 'middle',
        }),
      );
    }

    for (const s of survival.effortSwitches?.samples || []) {
      if (s.gapMs >= 900_000) continue;
      const x = mapGapToX(s.gapMs, plotLeft, plotW);
      const r = 3.6;
      const pts = [
        [x, baseY - r],
        [x + r, baseY],
        [x, baseY + r],
        [x - r, baseY],
      ]
        .map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`)
        .join(' ');
      parts.push(svgStr('polygon', { points: pts, fill: pal.bg, stroke: pal.bust, 'stroke-width': 1.5 }));
    }

    const ticks = [
      [bandX(0, 'start'), '0'],
      [bandX(1, 'start'), '1'],
      [bandX(2, 'start'), '2'],
      [bandX(3, 'start'), '3'],
      [bandX(4, 'start'), '4'],
      [bandX(5, 'start'), '5'],
      [bandX(6, 'start'), '10'],
      [bandX(6, 'end'), '15'],
      [(ovLeft + ovRight) / 2, '>15m'],
    ];
    for (const [tx, label] of ticks) {
      if (label !== '>15m') parts.push(svgStr('line', { x1: tx, y1: baseY, x2: tx, y2: baseY + 3, stroke: pal.grid }));
      parts.push(cardText(tx, baseY + 15, label, { 'font-size': 10.5, fill: pal.muted, 'text-anchor': 'middle' }));
    }

    const observed = [];
    if (ttlProfile.longestWarmMs > 0) observed.push(`warm ≤ ${fmtDurationShort(ttlProfile.longestWarmMs)}`);
    if (ttlProfile.coldCount > 0 && ttlProfile.shortestColdMs > 0) observed.push(`cold ≥ ${fmtDurationShort(ttlProfile.shortestColdMs)}`);
    return cardFrame({
      height,
      pal,
      title: `${ctx.modelName || 'Model'} · Cache survival`,
      subtitle,
      footer: observed.length ? `Observed ${observed.join(' · ')}` : 'Minutes idle since previous call',
      defs,
      body: parts.join(''),
    });
  }

  /** Rasterize a card onto an offscreen canvas at `scale`x and resolve a PNG Blob. */
  function rasterizeSvg(svg, scale = 2) {
    return new Promise((resolve, reject) => {
      const ImageCtor = window.Image;
      if (typeof ImageCtor !== 'function') {
        reject(new Error('Image unavailable'));
        return;
      }
      const { width, height } = cardSize(svg);
      const img = new ImageCtor();
      img.addEventListener('load', () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = width * scale;
          canvas.height = height * scale;
          const g = canvas.getContext && canvas.getContext('2d');
          if (!g) throw new Error('Canvas unavailable');
          g.scale(scale, scale);
          g.drawImage(img, 0, 0, width, height);
          canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG encode failed'))), 'image/png');
        } catch (err) {
          reject(err);
        }
      });
      img.addEventListener('error', () => reject(new Error('SVG load failed')));
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    });
  }

  async function blobToBase64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return window.btoa(bin);
  }

  /** Save a blob: the host's save dialog when bridged (VS Code), else an <a download>. */
  async function saveBlob(blob, filename) {
    const bridge = window.sidecar?.saveExport;
    if (typeof bridge === 'function') {
      const res = await bridge.call(window.sidecar, {
        filename,
        mime: blob.type || (filename.endsWith('.svg') ? 'image/svg+xml' : 'image/png'),
        data: await blobToBase64(blob),
      });
      if (res?.canceled) return 'canceled';
      if (!res?.ok) throw new Error(res?.error || 'Save failed');
      return 'saved';
    }
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => window.URL.revokeObjectURL(url), 10_000);
    return 'saved';
  }

  function exportFilename(kind, ext) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    return `context-${kind === 'cache' ? 'cache-survival' : 'turn-history'}-${stamp}.${ext}`;
  }

  /**
   * Copy the card to the clipboard as a 2x PNG; when the clipboard refuses
   * images (e.g. VS Code webviews), save the PNG instead, or the SVG when the
   * canvas route is blocked. Resolves 'copied' | 'saved' | 'canceled'.
   */
  async function exportCard(kind, snap = state.snapshot) {
    if (!snap || !snap.hasData) throw new Error('No data');
    const svg = kind === 'cache' ? buildCacheCardSvg(snap) : buildHistoryCardSvg(snap);
    const png = rasterizeSvg(svg, 2);
    png.catch(() => {});
    const clip = window.navigator?.clipboard;
    if (clip && typeof clip.write === 'function' && typeof window.ClipboardItem === 'function') {
      try {
        // Pass the pending blob so the write keeps the click's user activation.
        await clip.write([new window.ClipboardItem({ 'image/png': png })]);
        return 'copied';
      } catch {
        // Fall through to a file.
      }
    }
    let blob;
    let ext = 'png';
    try {
      blob = await png;
    } catch {
      blob = new window.Blob([svg], { type: 'image/svg+xml' });
      ext = 'svg';
    }
    return saveBlob(blob, exportFilename(kind, ext));
  }

  const EXPORT_FEEDBACK = { copied: 'Copied', saved: 'Saved', failed: 'Export failed' };
  const EXPORT_FEEDBACK_MS = 1_500;

  function showExportFeedback(btn, outcome) {
    const msg = btn.parentNode?.querySelector('.sec-export-msg');
    const text = EXPORT_FEEDBACK[outcome] || '';
    btn.classList.toggle('is-done', outcome === 'copied' || outcome === 'saved');
    btn.classList.toggle('is-failed', outcome === 'failed');
    if (msg) {
      msg.textContent = text;
      msg.classList.toggle('is-failed', outcome === 'failed');
    }
    const token = (btn._exportToken = (btn._exportToken || 0) + 1);
    window.setTimeout(() => {
      if (btn._exportToken !== token) return;
      btn.classList.remove('is-done', 'is-failed');
      if (msg) {
        msg.textContent = '';
        msg.classList.remove('is-failed');
      }
    }, EXPORT_FEEDBACK_MS);
  }

  for (const btn of document.querySelectorAll('.sec-export')) {
    btn.addEventListener('click', async (e) => {
      e?.stopPropagation?.();
      if (btn.getAttribute('aria-busy') === 'true') return;
      btn.setAttribute('aria-busy', 'true');
      let outcome;
      try {
        outcome = await exportCard(btn.dataset.export);
      } catch {
        outcome = 'failed';
      }
      btn.removeAttribute('aria-busy');
      showExportFeedback(btn, outcome);
    });
  }

  $('waste-hint')?.addEventListener('click', () => {
    state.wasteOpen = !state.wasteOpen;
    renderWasteHint(state.snapshot);
  });

  for (const btn of document.querySelectorAll('.sec-toggle')) {
    btn.addEventListener('click', () => {
      const section = btn.closest('.collapsible');
      const expanded = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!expanded));
      section.classList.toggle('collapsed', expanded);
    });
  }

  // Popover menus (limit, autocompact, and cache TTL)
  const limitBtn = $('limit-btn');
  const limitMenu = $('limit-menu');
  const compactBtn = $('compact-btn');
  const compactMenu = $('compact-menu');
  const ttlBtn = $('ttl-btn');
  const ttlMenu = $('ttl-menu');
  const ttlMultiBtn = $('ttl-multi-btn');
  const ttlMultiMenu = $('ttl-multi-menu');
  const sessionBar = $('session-bar');
  const sessionBtn = $('session-btn');
  const sessionMenu = $('session-menu');
  const sessionList = $('session-list');
  const sessionSearch = $('session-search');

  function closeMenus() {
    limitMenu.classList.add('hidden');
    limitBtn.setAttribute('aria-expanded', 'false');
    compactMenu.classList.add('hidden');
    compactBtn.setAttribute('aria-expanded', 'false');
    ttlMenu.classList.add('hidden');
    ttlBtn.setAttribute('aria-expanded', 'false');
    ttlMultiMenu.classList.add('hidden');
    ttlMultiBtn.setAttribute('aria-expanded', 'false');
    if (!sessionMenu.classList.contains('hidden')) resetSessionBrowse();
    sessionMenu.classList.add('hidden');
    sessionBtn.setAttribute('aria-expanded', 'false');
  }

  function wireTtlPopover(btn, menu) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = menu.classList.contains('hidden');
      closeMenus();
      if (opening) {
        menu.classList.remove('hidden');
        btn.setAttribute('aria-expanded', 'true');
        updateTtlMenuUI();
      }
    });
    menu.addEventListener('click', (e) => {
      const opt = e.target.closest('.limit-opt');
      if (!opt) return;
      saveTtlSetting(opt.dataset.ttl || 'auto');
      closeMenus();
      if (state.rawSnapshot) render(state.rawSnapshot);
    });
  }
  wireTtlPopover(ttlBtn, ttlMenu);
  wireTtlPopover(ttlMultiBtn, ttlMultiMenu);

  limitBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = limitMenu.classList.contains('hidden');
    closeMenus();
    if (opening) {
      limitMenu.classList.remove('hidden');
      limitBtn.setAttribute('aria-expanded', 'true');
      updateLimitMenuUI();
    }
  });
  limitMenu.addEventListener('click', (e) => {
    const opt = e.target.closest('.limit-opt');
    if (!opt) return;
    saveLimitSetting(opt.dataset.limit || 'auto');
    closeMenus();
    if (state.rawSnapshot) render(state.rawSnapshot);
  });

  compactBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = compactMenu.classList.contains('hidden');
    closeMenus();
    if (opening) {
      compactMenu.classList.remove('hidden');
      compactBtn.setAttribute('aria-expanded', 'true');
      updateCompactMenuUI();
    }
  });
  compactMenu.addEventListener('click', (e) => {
    const opt = e.target.closest('.limit-opt');
    if (!opt) return;
    saveCompactSetting(opt.dataset.compact || 'off');
    closeMenus();
    if (state.rawSnapshot) render(state.rawSnapshot);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.limit-wrap, .session-wrap')) {
      closeMenus();
    }
  });

  // ---- Session picker -------------------------------------------------------
  // Lists recent sessions (GET /api/sessions) and lets the pane track one of
  // them instead of the session the host hands it. The sidecar keeps the
  // choice here and asks /api/context for that id; a host that answers with
  // `pinned` (the VS Code extension) keeps it itself and is told via POST.
  // The list starts at the newest SESSION_PAGE sessions; "Show more" asks for
  // the next page (after the last one listed, so any number of sessions can
  // be reached) and the search box searches every session by title or id.
  // Hosts without the route never show the picker.

  const SESSION_NAV = '.session-opt, .session-more';
  const SESSION_SEARCH_DEBOUNCE_MS = 150;
  let sessionSearchTimer = null;

  function fmtAgo(ms) {
    const d = Date.now() - Number(ms);
    if (!Number.isFinite(d)) return '';
    if (d < 60_000) return 'just now';
    if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
    if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
    return `${Math.floor(d / 86_400_000)}d ago`;
  }

  /** The session "Follow current session" tracks: the host's own id, else the one the server reported. */
  function followedConv() {
    if (state.hostPinsSession) return state.hostConvId;
    return window.sidecar?.conversationId || params.get('conversationId') || state.hostConvId;
  }

  /** A session's title: from the list, else as last seen (it may be off the current page), else its id prefix. */
  function sessionTitle(id) {
    if (!id) return '';
    return state.sessions.find((s) => s.id === id)?.title || state.sessionTitles.get(id) || id.slice(0, 8);
  }

  function renderSessionPicker() {
    const picked = state.pickedConv;
    const kind = $('session-kind');
    kind.textContent = picked ? 'Pinned' : 'Current';
    kind.classList.toggle('pinned', Boolean(picked));
    $('session-label').textContent = sessionTitle(picked || state.resolvedConvId || followedConv()) || 'Current session';
    sessionBtn.title = picked
      ? 'Tracking a session you chose. Pick "Follow current session" to go back.'
      : 'Following the current session. Click to track another one.';
    if (!sessionMenu.classList.contains('hidden')) renderSessionMenu();
  }

  function sessionOption(id, title, meta, active) {
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = active ? 'session-opt active' : 'session-opt';
    opt.setAttribute('role', 'menuitemradio');
    opt.setAttribute('aria-checked', String(active));
    opt.dataset.session = id;
    const titleEl = document.createElement('span');
    titleEl.className = 'session-opt-title';
    titleEl.textContent = title;
    const metaEl = document.createElement('span');
    metaEl.className = 'session-opt-meta';
    metaEl.textContent = meta;
    opt.append(titleEl, metaEl);
    return opt;
  }

  const navKey = (el) => (el.classList.contains('session-more') ? '#more' : el.dataset.session || '');

  function renderSessionMenu() {
    // A refresh can land while the user is moving through the open menu:
    // keep keyboard focus on the same entry (or the one now in its place,
    // which after "Show more" is the first newly listed session).
    const focused = sessionList.contains(document.activeElement) ? document.activeElement.closest?.(SESSION_NAV) : null;
    const focusedKey = focused ? navKey(focused) : null;
    const focusedIdx = focused ? [...sessionList.querySelectorAll(SESSION_NAV)].indexOf(focused) : -1;
    sessionList.innerHTML = '';
    const current = followedConv();
    sessionList.append(
      sessionOption('', 'Follow current session', current ? sessionTitle(current) : 'Whichever session is open', !state.pickedConv),
    );
    const sep = document.createElement('div');
    sep.className = 'session-sep';
    sep.setAttribute('role', 'separator');
    sessionList.append(sep);
    for (const s of state.sessions) {
      const meta = [fmtAgo(s.mtimeMs), s.isSubagent ? 'subagent' : '', s.id === current ? 'current' : ''].filter(Boolean).join(' · ');
      sessionList.append(sessionOption(s.id, s.title || s.id.slice(0, 8), meta, s.id === state.pickedConv));
    }
    // While a new search's first page loads, the rows are still the last
    // search's: say so, and offer no paging for them.
    const searching = state.sessionsListQuery !== state.sessionsQuery;
    if (searching || (!state.sessions.length && state.sessionsListQuery)) {
      const none = document.createElement('div');
      none.className = 'session-none';
      none.textContent = searching ? 'Searching…' : 'No sessions match';
      sessionList.append(none);
    }
    if ((state.sessionsHasMore || state.sessionsMovedMore) && !searching) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'session-more';
      more.setAttribute('role', 'menuitem');
      more.textContent = state.sessionsListQuery ? 'Show more matches' : 'Show older sessions';
      sessionList.append(more);
    }
    if (focusedKey === null) return;
    const opts = [...sessionList.querySelectorAll(SESSION_NAV)];
    const target = opts.find((o) => navKey(o) === focusedKey) || opts[Math.min(focusedIdx, opts.length - 1)] || sessionBtn;
    target.focus?.();
  }

  /** Keep only well-formed entries, and remember their titles. */
  function sessionEntries(data) {
    const list = data.sessions.filter((s) => s && typeof s.id === 'string');
    for (const s of list) if (s.title) state.sessionTitles.set(s.id, s.title);
    return list;
  }

  const cursorOf = (s) => `${s.mtimeMs}:${s.id}`;
  const newestFirst = (a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  /**
   * Merge sessions into the list by id, a newer write replacing what is
   * shown for one already listed, and keep it newest first. Returns the ones
   * not listed before.
   */
  function mergeSessions(entries) {
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    const added = [];
    for (const s of entries) {
      const prev = byId.get(s.id);
      if (!prev) added.push(s);
      if (!prev || s.mtimeMs >= prev.mtimeMs) byId.set(s.id, s);
    }
    state.sessions = [...byId.values()].sort(newestFirst);
    return added;
  }

  /** Take in a reply's `moved` sessions and move that walk's cursor on. Returns those not listed before. */
  function mergeMoved(data) {
    const moved = Array.isArray(data.moved) ? sessionEntries({ sessions: data.moved }) : [];
    if (moved.length) state.sessionsMovedAfter = cursorOf(moved.at(-1));
    state.sessionsMovedMore = data.movedMore === true;
    return mergeSessions(moved);
  }

  /** What every reply says about the host: its current session and, in VS Code, the pin. */
  function applySessionHost(data) {
    state.hostConvId = typeof data.current === 'string' ? data.current : '';
    if (typeof data.pinned === 'string') {
      state.hostPinsSession = true;
      state.pickedConv = data.pinned;
    }
    state.sessionsLoaded = true;
    sessionBar.classList.remove('hidden');
  }

  /**
   * Apply a reply from /api/sessions to the list: `replace` (a first page for
   * `query`, starting a new browse), `page` (the next page after the walks'
   * cursors) or `reconcile` (only the sessions written since, merged in by id
   * where they now belong, so a refresh keeps the loaded rows). Both drop
   * the rows the reply's `reached` leaves out. Returns the sessions it
   * listed that were not before: the page's own first.
   */
  function applySessions(data, { mode = 'replace', query = state.sessionsQuery } = {}) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.sessions)) return [];
    applySessionHost(data);
    const fresh = sessionEntries(data);
    let added = [];
    state.sessionsGen += 1;
    if (mode === 'replace') {
      state.sessions = [...fresh].sort(newestFirst);
      added = state.sessions;
      state.sessionsListQuery = query;
      state.sessionsSince = Number.isFinite(data.asOf) ? data.asOf : null;
      state.sessionsCursor = fresh.length ? cursorOf(fresh.at(-1)) : '';
      state.sessionsMovedAfter = '';
      state.sessionsMovedMore = false;
    } else {
      // Drop listed rows the host no longer has among those the walks
      // passed: deleted, or (a new title) no longer matching the search.
      if (Array.isArray(data.reached)) {
        const still = new Set(data.reached);
        state.sessions = state.sessions.filter((s) => still.has(s.id));
      }
      // A page of untouched sessions: none can already be listed.
      if (fresh.length) state.sessionsCursor = cursorOf(fresh.at(-1));
      added = mergeSessions(fresh);
      added = added.concat(mergeMoved(data));
    }
    state.sessionsHasMore = data.hasMore === true;
    renderSessionPicker();
    // A sidecar that knows the current session only from its own config
    // reports it here: load it now rather than wait for the next poll.
    if (!state.hostPinsSession && currentConv() !== state.convId) {
      state.etag = '';
      poll();
    }
    return added;
  }

  /** One request's URL (see pageSessionChoices for the parameters). */
  function sessionsUrl({ limit, query, cursor = '', since = null, movedAfter = '' }) {
    const q = new URLSearchParams();
    q.set('limit', String(limit));
    if (query) q.set('q', query);
    if (cursor) q.set('cursor', cursor);
    if (since !== null) q.set('since', String(since));
    if (movedAfter) q.set('movedAfter', movedAfter);
    return `/api/sessions?${q.toString()}`;
  }

  /** The URL for `limit` more sessions on from where the list's walks stand. */
  function continueUrl(limit) {
    return sessionsUrl({
      limit,
      query: state.sessionsListQuery,
      cursor: state.sessionsCursor,
      since: state.sessionsSince,
      movedAfter: state.sessionsMovedAfter,
    });
  }

  /** Fetch /api/sessions; null for a host without the route or a failed request. */
  async function fetchSessions(url, init) {
    try {
      // No deadline: nothing waits on this, and a newer request supersedes it.
      const res = await apiFetch()(url, init);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      // Keep the last list; a host without the route keeps the picker hidden.
      return null;
    }
  }

  /**
   * Refresh the list (GET, or POST a new pin) for the search typed. With only
   * the first page loaded it is loaded again; once more pages are, only the
   * sessions written since are asked for and merged in by id, so the loaded
   * pages and where paging stands are kept. A reply overtaken by a newer
   * refresh is dropped, and one overtaken by a page only updates the host.
   */
  async function requestSessions(pinned) {
    const run = refreshSessions(pinned);
    state.sessionsRefreshing = run;
    try {
      await run;
    } finally {
      if (state.sessionsRefreshing === run) state.sessionsRefreshing = null;
    }
  }

  async function refreshSessions(pinned) {
    const seq = ++state.sessionsSeq;
    const gen = state.sessionsGen;
    const query = state.sessionsQuery;
    const init =
      pinned === undefined
        ? { method: 'GET' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned }) };
    const reconcile = state.sessionsLimit > SESSION_PAGE && query === state.sessionsListQuery && state.sessionsSince !== null;
    const data = await fetchSessions(reconcile ? continueUrl(0) : sessionsUrl({ limit: SESSION_PAGE, query }), init);
    if (!data || seq !== state.sessionsSeq) return;
    if (!reconcile) applySessions(data, { mode: 'replace', query });
    else if (gen === state.sessionsGen && query === state.sessionsListQuery) applySessions(data, { mode: 'reconcile' });
    else if (data && typeof data === 'object') {
      applySessionHost(data);
      renderSessionPicker();
    }
  }

  /** Back to the first page of all sessions (the menu opens and closes on it). */
  function resetSessionBrowse() {
    clearTimeout(sessionSearchTimer);
    sessionSearch.value = '';
    state.sessionsQuery = '';
    state.sessionsLimit = SESSION_PAGE;
  }

  async function selectSession(id) {
    closeMenus();
    sessionBtn.focus?.();
    if (id === state.pickedConv) return;
    state.pickedConv = id;
    renderSessionPicker();
    if (state.hostPinsSession) await requestSessions(id);
    state.etag = '';
    await poll();
  }

  /**
   * Load the next page, for the search the rows match (none while another
   * search's first page loads), and the sessions written since. Keyboard
   * focus in the list (on the "Show more" row) moves to the first session it
   * adds, so the new entries are next rather than back above the row.
   */
  async function showMoreSessions() {
    // A refresh in flight (the one opening the menu starts) would replace
    // the list under the page: carry on from what it brings instead.
    if (state.sessionsRefreshing) await state.sessionsRefreshing;
    const query = state.sessionsListQuery;
    if (query !== state.sessionsQuery || !(state.sessionsHasMore || state.sessionsMovedMore)) return;
    if (sessionMenu.classList.contains('hidden')) return;
    const seq = ++state.sessionsMoreSeq;
    const gen = state.sessionsGen;
    const data = await fetchSessions(continueUrl(SESSION_PAGE), { method: 'GET' });
    // Dropped if overtaken by another page or a refresh, if the search
    // changed, or if the menu closed meanwhile.
    const stale = seq !== state.sessionsMoreSeq || gen !== state.sessionsGen || query !== state.sessionsQuery;
    if (!data || stale || sessionMenu.classList.contains('hidden')) return;
    const hadFocus = sessionList.contains(document.activeElement);
    state.sessionsLimit += SESSION_PAGE;
    const added = applySessions(data, { mode: 'page' });
    if (!hadFocus || !added.length) return;
    [...sessionList.querySelectorAll('.session-opt')].find((o) => o.dataset.session === added[0].id)?.focus?.();
  }

  sessionBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = sessionMenu.classList.contains('hidden');
    closeMenus();
    if (!opening) return;
    resetSessionBrowse();
    renderSessionMenu();
    sessionMenu.classList.remove('hidden');
    sessionBtn.setAttribute('aria-expanded', 'true');
    sessionSearch.focus?.();
    // Refresh in the background; the open menu re-renders when it lands.
    requestSessions();
  });
  sessionMenu.addEventListener('click', (e) => {
    if (e.target.closest?.('.session-more')) {
      showMoreSessions();
      return;
    }
    const opt = e.target.closest?.('.session-opt');
    if (opt) selectSession(opt.dataset.session || '');
  });
  sessionSearch.addEventListener('input', () => {
    clearTimeout(sessionSearchTimer);
    sessionSearchTimer = setTimeout(() => {
      const q = String(sessionSearch.value || '').trim();
      if (q === state.sessionsQuery) return;
      state.sessionsQuery = q;
      state.sessionsLimit = SESSION_PAGE;
      renderSessionMenu();
      requestSessions();
    }, SESSION_SEARCH_DEBOUNCE_MS);
  });
  // Focus reaching anything outside the open picker closes it, leaving focus
  // there (its Escape key would be out of reach): Tab or Shift+Tab out of it,
  // including focus wrapping around through the browser, and focus leaving
  // the pane altogether (in VS Code, to the workbench around the webview,
  // which only the pane's window sees as a blur). Focus moving within it, or
  // dropped to the page by a re-render, keeps it open.
  document.addEventListener('focusin', (e) => {
    if (sessionMenu.classList.contains('hidden') || sessionBtn.parentElement.contains(e.target)) return;
    closeMenus();
  });
  window.addEventListener?.('blur', (e) => {
    // The window's own blur only (an element's does not bubble up to here).
    if (e?.target?.nodeType || sessionMenu.classList.contains('hidden')) return;
    closeMenus();
  });
  // Keys work from the button, the search box and inside the open menu.
  sessionBtn.parentElement.addEventListener('keydown', (e) => {
    if (sessionMenu.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      closeMenus();
      sessionBtn.focus?.();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault?.();
    const opts = [...sessionList.querySelectorAll(SESSION_NAV)];
    const i = opts.indexOf(e.target.closest?.(SESSION_NAV));
    const down = e.key === 'ArrowDown';
    const next = i < 0 ? (down ? 0 : opts.length - 1) : (i + (down ? 1 : opts.length - 1)) % opts.length;
    opts[next]?.focus?.();
  });

  // Interactive sparkline hover & responsive resize
  const chart = $('history-chart');
  const chartWrap = chart.parentElement;
  if (typeof ResizeObserver !== 'undefined' && chartWrap) {
    new ResizeObserver(() => {
      if (!state.snapshot || state.tab !== 'history') return;
      const w = Math.max(180, Math.round(chart.clientWidth || 0));
      if (w && w !== state.chartWidth) renderChart(state.snapshot);
    }).observe(chartWrap);
  }
  chart.addEventListener('pointermove', (e) => {
    const pts = state.chartPoints;
    if (!pts.length || !state.snapshot) return;
    const rect = chart.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((e.clientX - rect.left) / rect.width) * state.chartWidth;
    let bestPt = pts[0];
    let bestDist = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d = Math.abs(pts[i].x - relX);
      if (d < bestDist) {
        bestDist = d;
        bestPt = pts[i];
      }
    }
    if (state.hoverTurnIdx !== bestPt.idx) {
      state.hoverTurnIdx = bestPt.idx;
      renderTurnDetail(state.snapshot);
      renderChart(state.snapshot);
    }
  });
  chart.addEventListener('pointerleave', () => {
    if (state.hoverTurnIdx != null) {
      state.hoverTurnIdx = null;
      if (state.snapshot) {
        renderTurnDetail(state.snapshot);
        renderChart(state.snapshot);
      }
    }
  });

  // Keyboard scrubbing: arrows step through the visible turns, Home/End jump
  // to the ends, Escape (or leaving the chart) clears the selection.
  function stepIndex(count, current, key) {
    if (count <= 0) return null;
    if (key === 'Home') return 0;
    if (key === 'End') return count - 1;
    if (current == null) return key === 'ArrowLeft' ? count - 1 : 0;
    if (key === 'ArrowLeft') return Math.max(0, current - 1);
    if (key === 'ArrowRight') return Math.min(count - 1, current + 1);
    return current;
  }
  const SCRUB_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

  chart.addEventListener('keydown', (e) => {
    if (!state.snapshot?.hasData) return;
    if (e.key === 'Escape') {
      if (state.hoverTurnIdx == null) return;
      e.preventDefault();
      state.hoverTurnIdx = null;
      renderTurnDetail(state.snapshot);
      renderChart(state.snapshot);
      return;
    }
    if (!SCRUB_KEYS.has(e.key)) return;
    const pts = state.chartPoints;
    if (!pts.length) return;
    e.preventDefault();
    const cur = pts.findIndex((p) => p.idx === state.hoverTurnIdx);
    const next = stepIndex(pts.length, cur >= 0 ? cur : null, e.key);
    if (next == null || pts[next].idx === state.hoverTurnIdx) return;
    state.hoverTurnIdx = pts[next].idx;
    renderTurnDetail(state.snapshot);
    renderChart(state.snapshot);
  });
  chart.addEventListener('blur', () => {
    if (state.hoverTurnIdx != null && state.snapshot) {
      state.hoverTurnIdx = null;
      renderTurnDetail(state.snapshot);
      renderChart(state.snapshot);
    }
  });

  // Cache tab survival curve hover & responsive resize
  const curveChart = $('curve-chart');
  const curveWrap = curveChart?.parentElement;
  if (typeof ResizeObserver !== 'undefined' && curveWrap) {
    new ResizeObserver(() => {
      if (!state.snapshot || state.tab !== 'cache') return;
      const w = Math.max(200, Math.round(curveChart.clientWidth || 0));
      if (w && w !== state.curveWidth) renderSurvivalChart(state.snapshot);
    }).observe(curveWrap);
  }
  if (curveChart) {
    curveChart.addEventListener('pointermove', (e) => {
      const geom = state.curvePlotGeom;
      if (!geom || !state.snapshot) return;
      const rect = curveChart.getBoundingClientRect();
      if (!rect.width) return;
      const relX = ((e.clientX - rect.left) / rect.width) * state.curveWidth;
      const relY = ((e.clientY - rect.top) / rect.height) * 148;

      let bestDot = null;
      let bestDist = 9;
      for (const c of state.curveDotCoords) {
        const dist = Math.hypot(c.x - relX, c.y - relY);
        if (dist < bestDist) {
          bestDist = dist;
          bestDot = c;
        }
      }

      const frac = (relX - geom.plotLeft) / Math.max(1, geom.plotW);
      let binIdx = null;
      for (let i = 0; i < SURVIVAL_BANDS.length; i++) {
        const b = SURVIVAL_BANDS[i];
        if (frac >= b.startFrac && frac <= b.endFrac) {
          binIdx = i;
          break;
        }
      }
      if (binIdx == null && frac >= 0 && frac <= 1) {
        binIdx = frac > 0.855 ? 7 : 0;
      }

      const nextDot = bestDot ? bestDot.dot : null;
      const nextX = bestDot ? bestDot.x : binIdx != null ? Math.max(geom.plotLeft, Math.min(geom.plotRight, relX)) : null;
      if (
        state.curveHoverBinIdx !== binIdx ||
        state.curveHoverDot !== nextDot ||
        state.curveHoverX !== nextX
      ) {
        state.curveHoverBinIdx = binIdx;
        state.curveHoverDot = nextDot;
        state.curveHoverX = nextX;
        renderSurvivalChart(state.snapshot);
        renderCurveDetail(state.snapshot);
      }
    });
    const clearCurveHover = () => {
      if (state.curveHoverBinIdx != null || state.curveHoverDot != null || state.curveHoverX != null) {
        state.curveHoverBinIdx = null;
        state.curveHoverDot = null;
        state.curveHoverX = null;
        if (state.snapshot) {
          renderSurvivalChart(state.snapshot);
          renderCurveDetail(state.snapshot);
        }
      }
    };
    curveChart.addEventListener('keydown', (e) => {
      const geom = state.curvePlotGeom;
      if (!geom || !state.snapshot?.hasData) return;
      if (e.key === 'Escape') {
        if (state.curveHoverBinIdx == null && state.curveHoverDot == null) return;
        e.preventDefault();
        clearCurveHover();
        return;
      }
      if (!SCRUB_KEYS.has(e.key)) return;
      e.preventDefault();
      const next = stepIndex(SURVIVAL_BANDS.length, state.curveHoverBinIdx, e.key);
      if (next === state.curveHoverBinIdx && state.curveHoverDot == null) return;
      const band = SURVIVAL_BANDS[next];
      state.curveHoverBinIdx = next;
      state.curveHoverDot = null;
      state.curveHoverX = geom.plotLeft + ((band.startFrac + band.endFrac) / 2) * geom.plotW;
      renderSurvivalChart(state.snapshot);
      renderCurveDetail(state.snapshot);
    });
    curveChart.addEventListener('blur', clearCurveHover);
    curveChart.addEventListener('pointerleave', clearCurveHover);
  }

  /** Time-dependent compact status (Cheap to compact turns on as the cache goes cold while idle). */
  function refreshCompactStatus() {
    const snap = state.snapshot;
    if (state.compactSetting !== 'auto' || !snap?.hasData) return;
    renderCompactControl(snap.currentContext || 0, resolveLimit(snap), snap);
  }

  setInterval(() => {
    if (!document.hidden && state.snapshot?.hasData) {
      renderCacheTTL(state.snapshot);
      refreshCompactStatus();
      if (state.tab === 'cache') {
        renderCurveNowMarker(state.snapshot);
        if (state.curveHoverBinIdx == null && !state.curveHoverDot) {
          renderCurveDetail(state.snapshot);
        }
      }
    }
  }, 1000).unref?.();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      renderCacheTTL(state.snapshot);
      refreshCompactStatus();
      if (state.tab === 'cache' && state.snapshot?.hasData) {
        renderCurveNowMarker(state.snapshot);
      }
      poll();
    }
    schedulePoll();
  });

  // Beta: opt-in agent features, stored in the file the plugin's hooks read.
  const betaChecks = [...document.querySelectorAll('.beta-check')];
  const betaStatus = $('beta-status');

  function setBetaStatus(text, failed = false) {
    if (!betaStatus) return;
    betaStatus.textContent = text || '';
    betaStatus.classList.toggle('is-failed', Boolean(failed));
  }

  function renderBeta(cfg) {
    let on = 0;
    for (const box of betaChecks) {
      box.checked = cfg?.[box.dataset.flag] === true;
      if (box.checked) on += 1;
    }
    $('beta-meta').textContent = `${on}/${betaChecks.length}`;
    $('beta-meta').title = `${on} of ${betaChecks.length} Beta features on`;
  }

  async function betaRequest(method, body) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const init =
      method === 'GET'
        ? { method }
        : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const res = await f('/api/beta-config', init);
    if (!res.ok) throw new Error(`/api/beta-config: ${res.status}`);
    return res.json();
  }

  async function loadBeta() {
    try {
      renderBeta(await betaRequest('GET'));
      setBetaStatus('');
    } catch {
      setBetaStatus('Beta settings are unavailable in this host.', true);
    }
  }

  for (const box of betaChecks) {
    box.addEventListener('change', async () => {
      const want = box.checked === true;
      box.disabled = true;
      try {
        renderBeta(await betaRequest('POST', { [box.dataset.flag]: want }));
        setBetaStatus('');
      } catch {
        box.checked = !want;
        setBetaStatus('Could not save the Beta setting.', true);
      } finally {
        box.disabled = false;
      }
    });
  }

  // Update check for the Antigravity plugin, on unless the user unchecks
  // "Check for updates" under Settings. The IDE extension's host updates it
  // from the Marketplace / Open VSX, so it hides all of this.
  const UPDATE_CHECK_KEY = 'agy-ctx-update-check';
  const UPDATE_DISMISS_KEY = 'agy-ctx-update-dismissed';
  const UPDATE_RECHECK_MS = 6 * 3_600_000;
  const UPDATE_RELOAD_MS = 1_200;
  const UPDATE_RESTART_POLL_MS = 1_000;
  const UPDATE_PROBE_TIMEOUT_MS = 4_000;
  const UPDATE_RESTART_DEADLINE_MS = 120_000;
  // While the old sidecar says agy is still installing, keep waiting up to
  // agy's own 180s limit plus a margin, however many probes that takes.
  const UPDATE_INSTALL_DEADLINE_MS = 240_000;
  const UPDATE_INSTALLING_TRIES = 240;
  const UPDATE_RESTART_TRIES = 60;
  // agy gets 180s to install; past this the POST is treated as lost.
  const UPDATE_POST_TIMEOUT_MS = 200_000;
  // A sidecar that is up, idle and still on the old version this many times
  // in a row restarted without the new release landing.
  const UPDATE_STALE_ANSWERS = 3;
  // A sidecar that answers /api/context but not /api/update-status this many
  // times in a row predates the update check (one just starting may briefly 404).
  const UPDATE_LEGACY_ANSWERS = 3;
  const updatesSupported = window.sidecar?.host !== 'vscode';
  const updateCheckBox = $('update-check');
  const updateStatusEl = $('update-status');
  const updateBanner = $('update-banner');
  const updateBannerText = $('update-banner-text');
  const updateBtn = $('update-btn');
  const updateSettingsBtn = $('update-settings-btn');
  let updateInfo = null;
  let updateBusy = false;
  let updateTimer = 0;
  // Bumped whenever the check is turned off or on, so a check that was in
  // flight at the time can't render over the newer state.
  let updateCheckGen = 0;
  // Set when a failed update left a sidecar that hasn't checked GitHub yet:
  // the next click asks it to look before installing.
  let updateNeedsRecheck = false;

  function updateCheckOn() {
    return storageGet(UPDATE_CHECK_KEY) !== '0';
  }

  // fetch() rejects with a bare TypeError ("Failed to fetch", "Load failed")
  // when the sidecar is gone, e.g. Antigravity restarted it mid-click.
  function unreachable(err) {
    return err instanceof TypeError || /failed to fetch|load failed|networkerror|timed out/i.test(String(err?.message || err));
  }
  const SIDECAR_GONE = 'Couldn’t reach the Context sidecar. Reopen the pane, then retry.';

  // Antigravity proxies the pane's requests to the sidecar, so while the
  // sidecar is down (restarting) the proxy answers 502/503/504 instead of the
  // connection dropping.
  function sidecarDown(res) {
    return Boolean(res) && res.status >= 500;
  }

  function updateFetch(path, method = 'GET', body = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(path, method === 'GET' ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }

  /** Rejects with a TypeError ("timed out", read as unreachable) after `ms`. */
  function withTimeout(promise, ms) {
    let timer = 0;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TypeError('timed out')), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /** The same release, prerelease included (as the sidecar's sameVersion). */
  function sameVersion(a, b) {
    return Boolean(a && b) && String(a).trim().replace(/^v/, '') === String(b).trim().replace(/^v/, '');
  }

  // One probe while waiting for a restart, body included: never hangs longer
  // than the timeout. Resolves to { res, info } (info null for non-JSON).
  function probe(path) {
    return withTimeout(
      (async () => {
        const res = await updateFetch(path);
        let info = null;
        if (res.ok) {
          try {
            info = await res.json();
          } catch {
            info = null;
          }
        }
        return { res, info };
      })(),
      UPDATE_PROBE_TIMEOUT_MS,
    );
  }

  async function updateRequest(path, method = 'GET', body) {
    const res = await updateFetch(path, method, body);
    if (sidecarDown(res)) throw Object.assign(new Error(`${path}: ${res.status}`), { sidecarDown: true });
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    const json = await res.json();
    if (!json || typeof json !== 'object' || !('current' in json)) throw new Error(`${path}: unexpected reply`);
    return json;
  }

  function setUpdateStatus(text, failed = false) {
    if (!updateStatusEl) return;
    updateStatusEl.textContent = text || '';
    updateStatusEl.classList.toggle('is-failed', Boolean(failed));
  }

  function showBanner(text, { failed = false, button = true, canUpdate = true, title = '' } = {}) {
    if (!updateBanner) return;
    updateBannerText.textContent = text;
    updateBanner.classList.toggle('is-failed', failed);
    updateBtn.hidden = !button;
    updateBtn.disabled = !canUpdate || updateBusy;
    if (title) updateBtn.setAttribute('title', title);
    else updateBtn.removeAttribute('title');
    updateBanner.classList.remove('hidden');
  }

  function hideBanner() {
    updateBanner?.classList.add('hidden');
  }

  // The Settings row keeps the release actionable after the banner is
  // dismissed, and spells out why a linked install can't update itself.
  function renderSettingsUpdate(info) {
    if (!updateSettingsBtn) return;
    const show = Boolean(info?.updateAvailable) && updateCheckOn();
    updateSettingsBtn.hidden = !show;
    if (!show) return;
    updateSettingsBtn.textContent = `Update to v${info.latest}`;
    updateSettingsBtn.disabled = !info.canUpdate || updateBusy;
  }

  function renderUpdate(info) {
    updateInfo = info;
    renderSettingsUpdate(info);
    if (!info || !updateCheckOn()) {
      if (!updateBusy) hideBanner();
      setUpdateStatus('');
      return;
    }
    if (info.error) setUpdateStatus(info.error, true);
    else if (info.updateAvailable) {
      const why = info.canUpdate ? '' : ` ${info.reason || 'This copy can’t update itself.'}`;
      setUpdateStatus(`v${info.current} installed · v${info.latest} available.${why}`);
    } else if (info.latest) setUpdateStatus(`v${info.current} · up to date`);
    else setUpdateStatus(`v${info.current}`);
    // An update in progress owns the banner until it settles.
    if (updateBusy) return;
    if (info.updateAvailable && storageGet(UPDATE_DISMISS_KEY) !== info.latest) {
      showBanner(`Context Intelligence v${info.latest} is available`, {
        canUpdate: info.canUpdate,
        title: info.canUpdate ? `Runs agy plugin install to update from v${info.current}` : info.reason || '',
      });
    } else {
      hideBanner();
    }
  }

  async function checkUpdates(force = false) {
    clearTimeout(updateTimer);
    if (!updatesSupported || !updateCheckOn()) return null;
    const gen = updateCheckGen;
    let info = null;
    let failure = '';
    try {
      info = await updateRequest(`/api/update-status${force ? '?force=1' : ''}`);
    } catch (err) {
      failure = unreachable(err) || err?.sidecarDown ? SIDECAR_GONE : 'Update check is unavailable in this host.';
    }
    // Turned off (or on again) while this was in flight: a newer state owns the UI.
    if (gen !== updateCheckGen || !updateCheckOn()) return updateInfo;
    if (failure) {
      if (!updateBusy) {
        renderUpdate(null);
        setUpdateStatus(failure, true);
      }
    } else if (!updateBusy) {
      renderUpdate(info);
    }
    updateTimer = setTimeout(() => checkUpdates(false), UPDATE_RECHECK_MS);
    return updateInfo;
  }

  // Antigravity restarts the sidecar as soon as agy replaces the plugin, which
  // can drop the /api/update request before it answers. So a lost connection
  // mid-update means "restarting": wait for the sidecar to come back and ask
  // it which version is now installed. Each probe is bounded, and so is the
  // whole wait.
  async function awaitRestart(previous, target) {
    const start = Date.now();
    let deadline = start + UPDATE_RESTART_DEADLINE_MS;
    let tries = 0;
    let installing = 0;
    let stale = 0;
    let legacy = 0;
    while (tries < UPDATE_RESTART_TRIES && installing < UPDATE_INSTALLING_TRIES && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, UPDATE_RESTART_POLL_MS));
      let res;
      let info;
      try {
        // local=1: the installed version only, never a GitHub round trip.
        ({ res, info } = await probe('/api/update-status?local=1'));
      } catch (err) {
        tries += 1;
        legacy = 0;
        if (unreachable(err)) continue;
        return { ok: false, error: `Update failed: ${err?.message || err}` };
      }
      if (sidecarDown(res)) {
        tries += 1;
        legacy = 0;
        continue;
      }
      if (res.status === 404) {
        tries += 1;
        // Either the proxy has no sidecar to send to yet, or the sidecar is
        // back as a build without the update check (a release from before
        // it), which can't say its version. Only a running sidecar answers
        // /api/context, and a new one may answer it a moment before its
        // update route, so ask a few times before giving up on the version.
        let up = false;
        try {
          up = (await probe('/api/context')).res.ok;
        } catch {
          up = false;
        }
        legacy = up ? legacy + 1 : 0;
        if (legacy >= UPDATE_LEGACY_ANSWERS) {
          return { ok: false, restartLost: true, error: `Context Intelligence restarted, but it can’t report its version, so v${target} isn’t confirmed. Reopen the pane to check.` };
        }
        continue;
      }
      legacy = 0;
      // Anything but a version payload (a proxy 401, an HTML page) says
      // nothing about which build is running: keep waiting within the budget.
      if (!res.ok || !info || typeof info.current !== 'string') {
        tries += 1;
        continue;
      }
      // Still installing in the old sidecar: keep waiting while agy may run.
      if (info?.updating) {
        installing += 1;
        stale = 0;
        deadline = Math.max(deadline, start + UPDATE_INSTALL_DEADLINE_MS);
        continue;
      }
      tries += 1;
      // The old sidecar finished the attempt and said how it went.
      if (info?.lastUpdate && info.lastUpdate.ok === false) return { ...info, ok: false, error: info.lastUpdate.error };
      const now = info?.current;
      if (now && now !== previous) {
        if (sameVersion(now, target)) return { ...info, ok: true, current: now };
        return { ...info, ok: false, error: `v${now} is installed instead of v${target}. Check for updates, then try again.` };
      }
      stale += 1;
      if (stale >= UPDATE_STALE_ANSWERS) {
        return { ...(info || {}), ok: false, error: `The update didn’t install. Still on v${previous}.` };
      }
    }
    return { ok: false, restartLost: true, error: 'Context Intelligence didn’t come back after updating. Reopen the pane.' };
  }

  async function runPluginUpdate() {
    if (updateBusy || !updateInfo?.canUpdate || !updateInfo?.updateAvailable) return null;
    updateBusy = true;
    renderSettingsUpdate(updateInfo);
    const previous = updateInfo.current;
    const target = updateInfo.latest;
    showBanner(`Updating to v${target}…`, { button: true, canUpdate: false });
    if (updateNeedsRecheck) {
      let fresh = null;
      try {
        fresh = await withTimeout(updateRequest('/api/update-status?force=1'), UPDATE_PROBE_TIMEOUT_MS * 4);
      } catch {
        fresh = null;
      }
      // The check itself failed (GitHub down, rate limited): it says nothing
      // about the release, so keep the one we know and keep Retry.
      const checked = fresh && fresh.latest && !fresh.error ? fresh : null;
      if (checked) updateNeedsRecheck = false;
      // Nothing to install any more, or a different release than the one
      // offered: show that instead of installing.
      if (!checked || !checked.updateAvailable || !checked.canUpdate || !sameVersion(checked.latest, target)) {
        updateBusy = false;
        if (checked) renderUpdate(checked);
        else {
          showBanner(fresh?.error || SIDECAR_GONE, { failed: true });
          updateBtn.textContent = 'Retry';
          renderSettingsUpdate(updateInfo);
        }
        return fresh;
      }
    }
    let result = null;
    try {
      result = await withTimeout(updateRequest('/api/update', 'POST', { expected: target }), UPDATE_POST_TIMEOUT_MS);
    } catch {
      // Our sidecar always answers /api/update with a 200 and a JSON result, so
      // anything else (a dropped connection, a proxy error page) means it went
      // away mid-request: Antigravity restarts it as soon as agy replaces the
      // plugin. The version it comes back with says whether the update landed.
      showBanner(`Installing v${target}… Context Intelligence is restarting.`, { button: false });
      result = await awaitRestart(previous, target);
    }
    updateBusy = false;
    // Success means the release the pane offered is what's installed now.
    if (result.ok && sameVersion(result.current, target)) {
      showBanner(`Updated to v${result.current}. Reloading…`, { button: false });
      setUpdateStatus(`v${result.current} · up to date`);
      if (updateSettingsBtn) updateSettingsBtn.hidden = true;
      setTimeout(() => window.location?.reload?.(), UPDATE_RELOAD_MS);
    } else {
      const error = result.ok ? `v${result.current || '?'} is installed instead of v${target}. Check for updates, then try again.` : result.error;
      // The sidecar's reply carries its current view of the release (say, a
      // newer one appeared): adopt it, so the next click asks for that one.
      // A freshly restarted sidecar hasn't looked yet (latest null): keep the
      // release the pane already knows, so Retry stays.
      if (result && 'current' in result && 'updateAvailable' in result && !result.latest) updateNeedsRecheck = true;
      if (result && 'current' in result && 'updateAvailable' in result && result.latest) {
        updateInfo = { ...updateInfo, ...result };
        delete updateInfo.ok;
        delete updateInfo.error;
        renderUpdate(updateInfo);
      }
      const retry = updateInfo?.updateAvailable && updateInfo.latest !== target ? `Update to v${updateInfo.latest}` : 'Retry';
      showBanner(error || 'Update failed.', {
        failed: true,
        button: !result.restartLost && Boolean(updateInfo?.updateAvailable),
        canUpdate: Boolean(updateInfo?.canUpdate),
      });
      updateBtn.textContent = retry;
      renderSettingsUpdate(updateInfo);
    }
    return result;
  }

  if (!updatesSupported) {
    $('sec-updates')?.remove();
    updateBanner?.remove();
  } else {
    $('sec-updates')?.classList.remove('hidden');
    if (updateCheckBox) {
      updateCheckBox.checked = updateCheckOn();
      updateCheckBox.addEventListener('change', () => {
        updateCheckGen += 1;
        storageSet(UPDATE_CHECK_KEY, updateCheckBox.checked ? '1' : '0');
        if (updateCheckBox.checked) {
          setUpdateStatus('Checking…');
          checkUpdates(true);
        } else {
          clearTimeout(updateTimer);
          renderUpdate(null);
        }
      });
    }
    const startUpdate = () => {
      updateBtn.textContent = 'Update';
      runPluginUpdate();
    };
    updateBtn?.addEventListener('click', startUpdate);
    updateSettingsBtn?.addEventListener('click', startUpdate);
    $('update-dismiss')?.addEventListener('click', () => {
      if (updateInfo?.latest) storageSet(UPDATE_DISMISS_KEY, updateInfo.latest);
      hideBanner();
    });
  }

  // Hover tooltips for the selectable controls. Webview hosts (Antigravity's
  // side pane, the browser preview) don't reliably draw native `title`
  // tooltips, so these show their title in an in-page tooltip. The title moves to
  // data-tip while shown, so the native one never doubles it, and comes back
  // on leave unless the app set a new one in the meantime.
  const tip = document.createElement('div');
  tip.setAttribute('id', 'cm-tip');
  tip.className = 'cm-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.appendChild(tip);
  let tipEl = null;
  let tipTimer = 0;
  let tipWatch = 0;

  function tipText(el) {
    const fresh = el.getAttribute('title');
    if (fresh) {
      el.dataset.tip = fresh;
      el.removeAttribute('title');
    }
    return el.dataset.tip || '';
  }

  function placeTip() {
    if (!tipEl) return;
    const r = tipEl.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const t = tip.getBoundingClientRect();
    const left = Math.max(6, Math.min(r.left + r.width / 2 - t.width / 2, vw - t.width - 6));
    const below = r.bottom + 6;
    const top = below + t.height > vh - 6 && r.top - t.height - 6 > 6 ? r.top - t.height - 6 : below;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function showTip(el) {
    const text = tipText(el);
    if (!text) return;
    tip.textContent = text;
    tip.hidden = false;
    placeTip();
    // Titles that change while hovered (live countdowns) update in place.
    clearInterval(tipWatch);
    tipWatch = setInterval(() => {
      if (tipEl !== el) return;
      if (el.getAttribute('title')) {
        tip.textContent = tipText(el);
        placeTip();
      }
    }, 500);
  }

  function hideTip() {
    clearTimeout(tipTimer);
    clearInterval(tipWatch);
    if (tipEl && !tipEl.getAttribute('title') && tipEl.dataset.tip) {
      tipEl.setAttribute('title', tipEl.dataset.tip);
    }
    tipEl = null;
    tip.hidden = true;
  }

  document.addEventListener('mouseover', (e) => {
    // Context limit, Compact alert, TTL window and their menu options.
    const el = e.target?.closest?.('[title], [data-tip]');
    if (el && !el.closest('.limit-btn, .limit-opt')) {
      hideTip();
      return;
    }
    if (el === tipEl) return;
    hideTip();
    if (!el) return;
    if (!el.getAttribute('title') && !el.dataset.tip) return;
    tipEl = el;
    tipText(el);
    tipTimer = setTimeout(() => showTip(el), 350);
  });
  document.addEventListener('mouseout', (e) => {
    if (tipEl && !(e.relatedTarget && tipEl.contains?.(e.relatedTarget))) hideTip();
  });
  for (const type of ['mousedown', 'keydown', 'scroll', 'blur']) {
    window.addEventListener?.(type, hideTip, true);
  }

  // Test-only seam: the node:test harness passes a hooks object in; browsers never do.
  if (window.__agyCtxTestHooks && typeof window.__agyCtxTestHooks === 'object') {
    Object.assign(window.__agyCtxTestHooks, {
      state,
      poll,
      applySnapshot,
      render,
      renderChart,
      renderTurnDetail,
      renderSurvivalChart,
      renderCurveDetail,
      niceAxisMax,
      fmtAxisTok,
      estimateTurnsLeft,
      turnsToTarget,
      wasteHintText,
      wasteWhereText,
      jumpToTurn,
      buildHistoryCardSvg,
      buildCacheCardSvg,
      exportCard,
      CARD_PALETTES,
      mapGapToX,
      SURVIVAL_BANDS,
      loadBeta,
      checkUpdates,
      requestSessions,
      selectSession,
      showMoreSessions,
      runPluginUpdate,
      resolveAutoLimit,
      showTip,
      hideTip,
    });
  }

  poll().then(schedulePoll);
  requestSessions();
  loadBeta();
  checkUpdates(false);
})();
