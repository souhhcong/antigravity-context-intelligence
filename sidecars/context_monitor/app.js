(() => {
  const POLL_VISIBLE_MS = 1500;
  const POLL_HIDDEN_MS = 5000;
  const DEFAULT_TTL_MS = 5 * 60 * 1000;
  const LIMIT_STORAGE_KEY = 'agy-ctx-limit';
  const COMPACT_STORAGE_KEY = 'agy-ctx-compact-at';
  const TTL_STORAGE_KEY = 'agy-ctx-ttl';
  const LIMIT_PRESETS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
  const AUTO_TIERS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
  const TTL_PRESETS = new Set(['auto', '300000', '600000', '900000', '1800000', '3600000']);
  const COMPACT_PRESETS = new Set([
    'off',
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
  const initialTab = tabParam === 'history' ? 'history' : tabParam === 'cache' ? 'cache' : 'overview';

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
    convId: '',
    resolvedConvId: '',
    etag: '',
    snapshot: null,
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
    return 'off';
  }

  function saveCompactSetting(val) {
    state.compactSetting = COMPACT_PRESETS.has(val) ? val : 'off';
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
    const base = snap?.modelContextLimit || 200_000;
    const peak = snap?.cache?.peakContext || snap?.currentContext || 0;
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

  function resolveCompactTarget(limit) {
    const s = state.compactSetting;
    if (!s || s === 'off') return null;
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

  function formatCompactLabel() {
    const s = state.compactSetting;
    if (!s || s === 'off') return 'Off';
    if (s.startsWith('pct:')) return `${s.slice(4)}%`;
    return fmtLimit(Number(s));
  }

  function currentConv() {
    return window.sidecar?.conversationId || params.get('conversationId') || '';
  }

  async function fetchContext(convId, etag) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const q = new URLSearchParams();
    if (convId) q.set('conversationId', convId);
    if (etag) q.set('etag', etag);
    const res = await f(`/api/context?${q.toString()}`, { method: 'GET' });
    if (!res.ok) throw new Error(`/api/context: ${res.status}`);
    return res.json();
  }

  function switchTab(tabName) {
    state.tab = tabName === 'history' ? 'history' : tabName === 'cache' ? 'cache' : 'overview';
    const tabs = ['overview', 'history', 'cache'];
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

  function updateLimitMenuUI(snap = state.snapshot) {
    const menu = $('limit-menu');
    const autoLimit = resolveAutoLimit(snap);
    for (const opt of menu.querySelectorAll('.limit-opt')) {
      if (opt.dataset.limit === 'auto') {
        opt.textContent = `Auto (${fmtLimit(autoLimit)})`;
      }
      opt.classList.toggle('active', opt.dataset.limit === state.limitSetting);
    }
  }

  function updateCompactMenuUI() {
    const menu = $('compact-menu');
    for (const opt of menu.querySelectorAll('.limit-opt')) {
      opt.classList.toggle('active', opt.dataset.compact === state.compactSetting);
    }
  }

  function renderCompactControl(ctx, limit) {
    const target = resolveCompactTarget(limit);
    const btn = $('compact-btn');
    const statusEl = $('compact-status');
    const marker = $('compact-marker');

    btn.textContent = formatCompactLabel();
    updateCompactMenuUI();

    if (!target) {
      statusEl.textContent = '';
      statusEl.classList.add('hidden');
      statusEl.classList.remove('reached');
      marker.classList.add('hidden');
      marker.classList.remove('reached');
      return;
    }

    const reached = ctx >= target;
    if (reached) {
      statusEl.textContent = 'Compact ready';
      statusEl.classList.remove('hidden');
      statusEl.classList.add('reached');
    } else {
      statusEl.textContent = '';
      statusEl.classList.add('hidden');
      statusEl.classList.remove('reached');
    }

    if (limit > 0 && target < limit) {
      const pct = Math.min(100, Math.max(0, (target / limit) * 100));
      marker.style.left = `${pct.toFixed(2)}%`;
      marker.title = `Compact alert at ${fmtTok(target)} (${Math.round(pct)}%)`;
      marker.classList.remove('hidden');
      marker.classList.toggle('reached', reached);
    } else {
      marker.classList.add('hidden');
      marker.classList.remove('reached');
    }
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
    const compactTarget = resolveCompactTarget(limit);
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

  function renderWasteHint(snap) {
    const el = $('waste-hint');
    if (!el) return;
    const hint = snap && !snap.compactedPending ? wasteHintText(snap.deadWeight) : null;
    el.textContent = hint ? hint.text : '';
    el.title = hint ? hint.title : '';
    el.classList.toggle('hidden', !hint);
  }

  function renderBreakdown(bd, limit, free) {
    const segBar = $('seg-bar');
    const breakdownEl = $('breakdown');
    segBar.innerHTML = '';
    breakdownEl.innerHTML = '';
    delete segBar.dataset.hover;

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
    breakdownEl.appendChild(freeRow);
  }

  function formatTtlTooltip(ttlProfile, manualMs, modelLabel) {
    if (manualMs > 0) {
      return `Manual ${fmtDurationShort(manualMs)} TTL · Click to change`;
    }
    if (!ttlProfile || ttlProfile.source === 'prior') {
      const n = ttlProfile?.sampleCount || 0;
      return `Default ~5m TTL · learning from your sessions (${n} gap${n === 1 ? '' : 's'} so far)`;
    }
    if (ttlProfile.source === 'lower-bound') {
      return `Warm up to ${fmtDurationShort(ttlProfile.longestWarmMs)} (no cold miss yet) · estimating ~${fmtDurationShort(ttlProfile.ttlMs)}`;
    }
    const who = modelLabel ? ` for ${modelLabel}` : '';
    if (ttlProfile.regime === 'variable') {
      return `Variable LRU cache${who} · warm up to ${fmtDurationShort(ttlProfile.longestWarmMs)}, cold as early as ${fmtDurationShort(ttlProfile.shortestColdMs)} (${ttlProfile.sampleCount} gaps)`;
    }
    const coldPart = ttlProfile.coldCount > 0 && ttlProfile.shortestColdMs > 0
      ? `, cold at ${fmtDurationShort(ttlProfile.shortestColdMs)}`
      : '';
    return `Learned ~${fmtDurationShort(ttlProfile.ttlMs)} TTL${who} (${ttlProfile.sampleCount} gaps · warm up to ${fmtDurationShort(ttlProfile.longestWarmMs)}${coldPart})`;
  }

  function updateTtlMenuUI(snap = state.snapshot) {
    const ttl = snap?.cache?.ttl;
    let autoLabel = 'Auto (Est. 5m)';
    if (ttl?.source === 'learned' && ttl?.regime === 'variable') {
      autoLabel = `Auto (LRU ~${fmtTtlCompact(ttl.ttlMs)})`;
    } else if (ttl?.source === 'learned' || ttl?.source === 'lower-bound') {
      autoLabel = `Auto (Learned ~${fmtTtlCompact(ttl.ttlMs)})`;
    }
    for (const menuId of ['ttl-menu', 'ttl-multi-menu']) {
      const menu = $(menuId);
      if (!menu) continue;
      for (const opt of menu.querySelectorAll('.limit-opt')) {
        if (opt.dataset.ttl === 'auto') {
          opt.textContent = autoLabel;
        }
        opt.classList.toggle('active', opt.dataset.ttl === state.ttlSetting);
      }
    }
    const multiBtn = $('ttl-multi-btn');
    if (multiBtn) {
      multiBtn.textContent = state.ttlSetting === 'auto' ? 'Auto' : fmtTtlCompact(Number(state.ttlSetting));
      multiBtn.title = formatTtlTooltip(ttl, state.ttlSetting !== 'auto' ? Number(state.ttlSetting) : 0, '');
    }
  }

  function formatTTLState({ compacted, turnCount, cachedPrefix, lastTurnMs, allowWarming, ttlProfile }) {
    if (compacted) {
      return { dotClass: 'ttl-dot cold', text: 'Reset' };
    }
    if (allowWarming && (turnCount || 0) <= 1 && (cachedPrefix || 0) === 0) {
      return { dotClass: 'ttl-dot warm', text: 'Warming' };
    }
    const ts = Number(lastTurnMs || 0);
    if (!ts) {
      return { dotClass: 'ttl-dot', text: '—' };
    }
    const elapsedMs = Math.max(0, Date.now() - ts);
    const manualMs = state.ttlSetting !== 'auto' ? Number(state.ttlSetting) : 0;

    if (!manualMs && ttlProfile?.regime === 'variable') {
      const ttlMs = Math.max(1, Number(ttlProfile.ttlMs) || DEFAULT_TTL_MS);
      const k = Math.max(0.5, Number(ttlProfile.sharpness) || 2);
      const prob = 1 / (1 + Math.pow(elapsedMs / ttlMs, k));
      const pct = Math.round(prob * 100);
      if (pct >= 70) {
        return { dotClass: 'ttl-dot warm', text: `~${pct}% warm` };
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
    $('kv-last-out').textContent = fmtTok(cache.lastOutput);
    $('kv-total-out').textContent = fmtTok(cache.totalOutput);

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
      totalCachedEl.title = 'Cumulative cached input tokens read across all turns';
    } else {
      totalCachedRow.classList.add('hidden');
    }

    const ttlExpired = busts.ttlExpired || 0;
    const prefixMutated = busts.prefixMutated || 0;
    const totalDrops = ttlExpired + prefixMutated;
    if (totalDrops > 0) {
      dropsRow.classList.remove('hidden');
      dropsEl.textContent =
        busts.wastedTokens > 0 ? `${totalDrops}× · ${fmtTok(busts.wastedTokens)}` : `${totalDrops}×`;
      const detailParts = [];
      if (ttlExpired > 0) detailParts.push(`${ttlExpired} TTL expired`);
      if (prefixMutated > 0) detailParts.push(`${prefixMutated} prefix mutated`);
      dropsEl.title =
        detailParts.join(', ') +
        (busts.wastedTokens > 0 ? ` · ${fmtTok(busts.wastedTokens)} tokens re-prefilled` : '');
    } else {
      dropsRow.classList.add('hidden');
    }

    updateTtlMenuUI(snap);
    renderCacheTTL(snap);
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
      listEl.appendChild(row);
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
      if (colorMap.has('Orchestrator')) {
        state.chartModelFilter = 'Orchestrator';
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
      secondary.textContent = `~${fmtTok(t.contextTokens)} (${pct}%) · ${fmtSignedTok(t.deltaTokens)} · summary ${fmtTok(t.outputTokens)}`;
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
    } else if (t.cacheEvent === 'ttl_expired') {
      eventTag = t.gapMs != null ? `TTL expired (${fmtDurationShort(t.gapMs)})` : 'TTL expired';
    } else if (t.cacheEvent === 'prefix_mutated') {
      eventTag = t.gapMs != null ? `Prefix mutated (${fmtDurationShort(t.gapMs)})` : 'Prefix mutated';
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
    secondary.textContent = [
      `${fmtTok(t.contextTokens)} (${pct}%)`,
      deltaPart,
      `${cachePct}% cached`,
      `${fmtTok(t.outputTokens)} out`,
      eventTag,
    ]
      .filter(Boolean)
      .join(' · ');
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
    if (compactTarget && compactTarget >= yBottom && compactTarget <= yTop) {
      const cRatio = Math.min(1, Math.max(0, (compactTarget - yBottom) / span));
      const cy = Number((padTop + (1 - cRatio) * usableH).toFixed(2));
      compactLineEl.setAttribute('x1', String(plotLeft));
      compactLineEl.setAttribute('x2', String(plotRight));
      compactLineEl.setAttribute('y1', String(cy));
      compactLineEl.setAttribute('y2', String(cy));
      compactLineEl.classList.remove('hidden');
    } else {
      compactLineEl.classList.add('hidden');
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
      if (maxIdx === 0) {
        addXTick(plotRight, `T${turns[0].turn || 1}`, 'end');
      } else {
        const maxTicks = Math.max(2, Math.min(6, Math.floor(plotW / 48) + 1));
        const niceSteps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500];
        let step = niceSteps[niceSteps.length - 1];
        for (const s of niceSteps) {
          if (Math.ceil(maxIdx / s) <= maxTicks - 1) {
            step = s;
            break;
          }
        }
        // Middle ticks are centred and the last is end-anchored; keep every
        // label clear of its neighbours using an estimated text width.
        const labelOf = (idx) => `T${turns[idx].turn || idx + 1}`;
        const xOf = (idx) => plotLeft + (idx / maxIdx) * plotW;
        const lastLeft = plotRight - axisLabelWidth(labelOf(maxIdx));
        const indices = [0];
        let prevRight = xOf(0) + axisLabelWidth(labelOf(0)) / 2;
        for (let idx = step; idx < maxIdx; idx += step) {
          const half = axisLabelWidth(labelOf(idx)) / 2;
          const tx = xOf(idx);
          if (tx - half >= prevRight + 4 && tx + half <= lastLeft - 4) {
            indices.push(idx);
            prevRight = tx + half;
          }
        }
        indices.push(maxIdx);
        for (let k = 0; k < indices.length; k++) {
          const idx = indices[k];
          const tx = plotLeft + (idx / maxIdx) * plotW;
          const anchor = idx === maxIdx ? 'end' : 'middle';
          addXTick(tx, `T${turns[idx].turn || idx + 1}`, anchor);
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
      const isBust = t?.cacheEvent === 'ttl_expired' || t?.cacheEvent === 'prefix_mutated';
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
    const { survival, ttlProfile, manualMs, effectiveTtlMs, effectiveK } = ctx;

    const metaEl = $('curve-meta');
    if (metaEl) {
      metaEl.textContent =
        survival.totalCalls > 0
          ? `${survival.totalCalls.toLocaleString()} call${survival.totalCalls === 1 ? '' : 's'}`
          : 'Prior · 5m';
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
        const modeTag = ttlProfile.regime === 'variable' ? 'LRU' : ttlProfile.source === 'lower-bound' ? 'lower bound' : 'fixed';
        ttlEl.textContent = `~${fmtDurationShort(ttlProfile.ttlMs)} (${modeTag})`;
      }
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

  function render(snap) {
    state.snapshot = snap;
    const modelEl = $('model-name');
    if (!snap || !snap.hasData) {
      modelEl.textContent = '';
      modelEl.title = '';
      $('empty-state').classList.remove('hidden');
      $('content').classList.add('hidden');
      return;
    }

    $('empty-state').classList.add('hidden');
    $('content').classList.remove('hidden');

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
    $('used-tokens').title = snap.compactedPending
      ? 'Estimated after compaction (exact on next turn)'
      : '';
    const limitBtn = $('limit-btn');
    limitBtn.textContent = fmtLimit(limit);
    limitBtn.title =
      state.limitSetting === 'auto'
        ? `Auto (${fmtLimit(limit)} model max) · Click to change`
        : `Custom limit (${fmtLimit(limit)}) · Click to change`;
    updateLimitMenuUI(snap);

    renderBreakdown(bd, limit, free);
    renderCompactControl(ctx, limit);
    renderBurnHint(snap, limit);
    renderWasteHint(snap);
    renderCacheSection(snap);
    renderHogs(snap);

    const turnStr = String(snap.turnCount || 0);
    $('turn-count').textContent = turnStr;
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
    }
    if (!convId) {
      render(null);
      return;
    }
    try {
      const data = await fetchContext(convId, state.etag);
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
      }
      if (data.etag) state.etag = data.etag;
      if (data.unchanged) return;
      render(data);
    } catch {
      // Keep last good render during transient errors.
    }
  }

  window.sidecar?.onRefresh?.(() => {
    state.etag = '';
    poll();
  });

  function schedulePoll() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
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
  switchTab(state.tab);

  // Collapsible sections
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

  function closeMenus() {
    limitMenu.classList.add('hidden');
    limitBtn.setAttribute('aria-expanded', 'false');
    compactMenu.classList.add('hidden');
    compactBtn.setAttribute('aria-expanded', 'false');
    ttlMenu.classList.add('hidden');
    ttlBtn.setAttribute('aria-expanded', 'false');
    ttlMultiMenu.classList.add('hidden');
    ttlMultiBtn.setAttribute('aria-expanded', 'false');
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
      if (state.snapshot) render(state.snapshot);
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
    if (state.snapshot) render(state.snapshot);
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
    if (state.snapshot) render(state.snapshot);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.limit-wrap')) {
      closeMenus();
    }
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

  setInterval(() => {
    if (!document.hidden && state.snapshot?.hasData) {
      renderCacheTTL(state.snapshot);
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
      if (state.tab === 'cache' && state.snapshot?.hasData) {
        renderCurveNowMarker(state.snapshot);
      }
      poll();
    }
    schedulePoll();
  });

  // Web fonts load as media="print" so they never block first paint; switch
  // them on here instead of an inline onload handler (CSP-safe).
  for (const link of document.querySelectorAll('link[data-async-font]')) {
    link.media = 'all';
  }

  // Test-only seam: the node:test harness passes a hooks object in; browsers never do.
  if (window.__agyCtxTestHooks && typeof window.__agyCtxTestHooks === 'object') {
    Object.assign(window.__agyCtxTestHooks, {
      state,
      poll,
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
      mapGapToX,
      SURVIVAL_BANDS,
    });
  }

  poll().then(schedulePoll);
})();
