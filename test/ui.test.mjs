import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSurvivalSummary } from '../sidecars/context_monitor/parser/prompt-cache.mjs';
import { pageSessionChoices } from '../sidecars/context_monitor/parser/sessions.mjs';
import { parseTranscript } from '../sidecars/context_monitor/parser/analyze.mjs';
import { bootApp, flush, key, pointer, texts, uiScripts } from './helpers/dom.mjs';
import { repoDir } from './helpers/zip.mjs';

// Boots the pane's real scripts (ui/) against the real index.html in a tiny fake DOM
// (test/helpers/dom.mjs) and checks what it draws.

const CONV = 'aaaaaaaa-1111-2222-3333-444444444444';
const DARK_AMBER = '#f59e0b';
const DARK_BLUE = '#4c8bf5';
const DARK_ORANGE = '#f97316';

function turn(n, ctx, extra = {}) {
  return {
    turn: n,
    modelName: 'Gemini 4 Hydrogen',
    model: 'gemini-4-hydrogen-high',
    contextTokens: ctx,
    cacheReadTokens: Math.round(ctx * 0.8),
    newInputTokens: Math.round(ctx * 0.2),
    outputTokens: 400,
    deltaTokens: 0,
    cacheRate: 0.8,
    compacted: false,
    cacheEvent: null,
    gapMs: null,
    missedCacheTokens: 0,
    ...extra,
  };
}

function snap({ turns, survival, ttl, models, lastTurnMs = Date.now() - 60_000, compacted = false, ...rest } = {}) {
  const ts = turns || [turn(1, 10_000), turn(2, 20_000), turn(3, 40_000)];
  const last = ts[ts.length - 1];
  return {
    conversationId: CONV,
    etag: `e-${Math.random()}`,
    hasData: true,
    rawModel: 'gemini-4-hydrogen-high',
    modelName: 'Gemini 4 Hydrogen',
    plannerModelName: '',
    executorModelName: '',
    modelContextLimit: 1_000_000,
    currentContext: last.contextTokens,
    compactedPending: Boolean(last.isCheckpoint),
    breakdown: { systemPrompt: 5_000, files: last.contextTokens - 5_000 },
    cache: {
      cachedPrefix: last.cacheReadTokens,
      newInput: last.newInputTokens,
      cacheRate: last.cacheRate,
      lastOutput: 400,
      peakContext: Math.max(...ts.map((t) => t.contextTokens)),
      totalOutput: 1200,
      totalCacheRead: 50_000,
      busts: { ttlExpired: 0, prefixMutated: 0, wastedTokens: 0 },
      ttl: ttl || { ttlMs: 300_000, source: 'prior', regime: 'fixed', sharpness: 8, sampleCount: 0, warmCount: 0, coldCount: 0, longestWarmMs: 0, shortestColdMs: 0, points: [] },
      survival: survival || buildSurvivalSummary([]),
      lastTurnMs,
      compacted,
      models: models || [],
    },
    topHogs: [],
    turnCount: ts.filter((t) => !t.isCheckpoint).length,
    turns: ts,
    ...rest,
  };
}

function orchestratorSnap(count = 6) {
  const turns = [];
  for (let i = 1; i <= count; i++) {
    const orch = i % 2 === 1;
    turns.push(
      turn(i, 10_000 * i, {
        modelName: orch ? 'Orchestrator' : 'Gemini 4 Hydrogen',
        model: orch ? 'gemini-4-neon-high' : 'gemini-4-hydrogen-high',
      }),
    );
  }
  return snap({
    turns,
    rawModel: 'gemini-4-hydrogen-high',
    modelName: 'Orchestrator · Hydrogen',
    plannerModelName: 'Orchestrator',
    executorModelName: 'Gemini 4 Hydrogen',
  });
}

const historyQuery = `?conversationId=${CONV}&tab=history`;
const cacheQuery = `?conversationId=${CONV}&tab=cache`;

test('niceAxisMax rounds up to a readable axis top and fmtAxisTok labels it compactly', async () => {
  const { hooks } = await bootApp();
  const { niceAxisMax, fmtAxisTok } = hooks;
  assert.equal(niceAxisMax(0), 100);
  assert.equal(niceAxisMax(NaN), 100);
  assert.equal(niceAxisMax(106), 120);
  assert.equal(niceAxisMax(2_100), 2_500);
  assert.equal(niceAxisMax(42_400), 50_000);
  assert.equal(niceAxisMax(95_000), 100_000);
  assert.equal(niceAxisMax(910_000), 1_000_000);
  assert.equal(niceAxisMax(1_000_000), 1_000_000);

  assert.equal(fmtAxisTok(0), '0');
  assert.equal(fmtAxisTok(-5), '0');
  assert.equal(fmtAxisTok(500), '500');
  assert.equal(fmtAxisTok(1_500), '1.5K');
  assert.equal(fmtAxisTok(12_000), '12K');
  assert.equal(fmtAxisTok(25_000), '25K');
  assert.equal(fmtAxisTok(1_000_000), '1M');
  assert.equal(fmtAxisTok(1_250_000), '1.3M');
});

test('renderChart draws Y/X axis ticks and tints the single-series gradient', async () => {
  const app = await bootApp({ snapshot: snap(), search: historyQuery });
  const grid = texts(app.$('chart-grid'));
  assert.deepEqual(grid, ['50K', '25K', '0']); // 40K * 1.06 → nice 50K
  assert.deepEqual(texts(app.$('chart-axis')), ['T1', 'T2', 'T3']);
  assert.equal(app.$('chart-legend').classList.contains('hidden'), true);
  assert.equal(app.hooks.state.chartModelFilter, undefined);

  const stops = app.doc.querySelectorAll('#ctx-area-grad stop');
  assert.equal(stops.length, 2);
  for (const s of stops) assert.equal(s.style.stopColor, DARK_BLUE);
  assert.match(app.$('chart-area').getAttribute('d'), /^M36 .* Z$/);
  assert.equal(app.$('chart-segments').children.length, 2);
  assert.equal(app.$('chart-dots').children.length, 3);
  assert.equal(app.$('chart-active-dot').classList.contains('hidden'), false);
  assert.equal(app.$('chart-crosshair').classList.contains('hidden'), true);
});

test('renderChart thins X ticks on long sessions and keeps the last turn label', async () => {
  const turns = Array.from({ length: 120 }, (_, i) => turn(i + 1, 1_000 * (i + 1)));
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  const labels = texts(app.$('chart-axis'));
  assert.equal(labels[0], 'T1');
  assert.equal(labels[labels.length - 1], 'T120');
  assert.ok(labels.length <= 6, `at most 6 ticks, got ${labels.length}`);
  // Each label after the first is a multiple of a nice step.
  const nums = labels.slice(1, -1).map((l) => Number(l.slice(1)) - 1);
  const step = nums[0];
  assert.ok([1, 2, 5, 10, 20, 25, 50].includes(step));
  for (const n of nums) assert.equal(n % step, 0);
  // Long series use the smallest dot radius.
  assert.equal(app.$('chart-dots').children[0].getAttribute('r'), '1.5');
});

test('renderChart handles a single turn: one end-anchored tick and a flat line from the left edge', async () => {
  const app = await bootApp({ snapshot: snap({ turns: [turn(1, 12_000)] }), search: historyQuery });
  const axisTexts = app.$('chart-axis').querySelectorAll('text');
  assert.equal(axisTexts.length, 1);
  assert.equal(axisTexts[0].textContent, 'T1');
  assert.equal(axisTexts[0].getAttribute('text-anchor'), 'end');
  const segs = app.$('chart-segments').children;
  assert.equal(segs.length, 1);
  assert.equal(segs[0].getAttribute('x1'), '36');
  assert.equal(segs[0].getAttribute('x2'), String(320 - 8));
  assert.match(app.$('chart-area').getAttribute('d'), /^M36 [\d.]+ L312 /);
});

