// Hovering and scrubbing the History chart and the survival curve, and redrawing them on resize.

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
