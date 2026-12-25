// Prompt-cache view: classifying cache misses, the cache TTL controls and the cache section.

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

/**
 * Call before rebuilding a list: the returned function gives keyboard focus
 * back to the rebuilt row with the same `data-key`, or to `toggle` if that
 * row is gone. It does nothing unless a row had focus.
 */
function keepRowFocus(listEl, toggle) {
  const key = listEl.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
  return () => {
    if (key === undefined) return;
    const row = [...listEl.querySelectorAll('.waste-row')].find((r) => r.type === 'button' && r.dataset.key === key);
    (row || toggle).focus({ preventScroll: true });
  };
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
  const restoreFocus = keepRowFocus(listEl, el);
  listEl.innerHTML = '';
  listEl.classList.toggle('hidden', !open);
  if (!open) return;

  const turnNumbers = new Set((snap.turns || []).filter((t) => !t.isCheckpoint).map((t) => t.turn));
  for (const item of snap.deadWeight.topItems || []) {
    const target = (item.turns || []).find((n) => turnNumbers.has(n));
    const row = document.createElement(target != null ? 'button' : 'div');
    row.className = 'waste-row';
    row.dataset.key = `${item.reason}:${item.detail || item.label}`;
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
  restoreFocus();
}

const DROP_NAMES = {
  ttl_expired: 'TTL expired',
  likely_ttl_expired: 'Likely TTL expired',
  cache_evicted: 'Evicted early?',
  cache_miss: 'Cause unknown',
  prefix_mutated: 'Prefix changed',
};
const DROPS_SHOWN = 8;

/** The Cache drops row's list: the costliest drops, each opening its turn in History. */
function renderDropsList(snap) {
  const rowEl = $('kv-drops-row');
  const listEl = $('drops-list');
  if (!rowEl || !listEl) return;
  const drops = (snap?.turns || [])
    .filter((t) => isCacheDrop(t) && !t.isCheckpoint)
    .sort((a, b) => (b.missedCacheTokens || 0) - (a.missedCacheTokens || 0) || b.turn - a.turn);
  // Counts can come without their turns: nothing to list then.
  rowEl.disabled = !drops.length;
  const open = drops.length > 0 && state.dropsOpen;
  rowEl.setAttribute('aria-expanded', String(open));
  const restoreFocus = keepRowFocus(listEl, rowEl);
  listEl.innerHTML = '';
  listEl.classList.toggle('hidden', !open);
  if (!open) return;

  const manyModels = new Set((snap.turns || []).map((t) => t.modelName).filter(Boolean)).size > 1;
  for (const t of drops.slice(0, DROPS_SHOWN)) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'waste-row';
    row.dataset.turn = String(t.turn);
    row.dataset.key = String(t.turn);
    const mutated = t.cacheEvent === 'prefix_mutated';
    const cause = (mutated ? cacheBreakTitle(t.cacheBreak) : cacheDropTag(t)) || DROP_NAMES[t.cacheEvent];
    row.title = [cause, manyModels ? t.modelName : '', `Show T${t.turn} in History`].filter(Boolean).join(' · ');

    const dot = document.createElement('span');
    dot.className = 'waste-dot';
    dot.dataset.reason = mutated ? 'drop-mutated' : 'drop';

    const name = document.createElement('span');
    name.className = 'waste-name';
    name.textContent = (mutated && t.cacheBreak?.label) || DROP_NAMES[t.cacheEvent];

    const tag = document.createElement('span');
    tag.className = 'waste-tag num';
    tag.textContent = `T${t.turn}`;

    const tok = document.createElement('span');
    tok.className = 'waste-tok num';
    tok.textContent = t.missedCacheTokens > 0 ? fmtTok(t.missedCacheTokens) : '—';

    row.append(dot, name, tag, tok);
    row.addEventListener('click', () => jumpToTurn(t.turn));
    listEl.appendChild(row);
  }
  if (drops.length > DROPS_SHOWN) {
    const more = document.createElement('div');
    more.className = 'waste-more num';
    more.textContent = `+${drops.length - DROPS_SHOWN} smaller, marked in History`;
    listEl.appendChild(more);
  }
  restoreFocus();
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
  // The tab's own click, so whatever opening the tab starts (reading the cost chart) starts here too.
  $('tabbtn-history').click();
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

/** Display label for a model under the Cache group: "{Model Name} (Orchestrator|Executor)" in orchestrated sessions. */
function cacheModelLabel(m, snap) {
  const rawName = String(m?.modelName || '').trim();
  if (!rawName) return 'Model';
  const orchMatch = /^Orchestrator \((.+)\)$/.exec(rawName);
  const baseName = orchMatch ? orchMatch[1].trim() : rawName;
  const planner = snap?.plannerModelName || '';
  const executor = snap?.executorModelName || '';
  const orchestrated = Boolean(planner && executor && planner !== executor);
  if (orchestrated) {
    if (rawName === planner) {
      return baseName && baseName !== 'Orchestrator' ? `${baseName} (Orchestrator)` : rawName;
    }
    if (rawName === executor) {
      return `${baseName} (Executor)`;
    }
  }
  if (orchMatch && baseName) return `${baseName} (Orchestrator)`;
  return rawName;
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
    line.title = `${cacheModelLabel(m, snap)}: ${autoTtlEstimateText(m.ttl)}`;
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
    return { dotClass: 'ttl-dot cold', text: `Cold · ${fmtAgo(ts)}` };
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
  return { dotClass: 'ttl-dot cold', text: `Cold · ${fmtAgo(ts)}` };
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
        ttlWrap.title = m.compacted ? 'Cache reset after compact' : formatTtlTooltip(m.ttl, manualMs, cacheModelLabel(m, snap));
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
      nameText.textContent = cacheModelLabel(m, snap);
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

      block.append(head);
      // A compacted model's row already reads "Reset".
      if (!m.compacted) {
        const sub = document.createElement('div');
        sub.className = 'cache-model-sub';
        sub.textContent = `${fmtTok(m.cachedPrefix)} cached (${Math.round((m.cacheRate || 0) * 100)}%) · ${fmtTok(m.newInput)} new`;
        block.append(sub);
      }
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
  renderDropsList(totalDrops > 0 ? snap : null);

  updateTtlMenuUI(snap);
  renderCacheTTL(snap);
}
