(() => {
  const POLL_VISIBLE_MS = 1500;
  const POLL_HIDDEN_MS = 5000;
  const CACHE_TTL_MS = 5 * 60 * 1000;
  const LIMIT_STORAGE_KEY = 'agy-ctx-limit';
  const LIMIT_PRESETS = [128_000, 200_000, 250_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
  const AUTO_TIERS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const CATEGORY_MAP = [
    ['files', 'fileReads'],
    ['shell', 'shellCommands'],
    ['web', 'webAndMcp'],
    ['system', 'systemAndTools'],
    ['thinking', 'thinkingAndPlans'],
    ['edits', 'modelAndEdits'],
    ['user', 'userMessages'],
  ];

  const CAT_SHORT = {
    fileReads: 'files',
    shellCommands: 'shell',
    webAndMcp: 'web',
    systemAndTools: 'system',
    thinkingAndPlans: 'thinking',
    modelAndEdits: 'edits',
    userMessages: 'user',
  };

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);

  const state = {
    convId: '',
    etag: '',
    snapshot: null,
    limitSetting: loadLimitSetting(),
    hoverTurnIdx: null,
    chartPoints: [],
    chartWidth: 320,
    pollTimer: null,
  };

  function loadLimitSetting() {
    try {
      const saved = localStorage.getItem(LIMIT_STORAGE_KEY);
      if (saved === 'auto') return 'auto';
      const n = Number(saved);
      if (LIMIT_PRESETS.includes(n)) return String(n);
    } catch {
      // Ignore unavailable storage in restricted origins.
    }
    return 'auto';
  }

  function saveLimitSetting(val) {
    state.limitSetting = val;
    try {
      localStorage.setItem(LIMIT_STORAGE_KEY, val);
    } catch {
      // Ignore unavailable storage.
    }
  }

  function syncScheme() {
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
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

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

  function fmtBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${b} B`;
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

  function setBarSegment(selector, tokens, limit) {
    const el = document.querySelector(selector);
    if (!el) return;
    if (!tokens || tokens <= 0 || !limit || limit <= 0) {
      el.style.width = '0%';
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    const pct = Math.min(100, (tokens / limit) * 100);
    el.style.width = `${pct.toFixed(3)}%`;
  }

  function renderCacheTTL(snap = state.snapshot) {
    const dotEl = $('kv-ttl-dot');
    const textEl = $('kv-ttl');
    if (!dotEl || !textEl) return;

    if (!snap || !snap.hasData) {
      dotEl.className = 'ttl-dot';
      textEl.textContent = '—';
      return;
    }

    const cache = snap.cache || {};
    if ((snap.turnCount || 0) <= 1 && (cache.cachedPrefix || 0) === 0) {
      dotEl.className = 'ttl-dot warm';
      textEl.textContent = 'Warming';
      return;
    }

    const lastMs = Number(cache.lastTurnMs || 0);
    if (!lastMs) {
      dotEl.className = 'ttl-dot';
      textEl.textContent = '—';
      return;
    }

    const elapsedMs = Math.max(0, Date.now() - lastMs);
    const remMs = CACHE_TTL_MS - elapsedMs;
    if (remMs > 0) {
      const totalSec = Math.ceil(remMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = String(totalSec % 60).padStart(2, '0');
      dotEl.className = remMs > 60_000 ? 'ttl-dot warm' : 'ttl-dot expiring';
      textEl.textContent = `~${mins}:${secs} left`;
    } else {
      const agoMin = Math.max(1, Math.floor(elapsedMs / 60_000));
      dotEl.className = 'ttl-dot cold';
      textEl.textContent = `Cold · ${agoMin}m ago`;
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
      listEl.appendChild(row);
    }
  }

  function renderTurnDetail(snap) {
    const box = $('turn-detail');
    const primary = $('turn-detail-primary');
    const secondary = $('turn-detail-secondary');
    const turns = snap?.turns || [];
    if (state.hoverTurnIdx == null || !turns[state.hoverTurnIdx]) {
      primary.textContent = 'Hover a turn for details';
      secondary.textContent = '';
      box.classList.remove('active');
      return;
    }
    const t = turns[state.hoverTurnIdx];
    const limit = resolveLimit(snap);
    const pct = limit > 0 ? ((t.contextTokens / limit) * 100).toFixed(1) : '0.0';
    const deltaPrefix = t.deltaTokens >= 0 ? '+' : '';
    const cachePct = Math.round((t.cacheRate || 0) * 100);
    const compactTag = t.compacted ? ' · compacted' : '';
    primary.textContent = `Turn ${t.turn}${t.modelName ? ` · ${t.modelName}` : ''}`;
    secondary.textContent = `${fmtTok(t.contextTokens)} (${pct}%) · ${deltaPrefix}${fmtTok(t.deltaTokens)} · ${cachePct}% cached · ${fmtTok(t.outputTokens)} out${compactTag}`;
    box.classList.add('active');
  }

  function renderChart(snap) {
    const turns = snap?.turns || [];
    const chartEl = $('history-chart');
    const areaEl = $('chart-area');
    const lineEl = $('chart-line');
    const dotsEl = $('chart-dots');
    const activeDot = $('chart-active-dot');
    const crosshair = $('chart-crosshair');

    dotsEl.innerHTML = '';
    state.chartPoints = [];

    if (!turns.length) {
      areaEl.setAttribute('d', '');
      lineEl.setAttribute('d', '');
      activeDot.classList.add('hidden');
      crosshair.classList.add('hidden');
      return;
    }

    const W = Math.max(180, Math.round(chartEl.clientWidth || state.chartWidth || 320));
    const H = 88;
    state.chartWidth = W;
    chartEl.setAttribute('viewBox', `0 0 ${W} ${H}`);
    crosshair.setAttribute('y2', String(H - 6));

    const padX = 6;
    const padTop = 8;
    const padBottom = 6;
    const usableW = W - padX * 2;
    const usableH = H - padTop - padBottom;

    let maxVal = 1;
    let minVal = Infinity;
    for (const t of turns) {
      if (t.contextTokens > maxVal) maxVal = t.contextTokens;
      if (t.contextTokens < minVal) minVal = t.contextTokens;
    }
    const yTop = maxVal * 1.08;
    const yBottom = turns.length > 1 && minVal > maxVal * 0.7 ? Math.max(0, minVal * 0.85) : 0;
    const span = Math.max(yTop - yBottom, 1);

    const pts = turns.map((t, i) => {
      const x = turns.length === 1 ? padX + usableW : padX + (i / (turns.length - 1)) * usableW;
      const ratio = Math.min(1, Math.max(0, (t.contextTokens - yBottom) / span));
      const y = padTop + (1 - ratio) * usableH;
      return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)), idx: i };
    });
    state.chartPoints = pts;

    const lineCmds = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ');
    const baseY = H - padBottom;
    const areaCmds =
      pts.length === 1
        ? `M${padX} ${pts[0].y} L${pts[0].x} ${pts[0].y} L${pts[0].x} ${baseY} L${padX} ${baseY} Z`
        : `${lineCmds} L${pts[pts.length - 1].x} ${baseY} L${pts[0].x} ${baseY} Z`;

    lineEl.setAttribute('d', pts.length === 1 ? `M${padX} ${pts[0].y} L${pts[0].x} ${pts[0].y}` : lineCmds);
    areaEl.setAttribute('d', areaCmds);

    const dotR = pts.length <= 24 ? 2.4 : pts.length <= 45 ? 1.9 : 1.5;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('class', 'chart-dot');
      c.setAttribute('cx', String(p.x));
      c.setAttribute('cy', String(p.y));
      c.setAttribute('r', String(dotR));
      dotsEl.appendChild(c);
    }

    const focusIdx = state.hoverTurnIdx != null && pts[state.hoverTurnIdx] ? state.hoverTurnIdx : pts.length - 1;
    const fp = pts[focusIdx];
    activeDot.setAttribute('cx', String(fp.x));
    activeDot.setAttribute('cy', String(fp.y));
    activeDot.setAttribute('r', '4');
    activeDot.classList.remove('hidden');

    if (state.hoverTurnIdx != null && pts[state.hoverTurnIdx]) {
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
    const limitBtn = $('limit-btn');
    limitBtn.textContent = fmtLimit(limit);
    limitBtn.title =
      state.limitSetting === 'auto'
        ? `Auto (${fmtLimit(limit)} model max) · Click to change`
        : state.limitSetting === '250000'
          ? 'Autocompact target (250K) · Click to change'
          : `Custom limit (${fmtLimit(limit)}) · Click to change`;
    updateLimitMenuUI(snap);

    for (const [shortKey, dataKey] of CATEGORY_MAP) {
      const val = bd[dataKey] || 0;
      setBarSegment(`.seg-${shortKey}`, val, limit);
      $(`val-${shortKey}`).textContent = fmtTok(val);
      $(`pct-${shortKey}`).textContent = fmtPct(val, limit);
    }
    $('val-free').textContent = fmtTok(free);
    $('pct-free').textContent = fmtPct(free, limit);

    const cache = snap.cache || {};
    $('cache-rate').textContent = `${Math.round((cache.cacheRate || 0) * 100)}% cached`;
    $('kv-cached').textContent = fmtTok(cache.cachedPrefix);
    renderCacheTTL(snap);
    $('kv-new').textContent = fmtTok(cache.newInput);
    $('kv-last-out').textContent = fmtTok(cache.lastOutput);
    $('kv-peak').textContent = `${fmtTok(cache.peakContext)} (${fmtPct(cache.peakContext, limit)})`;
    $('kv-total-out').textContent = fmtTok(cache.totalOutput);
    $('kv-transcript').textContent = fmtBytes(cache.transcriptBytes);

    renderHogs(snap);

    $('turn-count').textContent = String(snap.turnCount || 0);
    if (state.hoverTurnIdx != null && state.hoverTurnIdx >= (snap.turns?.length || 0)) {
      state.hoverTurnIdx = null;
    }
    renderTurnDetail(snap);
    renderChart(snap);
  }

  async function poll() {
    const convId = currentConv();
    if (convId !== state.convId) {
      state.convId = convId;
      state.etag = '';
      state.hoverTurnIdx = null;
    }
    if (!convId) {
      render(null);
      return;
    }
    try {
      const data = await fetchContext(convId, state.etag);
      if (data.etag) state.etag = data.etag;
      if (data.unchanged) return;
      render(data);
    } catch {
      // Keep last good render during transient errors.
    }
  }

  function schedulePoll() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    const delay = document.hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS;
    state.pollTimer = setTimeout(async () => {
      await poll();
      schedulePoll();
    }, delay);
  }

  // Breakdown <-> segment bar linked hover
  const segBar = $('seg-bar');
  for (const row of document.querySelectorAll('.bd-row[data-cat]')) {
    const cat = row.dataset.cat;
    if (cat === 'free') continue;
    row.addEventListener('mouseenter', () => {
      segBar.dataset.hover = cat;
      row.classList.add('is-hover');
    });
    row.addEventListener('mouseleave', () => {
      delete segBar.dataset.hover;
      row.classList.remove('is-hover');
    });
  }
  for (const seg of document.querySelectorAll('.seg[data-cat]')) {
    const cat = seg.dataset.cat;
    seg.addEventListener('mouseenter', () => {
      segBar.dataset.hover = cat;
      document.querySelector(`.bd-row[data-cat="${cat}"]`)?.classList.add('is-hover');
    });
    seg.addEventListener('mouseleave', () => {
      delete segBar.dataset.hover;
      document.querySelector(`.bd-row[data-cat="${cat}"]`)?.classList.remove('is-hover');
    });
  }

  // Collapsible sections
  for (const btn of document.querySelectorAll('.sec-toggle')) {
    btn.addEventListener('click', () => {
      const section = btn.closest('.collapsible');
      const expanded = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!expanded));
      section.classList.toggle('collapsed', expanded);
    });
  }

  // Limit selector popover
  const limitBtn = $('limit-btn');
  const limitMenu = $('limit-menu');
  limitBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = limitMenu.classList.contains('hidden');
    limitMenu.classList.toggle('hidden', !opening);
    limitBtn.setAttribute('aria-expanded', String(opening));
    updateLimitMenuUI();
  });
  limitMenu.addEventListener('click', (e) => {
    const opt = e.target.closest('.limit-opt');
    if (!opt) return;
    saveLimitSetting(opt.dataset.limit || 'auto');
    limitMenu.classList.add('hidden');
    limitBtn.setAttribute('aria-expanded', 'false');
    if (state.snapshot) render(state.snapshot);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.limit-wrap')) {
      limitMenu.classList.add('hidden');
      limitBtn.setAttribute('aria-expanded', 'false');
    }
  });

  // Interactive sparkline hover & responsive resize
  const chart = $('history-chart');
  const chartWrap = chart.parentElement;
  if (typeof ResizeObserver !== 'undefined' && chartWrap) {
    new ResizeObserver(() => {
      if (!state.snapshot) return;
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
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d = Math.abs(pts[i].x - relX);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (state.hoverTurnIdx !== bestIdx) {
      state.hoverTurnIdx = bestIdx;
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
