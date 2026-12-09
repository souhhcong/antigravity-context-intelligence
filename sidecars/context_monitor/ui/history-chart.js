// The History tab's context chart, and the axis and SVG helpers both charts use.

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
