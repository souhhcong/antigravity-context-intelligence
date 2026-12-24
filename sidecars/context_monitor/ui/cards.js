// Shareable chart cards: building the SVG, rasterizing it and exporting it.

// ---- Shareable chart cards ------------------------------------------------
// Standalone SVGs built only from chart numbers and model names: never the
// session title, conversation id, paths or file/tool labels. Every colour is
// a literal so the card renders the same outside this page.

const CARD_WIDTH = 640;
const CARD_PAD = 24;
const CARD_FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const CARD_ATTRIBUTION = 'github.com/souhhcong/antigravity-context-intelligence';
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
    title: `${cacheModelLabel({ modelName: ctx.modelName }, snap)} · Cache survival`,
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

$('kv-drops-row')?.addEventListener('click', () => {
  state.dropsOpen = !state.dropsOpen;
  renderDropsList(state.snapshot);
});

for (const btn of document.querySelectorAll('.sec-toggle')) {
  btn.addEventListener('click', () => {
    const section = btn.closest('.collapsible');
    const expanded = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', String(!expanded));
    section.classList.toggle('collapsed', expanded);
  });
}
