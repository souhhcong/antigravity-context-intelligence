(() => {
  const POLL_VISIBLE_MS = 1500;
  const POLL_HIDDEN_MS = 5000;
  const CACHE_TTL_MS = 5 * 60 * 1000;
  const LIMIT_STORAGE_KEY = 'agy-ctx-limit';
  const COMPACT_STORAGE_KEY = 'agy-ctx-compact-at';
  const LIMIT_PRESETS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
  const AUTO_TIERS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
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
  const initialTab = params.get('tab') === 'history' ? 'history' : 'overview';

  const state = {
    convId: '',
    resolvedConvId: '',
    etag: '',
    snapshot: null,
    tab: initialTab,
    limitSetting: loadLimitSetting(),
    compactSetting: loadCompactSetting(),
    hoverTurnIdx: null,
    chartModelFilter: null,
    chartPoints: [],
    chartWidth: 320,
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
    state.tab = tabName === 'history' ? 'history' : 'overview';
    const isHistory = state.tab === 'history';
    $('tabbtn-overview').classList.toggle('active', !isHistory);
    $('tabbtn-overview').setAttribute('aria-selected', String(!isHistory));
    $('tabbtn-history').classList.toggle('active', isHistory);
    $('tabbtn-history').setAttribute('aria-selected', String(isHistory));
    $('tab-overview').classList.toggle('hidden', isHistory);
    $('tab-history').classList.toggle('hidden', !isHistory);

    if (isHistory && state.snapshot?.hasData) {
      requestAnimationFrame(() => renderChart(state.snapshot));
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

  function formatTTLState({ compacted, turnCount, cachedPrefix, lastTurnMs, allowWarming }) {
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
    const remMs = CACHE_TTL_MS - elapsedMs;
    if (remMs > 0) {
      const totalSec = Math.ceil(remMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = String(totalSec % 60).padStart(2, '0');
      return {
        dotClass: remMs > 60_000 ? 'ttl-dot warm' : 'ttl-dot expiring',
        text: `~${mins}:${secs} left`,
      };
    }
    const agoMin = Math.max(1, Math.floor(elapsedMs / 60_000));
    return { dotClass: 'ttl-dot cold', text: `Cold · ${agoMin}m ago` };
  }

  function renderCacheTTL(snap = state.snapshot) {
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
        });
        dotEl.className = dotClass;
        textEl.textContent = text;
      }
      return;
    }

    const dotEl = $('kv-ttl-dot');
    const textEl = $('kv-ttl');
    if (!dotEl || !textEl) return;

    if (!snap || !snap.hasData) {
      dotEl.className = 'ttl-dot';
      textEl.textContent = '—';
      return;
    }

    const cache = snap.cache || {};
    const { dotClass, text } = formatTTLState({
      compacted: cache.compacted,
      turnCount: snap.turnCount,
      cachedPrefix: cache.cachedPrefix,
      lastTurnMs: cache.lastTurnMs,
      allowWarming: true,
    });
    dotEl.className = dotClass;
    textEl.textContent = text;
  }

  function renderCacheSection(snap) {
    const cache = snap?.cache || {};
    const models = Array.isArray(cache.models) ? cache.models : [];
    const singleEl = $('cache-single');
    const modelsEl = $('cache-models');

    $('cache-rate').textContent = `${Math.round((cache.cacheRate || 0) * 100)}% cached`;
    $('kv-last-out').textContent = fmtTok(cache.lastOutput);
    $('kv-total-out').textContent = fmtTok(cache.totalOutput);

    if (models.length > 1) {
      singleEl.classList.add('hidden');
      modelsEl.classList.remove('hidden');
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
      modelsEl.innerHTML = '';
      singleEl.classList.remove('hidden');
      $('kv-cached').textContent = fmtTok(cache.cachedPrefix);
      $('kv-new').textContent = fmtTok(cache.newInput);
    }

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

  function renderChartLegend(colorMap) {
    const legendEl = $('chart-legend');
    legendEl.innerHTML = '';
    if (colorMap.size <= 1) {
      state.chartModelFilter = null;
      legendEl.classList.add('hidden');
      return;
    }
    if (state.chartModelFilter && !colorMap.has(state.chartModelFilter)) {
      state.chartModelFilter = null;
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
    const box = $('turn-detail');
    const dotEl = $('turn-detail-dot');
    const titleEl = $('turn-detail-title');
    const secondary = $('turn-detail-secondary');
    const turns = snap?.turns || [];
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
    const deltaPrefix = t.deltaTokens >= 0 ? '+' : '';
    if (t.isCheckpoint) {
      dotEl.classList.add('hidden');
      titleEl.textContent = 'Compacted';
      secondary.textContent = `~${fmtTok(t.contextTokens)} (${pct}%) · ${deltaPrefix}${fmtTok(t.deltaTokens)} · summary ${fmtTok(t.outputTokens)}`;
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

    let deltaPart = `${deltaPrefix}${fmtTok(t.deltaTokens)}`;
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
        deltaPart = `${d >= 0 ? '+' : ''}${fmtTok(d)}`;
      } else if (state.hoverTurnIdx > 0) {
        deltaPart = '';
      }
    }

    const cachePct = Math.round((t.cacheRate || 0) * 100);
    const compactTag = t.compacted ? ' · compacted' : '';
    titleEl.textContent = `Turn ${t.turn}${t.modelName ? ` · ${t.modelName}` : ''}`;
    secondary.textContent =
      [`${fmtTok(t.contextTokens)} (${pct}%)`, deltaPart, `${cachePct}% cached`, `${fmtTok(t.outputTokens)} out`]
        .filter(Boolean)
        .join(' · ') + compactTag;
    box.classList.add('active');
  }

  function renderChart(snap) {
    const turns = snap?.turns || [];
    const chartEl = $('history-chart');
    const areaEl = $('chart-area');
    const compactLineEl = $('chart-compact-line');
    const segsEl = $('chart-segments');
    const dotsEl = $('chart-dots');
    const activeDot = $('chart-active-dot');
    const crosshair = $('chart-crosshair');

    segsEl.innerHTML = '';
    dotsEl.innerHTML = '';
    state.chartPoints = [];

    const colorMap = buildModelColorMap(snap);
    renderChartLegend(colorMap);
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
    const H = 96;
    state.chartWidth = W;
    chartEl.setAttribute('viewBox', `0 0 ${W} ${H}`);
    crosshair.setAttribute('y2', String(H - 6));

    const padX = 6;
    const padTop = 8;
    const padBottom = 6;
    const usableW = W - padX * 2;
    const usableH = H - padTop - padBottom;

    const allItems = turns.map((t, i) => ({
      idx: i,
      x: turns.length === 1 ? padX + usableW : padX + (i / (turns.length - 1)) * usableW,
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
    let minVal = Infinity;
    for (const it of visibleItems) {
      const v = it.turn.contextTokens;
      if (v > maxVal) maxVal = v;
      if (v < minVal) minVal = v;
    }
    const yTop = maxVal * 1.08;
    const yBottom = visibleItems.length > 1 && minVal > maxVal * 0.7 ? Math.max(0, minVal * 0.85) : 0;
    const span = Math.max(yTop - yBottom, 1);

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

    const baseY = H - padBottom;
    if (seriesMap.size <= 1) {
      const lineCmds = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ');
      const areaCmds =
        pts.length === 1
          ? `M${padX} ${pts[0].y} L${pts[0].x} ${pts[0].y} L${pts[0].x} ${baseY} L${padX} ${baseY} Z`
          : `${lineCmds} L${pts[pts.length - 1].x} ${baseY} L${pts[0].x} ${baseY} Z`;
      areaEl.setAttribute('d', areaCmds);
    } else {
      areaEl.setAttribute('d', '');
    }

    const limit = resolveLimit(snap);
    const compactTarget = resolveCompactTarget(limit);
    if (compactTarget && compactTarget >= yBottom && compactTarget <= yTop) {
      const cRatio = Math.min(1, Math.max(0, (compactTarget - yBottom) / span));
      const cy = Number((padTop + (1 - cRatio) * usableH).toFixed(2));
      compactLineEl.setAttribute('x1', String(padX));
      compactLineEl.setAttribute('x2', String(W - padX));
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
        seg.setAttribute('x1', String(padX));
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
      const c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('class', 'chart-dot');
      c.setAttribute('cx', String(p.x));
      c.setAttribute('cy', String(p.y));
      c.setAttribute('r', String(dotR));
      c.setAttribute('fill', p.color);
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
    }
  }

  async function poll() {
    const convId = currentConv();
    if (convId !== state.convId) {
      state.convId = convId;
      state.resolvedConvId = '';
      state.etag = '';
      state.hoverTurnIdx = null;
      state.chartModelFilter = null;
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
          state.chartModelFilter = null;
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

  // Popover menus (limit & autocompact)
  const limitBtn = $('limit-btn');
  const limitMenu = $('limit-menu');
  const compactBtn = $('compact-btn');
  const compactMenu = $('compact-menu');

  function closeMenus() {
    limitMenu.classList.add('hidden');
    limitBtn.setAttribute('aria-expanded', 'false');
    compactMenu.classList.add('hidden');
    compactBtn.setAttribute('aria-expanded', 'false');
  }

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

  setInterval(() => {
    if (!document.hidden && state.snapshot?.hasData) {
      renderCacheTTL(state.snapshot);
    }
  }, 1000).unref?.();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      renderCacheTTL(state.snapshot);
      poll();
    }
    schedulePoll();
  });

  poll().then(schedulePoll);
})();
