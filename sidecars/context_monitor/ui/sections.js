// Overview sections: output, cost and quota, subagents, context hogs, and the selected turn's details.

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

// "<1%" already reads as approximate, so it takes no tilde.
function fmtQuotaShare(w) {
  const pct = fmtQuotaPct(w.sessionShare);
  return w.source === 'override' || pct.startsWith('<') ? pct : `~${pct}`;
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
    sParts.push(`${fmtQuotaShare(h5)} of 5h limit`);
  }
  if (wk?.sessionShare > 0) {
    sParts.push(`${fmtQuotaShare(wk)} of weekly limit`);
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

const QUOTA_WINDOWS = [
  { key: 'fiveHour', label: '5h quota', durationMs: 5 * 3_600_000 },
  { key: 'weekly', label: 'Weekly quota', durationMs: 7 * 86_400_000 },
];
// Too early in a window, or too little used, a pace is mostly noise.
const PACE_MIN_ELAPSED = 0.1;
const PACE_MIN_USED = 0.02;

/**
 * Where a quota window is heading if use goes on at its average rate since the
 * window opened: the share used by its reset, and when it runs out if that
 * comes first. Null when it is too early to tell. Measured at the reading's
 * own time, so an old reading doesn't look like a slower pace.
 */
function quotaPace(w, durationMs, fetchedAtMs) {
  const used = 1 - w.remainingFraction;
  const startMs = w.resetTimeMs - durationMs;
  const elapsedMs = fetchedAtMs - startMs;
  if (!Number.isFinite(elapsedMs) || elapsedMs > durationMs) return null;
  if (elapsedMs < durationMs * PACE_MIN_ELAPSED || used < PACE_MIN_USED) return null;
  const projected = (used * durationMs) / elapsedMs;
  return { projected, runsOutMs: projected > 1 ? startMs + elapsedMs / used : null };
}

/** Shows the account window closest to running out; the tooltip has both. */
function renderQuotaRow(snap, nowMs = Date.now()) {
  const row = $('quota-row');
  if (!row) return;
  const quota = snap?.cost?.quota;
  let pick = null;
  for (const def of QUOTA_WINDOWS) {
    const w = quota?.[def.key];
    // Past its reset, a reading no longer says what is left.
    if (!w || w.expired || !Number.isFinite(w.remainingFraction)) continue;
    if (Number.isFinite(w.resetTimeMs) && w.resetTimeMs <= nowMs) continue;
    const pace = Number.isFinite(w.resetTimeMs) ? quotaPace(w, def.durationMs, quota.fetchedAtMs) : null;
    const empty = w.remainingFraction <= 0;
    // Used up beats running out, which beats the fuller window.
    const rank = empty ? 3 : pace?.runsOutMs != null ? 2 : 1 - w.remainingFraction;
    if (!pick || rank > pick.rank) pick = { def, w, pace, empty, rank };
  }
  row.classList.toggle('hidden', !pick);
  if (!pick) {
    row.title = '';
    return;
  }
  const { def, w, pace, empty } = pick;
  const left = Math.round(w.remainingFraction * 100);
  const parts = [`${left === 0 && !empty ? '<1' : left}% left`];
  if (Number.isFinite(w.resetTimeMs)) parts.push(`resets in ${fmtResetIn(w.resetTimeMs, nowMs)}`);
  const runsOut = !empty && pace?.runsOutMs != null;
  if (runsOut) {
    parts.push(pace.runsOutMs > nowMs ? `runs out in ~${fmtResetIn(pace.runsOutMs, nowMs)}` : 'about to run out');
  } else if (!empty && pace) {
    parts.push(`on pace for ~${Math.round(pace.projected * 100)}%`);
  }
  $('quota-label').textContent = def.label;
  const val = $('quota-val');
  // In a narrow pane the line may only break after a separator.
  val.textContent = parts.map((p) => p.replaceAll(' ', '\u00a0')).join('\u00a0· ');
  val.classList.toggle('is-short', empty || runsOut);
  row.title = [
    ...quotaTooltipLines(quota),
    ...(pace && !empty ? ['Pace assumes you keep using it at the average rate since this window opened.'] : []),
  ].join('\n');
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
      qParts.push(`${fmtQuotaShare(quota.fiveHour)} 5h`);
    }
    if (quota.weekly?.sessionShare > 0) {
      qParts.push(`${fmtQuotaShare(quota.weekly)} wk`);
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
    ...(cost.pricingProblem ? [cost.pricingProblem] : []),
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
  const restoreFocus = keepRowFocus(listEl, sec.querySelector('.sec-toggle'));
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
    row.dataset.key = it.id;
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
  restoreFocus();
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

function buildModelColorMap(snap, palette = document.documentElement.dataset.theme === 'light' ? MODEL_PALETTE_LIGHT : MODEL_PALETTE_DARK) {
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