test('renderChart draws a pending checkpoint as an amber compact segment with its own detail', async () => {
  const turns = [
    turn(1, 100_000),
    turn(2, 180_000),
    { ...turn(3, 30_000), modelName: '', model: '', isCheckpoint: true, compacted: true, cacheEvent: 'compacted', deltaTokens: -150_000, outputTokens: 8_000 },
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  const segs = app.$('chart-segments').children;
  const compactSeg = segs.find((s) => s.getAttribute('class') === 'chart-seg chart-seg-compact');
  assert.ok(compactSeg, 'compact segment drawn');
  assert.equal(compactSeg.getAttribute('stroke'), DARK_AMBER);
  // The active dot sits on the checkpoint (the last point) in amber.
  assert.equal(app.$('chart-active-dot').getAttribute('fill'), DARK_AMBER);

  pointer(app.$('history-chart'), 'pointermove', 400);
  assert.equal(app.hooks.state.hoverTurnIdx, 2);
  assert.equal(app.$('turn-detail-title').textContent, 'Compacted');
  assert.match(app.$('turn-detail-secondary').textContent, /^~30\.0K \(3\.0%\) · -150\.0K · summary 8\.0K$/);
});

test('hovering a turn fills the turn detail and pointerleave clears it', async () => {
  const turns = [
    turn(1, 10_000),
    turn(2, 20_000, { deltaTokens: 10_000 }),
    turn(3, 15_000, { deltaTokens: -5_000, cacheEvent: 'ttl_expired', gapMs: 400_000, cacheRate: 0 }),
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  const chart = app.$('history-chart');
  pointer(chart, 'pointermove', 170);
  assert.equal(app.$('turn-detail-title').textContent, 'Turn 2 · Gemini 4 Hydrogen');
  assert.equal(app.$('turn-detail-secondary').textContent, '20.0K (2.0%) · +10.0K · 80% cached · 400 out');
  assert.equal(app.$('chart-crosshair').classList.contains('hidden'), false);

  pointer(chart, 'pointermove', 319);
  assert.match(app.$('turn-detail-secondary').textContent, /TTL expired \(6m 40s\)$/);
  // Cache-bust turns render as hollow bust dots.
  assert.equal(app.$('chart-dots').children[2].getAttribute('data-bust'), 'ttl_expired');

  pointer(chart, 'pointerleave', 0);
  assert.equal(app.hooks.state.hoverTurnIdx, null);
  assert.equal(app.$('turn-detail-title').textContent, 'Hover a turn for details');
});

test('multi-model sessions isolate the Orchestrator by default; toggling it off persists across polls', async () => {
  const app = await bootApp({ snapshot: orchestratorSnap(6), search: historyQuery });
  const legend = app.$('chart-legend');
  assert.equal(legend.classList.contains('hidden'), false);
  const pills = legend.querySelectorAll('.legend-item');
  assert.deepEqual(pills.map((p) => p.textContent), ['Orchestrator', 'Gemini 4 Hydrogen']);
  assert.equal(pills[0].getAttribute('aria-pressed'), 'true');
  assert.ok(pills[1].classList.contains('is-dimmed'));
  assert.equal(app.hooks.state.chartModelFilter, 'Orchestrator');
  assert.deepEqual(app.hooks.state.chartPoints.map((p) => p.idx), [0, 2, 4]);
  // One series → gradient tinted to the Orchestrator colour.
  for (const s of app.doc.querySelectorAll('#ctx-area-grad stop')) assert.equal(s.style.stopColor, DARK_BLUE);

  // Click the active pill: show all models (explicit null, not undefined).
  legend.querySelectorAll('.legend-item')[0].click();
  assert.equal(app.hooks.state.chartModelFilter, null);
  assert.equal(app.hooks.state.chartPoints.length, 6);
  // Two series → no shared area fill.
  assert.equal(app.$('chart-area').getAttribute('d'), '');
  for (const s of app.doc.querySelectorAll('#ctx-area-grad stop')) assert.equal(s.style.stopColor, '');
  const strokes = new Set(app.$('chart-segments').children.map((s) => s.getAttribute('stroke')));
  assert.deepEqual([...strokes].sort(), [DARK_BLUE, DARK_ORANGE].sort());

  // A new turn arrives: the user's "show all" choice survives the re-render.
  app.setSnapshot(orchestratorSnap(7));
  await app.pollNow();
  assert.equal(app.hooks.state.chartModelFilter, null);
  assert.equal(app.hooks.state.chartPoints.length, 7);
  assert.ok(app.$('chart-legend').querySelectorAll('.legend-item').every((p) => p.getAttribute('aria-pressed') === 'false'));

  // Isolating the executor drops a hovered Orchestrator turn.
  pointer(app.$('history-chart'), 'pointermove', 36);
  assert.equal(app.hooks.state.hoverTurnIdx, 0);
  app.$('chart-legend').querySelectorAll('.legend-item')[1].click();
  assert.equal(app.hooks.state.chartModelFilter, 'Gemini 4 Hydrogen');
  assert.equal(app.hooks.state.hoverTurnIdx, null);

  // Named Orchestrator (<model>) sessions isolate by default too.
  const named = orchestratorSnap(6);
  for (const t of named.turns) {
    if (t.modelName === 'Orchestrator') t.modelName = 'Orchestrator (Gemini 4 Neon)';
  }
  named.plannerModelName = 'Orchestrator (Gemini 4 Neon)';
  const namedApp = await bootApp({ snapshot: named, search: historyQuery });
  assert.equal(namedApp.hooks.state.chartModelFilter, 'Orchestrator (Gemini 4 Neon)');
});

test('plan/execute sessions without an Orchestrator default to the planner model', async () => {
  const turns = [
    turn(1, 10_000, { modelName: 'Claude Sonnet 4.5' }),
    turn(2, 20_000, { modelName: 'Gemini 4 Hydrogen' }),
  ];
  const app = await bootApp({
    snapshot: snap({ turns, plannerModelName: 'Claude Sonnet 4.5', executorModelName: 'Gemini 4 Hydrogen' }),
    search: historyQuery,
  });
  assert.equal(app.hooks.state.chartModelFilter, 'Claude Sonnet 4.5');

  // Same names without a plan/execute split → show everything.
  const app2 = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  assert.equal(app2.hooks.state.chartModelFilter, null);
});

test('mapGapToX is piecewise: linear inside each band, >15m pinned to the overflow column', async () => {
  const { hooks } = await bootApp();
  const { mapGapToX, SURVIVAL_BANDS } = hooks;
  const L = 30;
  const W = 284;
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
  close(mapGapToX(0, L, W), L);
  close(mapGapToX(-10, L, W), L);
  close(mapGapToX('junk', L, W), L);
  close(mapGapToX(30_000, L, W), L + 0.0575 * W);
  close(mapGapToX(60_000, L, W), L + 0.115 * W);
  close(mapGapToX(300_000, L, W), L + 0.575 * W);
  close(mapGapToX(450_000, L, W), L + (0.575 + 0.5 * 0.14) * W);
  close(mapGapToX(899_999, L, W), L + (0.715 + (299_999 / 300_000) * 0.14) * W);
  close(mapGapToX(900_000, L, W), L + 0.94 * W);
  close(mapGapToX(86_400_000, L, W), L + 0.94 * W);
  // Bands tile [0, 1] in order with only the overflow gap between 10–15m and >15m.
  for (let i = 1; i < 7; i++) assert.equal(SURVIVAL_BANDS[i].startFrac, SURVIVAL_BANDS[i - 1].endFrac);
  assert.ok(SURVIVAL_BANDS[7].startFrac > SURVIVAL_BANDS[6].endFrac);
});

function survivalFixture() {
  const now = Date.now();
  const ev = (gapMs, warm, extra = {}) => ({
    modelKey: 'gemini-4-hydrogen',
    gapMs,
    warm,
    retention: warm ? 0.95 : 0.02,
    observedAtMs: now - gapMs,
    ...extra,
  });
  return buildSurvivalSummary([
    ev(130_000, true),
    ev(150_000, true),
    ev(170_000, true),
    ev(175_000, false),
    ev(20_000, true),
    ev(1_200_000, false),
    { ...ev(200_000, false), effortSwitch: true, fromEffort: 'high', toEffort: 'low', missedTokens: 9_000, idleMs: 190_000 },
    { ...ev(1_000_000, false), effortSwitch: true, fromEffort: 'low', toEffort: 'high' },
  ]);
}

test('survival chart: bins report "x hits, y misses" on hover and empty bins say so', async () => {
  const survival = survivalFixture();
  const app = await bootApp({ snapshot: snap({ survival }), search: cacheQuery });
  const svg = app.$('curve-chart');
  const geom = app.hooks.state.curvePlotGeom;
  assert.deepEqual({ ...geom }, { plotLeft: 30, plotRight: 314, plotW: 284, padTop: 14, baseY: 128, usableH: 114 });
  assert.equal(app.$('curve-stat-calls').textContent, '6');

  // Middle of the 2–3m band, between the hit row and the miss row (no dot there).
  const xBin = geom.plotLeft + ((0.23 + 0.345) / 2) * geom.plotW;
  pointer(svg, 'pointermove', xBin, 70);
  assert.equal(app.hooks.state.curveHoverBinIdx, 2);
  assert.equal(app.$('curve-detail-title').textContent, '2–3m interval');
  assert.equal(app.$('curve-detail-secondary').textContent, '3 hits, 1 miss');
  assert.ok(app.$('curve-overflow-bg').querySelector('.curve-bin-active'), 'active bin highlighted');
  assert.equal(app.$('curve-crosshair').classList.contains('hidden'), false);

  const xEmpty = geom.plotLeft + ((0.715 + 0.855) / 2) * geom.plotW;
  pointer(svg, 'pointermove', xEmpty, 70);
  assert.equal(app.$('curve-detail-title').textContent, '10–15m interval');
  assert.equal(app.$('curve-detail-secondary').textContent, 'No calls in this interval yet');

  // The step line covers bins with data, and each wide-enough bin gets a % label.
  assert.notEqual(app.$('curve-step-line').getAttribute('d'), '');
  assert.ok(texts(app.$('curve-bin-labels')).includes('75%'));
  assert.ok(texts(app.$('curve-bin-labels')).includes('1 miss'));
  assert.deepEqual(texts(app.$('curve-axis')), ['0', '1', '2', '3', '4', '5', '10', '15', '>15m']);

  pointer(svg, 'pointerleave', 0, 0);
  assert.equal(app.hooks.state.curveHoverBinIdx, null);
  assert.equal(app.$('curve-crosshair').classList.contains('hidden'), true);
});

test('survival chart: effort switches draw diamonds (<15m only) and hover describes them', async () => {
  const survival = survivalFixture();
  const app = await bootApp({ snapshot: snap({ survival }), search: cacheQuery });
  const diamonds = app.$('curve-obs').querySelectorAll('.curve-obs-effort');
  assert.equal(diamonds.length, 1, 'the >15m switch is off-chart');
  const geom = app.hooks.state.curvePlotGeom;
  const x = app.hooks.mapGapToX(200_000, geom.plotLeft, geom.plotW);
  pointer(app.$('curve-chart'), 'pointermove', x, geom.baseY);
  assert.equal(app.$('curve-detail-title').textContent, 'Effort switch · high → low');
  assert.equal(app.$('curve-detail-secondary').textContent, '3m 20s elapsed · 3m 10s idle · missed (9.0K)');
  const callout = app.$('curve-callouts');
  assert.equal(callout.classList.contains('hidden'), false);
  assert.match(callout.textContent, /^2 effort switches \(.* → .*\) · excluded from curve$/);
  assert.match(app.$('curve-stat-range').title, /2 effort switches/);
});

test('survival chart: idle detail shows the live "Now" warm probability', async () => {
  const ttl = { ttlMs: 300_000, source: 'learned', regime: 'fixed', sharpness: 8, sampleCount: 9, warmCount: 6, coldCount: 3, longestWarmMs: 280_000, shortestColdMs: 320_000, points: [] };
  const app = await bootApp({ snapshot: snap({ ttl, lastTurnMs: Date.now() - 300_000 }), search: cacheQuery });
  assert.equal(app.$('curve-detail-title').textContent, 'Now · 5m elapsed');
  assert.equal(app.$('curve-detail-secondary').textContent, '~50% warm');
  assert.equal(app.$('curve-now-line').getAttribute('class'), 'curve-now-line is-expiring');
  assert.equal(app.$('curve-stat-ttl').textContent, '~5m (fixed)');
  assert.equal(app.$('curve-stat-ttl').parentElement.title, 'Cache usually lasts ~5m after a turn. Reply within that to reuse it; after, the next turn re-reads the whole context at full price. Learned from 9 pauses.');

  const variable = { ...ttl, regime: 'variable', ttlMs: 859_000 };
  const v = await bootApp({ snapshot: snap({ ttl: variable, lastTurnMs: Date.now() - 300_000 }), search: cacheQuery });
  assert.equal(v.$('curve-stat-ttl').textContent, '~14m 19s');
  assert.match(v.$('curve-stat-ttl').parentElement.title, /^Cache usually lasts ~14m after a turn\..* Varies: .* Learned from 9 pauses\.$/);
  assert.equal(app.$('curve-stat-range').textContent, 'warm ≤ 4m 40s · cold ≥ 5m 20s');

  const fresh = await bootApp({ snapshot: snap({ ttl, lastTurnMs: Date.now() - 10_000 }), search: cacheQuery });
  assert.equal(fresh.$('curve-detail-secondary').textContent, '~100% warm');
  assert.equal(fresh.$('curve-now-line').getAttribute('class'), 'curve-now-line');
});

test('Overview: a single uncached turn shows Warming only until its TTL runs out', async () => {
  const firstTurn = (idleMs) => snap({ turns: [turn(1, 10_000, { cacheReadTokens: 0, cacheRate: 0 })], lastTurnMs: Date.now() - idleMs });
  const fresh = await bootApp({ snapshot: firstTurn(60_000) });
  assert.equal(fresh.$('ttl-btn').textContent, 'Warming');
  assert.equal(fresh.$('kv-ttl-dot').className, 'ttl-dot warm');

  const stale = await bootApp({ snapshot: firstTurn(20 * 60_000) });
  assert.equal(stale.$('ttl-btn').textContent, 'Cold · 20m ago');
  assert.equal(stale.$('kv-ttl-dot').className, 'ttl-dot cold');

  const old = await bootApp({ snapshot: firstTurn(26_425 * 60_000) });
  assert.equal(old.$('ttl-btn').textContent, 'Cold · 18d ago');
});

test('survival chart: prior and compacted states', async () => {
  const app = await bootApp({ snapshot: snap({ compacted: true }), search: cacheQuery });
  assert.equal(app.$('curve-stat-calls').textContent, '—');
  assert.equal(app.$('curve-stat-ttl').textContent, 'Default 5m');
  assert.equal(app.$('curve-stat-range').textContent, '—');
  assert.equal(app.$('curve-detail-title').textContent, 'Cache reset after compact');
  assert.equal(app.$('curve-detail-secondary').textContent, '');
  assert.equal(app.$('curve-step-line').getAttribute('d'), '');
  assert.equal(app.$('curve-now-line').classList.contains('hidden'), true);
  assert.equal(app.$('curve-callouts').classList.contains('hidden'), true);

  // Snapshot with no survival data at all still renders the empty curve.
  const bare = snap();
  delete bare.cache.survival;
  delete bare.cache.ttl;
  const app2 = await bootApp({ snapshot: bare, search: cacheQuery });
  assert.equal(app2.$('curve-stat-calls').textContent, '—');
  assert.equal(app2.$('curve-stat-ttl').textContent, 'Default 5m');
});

test('polling sends the etag back and skips re-render on unchanged', async () => {
  let n = 0;
  const first = snap();
  const app = await bootApp({
    respond: (q) => {
      n += 1;
      return q.etag === first.etag ? { conversationId: CONV, unchanged: true, etag: first.etag } : first;
    },
  });
  assert.equal(app.requests[0].conversationId, CONV);
  assert.equal(app.requests[0].etag, undefined);
  assert.ok(app.timeouts.some((t) => t.ms === 1500), 'visible poll scheduled');
  assert.equal(app.$('used-tokens').textContent, '40.0K');
  app.$('used-tokens').textContent = 'sentinel';
  await app.pollNow();
  assert.equal(app.requests[1].etag, first.etag);
  assert.equal(app.$('used-tokens').textContent, 'sentinel', 'unchanged reply does not re-render');
  assert.equal(n, 2);
});

// A context fetch whose replies the test releases by hand: `stall()` makes the
// next request hang until `pending[i].settle(data)` (or forever).
function manualContextFetch() {
  const pending = [];
  const signals = [];
  let next = null;
  const fetch = async (url, init = {}) => {
    if (!url.startsWith('/api/context')) return { ok: false, status: 404, json: async () => ({}) };
    signals.push(init.signal);
    if (next) {
      const data = next;
      next = null;
      return { ok: true, status: 200, json: async () => structuredClone(data) };
    }
    let settle;
    const body = new Promise((resolve) => {
      settle = resolve;
    });
    pending.push({ settle });
    // Headers arrive, then the body never does (until settled).
    return { ok: true, status: 200, json: () => body.then((d) => structuredClone(d)) };
  };
  return {
    fetch,
    pending,
    signals,
    answerNext(data) {
      next = data;
    },
  };
}

const CONTEXT_TIMEOUT_MS = 10_000;

/** Fires the most recent unfired timer with the given delay (without awaiting it: a poll may hang). */
async function fire(app, ms) {
  const t = app.timeouts.findLast((x) => x.ms === ms && !x.fired);
  assert.ok(t, `a ${ms}ms timer is scheduled`);
  t.fired = true;
  t.fn();
  await flush();
}

test('a stalled initial context request times out and polling recovers', async () => {
  const net = manualContextFetch();
  const app = await bootApp({ extraWindow: { sidecar: { fetch: net.fetch } } });
  assert.equal(net.pending.length, 1, 'first request is hanging');
  assert.equal(app.hooks.state.snapshot, null);
  assert.ok(!app.timeouts.some((t) => t.ms === 1500), 'no poll until the request settles');

  // The deadline expires: the loop schedules its normal poll, which succeeds.
  await fire(app, CONTEXT_TIMEOUT_MS);
  net.answerNext(snap({ turns: [turn(1, 50_000), turn(2, 110_000)] }));
  await fire(app, 1500);
  assert.equal(app.hooks.state.snapshot.currentContext, 110_000);
  assert.equal(app.$('used-tokens').textContent, '110.0K');
  assert.ok(app.timeouts.some((t) => t.ms === 1500 && !t.fired), 'polling continues');

  // The expired first reply arriving late changes nothing.
  net.pending[0].settle(snap({ turns: [turn(1, 5_000)] }));
  await flush();
  assert.equal(app.hooks.state.snapshot.currentContext, 110_000);
});

test('a stalled context request after a render times out and a late reply cannot overwrite newer data', async () => {
  const net = manualContextFetch();
  net.answerNext(snap({ turns: [turn(1, 50_000), turn(2, 110_000)] }));
  const app = await bootApp({ extraWindow: { sidecar: { fetch: net.fetch } } });
  assert.equal(app.$('used-tokens').textContent, '110.0K');

  // The next poll hangs; without a deadline nothing would ever reschedule.
  await fire(app, 1500);
  assert.equal(net.pending.length, 1);
  await fire(app, CONTEXT_TIMEOUT_MS);
  net.answerNext(snap({ turns: [turn(1, 50_000), turn(2, 110_000), turn(3, 130_000)] }));
  await fire(app, 1500);
  assert.equal(app.hooks.state.snapshot.currentContext, 130_000);

  net.pending[0].settle(snap({ turns: [turn(1, 50_000), turn(2, 120_000)], etag: 'e-stale' }));
  await flush();
  assert.equal(app.hooks.state.snapshot.currentContext, 130_000);
  assert.notEqual(app.hooks.state.etag, 'e-stale');
  assert.ok(app.timeouts.some((t) => t.ms === 1500 && !t.fired), 'polling continues');
});

test('an overlapping older context reply never replaces a newer one', async () => {
  const net = manualContextFetch();
  net.answerNext(snap());
  const app = await bootApp({ extraWindow: { sidecar: { fetch: net.fetch } } });
  const slow = app.hooks.poll();
  await new Promise((r) => setImmediate(r));
  assert.equal(net.pending.length, 1);
  net.answerNext(snap({ turns: [turn(1, 10_000), turn(2, 70_000)] }));
  await app.pollNow();
  assert.equal(app.hooks.state.snapshot.currentContext, 70_000);
  net.pending[0].settle(snap({ turns: [turn(1, 10_000), turn(2, 60_000)] }));
  await slow;
  assert.equal(app.hooks.state.snapshot.currentContext, 70_000);
});

test('the page fetch is aborted when a context request times out', async () => {
  const net = manualContextFetch();
  const app = await bootApp({ extraWindow: { sidecar: undefined, fetch: net.fetch, AbortController } });
  assert.equal(net.signals.length, 1);
  assert.ok(net.signals[0] instanceof AbortSignal);
  assert.equal(net.signals[0].aborted, false);
  await fire(app, CONTEXT_TIMEOUT_MS);
  assert.equal(net.signals[0].aborted, true);
  assert.ok(app.timeouts.some((t) => t.ms === 1500), 'polling resumes');
});

test('UI sources stay CSP-safe: no inline handlers, javascript: URLs or eval', () => {
  const dir = join(repoDir, 'sidecars', 'context_monitor');
  const html = readFileSync(join(dir, 'index.html'), 'utf-8');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'inline event handler in index.html');
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'inline <script> in index.html');
  for (const { file, code } of uiScripts()) {
    assert.doesNotMatch(code, /\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*['"`]/, file);
    assert.doesNotMatch(code, /\.on[a-z]+\s*=/, `property event handlers in ${file}`);
    assert.doesNotMatch(code, /setAttribute\(\s*['"]on/i, file);
  }
});

test('Overview shows a turns-to-compact hint only when the estimate is meaningful', async () => {
  const model = { modelName: 'Gemini 4 Hydrogen', contextTokens: 140_000, perTurn: 20_000, sampleTurns: 4 };
  const withRate = (perTurn, turnsSinceCompact = 5) => ({ turnsSinceCompact, models: [{ ...model, perTurn }] });
  const growth = withRate(20_000);
  const base = (over = {}) => snap({ turns: [turn(1, 100_000), turn(2, 120_000), turn(3, 140_000)], growth, ...over });

  // Compact alert at 200K: (200K - 140K) / 20K = 3 turns → highlighted as soon.
  const app = await bootApp({ snapshot: base(), storage: { 'agy-ctx-compact-at': '200000' } });
  const hint = app.$('burn-hint');
  assert.equal(hint.classList.contains('hidden'), false);
  assert.equal(hint.textContent, '~3 turns to compact');
  assert.ok(hint.classList.contains('soon'));
  assert.equal(hint.title, 'Growing ~20.0K/turn (median of last 4) · compact alert at 200.0K');

  // Alert off → measured against the context limit (1M): far away → hidden (>200 turns)…
  const off = await bootApp({ snapshot: base({ growth: withRate(2_000) }) });
  assert.equal(off.$('burn-hint').classList.contains('hidden'), true);
  // …but shown when within reach.
  const near = await bootApp({ snapshot: base() });
  assert.equal(near.$('burn-hint').textContent, '~43 turns to full');
  assert.equal(near.$('burn-hint').classList.contains('soon'), false);

  // Too soon after a compaction, flat growth, or already past the alert → hidden.
  for (const [label, over, storage] of [
    ['few turns', { growth: withRate(20_000, 2) }, {}],
    ['flat', { growth: withRate(0) }, {}],
    ['shrinking', { growth: withRate(-500) }, {}],
    ['no growth data', { growth: undefined }, {}],
    ['past alert', {}, { 'agy-ctx-compact-at': '128000' }],
  ]) {
    const a = await bootApp({ snapshot: base(over), storage });
    assert.equal(a.$('burn-hint').classList.contains('hidden'), true, label);
  }

  // Changing the compact alert re-renders the hint.
  near.$('compact-btn').click();
  near.$('compact-menu').querySelector('[data-compact="pct:85"]').click();
  assert.equal(near.$('burn-hint').textContent, '~36 turns to compact');
});

test('hovering a turn with a real spike names its top contributing tool call', async () => {
  const turns = [
    turn(1, 10_000),
    turn(2, 30_000, {
      deltaTokens: 20_000,
      topContributors: [
        { label: 'parser.mjs', category: 'files', tokens: 14_000 },
        { label: 'Run tests', category: 'terminal', tokens: 4_000 },
      ],
    }),
    turn(3, 30_500, { deltaTokens: 500, topContributors: [{ label: 'tiny.txt', category: 'files', tokens: 400 }] }),
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  const cause = app.$('turn-detail-cause');
  assert.equal(cause.classList.contains('hidden'), true);

  pointer(app.$('history-chart'), 'pointermove', 174);
  assert.equal(app.hooks.state.hoverTurnIdx, 1);
  assert.equal(cause.classList.contains('hidden'), false);
  assert.equal(cause.textContent, 'parser.mjs ~14.0K');
  assert.equal(cause.title, 'Largest additions this turn: parser.mjs (~14.0K), Run tests (~4.0K)');

  // Small deltas are not worth explaining.
  pointer(app.$('history-chart'), 'pointermove', 312);
  assert.equal(app.hooks.state.hoverTurnIdx, 2);
  assert.equal(cause.classList.contains('hidden'), true);
  assert.equal(cause.textContent, '');

  pointer(app.$('history-chart'), 'pointerleave', 0);
  assert.equal(cause.classList.contains('hidden'), true);
});

test('history chart is a keyboard slider: arrows/Home/End scrub visible turns, Escape and blur clear', async () => {
  const app = await bootApp({ snapshot: orchestratorSnap(6), search: historyQuery });
  const chart = app.$('history-chart');
  assert.equal(chart.getAttribute('tabindex'), '0');
  assert.equal(chart.getAttribute('role'), 'slider');
  assert.equal(chart.getAttribute('aria-valuetext'), '6 turns');

  // Orchestrator is isolated by default, so keys walk turns 1, 3, 5 only.
  let ev = key(chart, 'End');
  assert.equal(ev.defaultPrevented, true);
  assert.equal(app.hooks.state.hoverTurnIdx, 4);
  assert.equal(chart.getAttribute('aria-valuenow'), '5');
  assert.match(chart.getAttribute('aria-valuetext'), /^Turn 5 · Orchestrator · 50\.0K/);
  assert.equal(app.$('turn-detail-title').textContent, 'Turn 5 · Orchestrator');
  assert.equal(app.$('chart-crosshair').classList.contains('hidden'), false);

  key(chart, 'ArrowLeft');
  assert.equal(app.hooks.state.hoverTurnIdx, 2);
  key(chart, 'Home');
  assert.equal(app.hooks.state.hoverTurnIdx, 0);
  key(chart, 'ArrowLeft');
  assert.equal(app.hooks.state.hoverTurnIdx, 0, 'clamped at the first turn');
  key(chart, 'ArrowRight');
  assert.equal(app.hooks.state.hoverTurnIdx, 2);

  // Unrelated keys are left alone (Tab must still move focus).
  ev = key(chart, 'Tab');
  assert.equal(ev.defaultPrevented, false);

  ev = key(chart, 'Escape');
  assert.equal(ev.defaultPrevented, true);
  assert.equal(app.hooks.state.hoverTurnIdx, null);
  assert.equal(app.$('turn-detail-title').textContent, 'Hover a turn for details');
  assert.equal(key(chart, 'Escape').defaultPrevented, false, 'Escape with nothing selected passes through');

  // With nothing selected, ArrowRight starts at the first visible turn, ArrowLeft at the last.
  key(chart, 'ArrowRight');
  assert.equal(app.hooks.state.hoverTurnIdx, 0);
  chart.blur();
  assert.equal(app.hooks.state.hoverTurnIdx, null);
  key(chart, 'ArrowLeft');
  assert.equal(app.hooks.state.hoverTurnIdx, 4);

  // Showing all models makes every turn reachable.
  app.$('chart-legend').querySelectorAll('.legend-item')[0].click();
  key(chart, 'ArrowRight');
  assert.equal(app.hooks.state.hoverTurnIdx, 5);
  assert.equal(chart.getAttribute('aria-valuemax'), '6');
});

test('survival chart is a keyboard slider over its eight intervals', async () => {
  const app = await bootApp({ snapshot: snap({ survival: survivalFixture() }), search: cacheQuery });
  const svg = app.$('curve-chart');
  assert.equal(svg.getAttribute('tabindex'), '0');
  assert.equal(svg.getAttribute('role'), 'slider');
  assert.equal(svg.getAttribute('aria-valuetext'), 'No interval selected');

  key(svg, 'ArrowRight');
  assert.equal(app.hooks.state.curveHoverBinIdx, 0);
  assert.equal(svg.getAttribute('aria-valuenow'), '0');
  assert.equal(svg.getAttribute('aria-valuetext'), '0–1m interval · 1 hit, 0 misses');
  key(svg, 'ArrowRight');
  key(svg, 'ArrowRight');
  assert.equal(app.$('curve-detail-title').textContent, '2–3m interval');
  assert.equal(app.$('curve-detail-secondary').textContent, '3 hits, 1 miss');
  const geom = app.hooks.state.curvePlotGeom;
  assert.ok(Math.abs(app.hooks.state.curveHoverX - (geom.plotLeft + ((0.23 + 0.345) / 2) * geom.plotW)) < 1e-9, 'crosshair at band centre');
  assert.ok(app.$('curve-overflow-bg').querySelector('.curve-bin-active'));

  key(svg, 'End');
  assert.equal(app.$('curve-detail-title').textContent, '>15m interval');
  assert.equal(app.$('curve-detail-secondary').textContent, '0 hits, 1 miss');
  key(svg, 'ArrowRight');
  assert.equal(app.hooks.state.curveHoverBinIdx, 7, 'clamped at the last interval');
  key(svg, 'Home');
  assert.equal(app.hooks.state.curveHoverBinIdx, 0);

  // Keyboard selection replaces a hovered dot.
  const x = app.hooks.mapGapToX(200_000, geom.plotLeft, geom.plotW);
  pointer(svg, 'pointermove', x, geom.baseY);
  assert.equal(app.hooks.state.curveHoverDot.kind, 'effort');
  key(svg, 'ArrowRight');
  assert.equal(app.hooks.state.curveHoverDot, null);
  assert.equal(app.hooks.state.curveHoverBinIdx, 4);

  key(svg, 'Escape');
  assert.equal(app.hooks.state.curveHoverBinIdx, null);
  assert.equal(svg.getAttribute('aria-valuenow'), null);
  key(svg, 'ArrowLeft');
  assert.equal(app.hooks.state.curveHoverBinIdx, 7);
  svg.blur();
  assert.equal(app.hooks.state.curveHoverBinIdx, null);
});

function textBoxes(group) {
  // Same width estimate the app uses (6px per char at 10px), honouring text-anchor.
  return group.querySelectorAll('text').map((t) => {
    const w = t.textContent.length * 6;
    const x = Number(t.getAttribute('x'));
    const anchor = t.getAttribute('text-anchor');
    const left = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x;
    return { text: t.textContent, left, right: left + w };
  });
}

test('narrow sidebars: history X labels never overlap, even with long turn numbers', async () => {
  for (const width of [180, 200, 220, 260, 280, 320]) {
    for (const count of [2, 3, 7, 12, 40, 99, 101, 1234]) {
      const turns = Array.from({ length: count }, (_, i) => turn(i + 1, 1_000 * (i + 1)));
      const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery, chartWidth: width });
      const boxes = textBoxes(app.$('chart-axis'));
      assert.equal(boxes[0].text, 'T1');
      assert.equal(boxes[boxes.length - 1].text, `T${count}`);
      for (let i = 1; i < boxes.length; i++) {
        assert.ok(boxes[i].left >= boxes[i - 1].right, `w=${width} n=${count}: ${boxes[i - 1].text} overlaps ${boxes[i].text}`);
      }
      const W = Math.max(180, width);
      assert.ok(boxes[boxes.length - 1].right <= W, 'last label inside the chart');
    }
  }
});

test('narrow sidebars: survival axis drops the "15" label before it touches ">15m"', async () => {
  const survival = buildSurvivalSummary(
    Array.from({ length: 12 }, (_, i) => ({ modelKey: 'm', gapMs: 1_000_000 + i, warm: false, retention: 0, observedAtMs: i })),
  );
  const wide = await bootApp({ snapshot: snap({ survival }), search: cacheQuery, curveWidth: 320 });
  assert.deepEqual(texts(wide.$('curve-axis')), ['0', '1', '2', '3', '4', '5', '10', '15', '>15m']);
  assert.ok(texts(wide.$('curve-bin-labels')).includes('12 miss'));

  for (const width of [200, 220, 240]) {
    const app = await bootApp({ snapshot: snap({ survival }), search: cacheQuery, curveWidth: width });
    const labels = texts(app.$('curve-axis'));
    assert.deepEqual(labels, ['0', '1', '2', '3', '4', '5', '10', '>15m'], `w=${width}`);
    const boxes = textBoxes(app.$('curve-axis'));
    for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i].left >= boxes[i - 1].right, `w=${width}: ${boxes[i - 1].text} overlaps ${boxes[i].text}`);
    // Overflow column is too narrow for "12 miss" → just the count.
    assert.ok(texts(app.$('curve-bin-labels')).includes('12'), `w=${width}`);
  }
});

test('turns-to-compact in multi-model sessions names the model that gets there first', async () => {
  const growth = {
    turnsSinceCompact: 12,
    models: [
      { modelName: 'Gemini 4 Hydrogen', contextTokens: 60_000, perTurn: 2_000, sampleTurns: 8 },
      { modelName: 'Orchestrator', contextTokens: 236_000, perTurn: 1_000, sampleTurns: 5 },
    ],
  };
  const app = await bootApp({ snapshot: { ...orchestratorSnap(6), growth }, storage: { 'agy-ctx-compact-at': '400000' } });
  // Orchestrator: 164 turns; Hydrogen: 170 turns.
  assert.equal(app.$('burn-hint').textContent, '~164 turns to compact');
  assert.equal(app.$('burn-hint').title, 'Orchestrator growing ~1.0K/turn (median of last 5) · compact alert at 400.0K');
});

test('the pane\'s turnsToTarget matches the parser\'s estimateTurnsToTarget', async () => {
  const { estimateTurnsToTarget } = await import('../sidecars/context_monitor/parser/compaction.mjs');
  const { hooks } = await bootApp();
  const m = (contextTokens, perTurn, sampleTurns = 4, modelName = 'A') => ({ modelName, contextTokens, perTurn, sampleTurns });
  const cases = [
    [{ turnsSinceCompact: 5, models: [m(100_000, 10_000)] }, 150_000],
    [{ turnsSinceCompact: 5, models: [m(100_000, 10_000), m(50_000, 30_000, 3, 'B')] }, 150_000],
    [{ turnsSinceCompact: 2, models: [m(100_000, 10_000)] }, 150_000],
    [{ turnsSinceCompact: 5, models: [m(160_000, 10_000)] }, 150_000],
    [{ turnsSinceCompact: 5, models: [m(100_000, 100)] }, 150_000],
    [undefined, 150_000],
  ];
  for (const [g, target] of cases) {
    assert.deepEqual(JSON.parse(JSON.stringify(hooks.turnsToTarget(g, target))), estimateTurnsToTarget(g, target));
  }
});

test('spike cause uses the same-model delta across Orchestrator hand-offs', async () => {
  const cause = [{ label: 'big.mjs', category: 'files', tokens: 4_000 }];
  const turns = [
    turn(1, 100_000, { modelName: 'Orchestrator' }),
    turn(2, 20_000, { deltaTokens: -80_000 }),
    turn(3, 24_500, { deltaTokens: 4_500 }),
    // Back to Orchestrator: raw +76.5K, but its own context grew only 500.
    turn(4, 100_500, { modelName: 'Orchestrator', deltaTokens: 76_000, topContributors: [{ label: 'small.txt', category: 'files', tokens: 400 }] }),
    // Back to Hydrogen: raw −71K, but its own context grew +4.5K.
    turn(5, 29_000, { deltaTokens: -71_500, topContributors: cause }),
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  app.$('chart-legend').querySelectorAll('.legend-item')[0].click(); // show all models
  const chart = app.$('history-chart');
  key(chart, 'End');
  assert.equal(app.$('turn-detail-secondary').textContent.split(' · ')[1], '+4.5K');
  assert.equal(app.$('turn-detail-cause').textContent, 'big.mjs ~4.0K');
  key(chart, 'ArrowLeft');
  assert.equal(app.$('turn-detail-secondary').textContent.split(' · ')[1], '+500');
  assert.equal(app.$('turn-detail-cause').classList.contains('hidden'), true, 'no false spike on the hand-off');
});

test('Escape clears a hovered survival dot, not just a selected interval', async () => {
  const app = await bootApp({ snapshot: snap({ survival: survivalFixture() }), search: cacheQuery });
  const svg = app.$('curve-chart');
  const geom = app.hooks.state.curvePlotGeom;
  // Hover the effort diamond, then leave the bins: only the dot stays selected.
  pointer(svg, 'pointermove', app.hooks.mapGapToX(200_000, geom.plotLeft, geom.plotW), geom.baseY);
  app.hooks.state.curveHoverBinIdx = null;
  assert.equal(app.hooks.state.curveHoverDot.kind, 'effort');
  const ev = key(svg, 'Escape');
  assert.equal(ev.defaultPrevented, true);
  assert.equal(app.hooks.state.curveHoverDot, null);
  assert.notEqual(app.$('curve-detail-title').textContent, 'Effort switch · high → low');
});

const deadWeight = (over = {}) => ({
  totalTokens: 24_300,
  staleTokens: 15_300,
  staleCount: 4,
  duplicateTokens: 9_000,
  duplicateCount: 2,
  topItems: [
    { label: 'app.js', reason: 'stale', tokens: 9_200, count: 2 },
    { label: 'parser.mjs', reason: 'duplicate', tokens: 6_100, count: 1 },
  ],
  ...over,
});

test('Overview hides the reclaimable hint below 1K and without dead-weight data', async () => {
  for (const [label, dw] of [
    ['missing', undefined],
    ['empty', deadWeight({ totalTokens: 0, staleCount: 0, duplicateCount: 0, topItems: [] })],
    ['under 1K', deadWeight({ totalTokens: 999 })],
  ]) {
    const app = await bootApp({ snapshot: snap({ deadWeight: dw }) });
    const el = app.$('waste-hint');
    assert.equal(el.classList.contains('hidden'), true, label);
    assert.equal(el.textContent, '', label);
    assert.equal(el.title, '', label);
  }
});

test('Overview shows a quiet reclaimable hint with the top offenders in its tooltip', async () => {
  const app = await bootApp({ snapshot: snap({ deadWeight: deadWeight() }) });
  const el = app.$('waste-hint');
  assert.equal(el.classList.contains('hidden'), false);
  assert.equal(el.textContent, '~24.3K reclaimable · 4 stale, 2 duplicate reads');
  assert.match(el.title, /app\.js \(stale ×2, ~9\.2K\), parser\.mjs \(duplicate, ~6\.1K\)\. Click for details$/);

  // Exactly 1K is shown; one kind only reads naturally.
  const { wasteHintText } = app.hooks;
  assert.equal(
    wasteHintText(deadWeight({ totalTokens: 1_000, staleCount: 1, duplicateCount: 0, topItems: [] })).text,
    '~1.0K reclaimable · 1 stale read',
  );
  assert.equal(
    wasteHintText(deadWeight({ staleCount: 0, duplicateCount: 3 })).text,
    '~24.3K reclaimable · 3 duplicate reads',
  );

  // Hidden while a compaction is pending, and cleared when the data goes away.
  app.setSnapshot(snap({ deadWeight: deadWeight({ totalTokens: 500 }) }));
  await app.pollNow();
  assert.equal(app.$('waste-hint').classList.contains('hidden'), true);
});

test('narrow sidebars: the reclaimable hint ellipsizes on one line instead of overflowing', () => {
  const css = readFileSync(join(repoDir, 'sidecars', 'context_monitor', 'styles.css'), 'utf-8');
  const rule = (sel) => css.match(new RegExp(`\\n${sel.replace('.', '\\.')}\\s*\\{([^}]*)\\}`))?.[1] || '';
  for (const decl of ['min-width: 0', 'max-width: 100%']) assert.ok(rule('.waste-hint').includes(decl), `.waste-hint has ${decl}`);
  for (const sel of ['.waste-text', '.waste-name', '.waste-where']) {
    for (const decl of ['min-width: 0', 'white-space: nowrap', 'overflow: hidden', 'text-overflow: ellipsis']) {
      assert.ok(rule(sel).includes(decl), `${sel} has ${decl}`);
    }
  }
  assert.ok(rule('.waste-row').includes('minmax(0, 1fr)'), 'file name column can shrink');
  const html = readFileSync(join(repoDir, 'sidecars', 'context_monitor', 'index.html'), 'utf-8');
  // Lives inside the usage card next to the burn hint, not as a separate banner.
  assert.match(html, /id="burn-hint"[^\n]*\n\s*<button type="button" id="waste-hint" class="waste-hint num hidden" aria-expanded="false" aria-controls="waste-list">/);
});

// ---- Shareable chart cards ---------------------------------------------------

/** Minimal well-formedness check: balanced tags, one root <svg>. */
function assertWellFormedSvg(svg, label) {
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="640" height="\d+" viewBox="0 0 640 \d+"/, label);
  assert.ok(svg.endsWith('</svg>'), `${label}: ends with </svg>`);
  const stack = [];
  for (const m of svg.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
    const [, close, tag, , self] = m;
    if (self) continue;
    if (close) assert.equal(stack.pop(), tag, `${label}: </${tag}> closes the open tag`);
    else stack.push(tag);
  }
  assert.deepEqual(stack, [], `${label}: every tag is closed`);
  assert.doesNotMatch(svg, /var\(--/, `${label}: no unresolved CSS variables`);
  assert.doesNotMatch(svg, /class="/, `${label}: no stylesheet classes`);
  for (const [, id] of svg.matchAll(/url\(#([\w-]+)\)/g)) {
    assert.ok(svg.includes(`id="${id}"`), `${label}: url(#${id}) is defined in the card`);
  }
}

const SECRETS = {
  title: 'Refactor Project Nightingale billing',
  conversationId: 'deadbeef-9999-8888-7777-666666666666',
  path: '/Users/alice/work/nightingale-secret/src/billing.ts',
  hog: 'nightingale_secret_plan.md',
  contributor: 'customer_ledger.csv',
  deadWeightFile: 'private_notes_dw.ts',
  workspace: 'C:\\Users\\alice\\nightingale',
};

function sensitiveSnap() {
  const survival = buildSurvivalSummary(
    Array.from({ length: 14 }, (_, i) => ({
      modelKey: 'm',
      gapMs: [20_000, 90_000, 200_000, 400_000, 700_000, 1_200_000][i % 6],
      warm: i % 3 !== 0,
      retention: i % 3 !== 0 ? 0.9 : 0,
      observedAtMs: i,
    })),
  );
  const ttl = { ttlMs: 330_000, source: 'fit', regime: 'fixed', sharpness: 8, sampleCount: 14, warmCount: 9, coldCount: 5, longestWarmMs: 290_000, shortestColdMs: 410_000, points: [] };
  return snap({
    conversationId: SECRETS.conversationId,
    title: SECRETS.title,
    sessionTitle: SECRETS.title,
    workspacePath: SECRETS.workspace,
    transcriptPath: SECRETS.path,
    turns: [
      turn(1, 10_000),
      turn(2, 30_000, { topContributors: [{ label: SECRETS.contributor, detail: SECRETS.path, tokens: 9_000 }] }),
      turn(3, 28_000, { cacheEvent: 'ttl_expired', missedCacheTokens: 20_000 }),
      turn(4, 12_000, { compacted: true, cacheEvent: 'compacted' }),
      turn(5, 26_000, { modelName: 'Orchestrator', model: 'gemini-4-neon-high' }),
    ],
    survival,
    ttl,
    topHogs: [{ label: SECRETS.hog, detail: SECRETS.path, tool: 'view_file', category: 'files', tokens: 12_000, turn: 2 }],
    deadWeight: deadWeight({ topItems: [{ label: SECRETS.deadWeightFile, reason: 'stale', tokens: 9_000, count: 1 }] }),
  });
}

test('exported cards are standalone SVGs with literal theme colours', async () => {
  for (const theme of ['dark', 'light']) {
    const app = await bootApp({ snapshot: sensitiveSnap(), theme });
    const { buildHistoryCardSvg, buildCacheCardSvg, CARD_PALETTES } = app.hooks;
    const s = app.hooks.state.snapshot;
    const history = buildHistoryCardSvg(s);
    const cache = buildCacheCardSvg(s);
    assertWellFormedSvg(history, `${theme} history`);
    assertWellFormedSvg(cache, `${theme} cache`);
    for (const svg of [history, cache]) {
      assert.ok(svg.includes(`fill="${CARD_PALETTES[theme].bg}"`), `${theme} background`);
      assert.ok(svg.includes('github.com/souhhcong/antigravity-context-intelligence'), 'attribution link');
    }

    assert.ok(history.includes('Gemini 4 Hydrogen · Turn history'));
    assert.ok(history.includes('5 turns · Peak 30.0K'));
    assert.ok(history.includes('>Orchestrator<'), 'multi-model legend');
    assert.ok(history.includes(`stroke="${CARD_PALETTES[theme].bust}"`), 'bust marker');
    assert.ok(history.includes('1 cache drop · 1 compaction'));
    assert.ok(history.includes('>T1<') && history.includes('>T5<'));

    assert.ok(cache.includes(' · Cache survival'));
    assert.ok(cache.includes('14 calls · Learned TTL ~5m 30s'));
    assert.ok(cache.includes('Observed warm ≤ 4m 50s · cold ≥ 6m 50s'));
    assert.ok(cache.includes('>5m<') && cache.includes('&gt;15m'));
    assert.match(cache, /n=\d+/);
  }

  // Single-model history uses a gradient area that the card defines itself.
  const single = await bootApp({ snapshot: snap() });
  const svg = single.hooks.buildHistoryCardSvg(single.hooks.state.snapshot);
  assertWellFormedSvg(svg, 'single');
  assert.ok(svg.includes('fill="url(#card-hist-grad)"'));
});

test('exported history card respects active chartModelFilter and resets on show-all', async () => {
  const multi = snap({
    modelName: 'Orchestrator · Gemini 4 Hydrogen',
    plannerModelName: 'Orchestrator',
    executorModelName: 'Gemini 4 Hydrogen',
    turns: [
      turn(1, 10_000, { modelName: 'Orchestrator', model: 'gemini-4-neon-high' }),
      turn(2, 18_000, { modelName: 'Gemini 4 Hydrogen', model: 'gemini-4-hydrogen-high' }),
      turn(3, 24_000, { modelName: 'Orchestrator', model: 'gemini-4-neon-high' }),
      turn(4, 30_000, { modelName: 'Gemini 4 Hydrogen', model: 'gemini-4-hydrogen-high' }),
    ],
  });
  const app = await bootApp({ snapshot: multi, search: historyQuery });
  const s = app.hooks.state.snapshot;
  assert.equal(app.hooks.state.chartModelFilter, 'Orchestrator');

  const isolated = app.hooks.buildHistoryCardSvg(s);
  assertWellFormedSvg(isolated, 'isolated orchestrator');
  assert.ok(isolated.includes('Orchestrator · Turn history'));
  assert.ok(isolated.includes('2 turns · Peak 24.0K'));
  assert.ok(isolated.includes('Now 24.0K'));
  assert.ok(isolated.includes('fill="url(#card-hist-grad)"'), 'isolated model gets area gradient');
  assert.ok(!isolated.includes('>Gemini 4 Hydrogen<'), 'legend omitted when isolated');

  // Clicking the active Orchestrator legend pill switches back to all models.
  app.doc.querySelector('#chart-legend .legend-item').click();
  assert.equal(app.hooks.state.chartModelFilter, null);
  const all = app.hooks.buildHistoryCardSvg(s);
  assertWellFormedSvg(all, 'all models');
  assert.ok(all.includes('Orchestrator · Gemini 4 Hydrogen · Turn history'));
  assert.ok(all.includes('4 turns · Peak 30.0K'));
  assert.ok(all.includes('>Orchestrator<') && all.includes('>Gemini 4 Hydrogen<'));
});

test('exported cards never contain session titles, ids, paths or file labels', async () => {
  const app = await bootApp({ snapshot: sensitiveSnap() });
  const s = app.hooks.state.snapshot;
  const cards = [app.hooks.buildHistoryCardSvg(s), app.hooks.buildCacheCardSvg(s), app.hooks.buildHistoryCardSvg(s, { theme: 'light' })];
  const needles = [
    ...Object.values(SECRETS),
    'nightingale',
    'alice',
    'billing',
    CONV,
    'deadbeef',
    '.ts',
    '.md',
    '.csv',
  ];
  for (const svg of cards) {
    for (const n of needles) {
      assert.ok(!svg.toLowerCase().includes(n.toLowerCase()), `card leaks ${JSON.stringify(n)}`);
    }
  }
});

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Browser pieces the export path needs, with knobs for each fallback. */
function exportEnv({ clipboard = 'ok', canvas = true } = {}) {
  const log = { clipboard: [], anchors: [] };
  class FakeImage {
    #listeners = {};
    addEventListener(type, fn) {
      this.#listeners[type] = fn;
    }
    set src(v) {
      this.srcValue = v;
      queueMicrotask(() => this.#listeners[canvas ? 'load' : 'error']?.());
    }
  }
  const extraWindow = {
    Image: FakeImage,
    Blob,
    btoa,
    ClipboardItem: class {
      constructor(items) {
        this.items = items;
      }
    },
    navigator:
      clipboard === 'none'
        ? {}
        : {
            clipboard: {
              async write(items) {
                if (clipboard === 'deny') throw new Error('NotAllowedError');
                const blob = await items[0].items['image/png'];
                log.clipboard.push(blob);
              },
            },
          },
  };
  const patch = (app) => {
    const orig = app.doc.createElement.bind(app.doc);
    app.doc.createElement = (tag) => {
      if (tag === 'canvas' && canvas) {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ scale() {}, drawImage() {} }),
          toBlob(cb, type) {
            log.canvas = { width: this.width, height: this.height };
            cb(new Blob([new Uint8Array(PNG_SIG)], { type }));
          },
        };
      }
      const el = orig(tag);
      if (tag === 'a') log.anchors.push(el);
      return el;
    };
  };
  return { extraWindow, patch, log };
}

async function clickExport(app, kind) {
  const btn = app.doc.querySelector(`.sec-export[data-export="${kind}"]`);
  btn.click();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  return btn;
}

test('export copies a 2x PNG, keeps the section open and shows brief feedback', async () => {
  const env = exportEnv();
  const app = await bootApp({ snapshot: sensitiveSnap(), search: historyQuery, extraWindow: env.extraWindow });
  env.patch(app);
  const toggle = app.doc.querySelector('[data-section="history"] .sec-toggle');
  const btn = await clickExport(app, 'history');

  assert.equal(env.log.clipboard.length, 1);
  assert.equal(env.log.clipboard[0].type, 'image/png');
  assert.equal(env.log.canvas.width, 1280, 'rasterized at 2x');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(app.doc.querySelector('[data-section="history"]').classList.contains('collapsed'), false);
  const msg = btn.parentNode.querySelector('.sec-export-msg');
  assert.equal(msg.textContent, 'Copied');
  assert.ok(btn.classList.contains('is-done'));

  const timer = app.timeouts.at(-1);
  assert.equal(timer.ms, 1_500);
  timer.fn();
  assert.equal(msg.textContent, '');
  assert.equal(btn.classList.contains('is-done'), false);
});

test('export falls back to downloading the PNG when the clipboard refuses images', async () => {
  for (const clipboard of ['deny', 'none']) {
    const env = exportEnv({ clipboard });
    const app = await bootApp({ snapshot: sensitiveSnap(), search: cacheQuery, extraWindow: env.extraWindow });
    env.patch(app);
    const btn = await clickExport(app, 'cache');
    assert.equal(env.log.clipboard.length, 0, clipboard);
    assert.equal(env.log.anchors.length, 1, clipboard);
    assert.match(env.log.anchors[0].download, /^context-cache-survival-\d{8}-\d{4}\.png$/);
    assert.match(env.log.anchors[0].href, /^blob:/);
    assert.equal(btn.parentNode.querySelector('.sec-export-msg').textContent, 'Saved');
  }
});

test('export uses the host save bridge when present, with SVG as the last resort', async () => {
  // Canvas blocked + no clipboard → SVG through the bridge.
  const env = exportEnv({ clipboard: 'none', canvas: false });
  const app = await bootApp({ snapshot: sensitiveSnap(), search: historyQuery, extraWindow: env.extraWindow });
  env.patch(app);
  const saved = [];
  let reply = { ok: true };
  app.win.sidecar.saveExport = async (payload) => (saved.push(payload), reply);

  const btn = await clickExport(app, 'history');
  assert.equal(env.log.anchors.length, 0, 'no <a download> when bridged');
  assert.equal(saved.length, 1);
  assert.match(saved[0].filename, /^context-turn-history-\d{8}-\d{4}\.svg$/);
  assert.equal(saved[0].mime, 'image/svg+xml');
  const svg = Buffer.from(saved[0].data, 'base64').toString('utf-8');
  assertWellFormedSvg(svg, 'bridged svg');
  assert.ok(!svg.includes(SECRETS.title));
  const msg = btn.parentNode.querySelector('.sec-export-msg');
  assert.equal(msg.textContent, 'Saved');

  // A canceled dialog is quiet; a host error is reported briefly.
  reply = { canceled: true };
  await clickExport(app, 'history');
  assert.equal(msg.textContent, '');
  reply = { error: 'disk full' };
  await clickExport(app, 'history');
  assert.equal(msg.textContent, 'Export failed');
  assert.ok(msg.classList.contains('is-failed'));

  // With canvas available the bridge gets the PNG.
  const env2 = exportEnv({ clipboard: 'deny' });
  const app2 = await bootApp({ snapshot: sensitiveSnap(), search: cacheQuery, extraWindow: env2.extraWindow });
  env2.patch(app2);
  const saved2 = [];
  app2.win.sidecar.saveExport = async (p) => (saved2.push(p), { ok: true });
  await clickExport(app2, 'cache');
  assert.equal(saved2[0].mime, 'image/png');
  assert.deepEqual([...Buffer.from(saved2[0].data, 'base64')], PNG_SIG);
});

test('section headers stay valid HTML: export buttons sit beside, not inside, the toggles', () => {
  const html = readFileSync(join(repoDir, 'sidecars', 'context_monitor', 'index.html'), 'utf-8');
  let depth = 0;
  for (const m of html.matchAll(/<(\/?)button\b[^>]*>/g)) {
    if (m[1]) depth -= 1;
    else {
      assert.equal(depth, 0, 'no <button> nested inside another <button>');
      depth += 1;
    }
  }
  assert.equal(depth, 0);
  for (const kind of ['history', 'cache']) {
    const re = new RegExp(
      `<div class="sec-head">\\s*<button type="button" class="sec-toggle"[\\s\\S]*?</button>\\s*<span class="sec-export-msg"[^>]*></span>\\s*<button type="button" class="sec-export" data-export="${kind}" aria-label="[^"]+"`,
    );
    assert.match(html, re, `${kind} header`);
  }
  // Narrow sidebars: the count never wraps and the feedback word yields to the icon.
  const css = readFileSync(join(repoDir, 'sidecars', 'context_monitor', 'styles.css'), 'utf-8');
  assert.match(css, /\.sec-head \.sec-meta \{[^}]*white-space: nowrap/);
  assert.match(css, /@media \(max-width: 280px\) \{[^@]*\.sec-export-msg \{[^}]*clip-path: inset\(50%\)/);
});

// ---- Reclaimable details -------------------------------------------------------

const wasteItems = () =>
  deadWeight({
    topItems: [
      { label: 'app.js', detail: '/repo/src/app.js', reason: 'stale', tokens: 9_200, count: 2, turns: [1, 2], supersededTurn: 3 },
      { label: 'parser.mjs', detail: '/repo/src/parser.mjs', reason: 'duplicate', tokens: 6_100, count: 1, turns: [2], supersededTurn: 3 },
      { label: 'old.css', detail: '/repo/old.css', reason: 'stale', tokens: 2_000, count: 1, turns: [99], supersededTurn: null },
    ],
  });

test('clicking the reclaimable hint lists each file, its reason and where it was read', async () => {
  const app = await bootApp({ snapshot: snap({ deadWeight: wasteItems() }) });
  const hint = app.$('waste-hint');
  const list = app.$('waste-list');
  assert.equal(hint.tagName.toLowerCase(), 'button');
  assert.equal(hint.getAttribute('aria-expanded'), 'false');
  assert.ok(list.classList.contains('hidden'));

  hint.click();
  assert.equal(hint.getAttribute('aria-expanded'), 'true');
  assert.equal(list.classList.contains('hidden'), false);
  const rows = list.querySelectorAll('.waste-row');
  assert.equal(rows.length, 3);
  const cell = (row, cls) => row.querySelector(`.${cls}`).textContent;
  assert.deepEqual(
    rows.map((r) => [cell(r, 'waste-name'), cell(r, 'waste-tag'), cell(r, 'waste-tok'), cell(r, 'waste-where')]),
    [
      ['app.js', 'stale ×2', '9.2K', 'Read T1, T2 · edited T3'],
      ['parser.mjs', 'duplicate', '6.1K', 'Read T2 · re-read T3'],
      ['old.css', 'stale', '2.0K', 'Read T99 · edited just now'],
    ],
  );
  assert.equal(rows[0].title, '/repo/src/app.js · Show T1 in History');
  // A read whose turn is not in the snapshot has nowhere to jump: plain row, not a button.
  assert.equal(rows[2].tagName.toLowerCase(), 'div');
  assert.equal(rows[2].title, '/repo/old.css');

  // Stays open across polls; a second click closes it.
  app.setSnapshot(snap({ deadWeight: wasteItems() }));
  await app.pollNow();
  assert.equal(app.$('waste-list').querySelectorAll('.waste-row').length, 3);
  hint.click();
  assert.ok(list.classList.contains('hidden'));
  assert.equal(hint.getAttribute('aria-expanded'), 'false');

  // Long turn lists are shortened.
  assert.equal(app.hooks.wasteWhereText({ reason: 'duplicate', turns: [1, 2, 3, 4, 5], supersededTurn: 9 }), 'Read T1, T2, T3 +2 · re-read T9');
});

test('a reclaimable file row opens History at the turn that read it', async () => {
  const s = orchestratorSnap(6);
  s.deadWeight = wasteItems();
  s.deadWeight.topItems[0].turns = [4];
  const app = await bootApp({ snapshot: s });
  app.$('waste-hint').click();
  // Orchestrator is isolated by default; T4 is an executor turn, so the filter is lifted.
  app.$('waste-list').querySelector('.waste-row').click();
  assert.equal(app.hooks.state.tab, 'history');
  assert.equal(app.$('tab-history').classList.contains('hidden'), false);
  assert.equal(app.hooks.state.hoverTurnIdx, 3);
  assert.equal(app.hooks.state.chartModelFilter, null);
  assert.equal(app.$('turn-detail-title').textContent, 'Turn 4 · Gemini 4 Hydrogen');
});

test('a focused list row keeps keyboard focus when new data rebuilds the list', async () => {
  const s = snap({ deadWeight: wasteItems() });
  const app = await bootApp({ snapshot: s });
  const hint = app.$('waste-hint');
  hint.click();
  app.$('waste-list').querySelectorAll('.waste-row')[1].focus();

  // The row moves up the list: focus follows the file, not the position.
  const next = wasteItems();
  next.topItems.shift();
  app.setSnapshot(snap({ deadWeight: next }));
  await app.pollNow();
  assert.equal(app.doc.activeElement, app.$('waste-list').querySelectorAll('.waste-row')[0]);
  assert.match(app.doc.activeElement.textContent, /^parser\.mjs/);

  // The row is gone: focus goes to the button that opens the list.
  next.topItems.shift();
  app.setSnapshot(snap({ deadWeight: { ...next } }));
  await app.pollNow();
  assert.equal(app.doc.activeElement, hint);

  // Focus elsewhere is left alone.
  app.$('tabbtn-overview').focus();
  app.setSnapshot(snap({ deadWeight: wasteItems() }));
  await app.pollNow();
  assert.equal(app.doc.activeElement, app.$('tabbtn-overview'));
});

test('the reclaimable list hides with its hint', async () => {
  const app = await bootApp({ snapshot: snap({ deadWeight: wasteItems() }) });
  app.$('waste-hint').click();
  app.setSnapshot(snap({ deadWeight: deadWeight({ totalTokens: 400 }) }));
  await app.pollNow();
  assert.ok(app.$('waste-hint').classList.contains('hidden'));
  assert.ok(app.$('waste-list').classList.contains('hidden'));
  assert.equal(app.$('waste-list').children.length, 0);
});

// ---- Compaction ROI, cache-break causes, cost, subagents --------------------

test('hovering a compaction turn shows before → after and the re-read cost', async () => {
  const compaction = {
    beforeTokens: 412_000,
    afterTokens: 18_000,
    reReadFiles: 3,
    reReadTokens: 19_000,
    files: ['a.js', 'b.js', 'c.js'],
    windowTurns: 10,
    windowSize: 10,
  };
  const turns = [
    turn(1, 100_000),
    turn(2, 412_000),
    turn(3, 18_000, { compacted: true, cacheEvent: 'compacted', deltaTokens: -394_000, cacheRate: 0, compaction }),
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  pointer(app.$('history-chart'), 'pointermove', 319);
  assert.equal(app.hooks.state.hoverTurnIdx, 2);
  assert.equal(app.$('turn-detail-cause').textContent, '3 files re-read (+19.0K)');
  assert.equal(app.$('turn-detail-cause').classList.contains('hidden'), false);
  assert.equal(app.$('turn-detail-secondary').textContent, '412.0K → 18.0K (−96%) · 0% cached');
  assert.match(app.$('turn-detail-secondary').title, /a\.js, b\.js, c\.js/);

  // While the window is still open it says so; no re-reads is reported plainly.
  app.setSnapshot(snap({ turns: [turns[0], turns[1], { ...turns[2], compaction: { ...compaction, reReadFiles: 0, reReadTokens: 0, files: [], windowTurns: 4 } }] }));
  await app.pollNow();
  pointer(app.$('history-chart'), 'pointermove', 319);
  assert.equal(app.$('turn-detail-cause').textContent, 'no re-reads · 4/10 turns so far');
});

test('a pending checkpoint shows before → estimated after', async () => {
  const turns = [
    turn(1, 100_000),
    turn(2, 180_000),
    {
      ...turn(3, 30_000),
      modelName: '',
      model: '',
      isCheckpoint: true,
      compacted: true,
      cacheEvent: 'compacted',
      deltaTokens: -150_000,
      outputTokens: 8_000,
      compaction: { beforeTokens: 180_000, afterTokens: 30_000, reReadFiles: 0, reReadTokens: 0, files: [], windowTurns: 0, windowSize: 10, pending: true },
    },
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  pointer(app.$('history-chart'), 'pointermove', 400);
  assert.equal(app.$('turn-detail-secondary').textContent, '180.0K → ~30.0K (−83%) · summary 8.0K');
});

test('cache-break hover names the cause instead of a generic tag', async () => {
  const cacheBreak = { kind: 'skill', label: 'Skill loaded: deploy/SKILL.md', detail: '/u/skills/deploy/SKILL.md', others: ['Harness re-prompt'], missedTokens: 20_000 };
  const turns = [
    turn(1, 10_000),
    turn(2, 20_000, { deltaTokens: 10_000 }),
    turn(3, 21_000, { cacheEvent: 'prefix_mutated', gapMs: 3_000, cacheRate: 0, missedCacheTokens: 20_000, cacheBreak }),
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  pointer(app.$('history-chart'), 'pointermove', 319);
  assert.match(app.$('turn-detail-secondary').textContent, /Prefix mutated \(3s\): Skill loaded: deploy\/SKILL\.md$/);
  assert.equal(
    app.$('turn-detail-secondary').title,
    'Skill loaded: deploy/SKILL.md: /u/skills/deploy/SKILL.md · Also: Harness re-prompt · 20.0K re-prefilled',
  );

  // A harness-driven reset is not a bust, but still explained.
  const harness = { kind: 'system_message', label: 'Harness injection: plan-mode notice', detail: 'Plan mode is off', others: [], missedTokens: 20_000 };
  app.setSnapshot(snap({ turns: [turns[0], turns[1], turn(3, 21_000, { cacheRate: 0, cacheBreak: harness })] }));
  await app.pollNow();
  pointer(app.$('history-chart'), 'pointermove', 319);
  assert.match(app.$('turn-detail-secondary').textContent, /Cache reset: Harness injection: plan-mode notice$/);
});

test('cache drops tooltip breaks prefix mutations down by cause', async () => {
  const s = snap();
  s.cache.busts = { ttlExpired: 1, prefixMutated: 3, wastedTokens: 60_000, causes: { unknown: 1, skill: 2 } };
  const app = await bootApp({ snapshot: s });
  assert.equal(
    app.$('kv-drops').title,
    '1 TTL expired, 3 prefix mutated (2 skill loaded, 1 no visible cause) · 60.0K tokens re-prefilled',
  );
  assert.equal(app.$('kv-drops-row').title, app.$('kv-drops').title);
});

test('Cache drops opens a list of the costliest drops, each leading to its turn in History', async () => {
  const s = orchestratorSnap(14);
  const drop = (i, extra) => Object.assign(s.turns[i - 1], { gapMs: 1_500_000, missTtlMs: 300_000, missTtlSource: 'learned', ...extra });
  drop(4, { cacheEvent: 'ttl_expired', missedCacheTokens: 30_000 });
  drop(6, { cacheEvent: 'prefix_mutated', missedCacheTokens: 50_000, gapMs: 3_000, cacheBreak: { kind: 'skill', label: 'Skill loaded: deploy/SKILL.md', detail: '/u/deploy/SKILL.md', others: [], missedTokens: 50_000 } });
  s.cache.busts = { ttlExpired: 1, prefixMutated: 1, wastedTokens: 80_000, causes: { skill: 1 } };
  const app = await bootApp({ snapshot: s });
  const row = app.$('kv-drops-row');
  const list = app.$('drops-list');
  assert.equal(row.getAttribute('aria-expanded'), 'false');
  assert.ok(list.classList.contains('hidden'));

  row.click();
  assert.equal(row.getAttribute('aria-expanded'), 'true');
  const cell = (r, cls) => r.querySelector(`.${cls}`).textContent;
  const rows = list.querySelectorAll('.waste-row');
  assert.deepEqual(
    rows.map((r) => [cell(r, 'waste-name'), cell(r, 'waste-tag'), cell(r, 'waste-tok')]),
    [
      ['Skill loaded: deploy/SKILL.md', 'T6', '50.0K'],
      ['TTL expired', 'T4', '30.0K'],
    ],
  );
  assert.match(rows[1].title, /^TTL expired \(25m ≥ learned TTL ~5m\) · Gemini 4 Hydrogen · Show T4 in History$/);

  // Orchestrator is isolated by default; T4 is an executor turn, so the filter is lifted.
  rows[1].click();
  assert.equal(app.hooks.state.tab, 'history');
  assert.equal(app.hooks.state.hoverTurnIdx, 3);
  assert.equal(app.hooks.state.chartModelFilter, null);

  // Stays open across polls, and a long list keeps to the costliest eight.
  for (let i = 1; i <= 10; i++) drop(i, { cacheEvent: 'ttl_expired', missedCacheTokens: i * 1_000 });
  app.setSnapshot({ ...s });
  await app.pollNow();
  assert.equal(list.querySelectorAll('.waste-row').length, 8);
  assert.equal(list.querySelector('.waste-more').textContent, '+2 smaller, marked in History');

  // Counts without their turns: the row stays, with nothing to open.
  const bare = snap();
  bare.cache.busts = { ttlExpired: 1, prefixMutated: 0, wastedTokens: 5_000 };
  app.setSnapshot(bare);
  await app.pollNow();
  assert.equal(row.disabled, true);
  assert.ok(list.classList.contains('hidden'));
  assert.equal(row.classList.contains('hidden'), false);
});

test('uncertain cache misses are labelled as uncertain and follow a manual TTL override', async () => {
  const turns = [
    turn(1, 10_000),
    turn(2, 20_000, { deltaTokens: 10_000 }),
    turn(3, 21_000, { cacheEvent: 'cache_evicted', missUnattributed: true, missTtlMs: 600_000, missTtlSource: 'learned', gapMs: 400_000, cacheRate: 0, missedCacheTokens: 20_000, cacheBreak: { kind: 'user', label: 'New user message', detail: 'x', others: [], missedTokens: 20_000 } }),
  ];
  const s = snap({ turns });
  s.cache.busts = { ttlExpired: 0, likelyTtlExpired: 0, evicted: 1, unknown: 1, prefixMutated: 0, wastedTokens: 40_000, causes: {} };
  const app = await bootApp({ snapshot: s, search: historyQuery });
  assert.equal(app.$('kv-drops').textContent, '2× · 40.0K');
  assert.equal(
    app.$('kv-drops').title,
    '1 evicted before the TTL (uncertain: no visible cause), 1 cause unknown (no timestamps) · 40.0K tokens re-prefilled',
  );
  pointer(app.$('history-chart'), 'pointermove', 319);
  assert.match(app.$('turn-detail-secondary').textContent, /Cache evicted\? \(6m 40s < learned TTL ~10m, no visible cause\)$/);
  assert.equal(app.$('chart-dots').children[2].getAttribute('data-bust'), 'cache_evicted');
  assert.equal(app.$('turn-detail-secondary').title, '', 'no cause tooltip on an unattributed miss');

  // Nothing learned yet: the 5m default is not called learned.
  const prior = await bootApp({ snapshot: snap({ turns: [turns[0], turns[1], { ...turns[2], missTtlMs: 300_000, missTtlSource: 'prior', gapMs: 60_000 }] }), search: historyQuery });
  pointer(prior.$('history-chart'), 'pointermove', 319);
  assert.match(prior.$('turn-detail-secondary').textContent, /Cache evicted\? \(1m < default TTL ~5m, no visible cause\)$/);

  // A 5m manual TTL makes the same 6m 40s miss an expiry.
  const manual = await bootApp({ snapshot: s, search: historyQuery, storage: { 'agy-ctx-ttl': '300000' } });
  assert.match(manual.$('kv-drops').title, /^1 TTL expired, 1 cause unknown/);
  pointer(manual.$('history-chart'), 'pointermove', 319);
  assert.match(manual.$('turn-detail-secondary').textContent, /TTL expired \(6m 40s ≥ manual TTL ~5m\)$/);
  assert.equal(manual.$('chart-dots').children[2].getAttribute('data-bust'), 'ttl_expired');
});

function costSummary(extra = {}) {
  return {
    currency: 'USD',
    total: 32.52,
    saved: 110.59,
    lost: 4.56,
    estimated: true,
    models: [
      { modelName: 'Orchestrator', turns: 40, cost: 22.19, pricing: { input: 4, cachedInput: 0.4, output: 20, source: 'default', estimated: true } },
      { modelName: 'Gemini 4 Hydrogen', turns: 172, cost: 10.33, pricing: { input: 1.25, cachedInput: 0.125, output: 10, source: 'override', estimated: false } },
    ],
    delegation: {
      orchestrator: 'Orchestrator',
      executors: ['Gemini 4 Hydrogen'],
      orchestratorCost: 22.19,
      executorCost: 10.33,
      executorTurns: 172,
      executorAtOrchestratorCost: 31.18,
      saved: 20.85,
    },
    ...extra,
  };
}

test('the cost tooltip says when the price file could not be used', async () => {
  const pricingProblem = 'The price file is not valid JSON.';
  const app = await bootApp({ snapshot: snap({ cost: costSummary({ pricingProblem }) }) });
  assert.ok(app.$('kv-cost-row').title.endsWith(`\n${pricingProblem}`));
});

test('the cost section shows estimated cost, cache savings and the delegation split', async () => {
  const app = await bootApp({ snapshot: snap({ cost: costSummary() }) });
  assert.equal(app.$('sec-cost').classList.contains('hidden'), false);
  assert.equal(app.$('cost-meta').textContent, '~$32.5');
  assert.equal(app.$('kv-cost-row').classList.contains('hidden'), false);
  assert.equal(app.$('kv-cost').textContent, '~$32.5');
  assert.match(app.$('kv-cost').title, /^Orchestrator: \$22\.2 over 40 turns \(\$4 in \/ \$0\.4 cached \/ \$20 out per MTok, estimated\)/);
  assert.match(app.$('kv-cost').title, /Gemini 4 Hydrogen: \$10\.3 over 172 turns \(\$1\.25 in \/ \$0\.125 cached \/ \$10 out per MTok, override\)/);
  assert.match(app.$('kv-cost').title, /context-monitor-pricing\.json/);
  assert.equal(app.$('kv-cost-row').title, app.$('kv-cost').title);
  assert.equal(app.$('cost-meta').title, app.$('kv-cost').title);
  assert.equal(app.$('kv-cache-saved').textContent, '~$111 saved · $4.56 lost');
  assert.equal(app.$('kv-cache-saved-row').title, app.$('kv-cache-saved').title);
  assert.equal(app.$('kv-delegation').textContent, '~$20.9 saved');
  assert.equal(
    app.$('kv-delegation').title,
    'Delegation runs routine execution turns on a cheaper model.\nGemini 4 Hydrogen ran 172 turns for $10.3; on Orchestrator the same tokens would cost $31.2. Orchestrator itself: $22.2',
  );
  assert.equal(app.$('kv-delegation-row').title, app.$('kv-delegation').title);

  // Overview groups cache, cost, and output into their own sections.
  const secCache = app.$('sec-cache');
  const secCost = app.$('sec-cost');
  const secOutput = app.$('sec-output');
  for (const id of ['kv-cached', 'kv-new', 'kv-total-cached', 'kv-drops']) {
    assert.ok(secCache.contains(app.$(id)), `sec-cache contains ${id}`);
  }
  for (const id of ['kv-cost', 'kv-cache-saved', 'kv-delegation', 'kv-last-out', 'kv-total-out']) {
    assert.equal(secCache.contains(app.$(id)), false, `sec-cache excludes ${id}`);
  }
  for (const id of ['kv-cost-row', 'kv-cache-saved-row', 'kv-delegation-row']) {
    assert.ok(secCost.contains(app.$(id)), `sec-cost contains ${id}`);
  }
  for (const id of ['kv-last-out', 'kv-total-out']) {
    assert.ok(secOutput.contains(app.$(id)), `sec-output contains ${id}`);
  }
  assert.equal(app.$('output-meta').textContent, '1.2K tok');
  assert.equal(app.$('kv-last-out').textContent, '400');
  assert.equal(app.$('kv-total-out').textContent, '1.2K');

  // Two planners delegated after a planner switch: each turn is compared with its own planner.
  const twoPlanners = costSummary();
  twoPlanners.delegation = {
    ...twoPlanners.delegation,
    orchestrator: 'Orchestrator (Gemini 4 Neon)',
    orchestrators: ['Claude Opus 4.6', 'Orchestrator (Gemini 4 Neon)'],
  };
  app.setSnapshot(snap({ cost: twoPlanners }));
  await app.pollNow();
  assert.equal(
    app.$('kv-delegation').title,
    'Delegation runs routine execution turns on a cheaper model.\nGemini 4 Hydrogen ran 172 turns for $10.3; on the planners that delegated them (Claude Opus 4.6, Orchestrator (Gemini 4 Neon)) the same tokens would cost $31.2. Those planners themselves: $22.2',
  );

  // A planner and executor that switch case and effort mid-session are still one of each.
  const step = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 0, ...extra });
  const go = (i) => JSON.stringify({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const delegate = { tool_calls: [{ name: 'exit_plan_mode' }] };
  const variants = parseTranscript(
    [
      go(0),
      step(1, 'gemini-4-neon-high', 10_000, delegate),
      step(2, 'gemini-4-hydrogen-high', 32_000),
      go(3),
      step(4, 'GEMINI-4-NEON-low', 10_000, delegate),
      step(5, 'Gemini-4-HYDROGEN-low', 32_000),
      go(6),
      step(7, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  app.setSnapshot(snap({ cost: variants.cost }));
  await app.pollNow();
  assert.equal(
    app.$('kv-delegation').title,
    'Delegation runs routine execution turns on a cheaper model.\nGemini 4 HYDROGEN ran 2 turns for $0.08; on Orchestrator (Gemini 4 Neon) the same tokens would cost $0.26. Orchestrator (Gemini 4 Neon) itself: $0.12',
  );

  // Exact prices, no cache activity, no hand-off.
  app.setSnapshot(
    snap({ cost: costSummary({ estimated: false, saved: 0, lost: 0, delegation: null, total: 0.004, models: [costSummary().models[1]] }) }),
  );
  await app.pollNow();
  assert.equal(app.$('sec-cost').classList.contains('hidden'), false);
  assert.equal(app.$('cost-meta').textContent, '<$0.01');
  assert.equal(app.$('kv-cost').textContent, '<$0.01');
  assert.ok(app.$('kv-cache-saved-row').classList.contains('hidden'));
  assert.ok(app.$('kv-delegation-row').classList.contains('hidden'));

  app.setSnapshot(snap());
  await app.pollNow();
  assert.ok(app.$('sec-cost').classList.contains('hidden'));
  assert.equal(app.$('cost-meta').textContent, '');
  assert.equal(app.$('cost-meta').title, '');
  assert.ok(app.$('kv-cost-row').classList.contains('hidden'));
});

function subagentRollup() {
  return {
    count: 2,
    found: 1,
    turns: 56,
    inputTokens: 3_265_562,
    cachedTokens: 2_878_608,
    outputTokens: 49_801,
    totalTokens: 3_315_363,
    cacheRate: 0.8815,
    cost: 1.34,
    costEstimated: true,
    items: [
      { id: 'bbbbbbbb-1111-2222-3333-444444444444', role: 'Smoke Tester', type: 'browser', turn: 2, found: true, modelName: 'Gemini 4 Hydrogen', turns: 56, inputTokens: 3_265_562, cachedTokens: 2_878_608, outputTokens: 49_801, cacheRate: 0.8815, cost: 1.34, costEstimated: true },
      { id: 'cccccccc-1111-2222-3333-444444444444', role: '', type: 'research', turn: 99, found: false, modelName: '', turns: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheRate: 0, cost: 0 },
    ],
  };
}

test('subagents roll up in a collapsed section that lists each child and opens its spawning turn', async () => {
  const s = orchestratorSnap(6);
  s.subagents = subagentRollup();
  const app = await bootApp({ snapshot: s });
  const sec = app.$('sec-subagents');
  assert.equal(sec.classList.contains('hidden'), false);
  assert.ok(sec.classList.contains('collapsed'), 'collapsed by default');
  assert.equal(app.$('subagents-meta').textContent, '2 · 3.3M tok · 88% cached · ~$1.34');

  const rows = app.$('subagents-list').querySelectorAll('.waste-row');
  const cell = (row, cls) => row.querySelector(`.${cls}`).textContent;
  assert.deepEqual(
    rows.map((r) => [cell(r, 'waste-name'), cell(r, 'waste-tag'), cell(r, 'waste-tok'), cell(r, 'waste-where')]),
    [
      ['Smoke Tester', 'browser · Gemini 4 Hydrogen', '3.3M', '56 turns · 88% cached · ~$1.34 · spawned T2'],
      ['research', 'research', '—', 'Transcript not found'],
    ],
  );
  // The parent's context bar is unaffected.
  assert.equal(app.$('used-tokens').textContent, '60.0K');

  assert.equal(rows[1].tagName.toLowerCase(), 'div');
  rows[0].click();
  assert.equal(app.hooks.state.tab, 'history');
  assert.equal(app.hooks.state.hoverTurnIdx, 1);

  app.setSnapshot(orchestratorSnap(6));
  await app.pollNow();
  assert.ok(app.$('sec-subagents').classList.contains('hidden'));
});

test('a capped subagent rollup labels its totals as partial', async () => {
  const s = orchestratorSnap(6);
  s.subagents = { ...subagentRollup(), count: 25, shown: 24, truncated: true, totalTokens: 240_000, inputTokens: 240_000, cachedTokens: 0, outputTokens: 0, cacheRate: 0, cost: 0 };
  const app = await bootApp({ snapshot: s });
  assert.equal(app.$('subagents-meta').textContent, '25 (first 24 shown) · ≥240.0K tok · 0% cached');
  assert.match(app.$('subagents-meta').title, /lower bounds/);

  // A capped estimate keeps both markers.
  const priced = orchestratorSnap(6);
  priced.subagents = { ...s.subagents, cost: 1.2, costEstimated: true };
  const app2 = await bootApp({ snapshot: priced });
  assert.match(app2.$('subagents-meta').textContent, / · ≥~\$1\.2/);
});

// ---- Optimal compaction (Auto alert) ----------------------------------------

function planFixture(over = {}) {
  return {
    target: 243_000,
    optimum: 243_000,
    floor: 113_000,
    lo: 184_000,
    hi: 351_000,
    clamped: false,
    floorAboveCap: false,
    task: 'mixed',
    costRatio: 1,
    params: { S: 30_000, D: 1_500, SUMM: 3_000, P: 55, measuredP: 20, source: 'learned', compactions: 4, measuredCompactions: 4, sessions: 3 },
    coverage: { atTarget: 0.82, medianDistance: 60_000, samples: 120 },
    taskProfile: { kind: 'mixed', label: 'Mixed', calls: 30 },
    readAmplification: 240,
    ...over,
  };
}

function autoSnap(ctx, { plan = planFixture(), ...rest } = {}) {
  return snap({ turns: [turn(1, ctx - 20_000), turn(2, ctx - 10_000), turn(3, ctx)], compactionPlan: plan, ...rest });
}

test('Auto compact alert uses the learned plan: label, band and explanatory tooltip', async () => {
  const app = await bootApp({ snapshot: autoSnap(100_000), storage: { 'agy-ctx-compact-at': 'auto' } });
  assert.match(app.$('compact-btn').textContent, /^Auto · 243/);
  const opt = app.$('compact-menu').querySelector('[data-compact="auto"]');
  assert.match(opt.textContent, /^Auto \(~243K\)$/);
  assert.equal(opt.title, "Compacting around 243K is cheapest for how you work: later, every turn re-reads more context; earlier, you pay to rebuild what the summary dropped. Anywhere in 184K–351K costs about the same. Learned from 4 compactions in 3 sessions. It only alerts you; it never compacts for you.");
  assert.doesNotMatch(opt.title, /base|summary \d|recovery|measured/, 'no raw model parameters');
  assert.equal(app.$('compact-btn').title, opt.title, 'the button and the option say the same');

  const band = app.$('compact-band');
  assert.equal(band.classList.contains('hidden'), false);
  assert.equal(band.style.left, '18.40%');
  assert.equal(band.style.width, '16.70%');
  assert.equal(app.$('compact-marker').style.left, '24.30%');
  assert.equal(app.$('compact-status').classList.contains('hidden'), true);

  // Before anything is learned the label is the same; the hover tooltip says it is an estimate.
  const est = await bootApp({
    snapshot: autoSnap(100_000, { plan: planFixture({ params: { ...planFixture().params, source: 'prior' } }) }),
    storage: { 'agy-ctx-compact-at': 'auto' },
  });
  const estOpt = est.$('compact-menu').querySelector('[data-compact="auto"]');
  assert.match(estOpt.textContent, /^Auto \(~243K\)$/);
  assert.match(estOpt.title, /Based on typical sessions until you've compacted a few times\./);
  assert.match(est.$('compact-btn').title, /^Compacting around 243K is cheapest/);
});

test('Auto alert is clamped to 85% of the window and reports Compact ready past the target', async () => {
  const small = autoSnap(150_000, { modelContextLimit: 200_000 });
  const app = await bootApp({ snapshot: small, storage: { 'agy-ctx-compact-at': 'auto' } });
  assert.equal(app.hooks.state.compactSetting, 'auto');
  // The bar's band sits below the cap and is never empty.
  const band = app.$('compact-band');
  assert.equal(band.classList.contains('hidden'), false);
  assert.ok(parseFloat(band.style.width) > 0);

  // Raising the window limit lifts the cap: the plan is not frozen at the model's default.
  const wide = await bootApp({ snapshot: small, storage: { 'agy-ctx-compact-at': 'auto', 'agy-ctx-limit': '1000000' } });
  assert.match(wide.$('compact-btn').textContent, /^Auto · 243/);

  const ready = await bootApp({ snapshot: autoSnap(250_000), storage: { 'agy-ctx-compact-at': 'auto' } });
  assert.equal(ready.$('compact-status').textContent, 'Compact ready');
  assert.ok(ready.$('compact-status').classList.contains('reached'));
});

test('a window below the floor never shows Compact ready, and says why', async () => {
  // 128K ceiling: the 85% cap (108.8K) is below the 113K floor.
  const plan = planFixture({ floor: 113_000 });
  const app = await bootApp({ snapshot: autoSnap(110_000, { plan }), storage: { 'agy-ctx-compact-at': 'auto', 'agy-ctx-limit': '128000' } });
  const status = app.$('compact-status');
  assert.equal(status.textContent, 'Window < floor');
  assert.equal(status.classList.contains('reached'), false);
  assert.match(status.title, /below the learned floor \(~113\.0K\): compacting costs more than it saves/);
  assert.equal(app.$('compact-marker').classList.contains('reached'), false);
  assert.match(app.$('compact-marker').title, /^Safety cap at 108\.8K/);
  // The Auto tooltip agrees with the status: no point here is "cheapest".
  const tip = app.$('compact-btn').title;
  assert.match(tip, /^This window is too small to compact profitably: even at 85% of it \(109K\) you're below ~113K/);
  assert.match(tip, /Compact only to avoid running out\./);
  assert.doesNotMatch(tip, /cheapest|costs about the same/);

  // Below the cap: nothing to say yet, and the countdown is to full, not to compact.
  const growth = { turnsSinceCompact: 6, models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 100_000, perTurn: 5_000, sampleTurns: 5 }] };
  const early = await bootApp({ snapshot: autoSnap(100_000, { plan, growth }), storage: { 'agy-ctx-compact-at': 'auto', 'agy-ctx-limit': '128000' } });
  assert.equal(early.$('compact-status').classList.contains('hidden'), true);
  assert.equal(early.$('burn-hint').textContent, '~6 turns to full');
  assert.equal(early.$('burn-hint').classList.contains('soon'), false);
});

test('inside the band, a cold cache or heavy dead weight makes it Cheap to compact', async () => {
  const cold = await bootApp({
    snapshot: autoSnap(200_000, { lastTurnMs: Date.now() - 2 * 60 * 60_000 }),
    storage: { 'agy-ctx-compact-at': 'auto' },
  });
  const status = cold.$('compact-status');
  assert.equal(status.textContent, 'Cheap to compact');
  assert.ok(status.classList.contains('window'));
  assert.match(status.title, /cache is already cold/);

  const dead = await bootApp({
    snapshot: autoSnap(200_000, { deadWeight: { totalTokens: 50_000, items: [] } }),
    storage: { 'agy-ctx-compact-at': 'auto' },
  });
  assert.equal(dead.$('compact-status').textContent, 'Cheap to compact');
  assert.match(dead.$('compact-status').title, /50\.0K of it is reclaimable/);

  // Below the band, or with a warm cache and little dead weight: no nudge.
  for (const s of [autoSnap(150_000, { lastTurnMs: Date.now() - 2 * 60 * 60_000 }), autoSnap(200_000)]) {
    const a = await bootApp({ snapshot: s, storage: { 'agy-ctx-compact-at': 'auto' } });
    assert.equal(a.$('compact-status').classList.contains('hidden'), true);
  }
});

test('a manual alert below the learned floor warns that it compacts too early', async () => {
  const floorAt = (ctx) => autoSnap(ctx, { plan: planFixture({ floor: 140_000 }) });
  const app = await bootApp({ snapshot: floorAt(60_000), storage: { 'agy-ctx-compact-at': '128000' } });
  assert.match(app.$('compact-btn').title, /^Below the learned floor \(~140\.0K\)/);
  assert.equal(app.$('compact-band').classList.contains('hidden'), true);
  // Visible, not just a tooltip.
  assert.equal(app.$('compact-status').textContent, 'Too early');
  assert.equal(app.$('compact-status').classList.contains('hidden'), false);
  const above = await bootApp({ snapshot: floorAt(60_000), storage: { 'agy-ctx-compact-at': '150000' } });
  assert.equal(above.$('compact-btn').title, 'Set compact alert threshold');
  assert.equal(above.$('compact-status').classList.contains('hidden'), true);
});

test('subagents that start heavy or run long are flagged', async () => {
  const s = orchestratorSnap(6);
  const rollup = subagentRollup();
  rollup.items[0] = { ...rollup.items[0], startContext: 180_000, heavyStart: true, longRun: true };
  s.subagents = rollup;
  const app = await bootApp({ snapshot: s });
  const row = app.$('subagents-list').querySelectorAll('.waste-row')[0];
  assert.ok(row.classList.contains('sub-heavy'));
  assert.equal(row.querySelector('.waste-dot').dataset.reason, 'subagent-heavy');
  assert.match(row.querySelector('.waste-where').textContent, /starts at 180\.0K · long run$/);
  assert.match(row.title, /inherited a large context/);
});

test('Cheap to compact appears while idle as the cache goes cold, without a new transcript', async () => {
  const app = await bootApp({ snapshot: autoSnap(200_000), storage: { 'agy-ctx-compact-at': 'auto' } });
  assert.equal(app.$('compact-status').classList.contains('hidden'), true);
  app.hooks.state.snapshot.cache.lastTurnMs = Date.now() - 2 * 60 * 60_000;
  app.tick();
  assert.equal(app.$('compact-status').textContent, 'Cheap to compact');
});

test('variable LRU caches count as cold only when the TTL row says so', async () => {
  const ttl = { regime: 'variable', source: 'learned', ttlMs: 10 * 60_000, sharpness: 2, sampleCount: 50 };
  const at = (agoMs) => autoSnap(200_000, { lastTurnMs: Date.now() - agoMs, ttl });
  // 12 minutes: ~41% warm, "expiring" in the TTL row, so not cold yet.
  const expiring = await bootApp({ snapshot: at(12 * 60_000), storage: { 'agy-ctx-compact-at': 'auto' } });
  assert.equal(expiring.$('compact-status').classList.contains('hidden'), true);
  // 20 minutes: ~20% warm → cold.
  const cold = await bootApp({ snapshot: at(20 * 60_000), storage: { 'agy-ctx-compact-at': 'auto' } });
  assert.equal(cold.$('compact-status').textContent, 'Cheap to compact');
});

test('the compact marker and band are labelled on the usage bar and in Turn history', async () => {
  const app = await bootApp({ snapshot: autoSnap(230_000), storage: { 'agy-ctx-compact-at': 'auto' }, search: historyQuery });
  const label = app.$('compact-scale-label');
  assert.equal(app.$('compact-scale').classList.contains('hidden'), false);
  assert.equal(label.textContent, 'compact ~243K · best 184K–351K');
  assert.equal(label.style.left, '24.30%');

  const chartLabel = app.$('chart-compact-label');
  assert.equal(chartLabel.classList.contains('hidden'), false);
  assert.equal(chartLabel.textContent, 'compact 243K');

  // A fixed alert names just the threshold; Off removes the label row.
  const fixed = await bootApp({ snapshot: autoSnap(230_000), storage: { 'agy-ctx-compact-at': '200000' }, search: historyQuery });
  assert.equal(fixed.$('compact-scale-label').textContent, 'compact at 200K');
  assert.equal(fixed.$('chart-compact-label').textContent, 'compact 200K');
  const off = await bootApp({ snapshot: autoSnap(100_000), storage: { 'agy-ctx-compact-at': 'off' } });
  assert.equal(off.$('compact-scale').classList.contains('hidden'), true);
  // The row keeps its own "Compact alert" caption, styled apart from the bar's label.
  const caption = off.doc.querySelectorAll('.compact-row .compact-label')[0];
  assert.equal(caption.textContent, 'Compact alert');
  assert.equal(off.$('compact-btn').textContent, 'Off');
  assert.equal(off.$('compact-scale-label').className.includes('compact-label'), false);
  const css = readFileSync(join(repoDir, 'sidecars/context_monitor/styles.css'), 'utf8');
  assert.equal((css.match(/^\.compact-label \{/gm) || []).length, 1, 'one .compact-label rule');

  // Fresh sessions default Compact alert to Auto.
  const fresh = await bootApp({ snapshot: autoSnap(100_000) });
  assert.equal(fresh.hooks.state.compactSetting, 'auto');
  assert.match(fresh.$('compact-btn').textContent, /^Auto · 243/);
});

test('a host that pushes snapshots replaces the page poll loop', async () => {
  const handlers = [];
  const requests = [];
  const first = snap();
  const app = await bootApp({
    extraWindow: {
      sidecar: {
        conversationId: 'auto',
        host: 'vscode',
        fetch: async (url) => {
          if (url.startsWith('/api/beta-config')) return { ok: true, status: 200, json: async () => ({}) };
          if (url.startsWith('/api/sessions')) return { ok: false, status: 404, json: async () => ({}) };
          requests.push(url);
          return { ok: true, status: 200, json: async () => structuredClone(first) };
        },
        onSnapshot: (cb) => handlers.push(cb),
      },
    },
  });
  // One fetch on load, then no poll timer: the host drives updates.
  assert.equal(requests.length, 1);
  assert.equal(handlers.length, 1);
  assert.equal(app.hooks.state.snapshot.currentContext, 40_000);
  assert.ok(!app.timeouts.some((t) => t.ms === 1500 || t.ms === 5000), 'no page poll scheduled');

  // A pushed snapshot renders like a fetched one; an unchanged reply only moves the etag.
  const next = snap({ turns: [turn(1, 10_000), turn(2, 20_000), turn(3, 40_000), turn(4, 55_000)] });
  handlers[0](next);
  assert.equal(app.hooks.state.snapshot.currentContext, 55_000);
  assert.equal(app.hooks.state.etag, next.etag);
  handlers[0]({ conversationId: CONV, unchanged: true, etag: 'e-same' });
  assert.equal(app.hooks.state.snapshot.currentContext, 55_000);
  assert.equal(app.hooks.state.etag, 'e-same');
  assert.equal(requests.length, 1);
});

test('the page loads nothing from the network: no external fonts, styles or scripts', () => {
  const dir = join(repoDir, 'sidecars', 'context_monitor');
  const files = [...['index.html', 'styles.css'].map((file) => ({ file, code: readFileSync(join(dir, file), 'utf-8') })), ...uiScripts()];
  for (const { file, code: text } of files) {
    assert.doesNotMatch(text, /fonts\.(googleapis|gstatic)\.com/, `${file} references Google Fonts`);
    if (file === 'index.html') assert.doesNotMatch(text, /(href|src)=["']https?:/i, 'index.html loads a remote URL');
    if (file === 'styles.css') assert.doesNotMatch(text, /@import|url\(\s*["']?https?:/i, 'styles.css loads a remote URL');
  }
});

test('the headline and breakdown explain what they measure', async () => {
  const app = await bootApp({ snapshot: snap() });
  assert.match(app.$('used-tokens').title, /last recorded model request/);
  assert.match(app.$('used-tokens').title, /next request/);
  assert.match(app.$('breakdown').title, /Estimated share/);
  assert.match(app.$('breakdown').title, /exact total/);
  assert.match(app.$('seg-bar').title, /scaled/);
  const rows = app.$('breakdown').children.filter((r) => r.dataset.cat !== 'free');
  assert.ok(rows.length > 0);
  for (const row of rows) assert.match(row.title, /estimated share/);

  // After a compaction the headline keeps its own, more specific note.
  const pending = await bootApp({ snapshot: snap({ turns: [turn(1, 40_000), turn(2, 9_000, { isCheckpoint: true })] }) });
  assert.equal(pending.$('used-tokens').title, 'Estimated after compaction (exact on next turn)');
  assert.equal(pending.$('used-pct').title, 'Estimated after compaction (exact on next turn)');
});

test('Est. cost shows inline 5h/weekly quota percentages and rolling window details in tooltip', async () => {
  const now = Date.now();
  const app = await bootApp({
    snapshot: snap({
      cost: costSummary({
        total: 9.21,
        quota: {
          group: 'gemini',
          groupName: 'Gemini Models',
          sessionCost: 9.21,
          totalSessionCost: 9.21,
          fetchedAtMs: now,
          fiveHour: {
            budgetUsd: 42,
            sessionShare: 0.219,
            source: 'calibrated',
            windowSpend: 21.77,
            windowTurns: 287,
            remainingFraction: 0.49,
            usedFraction: 0.51,
            resetTimeMs: now + 2 * 3_600_000 + 41 * 60_000,
          },
          weekly: {
            budgetUsd: 154,
            sessionShare: 0.0598,
            source: 'calibrated',
            windowSpend: 103.6,
            windowTurns: 1050,
            remainingFraction: 0.325,
            usedFraction: 0.675,
            resetTimeMs: now + (5 * 24 + 23) * 3_600_000,
          },
        },
      }),
    }),
  });
  assert.equal(app.$('kv-cost').textContent, '~$9.21 (~22% 5h · ~6% wk)');
  assert.match(app.$('kv-cost').title, /Gemini Models quota \(auto-calibrated from agy usage\):/);
  assert.match(app.$('kv-cost').title, /This session: ~22% of 5h limit · ~6% of weekly limit/);
  assert.match(app.$('kv-cost').title, /5h window: 51% used \(49% left\) · resets in 2h 4\dm · \$21\.8 rolling spend · ~\$42\.0 cap/);
  assert.match(app.$('kv-cost').title, /Weekly window: 68% used \(33% left\) · resets in 5d 2[23]h · \$104 rolling spend · ~\$154 cap/);
});

test('Est. cost quota shares under 1% read "<1%", without a doubled "~"', async () => {
  const win = (sessionShare) => ({ budgetUsd: 50, sessionShare, source: 'cached', windowSpend: 1, expired: false, remainingFraction: 0.5, usedFraction: 0.5, resetTimeMs: Date.now() + 3_600_000 });
  const quota = { group: 'gemini', groupName: 'Gemini Models', sessionCost: 0.23, totalSessionCost: 0.23, fetchedAtMs: Date.now(), fiveHour: win(0.0051), weekly: win(0.001) };
  const app = await bootApp({ snapshot: snap({ cost: costSummary({ total: 0.23, quota }) }) });
  assert.equal(app.$('kv-cost').textContent, '~$0.23 (~0.5% 5h · <1% wk)');
  assert.match(app.$('kv-cost').title, /This session: ~0\.5% of 5h limit · <1% of weekly limit/);
});

test('Est. cost tooltip marks a window that reset since the last reading as unavailable, not its old balance', async () => {
  const now = Date.now();
  const app = await bootApp({
    snapshot: snap({
      cost: costSummary({
        total: 9.21,
        quota: {
          group: 'gemini',
          groupName: 'Gemini Models',
          fetchedAtMs: now - 600_000,
          fiveHour: { budgetUsd: 42, sessionShare: 0.219, source: 'cached', windowSpend: 0, expired: true, remainingFraction: null, usedFraction: null, resetTimeMs: null },
          weekly: { budgetUsd: 154, sessionShare: 0.0598, source: 'cached', windowSpend: 103.6, expired: false, remainingFraction: 0.325, usedFraction: 0.675, resetTimeMs: now + 86_400_000 },
        },
      }),
    }),
  });
  const tip = app.$('kv-cost').title;
  assert.match(tip, /5h window: balance unavailable \(reset since the last reading\) · ~\$42\.0 cap/);
  assert.match(tip, /Weekly window: 68% used \(33% left\) · resets in 1d/);
  assert.doesNotMatch(tip, /5h window: \d+% used/);
});

test('the quota row shows the window closest to running out, with its pace', async () => {
  const HOUR = 3_600_000;
  const boot = async (fiveHour, weekly, fetchedAgoMs = 0) => {
    const now = Date.now();
    const win = ([left, resetInMs, extra]) => ({ budgetUsd: 50, sessionShare: 0.1, source: 'cached', windowSpend: 1, expired: false, remainingFraction: left, usedFraction: left == null ? null : 1 - left, resetTimeMs: resetInMs == null ? null : now + resetInMs + 1_000, ...extra });
    const quota = { group: 'gemini', groupName: 'Gemini Models', fetchedAtMs: now - fetchedAgoMs, fiveHour: win(fiveHour), weekly: win(weekly) };
    const app = await bootApp({ snapshot: snap({ cost: costSummary({ total: 5, quota }) }) });
    const val = app.$('quota-val');
    return { app, hidden: app.$('quota-row').classList.contains('hidden'), text: `${app.$('quota-label').textContent}: ${val.textContent.replaceAll('\u00a0', ' ')}`, short: val.classList.contains('is-short'), tip: app.$('quota-row').title };
  };

  // 69% used with 51.5h of 168h left: 0.69 / (116.5 / 168) = 99.5%.
  const onPace = await boot([1, 5 * HOUR], [0.31, 51.5 * HOUR]);
  assert.equal(onPace.text, 'Weekly quota: 31% left · resets in 2d 3h · on pace for ~100%');
  assert.equal(onPace.short, false);
  assert.match(onPace.tip, /5h window: 0% used \(100% left\)/);
  assert.match(onPace.tip, /average rate/);

  // 60% used after 2h: the rest lasts 1h 20m, though the weekly window has less left.
  const runsOut = await boot([0.4, 3 * HOUR], [0.35, 24 * HOUR]);
  assert.equal(runsOut.text, '5h quota: 40% left · resets in 3h · runs out in ~1h 20m');
  assert.equal(runsOut.short, true);

  // Too early in the window to give a pace.
  const early = await boot([0.95, 4.8 * HOUR], [1, 160 * HOUR]);
  assert.equal(early.text, '5h quota: 95% left · resets in 4h 48m');
  assert.doesNotMatch(early.tip, /average rate/);

  // Used up: no pace, and it wins over a window that is only running out.
  const empty = await boot([0.4, 3 * HOUR], [0, 24 * HOUR]);
  assert.equal(empty.text, 'Weekly quota: 0% left · resets in 1d');
  assert.equal(empty.short, true);

  // A reading from before a reset says nothing about that window.
  const stale = await boot([0.01, -60_000], [0.8, 84 * HOUR]);
  assert.equal(stale.text, 'Weekly quota: 80% left · resets in 3d 12h · on pace for ~40%');
  assert.equal((await boot([null, null, { expired: true }], [null, null])).hidden, true);

  const none = await bootApp({ snapshot: snap({ cost: costSummary({ total: 5 }) }) });
  assert.equal(none.$('quota-row').classList.contains('hidden'), true);
});

// ---- Follow-ups: TTL estimate on Auto, hog ↔ chart link, export label ----------

test('the multi-model TTL window shows the Auto estimate, one line per model when they differ', async () => {
  const prior = { ttlMs: 300_000, source: 'prior', regime: 'fixed', sampleCount: 0 };
  const learned = (ms) => ({ ttlMs: ms, source: 'learned', regime: 'fixed', sampleCount: 9, longestWarmMs: ms, coldCount: 1, shortestColdMs: ms + 1 });
  const model = (name, ttl) => ({ modelName: name, cachedPrefix: 1_000, newInput: 100, cacheRate: 0.9, lastTurnMs: Date.now() - 1_000, turnCount: 3, ttl });

  const same = await bootApp({ snapshot: snap({ models: [model('A', prior), model('B', prior)] }) });
  assert.equal(same.$('ttl-multi-btn').textContent, 'Auto (~5m)');

  const one = await bootApp({ snapshot: snap({ models: [model('A', learned(600_000)), model('B', learned(600_000))] }) });
  assert.equal(one.$('ttl-multi-btn').textContent, 'Auto (~10m)');

  const mixed = await bootApp({ snapshot: snap({ models: [model('A', prior), model('B', learned(3_600_000))] }) });
  const btn = mixed.$('ttl-multi-btn');
  assert.ok(btn.classList.contains('ttl-multi-lines'));
  const lines = btn.querySelectorAll('.ttl-line');
  assert.deepEqual(lines.map((l) => l.textContent), ['Auto (~5m)', 'Auto (~1h)']);
  for (const l of lines) assert.ok(l.querySelector('.cache-model-dot').style.background, 'each line carries its model color');
  assert.match(btn.title, /hover a line/);
});

test('the Auto TTL reads Auto (~Xm), and its hover tooltips say how each estimate was made', async () => {
  const variable = { ttlMs: 600_000, source: 'learned', regime: 'variable', sampleCount: 12, warmCount: 7, coldCount: 5, longestWarmMs: 1_200_000, shortestColdMs: 300_000 };
  const lower = { ttlMs: 690_000, source: 'lower-bound', regime: 'fixed', sampleCount: 4, warmCount: 4, coldCount: 0, longestWarmMs: 600_000 };
  const prior = { ttlMs: 300_000, source: 'prior', regime: 'fixed', sampleCount: 1 };
  const model = (name, ttl) => ({ modelName: name, cachedPrefix: 1_000, newInput: 100, cacheRate: 0.9, lastTurnMs: Date.now() - 1_000, turnCount: 3, ttl });

  const app = await bootApp({ snapshot: snap({ models: [model('A', variable), model('B', lower), model('C', prior)] }) });
  const lines = app.$('ttl-multi-btn').querySelectorAll('.ttl-line');
  assert.deepEqual(lines.map((l) => l.textContent), ['Auto (~10m)', 'Auto (~12m)', 'Auto (~5m)']);
  assert.equal(lines[0].title, 'A: Cache usually lasts ~10m after a turn. Reply within that to reuse it; after, the next turn re-reads the whole context at full price. Varies: some pauses stayed cached longer, some expired sooner. Learned from 12 pauses.');
  assert.equal(lines[1].title, "B: Cache lasted at least 10m after a turn: it hasn't expired in any pause yet, so Auto estimates ~12m. Reply within that to reuse it; after, the next turn re-reads the whole context at full price. Learned from 4 pauses.");
  assert.equal(lines[2].title, 'C: Assuming the cache lasts ~5m (a common default) until your sessions have enough pauses to learn from (1 so far). Reply within that to reuse it; after, the next turn re-reads the whole context at full price.');
  for (const l of lines) {
    assert.doesNotMatch(l.textContent + l.title, /LRU/);
  }
  const single = await bootApp({ snapshot: snap({ cache: { ttl: variable, lastTurnMs: Date.now() - 1_000, cachedPrefix: 1_000 } }) });
  assert.match(single.$('ttl-btn').title, /: Cache usually lasts ~10m after a turn\./);
  for (const id of ['ttl-menu', 'ttl-multi-menu']) {
    const auto = app.$(id).querySelector('[data-ttl="auto"]');
    assert.doesNotMatch(auto.textContent, /LRU/);
    assert.match(auto.title, /pauses?/);
    assert.doesNotMatch(auto.title, /idle gap|warm up|cold from/);
  }
});

test('hovering a context hog selects its turn in Turn history, and the chart marks the hog back', async () => {
  const hogs = [
    { label: 'big.log', tool: 'run_command', category: 'terminal', tokens: 12_000, turn: 2 },
    { label: 'a.js', tool: 'view_file', category: 'files', tokens: 8_000, turn: 3 },
  ];
  const app = await bootApp({ snapshot: snap({ topHogs: hogs }), search: historyQuery });
  const rows = app.doc.querySelectorAll('#hogs-list .hog-row');
  assert.equal(rows.length, 2);

  rows[0].dispatchEvent({ type: 'mouseenter' });
  assert.equal(app.hooks.state.hoverTurnIdx, 1);
  assert.equal(app.$('turn-detail-title').textContent, 'Turn 2 · Gemini 4 Hydrogen');
  assert.ok(rows[0].classList.contains('is-linked'));
  assert.ok(!rows[1].classList.contains('is-linked'));

  rows[0].dispatchEvent({ type: 'mouseleave' });
  assert.equal(app.hooks.state.hoverTurnIdx, null);
  assert.equal(app.$('turn-detail-title').textContent, 'Hover a turn for details');
  assert.ok(!rows[0].classList.contains('is-linked'));

  // Orchestrator sessions open filtered to the Orchestrator: a hog from an
  // executor turn selects the executor in the legend while hovered, then the
  // filter comes back.
  const orch = orchestratorSnap(6);
  orch.topHogs = [{ label: 'x.py', tool: 'view_file', category: 'files', tokens: 9_000, turn: 2 }];
  const app2 = await bootApp({ snapshot: orch, search: historyQuery });
  assert.equal(app2.hooks.state.chartModelFilter, 'Orchestrator');
  const row = app2.doc.querySelector('#hogs-list .hog-row');
  row.dispatchEvent({ type: 'mouseenter' });
  assert.equal(app2.hooks.state.hoverTurnIdx, 1);
  assert.equal(app2.hooks.state.chartModelFilter, 'Gemini 4 Hydrogen');
  const legend = app2.$('chart-legend').children;
  assert.deepEqual(legend.map((c) => c.classList.contains('is-dimmed')), [true, false], 'Orchestrator dimmed, executor selected');
  assert.ok(row.classList.contains('is-linked'));
  row.dispatchEvent({ type: 'mouseleave' });
  assert.equal(app2.hooks.state.hoverTurnIdx, null);
  assert.equal(app2.hooks.state.chartModelFilter, 'Orchestrator');
});

test('the chart export button says what it does', async () => {
  const html = readFileSync(join(repoDir, 'sidecars', 'context_monitor', 'index.html'), 'utf-8');
  const buttons = [...html.matchAll(/<button type="button" class="sec-export"[\s\S]*?<\/button>/g)].map((m) => m[0]);
  assert.equal(buttons.length, 2);
  for (const b of buttons) {
    assert.match(b, /<span class="sec-export-label" aria-hidden="true">Copy image<\/span>/);
    // The spoken name starts with the visible label, so "click Copy image" works in voice control.
    assert.match(b, /aria-label="Copy image of [a-z ]+ chart"/);
    assert.match(b, /title="[^"]*session titles, IDs, paths and file names/);
  }
});

test('Auto limit is the point Antigravity auto-compacts at, not the full window', async () => {
  const app = await bootApp({ snapshot: snap({ autoCompactLimit: 512_000, autoCompactSource: 'default' }) });
  assert.equal(app.$('limit-btn').textContent, '512K');
  assert.match(app.$('limit-btn').title, /^Auto \(512K\): Antigravity compacts on its own here, Antigravity's default \(the model's window is 1M\)/);
  const auto = app.$('limit-menu').querySelector('[data-limit="auto"]');
  assert.equal(auto.textContent, 'Auto (512K)');

  const override = await bootApp({ snapshot: snap({ autoCompactLimit: 800_000, autoCompactSource: 'override' }) });
  assert.equal(override.$('limit-btn').textContent, '800K');
  assert.match(override.$('limit-btn').title, /AGY_CLI_AUTO_COMPACT_OVERRIDE/);

  // Context well past the point means it did not apply to this session.
  const past = await bootApp({ snapshot: snap({ autoCompactLimit: 512_000, turns: [turn(1, 300_000), turn(2, 700_000)] }) });
  assert.equal(past.$('limit-btn').textContent, '1M');

  const none = await bootApp({ snapshot: snap() });
  assert.equal(none.$('limit-btn').textContent, '1M');
  assert.match(none.$('limit-btn').title, /^Auto \(1M model max\)/);
});

test('hovering a selectable control shows its title in the in-page tooltip, then gives the title back', async () => {
  const ttl = { ttlMs: 859_000, source: 'learned', regime: 'variable', sampleCount: 12, warmCount: 7, coldCount: 5, longestWarmMs: 1_200_000, shortestColdMs: 300_000 };
  const app = await bootApp({ snapshot: snap({ ttl, lastTurnMs: Date.now() - 1_000, cachedPrefix: 1_000 }) });
  const btn = app.$('ttl-btn');
  const title = btn.title;
  assert.match(title, /: Cache usually lasts ~14m after a turn\./);
  const tip = app.$('cm-tip');
  assert.equal(tip.hidden, true);

  btn.dispatchEvent({ type: 'mouseover' });
  assert.equal(btn.title, '', 'the native tooltip is suppressed while ours shows');
  const pending = app.timeouts.at(-1);
  assert.equal(pending.ms, 350);
  pending.fn();
  assert.equal(tip.hidden, false);
  assert.equal(tip.textContent, title);

  btn.dispatchEvent({ type: 'mouseout', relatedTarget: null });
  assert.equal(tip.hidden, true);
  assert.equal(btn.title, title, 'the title is restored on leave');

  // Rows that aren't selectable keep their native title.
  const row = app.$('kv-cached-row');
  const rowTitle = row.title;
  const before = app.timeouts.length;
  row.dispatchEvent({ type: 'mouseover' });
  assert.equal(row.title, rowTitle);
  assert.equal(app.timeouts.length, before);
  assert.equal(tip.hidden, true);
});

const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444';
const CHILD = 'cccccccc-1111-2222-3333-444444444444';

function sessionList(extra = {}) {
  const now = Date.now();
  return {
    current: CONV,
    sessions: [
      { id: CHILD, title: 'Check the build', mtimeMs: now - 30_000, isSubagent: true },
      { id: CONV, title: 'Refactor the parser', mtimeMs: now - 5 * 60_000, isSubagent: false },
      { id: OTHER, title: 'Write release notes', mtimeMs: now - 3 * 3_600_000, isSubagent: false },
    ],
    ...extra,
  };
}

function sessionOpts(app) {
  return app.$('session-menu').querySelectorAll('.session-opt').map((o) => ({
    id: o.dataset.session,
    title: o.querySelector('.session-opt-title').textContent,
    meta: o.querySelector('.session-opt-meta').textContent,
    active: o.classList.contains('active'),
  }));
}

test('the session picker stays hidden on a host without /api/sessions', async () => {
  const app = await bootApp({ snapshot: snap() });
  assert.equal(app.sessionRequests.length, 1);
  assert.ok(app.$('session-bar').classList.contains('hidden'));
});

test('the session picker lists recent sessions and tracks the chosen one until reset to the current session', async () => {
  const app = await bootApp({
    sessions: sessionList(),
    respond: (q) => snap({ conversationId: q.conversationId }),
  });
  assert.equal(app.$('session-bar').classList.contains('hidden'), false);
  assert.equal(app.$('session-kind').textContent, 'Current');
  assert.equal(app.$('session-label').textContent, 'Refactor the parser');

  app.$('session-btn').click();
  await flush();
  assert.equal(app.$('session-menu').classList.contains('hidden'), false);
  assert.equal(app.$('session-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(app.sessionRequests.length, 2, 'opening the menu refreshes the list');
  assert.deepEqual(sessionOpts(app), [
    { id: '', title: 'Follow current session', meta: 'Refactor the parser', active: true },
    { id: CHILD, title: 'Check the build', meta: 'just now · subagent', active: false },
    { id: CONV, title: 'Refactor the parser', meta: '5m ago · current', active: false },
    { id: OTHER, title: 'Write release notes', meta: '3h ago', active: false },
  ]);

  const opt = app.$('session-menu').querySelectorAll('.session-opt').find((o) => o.dataset.session === OTHER);
  opt.click();
  await flush();
  assert.ok(app.$('session-menu').classList.contains('hidden'));
  assert.equal(app.requests.at(-1).conversationId, OTHER, 'the pane asks for the chosen session');
  assert.equal(app.hooks.state.resolvedConvId, OTHER);
  assert.equal(app.$('session-kind').textContent, 'Pinned');
  assert.ok(app.$('session-kind').classList.contains('pinned'));
  assert.equal(app.$('session-label').textContent, 'Write release notes');
  await app.pollNow();
  assert.equal(app.requests.at(-1).conversationId, OTHER, 'later polls keep the choice');
  assert.equal(app.sessionRequests.every((r) => r.method === 'GET'), true, 'the sidecar keeps the choice in the pane');

  app.$('session-btn').click();
  await flush();
  assert.deepEqual(
    sessionOpts(app).filter((o) => o.active).map((o) => o.id),
    [OTHER],
  );
  app.$('session-menu').querySelectorAll('.session-opt')[0].click();
  await flush();
  assert.equal(app.requests.at(-1).conversationId, CONV, 'reset follows the current session again');
  assert.equal(app.$('session-kind').textContent, 'Current');
  assert.equal(app.$('session-label').textContent, 'Refactor the parser');
});

test('the session menu works from the keyboard, and Escape or a click elsewhere closes it', async () => {
  const app = await bootApp({ snapshot: snap(), sessions: sessionList() });
  const btn = app.$('session-btn');
  btn.click();
  // Escape right after opening, with focus still on the button.
  key(btn, 'Escape');
  assert.ok(app.$('session-menu').classList.contains('hidden'));
  assert.equal(btn.getAttribute('aria-expanded'), 'false');

  btn.click();
  key(btn, 'ArrowDown');
  const opts = app.$('session-menu').querySelectorAll('.session-opt');
  assert.equal(app.doc.activeElement, opts[0]);
  key(opts[0], 'ArrowDown');
  assert.equal(app.doc.activeElement, opts[1]);
  key(opts[1], 'ArrowUp');
  key(opts[0], 'ArrowUp');
  assert.equal(app.doc.activeElement, opts.at(-1), 'wraps around');
  key(opts.at(-1), 'Escape');
  assert.ok(app.$('session-menu').classList.contains('hidden'));
  assert.equal(app.doc.activeElement, btn, 'focus goes back to the button');

  app.$('session-btn').click();
  assert.equal(app.$('session-menu').classList.contains('hidden'), false);
  app.$('tabbtn-history').click();
  assert.ok(app.$('session-menu').classList.contains('hidden'));
});

test('on a host that keeps the pin (VS Code), the picker shows it and sends changes to the host', async () => {
  let pinned = OTHER;
  const app = await bootApp({
    host: 'vscode',
    sessions: (req) => {
      if (req.method === 'POST') pinned = req.body.pinned;
      return sessionList({ pinned });
    },
    respond: () => snap({ conversationId: pinned || CONV }),
  });
  assert.equal(app.$('session-kind').textContent, 'Pinned');
  assert.equal(app.$('session-label').textContent, 'Write release notes');

  app.$('session-btn').click();
  await flush();
  app.$('session-menu').querySelectorAll('.session-opt')[0].click();
  await flush();
  assert.deepEqual(app.sessionRequests.filter((r) => r.method === 'POST').map((r) => r.body), [{ pinned: '' }]);
  assert.equal(app.$('session-kind').textContent, 'Current');
  assert.equal(app.hooks.state.resolvedConvId, CONV);
  assert.equal(app.$('session-label').textContent, 'Refactor the parser');

  // The host's own Select Session command moves the pin: the next snapshot
  // for another session refreshes the list and the picker follows.
  pinned = CHILD;
  app.hooks.applySnapshot(snap({ conversationId: CHILD }));
  await flush();
  assert.equal(app.$('session-kind').textContent, 'Pinned');
  assert.equal(app.$('session-label').textContent, 'Check the build');
});

test('a session list refresh landing mid-navigation keeps keyboard focus in the menu', async () => {
  let hold = null;
  const app = await bootApp({
    snapshot: snap(),
    sessions: () => {
      if (!hold) return sessionList();
      return new Promise((resolve) => {
        hold.resolve = resolve;
      });
    },
  });
  const btn = app.$('session-btn');
  const focusedId = () => app.doc.activeElement?.dataset?.session;
  const opts = () => app.$('session-menu').querySelectorAll('.session-opt');

  // Opening asks for a fresh list; it is held back while the user navigates.
  hold = {};
  btn.click();
  await flush();
  key(btn, 'ArrowDown');
  key(opts()[0], 'ArrowDown');
  assert.equal(focusedId(), CHILD);
  const before = opts()[1];

  hold.resolve(sessionList());
  await flush();
  assert.notEqual(opts()[1], before, 'the menu was rebuilt');
  assert.equal(focusedId(), CHILD, 'focus stays on the same session');
  key(app.doc.activeElement, 'ArrowDown');
  assert.equal(focusedId(), CONV, 'navigation carries on');

  // The focused session drops out of the list: focus moves to a remaining option.
  hold = {};
  btn.click();
  btn.click();
  await flush();
  key(btn, 'ArrowUp');
  assert.equal(focusedId(), OTHER);
  const shorter = sessionList();
  shorter.sessions = shorter.sessions.filter((s) => s.id !== OTHER);
  hold.resolve(shorter);
  await flush();
  assert.equal(app.doc.activeElement, opts().at(-1));
  assert.equal(focusedId(), CONV);
  assert.equal(app.$('session-menu').classList.contains('hidden'), false);
});

test('a host refresh shows a pin change that keeps the same session (VS Code toolbar)', async () => {
  let pinned = '';
  const app = await bootApp({
    host: 'vscode',
    sessions: () => sessionList({ pinned }),
    respond: () => snap({ conversationId: CONV }),
  });
  assert.equal(app.$('session-kind').textContent, 'Current');

  // The toolbar pins the session Auto is already on: same snapshot, new mode.
  pinned = CONV;
  await app.hostRefresh();
  assert.equal(app.hooks.state.resolvedConvId, CONV);
  assert.equal(app.$('session-kind').textContent, 'Pinned');
  assert.equal(app.$('session-label').textContent, 'Refactor the parser');

  // ...and back to Auto while that session is still the latest.
  pinned = '';
  await app.hostRefresh();
  assert.equal(app.$('session-kind').textContent, 'Current');
});

test('a sidecar with the current session only in its config loads it on boot and on reset', async () => {
  // Antigravity hands the id to the server (app.config) but not to the page.
  const app = await bootApp({
    search: '',
    sessions: sessionList(),
    respond: (q) => snap({ conversationId: q.conversationId }),
  });
  await flush();
  assert.equal(app.requests.at(-1)?.conversationId, CONV, 'the pane asks for the reported current session');
  assert.equal(app.hooks.state.resolvedConvId, CONV);
  assert.equal(app.hooks.state.snapshot?.currentContext, 40_000, 'the overview shows its data');
  assert.equal(app.$('session-kind').textContent, 'Current');
  assert.equal(app.$('session-label').textContent, 'Refactor the parser');

  app.$('session-btn').click();
  await flush();
  app.$('session-menu').querySelectorAll('.session-opt').find((o) => o.dataset.session === OTHER).click();
  await flush();
  assert.equal(app.hooks.state.resolvedConvId, OTHER);
  assert.equal(app.$('session-label').textContent, 'Write release notes');

  app.$('session-btn').click();
  await flush();
  app.$('session-menu').querySelectorAll('.session-opt')[0].click();
  await flush();
  assert.equal(app.requests.at(-1).conversationId, CONV, 'Follow current session goes back to it');
  assert.equal(app.hooks.state.resolvedConvId, CONV);
  assert.equal(app.hooks.state.snapshot?.conversationId, CONV);
  assert.equal(app.$('session-kind').textContent, 'Current');
  assert.equal(app.$('session-label').textContent, 'Refactor the parser');
  await app.pollNow();
  assert.equal(app.requests.at(-1).conversationId, CONV, 'later polls stay on it');
});

/**
 * A host's /api/sessions over `all` (whose mtimes a test may move), paged by
 * the parser's own pageSessionChoices as both hosts do.
 */
function pagedSessions(all, current = all[0].id) {
  return (req) => {
    const sorted = [...all].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? -1 : 1));
    const { limit, q: query, cursor, since, movedAfter } = req.query;
    const page = pageSessionChoices(sorted, { limit, query, cursor, since, movedAfter });
    return { current, ...page, asOf: Date.now() - 2000 };
  };
}

/** The cursor a "Show more" sends: the last session listed. */
const cursorOf = (s) => `${s.mtimeMs}:${s.id}`;

function manySessions(n, title = (i) => `Task ${i}`) {
  // Ten minutes back, so none counts as just written.
  const now = Date.now() - 600_000;
  return Array.from({ length: n }, (_, i) => ({
    id: `${String(i).padStart(8, '0')}-1111-2222-3333-444444444444`,
    title: title(i),
    mtimeMs: now - i * 60_000,
    isSubagent: false,
  }));
}

test('the session picker pages through every session, moving focus to each new page', async () => {
  // 501 sessions: past the 200 one reply may hold, 26 pages of 20.
  const all = manySessions(501, (i) => (i === 500 ? 'Archived migration' : `Task ${i}`));
  const LAST = all[500].id;
  const app = await bootApp({ sessions: pagedSessions(all), respond: (q) => snap({ conversationId: q.conversationId }) });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');

  app.$('session-btn').click();
  await flush();
  assert.equal(app.doc.activeElement, app.$('session-search'), 'opening the menu focuses the search box');
  assert.deepEqual(app.sessionRequests.at(-1).query, { limit: '20' });
  assert.deepEqual(ids(), all.slice(0, 20).map((s) => s.id));
  assert.equal(more().textContent, 'Show older sessions');

  // Each "Show more" asks for the page after the last session listed;
  // keyboard focus on the row moves to the first session it added.
  key(app.$('session-search'), 'ArrowUp');
  assert.equal(app.doc.activeElement, more());
  const since = String(app.hooks.state.sessionsSince);
  for (let page = 1; more() && page < 40; page++) {
    more().focus();
    more().click();
    await flush();
    assert.deepEqual(app.sessionRequests.at(-1).query, { limit: '20', cursor: cursorOf(all[page * 20 - 1]), since });
    assert.equal(ids().length, Math.min(501, (page + 1) * 20));
    assert.equal(app.doc.activeElement.dataset.session, all[page * 20].id, `focus on the first session of page ${page + 1}`);
  }
  assert.deepEqual(ids(), all.map((s) => s.id), 'all 501, in order, once each');
  assert.equal(more(), null, 'no Show more after the last page');

  // A routine refresh keeps focus where it is and only asks for what was
  // written since, keeping where paging stands.
  key(app.doc.activeElement, 'ArrowUp');
  const focused = app.doc.activeElement.dataset.session;
  await app.hooks.requestSessions();
  assert.deepEqual(app.sessionRequests.at(-1).query, { limit: '0', cursor: cursorOf(all[500]), since });
  assert.equal(ids().length, 501, 'pages past the refresh stay listed');
  assert.equal(app.doc.activeElement.dataset.session, focused);
  assert.equal(more(), null);

  // The last session can be picked.
  app.$('session-menu').querySelectorAll('.session-opt').find((o) => o.dataset.session === LAST).click();
  await flush();
  assert.equal(app.requests.at(-1).conversationId, LAST);
  assert.equal(app.$('session-kind').textContent, 'Pinned');
  assert.equal(app.$('session-label').textContent, 'Archived migration');

  // Reopening starts from the first page again; the pin keeps its title though
  // it is not listed there.
  app.$('session-btn').click();
  await flush();
  assert.deepEqual(app.sessionRequests.at(-1).query, { limit: '20' });
  assert.equal(ids().length, 20);
  assert.ok(more());
  assert.equal(app.$('session-label').textContent, 'Archived migration');
});

test('Show more leaves focus alone when it is elsewhere, and a page that lands after the menu closed is dropped', async () => {
  let hold = null;
  const page = pagedSessions(manySessions(45));
  const app = await bootApp({
    sessions: (req) => (hold ? new Promise((resolve) => (hold.resolve = () => resolve(page(req)))) : page(req)),
    respond: (q) => snap({ conversationId: q.conversationId }),
  });
  const more = () => app.$('session-menu').querySelector('.session-more');
  app.$('session-btn').click();
  await flush();
  more().click();
  await flush();
  assert.equal(app.doc.activeElement, app.$('session-search'), 'focus stays in the search box');
  assert.equal(sessionOpts(app).length, 41);

  hold = {};
  more().click();
  key(app.$('session-search'), 'Escape');
  hold.resolve();
  hold = null;
  await flush();
  app.$('session-btn').click();
  await flush();
  assert.equal(sessionOpts(app).length, 21, 'the late page was not added to the reopened menu');
});

test('the session search reaches every session by title or id, any case, and pages its matches', async () => {
  const all = manySessions(260, (i) => (i % 2 ? `Odd task ${i}` : `Even task ${i}`));
  all[259].id = 'ABCDEF44-1111-2222-3333-444444444444';
  const app = await bootApp({ sessions: pagedSessions(all), respond: (q) => snap({ conversationId: q.conversationId }) });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const search = app.$('session-search');
  const type = async (text) => {
    search.value = text;
    search.dispatchEvent({ type: 'input' });
    app.timeouts.at(-1).fn();
    await flush();
  };
  app.$('session-btn').click();
  await flush();

  // After a short pause in typing.
  await type('abcdef44');
  assert.deepEqual(app.sessionRequests.at(-1).query, { limit: '20', q: 'abcdef44' });
  assert.deepEqual(ids(), [all[259].id]);
  key(search, 'ArrowDown');
  assert.equal(app.doc.activeElement, app.$('session-menu').querySelectorAll('.session-opt')[0]);

  // 130 matches: Show more pages through them.
  await type('odd');
  assert.equal(app.$('session-menu').querySelector('.session-more').textContent, 'Show more matches');
  for (let i = 0; app.$('session-menu').querySelector('.session-more') && i < 20; i++) {
    app.$('session-menu').querySelector('.session-more').click();
    await flush();
  }
  assert.deepEqual(app.sessionRequests.at(-1).query, {
    limit: '20',
    q: 'odd',
    cursor: cursorOf(all[239]),
    since: String(app.hooks.state.sessionsSince),
  });
  assert.deepEqual(ids(), all.filter((_, i) => i % 2).map((s) => s.id));

  await type('nothing like this');
  assert.deepEqual(ids(), []);
  assert.equal(app.$('session-menu').querySelector('.session-none').textContent, 'No sessions match');

  // Closing drops the search, so background refreshes list the first page.
  key(search, 'Escape');
  assert.equal(search.value, '');
  assert.equal(app.hooks.state.sessionsQuery, '');
  await app.hooks.requestSessions();
  assert.deepEqual(app.sessionRequests.at(-1).query, { limit: '20' });
});

test('paging and refreshing a search drop rows that were deleted or no longer match, keeping the rest and where paging stands', async () => {
  const all = manySessions(90, (i) => (i % 2 ? `Odd task ${i}` : `Even task ${i}`));
  const app = await bootApp({ sessions: pagedSessions(all), respond: (q) => snap({ conversationId: q.conversationId }) });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  const search = app.$('session-search');
  app.$('session-btn').click();
  await flush();
  search.value = 'odd';
  search.dispatchEvent({ type: 'input' });
  app.timeouts.at(-1).fn();
  await flush();
  more().click();
  await flush();
  const odd = all.filter((_, i) => i % 2);
  assert.deepEqual(ids(), odd.slice(0, 40).map((s) => s.id), 'two pages of matches');

  // One listed match is deleted; another is renamed (a write) so it no longer matches.
  const deleted = odd[5].id;
  const renamed = odd[30];
  all.splice(all.findIndex((s) => s.id === deleted), 1);
  renamed.title = 'Even now';
  renamed.mtimeMs = Date.now();
  more().click();
  await flush();
  const left = odd.filter((s) => s.id !== deleted && s !== renamed);
  assert.deepEqual(ids(), left.slice(0, 43).map((s) => s.id), 'both stale rows gone, the third page listed after the rest');
  assert.ok(!more(), 'all 43 remaining matches are listed');

  // A refresh does the same for a session deleted later, keeping the pages.
  const gone = left[40].id;
  all.splice(all.findIndex((s) => s.id === gone), 1);
  await app.hooks.requestSessions();
  assert.equal(app.sessionRequests.at(-1).query.limit, '0', 'a refresh asks only for what changed');
  assert.deepEqual(ids(), left.filter((s) => s.id !== gone).map((s) => s.id));
});

test('tabbing out of the open session picker closes it and leaves focus where it went', async () => {
  const app = await bootApp({ snapshot: snap(), sessions: sessionList() });
  const btn = app.$('session-btn');
  const menu = app.$('session-menu');
  btn.click();
  await flush();
  // Moving within the picker keeps it open.
  key(app.$('session-search'), 'ArrowDown');
  const first = menu.querySelectorAll('.session-opt')[0];
  assert.equal(app.doc.activeElement, first);
  btn.focus();
  assert.equal(menu.classList.contains('hidden'), false);

  // Shift+Tab from the button, or Tab past the last row, leaves it: it closes.
  const overview = app.$('tabbtn-overview');
  overview.focus();
  assert.ok(menu.classList.contains('hidden'));
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  assert.equal(app.doc.activeElement, overview, 'focus stays on the control reached');

  btn.click();
  await flush();
  menu.querySelectorAll('.session-opt').at(-1).focus();
  overview.focus();
  assert.ok(menu.classList.contains('hidden'));
  assert.equal(app.doc.activeElement, overview);

  // Shift+Tab off the first control leaves the page, then wraps around to the
  // last one: no focusout names it, but it still closes the picker.
  btn.click();
  await flush();
  btn.focus();
  btn.blur();
  assert.equal(menu.classList.contains('hidden'), false, 'focus dropped to the page keeps it open');
  const last = app.$('empty-settings');
  last.focus();
  assert.ok(menu.classList.contains('hidden'));
  assert.equal(app.doc.activeElement, last);
});

test('focus leaving the pane (to the VS Code workbench around the webview) closes the session picker without moving focus', async () => {
  const handlers = [];
  const app = await bootApp({
    host: 'vscode',
    snapshot: snap(),
    sessions: sessionList({ pinned: '' }),
    extraWindow: { addEventListener: (type, fn, capture) => handlers.push({ type, fn, capture: Boolean(capture) }) },
  });
  // Every window blur listener sees it (as capture ones would an element's).
  const blur = (target) => {
    for (const h of handlers) if (h.type === 'blur') h.fn({ type: 'blur', target });
  };
  const btn = app.$('session-btn');
  const menu = app.$('session-menu');
  btn.click();
  await flush();
  // Shift+Tab from the search box reaches the button: still open.
  btn.focus();
  blur(btn);
  assert.equal(menu.classList.contains('hidden'), false, 'an element blur inside the pane keeps it open');
  // Shift+Tab again leaves the webview: the page only sees its window blur.
  blur(app.win);
  assert.ok(menu.classList.contains('hidden'));
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  assert.equal(app.doc.activeElement, btn, 'focus is left alone (the workbench control has it)');
  // A refresh landing afterwards does not reopen the menu or take focus.
  await app.hooks.requestSessions();
  assert.ok(menu.classList.contains('hidden'));
  assert.equal(app.doc.activeElement, btn);

  // Reopened, a refresh mid-navigation still keeps focus on its row.
  btn.click();
  await flush();
  key(app.$('session-search'), 'ArrowDown');
  key(app.doc.activeElement, 'ArrowDown');
  const row = app.doc.activeElement.dataset.session;
  await app.hooks.requestSessions();
  assert.equal(menu.classList.contains('hidden'), false);
  assert.equal(app.doc.activeElement.dataset.session, row);
});

test('a session that becomes active mid-browse is not lost from the pages', async () => {
  const all = manySessions(501);
  const app = await bootApp({ sessions: pagedSessions(all), respond: (q) => snap({ conversationId: q.conversationId }) });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  app.$('session-btn').click();
  await flush();
  assert.equal(ids().length, 20);

  // Session 35, not listed yet, is written to: it now sorts first, ahead of
  // where the next page starts.
  all[35].mtimeMs = Date.now();
  more().click();
  await flush();
  assert.equal(ids()[0], all[35].id, 'it joins the list at the top');
  assert.deepEqual(ids().slice(1), [...all.slice(0, 35), ...all.slice(36, 41)].map((s) => s.id), 'a full page of the rest');

  // Session 3, already listed, is written to as well: it is not listed twice.
  all[3].mtimeMs = Date.now() + 1;
  for (let i = 0; more() && i < 40; i++) {
    more().click();
    await flush();
  }
  assert.equal(more(), null);
  assert.equal(ids().length, 501, 'all 501 sessions, once each');
  assert.equal(new Set(ids()).size, 501);
});

test('a refresh after more than 200 rows keeps every loaded row and where paging stands (VS Code Auto switch)', async () => {
  const all = manySessions(501);
  const page = pagedSessions(all);
  const app = await bootApp({
    host: 'vscode',
    sessions: (req) => ({ ...page(req), pinned: '' }),
    respond: () => snap({ conversationId: all[0].id }),
  });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  app.$('session-btn').click();
  await flush();
  for (let i = 0; i < 10; i++) {
    more().click();
    await flush();
  }
  assert.equal(ids().length, 220);

  // Session 250, not loaded yet, is written to: Auto switches to it and the
  // pane refreshes the picker.
  all[250].mtimeMs = Date.now();
  app.hooks.applySnapshot(snap({ conversationId: all[250].id }));
  await flush();
  const refresh = app.sessionRequests.at(-1).query;
  assert.equal(refresh.limit, '0', 'only what was written since');
  assert.equal(refresh.cursor, cursorOf(all[219]), 'paging stands where it was');
  assert.equal(ids().length, 221);
  assert.equal(ids()[0], all[250].id, 'the new write is listed first');
  assert.ok(ids().includes(all[199].id), 'no loaded row is dropped');
  assert.ok(more());

  for (let i = 0; more() && i < 40; i++) {
    more().click();
    await flush();
  }
  assert.equal(more(), null);
  assert.equal(ids().length, 501);
  assert.equal(new Set(ids()).size, 501, 'all 501, once each');
});

test('sessions written mid-browse are shown with their new activity, newest first, without moving the paging cursor', async () => {
  const all = manySessions(100);
  const app = await bootApp({ sessions: pagedSessions(all), respond: (q) => snap({ conversationId: q.conversationId }) });
  const opts = () => sessionOpts(app).slice(1);
  const more = () => app.$('session-menu').querySelector('.session-more');
  app.$('session-btn').click();
  await flush();
  assert.equal(opts().find((o) => o.id === all[3].id).meta, '13m ago');

  // Session 35 (not listed) is written to, then session 3 (listed).
  all[35].mtimeMs = Date.now() - 1000;
  all[3].mtimeMs = Date.now();
  more().click();
  await flush();
  assert.deepEqual(opts().slice(0, 3).map((o) => o.id), [all[3].id, all[35].id, all[0].id], 'newest first');
  assert.equal(opts()[0].meta, 'just now', 'the listed one shows its new activity');
  assert.equal(new Set(opts().map((o) => o.id)).size, opts().length);
  // The next page carries on from the last untouched session reached, not
  // from the last row shown.
  more().click();
  await flush();
  assert.equal(app.sessionRequests.at(-1).query.cursor, cursorOf(all[40]));
  for (let i = 0; more() && i < 10; i++) {
    more().click();
    await flush();
  }
  assert.deepEqual(new Set(opts().map((o) => o.id)).size, 100);
  assert.equal(opts().length, 100);
});

test('more than 200 sessions written between pages all come through, each once', async () => {
  const all = manySessions(501);
  const app = await bootApp({ sessions: pagedSessions(all), respond: (q) => snap({ conversationId: q.conversationId }) });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  app.$('session-btn').click();
  await flush();

  // 201 sessions not listed yet (100 to 300) are written to, oldest first.
  const base = Date.now() - 1000;
  for (let i = 100; i <= 300; i++) all[i].mtimeMs = base + (i - 100);
  more().click();
  await flush();
  assert.equal(ids().length, 20 + 20 + 200, 'a page plus the first 200 written');
  assert.ok(!ids().includes(all[300].id));
  assert.ok(more(), 'the rest is still to come');
  more().click();
  await flush();
  assert.ok(ids().includes(all[300].id), 'the 201st arrives with the next page');
  assert.equal(ids()[0], all[300].id, 'newest first');
  for (let i = 0; more() && i < 40; i++) {
    more().click();
    await flush();
  }
  assert.equal(more(), null);
  assert.equal(ids().length, 501);
  assert.equal(new Set(ids()).size, 501);
});

test('Show more clicked while the menu is still refreshing carries on once the refresh lands', async () => {
  const all = manySessions(60);
  const page = pagedSessions(all);
  let hold = null;
  const app = await bootApp({
    sessions: (req) => (hold && !req.query.cursor ? new Promise((resolve) => (hold.resolve = () => resolve(page(req)))) : page(req)),
    respond: (q) => snap({ conversationId: q.conversationId }),
  });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  // The list from boot offers Show more; reopening refreshes it, held back.
  hold = {};
  app.$('session-btn').click();
  await flush();
  more().click();
  await flush();
  assert.equal(ids().length, 20, 'nothing yet');
  hold.resolve();
  hold = null;
  await flush();
  assert.deepEqual(ids(), all.slice(0, 40).map((s) => s.id), 'the page follows the refresh');
});

test('Show more pages the rows on screen, not a search whose first page is still loading', async () => {
  const all = manySessions(60, (i) => (i === 50 ? 'Needle in the stack' : `Task ${i}`));
  const page = pagedSessions(all);
  let hold = null;
  const app = await bootApp({
    sessions: (req) => (hold && req.query.q ? new Promise((resolve) => (hold.resolve = () => resolve(page(req)))) : page(req)),
    respond: (q) => snap({ conversationId: q.conversationId }),
  });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  const search = app.$('session-search');
  app.$('session-btn').click();
  await flush();
  const shownMore = more();
  assert.ok(shownMore);

  // The search's first page is held back: the old rows stay, marked as
  // searching, with no paging offered for them.
  hold = {};
  search.value = 'needle';
  search.dispatchEvent({ type: 'input' });
  app.timeouts.at(-1).fn();
  await flush();
  assert.equal(more(), null);
  assert.equal(app.$('session-menu').querySelector('.session-none').textContent, 'Searching…');
  const before = app.sessionRequests.length;
  // A click on the row that was there before (still in hand) asks for
  // nothing, nor does a Show more started meanwhile: it waits for the search.
  const waiting = app.hooks.showMoreSessions();
  shownMore.click();
  await flush();
  assert.equal(app.sessionRequests.length, before);

  hold.resolve();
  hold = null;
  await waiting;
  await flush();
  assert.equal(app.sessionRequests.length, before, 'still nothing: the search has one match and no next page');
  assert.deepEqual(ids(), [all[50].id], 'the search result replaces the old rows');
  assert.equal(app.$('session-menu').querySelector('.session-none'), null);
  assert.equal(more(), null);
});

test('a refresh landing while a page loads drops the page, and the next page continues from the refreshed list', async () => {
  const all = manySessions(70);
  const page = pagedSessions(all);
  let hold = null;
  const app = await bootApp({
    sessions: (req) => (hold && req.query.cursor ? new Promise((resolve) => (hold.resolve = () => resolve(page(req)))) : page(req)),
    respond: (q) => snap({ conversationId: q.conversationId }),
  });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  app.$('session-btn').click();
  await flush();
  hold = {};
  more().click();
  await flush();
  await app.hooks.requestSessions();
  hold.resolve();
  hold = null;
  await flush();
  assert.equal(ids().length, 20, 'the page asked for before the refresh is dropped');
  more().click();
  await flush();
  assert.deepEqual(ids(), all.slice(0, 40).map((s) => s.id));
});

test('on VS Code, the picker drops a pin whose session is gone as soon as the empty snapshot arrives', async () => {
  let pinned = OTHER;
  let list = sessionList({ pinned });
  const app = await bootApp({
    host: 'vscode',
    sessions: (req) => {
      if (req.method === 'POST') pinned = req.body.pinned;
      return { ...list, pinned };
    },
    respond: () => snap({ conversationId: OTHER }),
  });
  assert.equal(app.$('session-kind').textContent, 'Pinned');
  assert.equal(app.hooks.state.resolvedConvId, OTHER);
  assert.equal(app.$('session-label').textContent, 'Write release notes');

  // Every transcript is removed: the host drops its pin and pushes an empty snapshot.
  pinned = '';
  list = { current: '', sessions: [] };
  const before = app.sessionRequests.length;
  app.hooks.applySnapshot({ conversationId: '', etag: 'empty', hasData: false });
  await flush();
  assert.equal(app.sessionRequests.length, before + 1, 'the pane re-reads the host pin');
  assert.equal(app.hooks.state.resolvedConvId, '');
  assert.equal(app.$('session-menu').classList.contains('hidden'), true, 'without opening the menu');
  assert.equal(app.$('session-kind').textContent, 'Current');
  assert.equal(app.$('session-label').textContent, 'Current session');
  assert.equal(app.hooks.state.snapshot?.hasData, false, 'the overview clears too');
});

// Branches the tests above don't reach: rare cache events, extreme values and
// the pane's own housekeeping (visibility, live tooltips, failed fetches).

/** The text the turn detail shows for turn index `idx` of `app`'s snapshot. */
function turnDetail(app, idx) {
  app.hooks.state.hoverTurnIdx = idx;
  app.hooks.renderTurnDetail(app.hooks.state.snapshot);
  return app.$('turn-detail-secondary').textContent;
}

test('the turn detail names every kind of cache drop, including rare ones', async () => {
  const turns = [
    turn(1, 10_000),
    turn(2, 20_000, { cacheEvent: 'likely_ttl_expired', gapMs: 270_000, missTtlMs: 300_000, missTtlSource: 'prior', cacheRate: 0 }),
    turn(3, 21_000, { cacheEvent: 'cache_miss', gapMs: null, cacheRate: 0 }),
    turn(4, 22_000, { cacheEvent: 'effort_switch' }),
    turn(5, 23_000, { cacheEvent: 'model_switch' }),
  ];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  assert.match(turnDetail(app, 1), /Likely TTL expired \(4m 30s, near default TTL ~5m\)$/);
  assert.match(turnDetail(app, 2), /Cache miss \(cause unknown, no timestamps\)$/);
  assert.match(turnDetail(app, 3), /Effort switch$/);
  assert.match(turnDetail(app, 4), /Model switch$/);
});

test('a manual TTL reclassifies unexplained misses by how close their gap came to it', async () => {
  const miss = (n, gapMs) => turn(n, 10_000 * n, { cacheEvent: 'cache_evicted', missUnattributed: true, gapMs, missTtlMs: 300_000, missTtlSource: 'prior', cacheRate: 0 });
  const turns = [turn(1, 10_000), miss(2, 550_000), miss(3, 100_000)];
  // 10m manual TTL: 9m10s is within 80% of it (likely expired), 1m40s is not (evicted).
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery, storage: { 'agy-ctx-ttl': '600000' } });
  assert.match(turnDetail(app, 1), /Likely TTL expired \(9m 10s, near manual TTL ~10m\)$/);
  assert.match(turnDetail(app, 2), /Cache evicted\? \(1m 40s < manual TTL ~10m, no visible cause\)$/);
});

test('a compaction tooltip reports how fast context recovered afterwards', async () => {
  const compaction = { beforeTokens: 90_000, afterTokens: 20_000, reReadFiles: 0, reReadTokens: 0, files: [], windowTurns: 5, windowSize: 5, recoveryTurns: 2, recoveryWindow: 5 };
  const turns = [turn(1, 90_000), turn(2, 20_000, { compacted: true, cacheEvent: 'compacted', compaction })];
  const app = await bootApp({ snapshot: snap({ turns }), search: historyQuery });
  turnDetail(app, 1);
  assert.match(app.$('turn-detail-secondary').title, /Recovery: context grew ~2 turns' worth faster than usual over the next 5 turns$/);
});

test('cache countdowns past an hour read in hours, and a short learned TTL goes "Likely cold" within a minute', async () => {
  const now = Date.now();
  const long = { ttlMs: 2 * 3_600_000, source: 'learned', regime: 'fixed', sharpness: 8, sampleCount: 9, warmCount: 9, coldCount: 0, longestWarmMs: 0, shortestColdMs: 0, points: [] };
  const a = await bootApp({ snapshot: snap({ ttl: long, lastTurnMs: now - 30 * 60_000 }) });
  assert.equal(a.$('ttl-btn').textContent, '~1h 30m left');

  const hour = await bootApp({ snapshot: snap({ lastTurnMs: now }), storage: { 'agy-ctx-ttl': '3600000' } });
  assert.match(hour.$('ttl-btn').textContent, /^~(1h|59m) left$|^~59:\d\d left$/);

  const short = { ttlMs: 10_000, source: 'learned', regime: 'variable', sharpness: 8, sampleCount: 9, warmCount: 4, coldCount: 5, longestWarmMs: 0, shortestColdMs: 0, points: [] };
  const b = await bootApp({ snapshot: snap({ ttl: short, lastTurnMs: now - 30_000 }) });
  assert.equal(b.$('ttl-btn').textContent, 'Likely cold');
});

test('costs of $1,000 or more are shown in thousands', async () => {
  const app = await bootApp({ snapshot: snap({ cost: costSummary({ total: 1_234 }) }) });
  assert.match(app.$('kv-cost').textContent, /^~\$1\.2K/);
});

test('a quota from a manual limit override says so in the cost tooltip', async () => {
  const now = Date.now();
  const window = (extra) => ({ budgetUsd: 50, sessionShare: 0.1, source: 'override', windowSpend: 10, windowTurns: 20, remainingFraction: 0.8, usedFraction: 0.2, resetTimeMs: now + 3_600_000, ...extra });
  const quota = { group: 'gemini', groupName: 'Gemini Models', sessionCost: 5, totalSessionCost: 5, fetchedAtMs: now, fiveHour: window(), weekly: window({ budgetUsd: 200 }) };
  const app = await bootApp({ snapshot: snap({ cost: costSummary({ total: 5, quota }) }) });
  assert.match(app.$('kv-cost').title, /Gemini Models quota \(manual limit override\):/);
});

test('a model reset by compaction says so in the per-model cache rows', async () => {
  const models = [
    { modelName: 'Orchestrator', model: 'gemini-4-neon-high', cachedPrefix: 0, newInput: 9_000, cacheRate: 0, compacted: true, lastTurnMs: Date.now() - 10_000, turnCount: 3 },
    { modelName: 'Gemini 4 Hydrogen', model: 'gemini-4-hydrogen-high', cachedPrefix: 30_000, newInput: 2_000, cacheRate: 0.9, compacted: false, lastTurnMs: Date.now() - 5_000, turnCount: 3 },
  ];
  const app = await bootApp({ snapshot: { ...orchestratorSnap(), cache: { ...orchestratorSnap().cache, models } } });
  const [reset, warm] = app.$('cache-models').querySelectorAll('.cache-model');
  assert.match(reset.textContent, /Reset$/);
  assert.equal(reset.querySelector('.ttl-val').title, 'Cache reset after compact');
  assert.equal(reset.querySelector('.cache-model-sub'), null);
  assert.match(warm.querySelector('.cache-model-sub').textContent, /^30\.0K cached/);
});

test('Auto picks the largest window tier when context outgrows them all', async () => {
  const { hooks } = await bootApp();
  assert.equal(hooks.resolveAutoLimit({ modelContextLimit: 1_000_000, cache: { peakContext: 3_000_000 } }), 2_000_000);
});

test('a compact alert at or past the window limit hides the marker; a plan floor above the cap becomes a safety cap', async () => {
  // A fixed 512K alert on a 128K window: nothing to mark on the bar.
  const past = await bootApp({ snapshot: snap(), storage: { 'agy-ctx-limit': '128000', 'agy-ctx-compact-at': '512000' } });
  assert.equal(past.$('compact-btn').textContent, '512K');
  assert.equal(past.$('compact-marker').classList.contains('hidden'), true);
  const fits = await bootApp({ snapshot: snap(), storage: { 'agy-ctx-limit': '1000000', 'agy-ctx-compact-at': '512000' } });
  assert.equal(fits.$('compact-marker').classList.contains('hidden'), false, 'the same alert shows on a 1M window');

  const compactionPlan = { target: 300_000, lo: 250_000, hi: 400_000, floor: 260_000, params: {} };
  const capped = await bootApp({ snapshot: snap({ compactionPlan }), storage: { 'agy-ctx-limit': '256000' } });
  assert.equal(capped.$('compact-marker').classList.contains('hidden'), false);
  assert.match(capped.$('compact-marker').title, /^Safety cap at 217\.6K \(85%\): this window is below the compaction floor$/);

  // Floor below the cap but the whole band above it, with no cost model to
  // place the band: the band collapses onto the cap.
  const noParams = { target: 300_000, lo: 250_000, hi: 400_000, floor: 150_000, params: {} };
  const collapsed = await bootApp({ snapshot: snap({ compactionPlan: noParams }), storage: { 'agy-ctx-limit': '256000' } });
  assert.match(collapsed.$('compact-marker').title, /^Compact alert at 217\.6K \(85%\)$/);
  assert.equal(collapsed.$('compact-band').classList.contains('hidden'), true);
});

test('settings still load when the webview blocks localStorage', async () => {
  const blocked = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('SecurityError');
    },
  };
  const app = await bootApp({ snapshot: snap(), extraWindow: { localStorage: blocked } });
  assert.equal(app.hooks.state.limitSetting, 'auto');
  assert.equal(app.hooks.state.ttlSetting, 'auto');
  assert.notEqual(app.$('used-pct').textContent, '');
});

test('the history chart draws nothing, without failing, for a snapshot with no turns or none of the filtered model', async () => {
  const empty = await bootApp({ snapshot: snap({ turns: [turn(1, 10_000)] }), search: historyQuery });
  empty.hooks.renderChart({ ...empty.hooks.state.snapshot, turns: [] });
  assert.equal(empty.$('chart-area').getAttribute('d'), '');
  assert.equal(empty.$('chart-active-dot').classList.contains('hidden'), true);

  // The parser names the planner only from its own turns; a snapshot that
  // names one with no turns (none in real data) selects it and draws nothing.
  const inconsistent = snap({ plannerModelName: 'Orchestrator', executorModelName: 'Gemini 4 Hydrogen' });
  const app = await bootApp({ snapshot: inconsistent, search: historyQuery });
  assert.equal(app.hooks.state.chartModelFilter, 'Orchestrator');
  assert.equal(app.$('chart-area').getAttribute('d'), '');
  assert.equal(app.$('chart-crosshair').classList.contains('hidden'), true);
});

test('a model filter from another session is dropped when the new session has no such model', async () => {
  const app = await bootApp({ snapshot: orchestratorSnap(), search: historyQuery });
  app.hooks.state.chartModelFilter = 'Claude Sonnet 4.5';
  app.hooks.render(orchestratorSnap());
  assert.notEqual(app.hooks.state.chartModelFilter, 'Claude Sonnet 4.5');
});

test('a selected turn past the end of a shorter new snapshot is cleared', async () => {
  const app = await bootApp({ snapshot: snap(), search: historyQuery });
  app.hooks.state.hoverTurnIdx = 7;
  app.hooks.render(snap());
  assert.equal(app.hooks.state.hoverTurnIdx, null);
});

test('exported history cards handle a single turn and a trailing compaction', async () => {
  const { hooks } = await bootApp({ snapshot: snap() });
  const one = hooks.buildHistoryCardSvg(snap({ turns: [turn(1, 10_000)] }));
  assert.match(one, /<path d="M\d+(\.\d+)? [\d.]+ L/);
  const compacted = hooks.buildHistoryCardSvg(snap({ turns: [turn(1, 40_000), turn(2, 50_000), turn(3, 9_000, { isCheckpoint: true })] }));
  assert.ok(compacted.includes('stroke-dasharray="3 3"'), 'dashed drop to the compaction');
});

test('exported cache cards show a manual TTL, the >15m miss count and effort-switch markers', async () => {
  const app = await bootApp({ snapshot: snap({ survival: survivalFixture() }), storage: { 'agy-ctx-ttl': '600000' } });
  const svg = app.hooks.buildCacheCardSvg(app.hooks.state.snapshot);
  assert.ok(svg.includes('Manual TTL 10m'));
  assert.match(svg, />1 miss</);
  assert.ok(svg.includes('<polygon'), 'effort switch under 15m drawn as a diamond');
});

test('the Cache tab names a manual TTL and describes a hovered call dot', async () => {
  const app = await bootApp({ snapshot: snap({ survival: survivalFixture() }), search: cacheQuery, storage: { 'agy-ctx-ttl': '600000' } });
  assert.equal(app.$('curve-stat-ttl').textContent, 'Manual 10m');

  const hit = app.hooks.state.curveDotCoords.find((c) => c.dot.kind === 'call' && c.dot.warm && c.dot.gapMs === 130_000);
  pointer(app.$('curve-chart'), 'pointermove', hit.x, hit.y);
  assert.equal(app.$('curve-detail-title').textContent, 'Cache hit · 2m 10s');
  assert.equal(app.$('curve-detail-secondary').textContent, '95% prefix retained');
});

test('hovering the gap between the 10–15m and >15m bands selects >15m', async () => {
  const app = await bootApp({ snapshot: snap({ survival: survivalFixture() }), search: cacheQuery });
  const geom = app.hooks.state.curvePlotGeom;
  pointer(app.$('curve-chart'), 'pointermove', geom.plotLeft + 0.87 * geom.plotW, 70);
  assert.equal(app.hooks.state.curveHoverBinIdx, 7);

  // Moving within one band keeps it selected and moves the crosshair with the pointer.
  const x1 = geom.plotLeft + 0.05 * geom.plotW;
  const x2 = geom.plotLeft + 0.08 * geom.plotW;
  pointer(app.$('curve-chart'), 'pointermove', x1, 70);
  assert.equal(app.hooks.state.curveHoverBinIdx, 0);
  pointer(app.$('curve-chart'), 'pointermove', x2, 70);
  assert.equal(app.hooks.state.curveHoverBinIdx, 0);
  assert.ok(Math.abs(app.hooks.state.curveHoverX - x2) < 1e-9, 'crosshair follows the pointer');
});

test('showing the pane again refreshes it at once, and the 1s tick keeps the Cache tab live', async () => {
  const app = await bootApp({ snapshot: snap({ survival: survivalFixture() }), search: cacheQuery });
  const before = app.requests.length;
  app.doc.hidden = false;
  app.doc.dispatchEvent({ type: 'visibilitychange' });
  await flush();
  assert.equal(app.requests.length, before + 1, 'polled on becoming visible');

  app.hooks.state.curveDotCoords.length = 0;
  app.$('curve-detail-title').textContent = '';
  app.tick();
  assert.notEqual(app.$('curve-detail-title').textContent, '', 'the tick redraws the curve detail');

  // With no session data yet, becoming visible resets the TTL readout.
  const none = await bootApp({ snapshot: { conversationId: CONV, hasData: false, etag: 'none' } });
  none.doc.hidden = false;
  none.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(none.$('ttl-btn').textContent, '—');
});

test('an open tooltip follows its control\'s title as it changes', async () => {
  const app = await bootApp({ snapshot: snap({ lastTurnMs: Date.now() - 1_000 }) });
  const btn = app.$('ttl-btn');
  btn.dispatchEvent({ type: 'mouseover' });
  app.timeouts.at(-1).fn();
  const tip = app.$('cm-tip');
  assert.equal(tip.hidden, false);

  btn.setAttribute('title', 'Updated countdown');
  app.intervals.at(-1).fn();
  assert.equal(tip.textContent, 'Updated countdown');
});

test('sessions older than a day are listed as days ago, and a session list that fails to load leaves the picker hidden', async () => {
  const sessions = { current: CONV, sessions: [{ id: CONV, title: 'Old work', mtimeMs: Date.now() - 3 * 86_400_000, isSubagent: false }], hasMore: false, asOf: Date.now() };
  const app = await bootApp({ snapshot: snap(), sessions });
  app.$('session-btn').dispatchEvent({ type: 'click' });
  await flush();
  assert.match(app.$('session-list').textContent, /3d ago/);

  const failing = await bootApp({
    snapshot: snap(),
    sessions: () => {
      throw new Error('network down');
    },
  });
  await flush();
  assert.equal(failing.$('session-bar').classList.contains('hidden'), true, 'no list: the picker stays hidden, as on an older host');
  assert.notEqual(failing.$('used-pct').textContent, '', 'the overview still renders');
});

test('when exporting, a browser without Image falls back to saving the SVG', async () => {
  const saved = [];
  const app = await bootApp({
    snapshot: snap(),
    extraWindow: { Image: undefined, navigator: {}, Blob, btoa },
  });
  app.win.sidecar.saveExport = async (file) => {
    saved.push(file);
    return { ok: true };
  };
  const outcome = await app.hooks.exportCard('history');
  assert.equal(outcome, 'saved');
  assert.equal(saved.length, 1);
  assert.match(saved[0].filename, /^context-turn-history-\d{8}-\d{4}\.svg$/);
  assert.equal(saved[0].mime, 'image/svg+xml');
});

test('a refresh that lands after a newer page keeps that page and only takes the current session from the reply', async () => {
  const all = manySessions(90);
  const page = pagedSessions(all);
  const held = {};
  const hold = (kind, req) => new Promise((resolve) => (held[kind] = () => resolve(page(req))));
  let holding = false;
  const app = await bootApp({
    sessions: (req) => (holding ? hold(req.query.cursor && req.query.limit !== '0' ? 'page' : 'refresh', req) : page(req)),
    respond: (q) => snap({ conversationId: q.conversationId }),
  });
  const ids = () => sessionOpts(app).slice(1).map((o) => o.id);
  const more = () => app.$('session-menu').querySelector('.session-more');
  app.$('session-btn').click();
  await flush();
  more().click();
  await flush();
  assert.equal(ids().length, 40);

  holding = true;
  more().click();
  await flush();
  const refreshing = app.hooks.requestSessions();
  await flush();
  holding = false;
  held.page();
  await flush();
  assert.equal(ids().length, 60, 'the page lands first');
  held.refresh();
  await refreshing;
  await flush();
  assert.deepEqual(ids(), all.slice(0, 60).map((s) => s.id), 'the late refresh leaves the paged list alone');
});

test('when exporting, a canvas that cannot draw falls back to saving the SVG', async () => {
  // An Image that loads at once; the fake DOM's <canvas> has no 2D context.
  class InstantImage {
    addEventListener(type, fn) {
      if (type === 'load') this.onLoad = fn;
    }
    set src(_v) {
      queueMicrotask(() => this.onLoad?.());
    }
  }
  const saved = [];
  const app = await bootApp({ snapshot: snap(), extraWindow: { Image: InstantImage, navigator: {}, Blob, btoa } });
  app.win.sidecar.saveExport = async (file) => {
    saved.push(file);
    return { ok: true };
  };
  assert.equal(await app.hooks.exportCard('cache'), 'saved');
  assert.match(saved[0].filename, /^context-cache-survival-\d{8}-\d{4}\.svg$/);
});

test('under the Cache group, orchestrated models render as "{Model Name} (Orchestrator|Executor)"', async () => {
  const prior = { ttlMs: 300_000, source: 'prior', regime: 'fixed', sampleCount: 0 };
  const learned = (ms) => ({ ttlMs: ms, source: 'learned', regime: 'fixed', sampleCount: 9, longestWarmMs: ms, coldCount: 1, shortestColdMs: ms + 1 });
  const entry = (name, ttl) => ({
    modelName: name,
    cachedPrefix: 10_000,
    newInput: 1_000,
    cacheRate: 0.9,
    lastTurnMs: Date.now() - 1_000,
    turnCount: 3,
    ttl,
  });

  // Orchestrated session with a planner, executor, and a third non-role model.
  const orchSnap = snap({
    plannerModelName: 'Orchestrator (Gemini 4 Carbon)',
    executorModelName: 'Gemini Helium',
    models: [
      entry('Orchestrator (Gemini 4 Carbon)', prior),
      entry('Gemini Helium', learned(600_000)),
      entry('Claude Opus 4.6', prior),
    ],
  });
  const app = await bootApp({ snapshot: orchSnap, search: `?conversationId=${CONV}&tab=cache` });
  const names = app.$('cache-models').querySelectorAll('.cache-model-name').map((el) => el.textContent);
  assert.deepEqual(names, ['Gemini 4 Carbon (Orchestrator)', 'Gemini Helium (Executor)', 'Claude Opus 4.6']);

  // Per-row TTL tooltips use the formatted labels.
  const ttlTips = app.$('cache-models').querySelectorAll('.ttl-val').map((el) => el.title);
  assert.match(ttlTips[0], /^Gemini 4 Carbon \(Orchestrator\): /);
  assert.match(ttlTips[1], /^Gemini Helium \(Executor\): /);
  assert.match(ttlTips[2], /^Claude Opus 4\.6: /);

  // Multi-line Auto TTL button tooltips use the formatted labels.
  const ttlLines = app.$('ttl-multi-btn').querySelectorAll('.ttl-line');
  assert.match(ttlLines[0].title, /^Gemini 4 Carbon \(Orchestrator\): /);
  assert.match(ttlLines[1].title, /^Gemini Helium \(Executor\): /);
  assert.match(ttlLines[2].title, /^Claude Opus 4\.6: /);

  // Cache tab model pills display the formatted labels and keep selection keyed on raw modelName.
  const tabBtns = app.$('curve-model-tabs').querySelectorAll('button');
  assert.deepEqual(tabBtns.map((b) => b.textContent), ['Gemini 4 Carbon (Orchestrator)', 'Gemini Helium (Executor)', 'Claude Opus 4.6']);
  tabBtns[1].click();
  assert.equal(app.hooks.state.curveModelName, 'Gemini Helium');
  const curveColor = () => app.$('sec-survival-body').style['--c-curve'];
  assert.equal(curveColor(), app.$('curve-model-tabs').querySelectorAll('.legend-dot')[1].style.background);
  assert.match(app.hooks.buildCacheCardSvg(orchSnap), /Gemini Helium \(Executor\) · Cache survival/);
  const { models } = app.hooks.CARD_PALETTES.dark;
  assert.ok(app.hooks.buildCacheCardSvg(orchSnap, { theme: 'dark' }).includes(models[1]), 'the second model keeps its colour');
  tabBtns[0].click();
  assert.equal(app.hooks.state.curveModelName, 'Orchestrator (Gemini 4 Carbon)');
  assert.match(app.hooks.buildCacheCardSvg(orchSnap), /Gemini 4 Carbon \(Orchestrator\) · Cache survival/);

  // Legacy unnamed Orchestrator does not double-wrap as "Orchestrator (Orchestrator)".
  const legacyApp = await bootApp({
    snapshot: snap({
      plannerModelName: 'Orchestrator',
      executorModelName: 'Gemini 4 Hydrogen',
      models: [entry('Orchestrator', prior), entry('Gemini 4 Hydrogen', prior)],
    }),
  });
  assert.deepEqual(
    legacyApp.$('cache-models').querySelectorAll('.cache-model-name').map((el) => el.textContent),
    ['Orchestrator', 'Gemini 4 Hydrogen (Executor)'],
  );

  // Non-orchestrated multi-model session keeps plain model names.
  const plainApp = await bootApp({
    snapshot: snap({
      plannerModelName: 'Gemini 4 Neon',
      executorModelName: '',
      models: [entry('Gemini 4 Neon', prior), entry('Claude Sonnet 4.5', prior)],
    }),
  });
  assert.deepEqual(
    plainApp.$('cache-models').querySelectorAll('.cache-model-name').map((el) => el.textContent),
    ['Gemini 4 Neon', 'Claude Sonnet 4.5'],
  );
});
