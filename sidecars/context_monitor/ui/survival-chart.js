// The Cache tab's survival curve: model tabs, detail box and the now marker.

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
    text.textContent = cacheModelLabel(m, snap);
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
      dotEl.style.background = d.warm ? 'var(--c-curve, var(--c-files))' : 'var(--c-ttl-bust)';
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
  // The curve and its detail dot take the selected model's legend colour.
  $('sec-survival-body')?.style.setProperty('--c-curve', buildModelColorMap(snap).get(ctx.modelName) || 'var(--c-files)');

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
        stroke: 'var(--c-curve, var(--c-files))',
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
