// The context limit and Compact controls, the turns-left estimate, and the burn and waste hints.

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
  // Shifted by the same share of its own width, so it never leaves the bar.
  label.style.transform = `translateX(-${pct.toFixed(2)}%)`;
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
