import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BEHAVIORAL_MULTIPLIER,
  buildCompactionLearning,
  classifyTaskMix,
  computeReadAmplification,
  clampCompactionPlan,
  cycleCost,
  learnCompactionParams,
  planCompaction,
} from '../sidecars/context_monitor/parser/compaction.mjs';

// Optimal compaction threshold: cycle-cost model, learning, task profile.

// Round numbers that reproduce the paper's published floor / optimum / band.
const PAPER = { S: 30_000, D: 2_000, SUMM: 3_000, P: 58 };
// LangWatch's measured constants.
const LANGWATCH = { S: 65_588, D: 1_470, SUMM: 4_382, P: 55 };

function gridOptimum(params, from, to, step = 500) {
  let best = { T: null, cost: Infinity };
  for (let T = from; T <= to; T += step) {
    const c = cycleCost(T, params);
    if (c < best.cost) best = { T, cost: c };
  }
  return best;
}

test('closed-form optimum matches a grid search and the published numbers', () => {
  const plan = planCompaction(PAPER);
  const grid = gridOptimum(PAPER, 120_000, 900_000);
  assert.ok(Math.abs(plan.optimum - grid.T) <= 1_000, `${plan.optimum} vs grid ${grid.T}`);
  assert.equal(plan.floor, 30_000 + 2_000 * 58);
  // Paper: optimum ≈ 313K, 10% band ≈ 237–452K.
  assert.ok(Math.abs(plan.optimum - 313_000) <= 3_000, String(plan.optimum));
  assert.ok(Math.abs(plan.lo - 237_000) <= 5_000, String(plan.lo));
  assert.ok(Math.abs(plan.hi - 452_000) <= 8_000, String(plan.hi));
  assert.ok(plan.lo > plan.floor && plan.lo < plan.optimum && plan.hi > plan.optimum);
  assert.equal(plan.target, plan.optimum);
  assert.equal(plan.costRatio, 1);
});

test('band edges cost about 10% more than the optimum; below the floor is infinite', () => {
  const raw = { ...PAPER };
  const plan = planCompaction(raw);
  const best = cycleCost(plan.optimum, raw);
  for (const edge of [plan.lo, plan.hi]) {
    const ratio = cycleCost(edge, raw) / best;
    assert.ok(Math.abs(ratio - 1.1) < 0.01, `edge ${edge} ratio ${ratio}`);
  }
  assert.equal(cycleCost(plan.floor - 1_000, raw), Infinity);
});

test('task profile leans the target inside the band', () => {
  const mixed = planCompaction(PAPER);
  const building = planCompaction(PAPER, { task: 'building' });
  const pr = planCompaction(PAPER, { task: 'pr' });
  assert.ok(building.target > mixed.target && building.target < mixed.hi);
  assert.ok(pr.target < mixed.target && pr.target > mixed.lo);
  assert.ok(building.costRatio > 1 && building.costRatio < 1.1);
});

test('LangWatch\'s measured constants give their published T* ≈ 314K, band 239–453K, floor 146K', () => {
  const plan = planCompaction(LANGWATCH);
  assert.ok(Math.abs(plan.optimum - 314_000) <= 2_000, String(plan.optimum));
  assert.ok(Math.abs(plan.lo - 239_000) <= 3_000, String(plan.lo));
  assert.ok(Math.abs(plan.hi - 453_000) <= 4_000, String(plan.hi));
  assert.equal(plan.floor, 146_000);
});

test('planCompaction is window-agnostic; clampCompactionPlan fits it to the limit in use', () => {
  const plan = planCompaction(PAPER);
  assert.equal(plan.target, 313_000, 'no window baked in');
  // Generous window: unchanged except the cap on hi.
  const wide = clampCompactionPlan(plan, 1_000_000);
  assert.deepEqual([wide.target, wide.lo, wide.hi, wide.capped], [313_000, 237_000, 452_000, false]);
  // Cap inside the band: target and hi clamp, lo stays.
  const mid = clampCompactionPlan(plan, 360_000);
  assert.deepEqual([mid.target, mid.lo, mid.hi, mid.capped], [306_000, 237_000, 306_000, true]);
  // Whole band above the cap: a real band below the cap, never lo === hi.
  const small = clampCompactionPlan(plan, 200_000);
  assert.equal(small.target, 170_000);
  assert.ok(small.lo > plan.floor && small.lo < 170_000, String(small.lo));
  const ratio = cycleCost(small.lo, PAPER) / cycleCost(170_000, PAPER);
  assert.ok(Math.abs(ratio - 1.1) < 0.02, String(ratio));
  // Cap below the floor: flagged, no band.
  const tiny = clampCompactionPlan(plan, 150_000);
  assert.ok(tiny.floorAboveCap);
  assert.equal(tiny.lo, tiny.hi);
  const junk = planCompaction({ S: NaN, D: 0, SUMM: -1, P: undefined });
  assert.equal(junk.optimum, planCompaction({ S: 30_000, D: 1_500, SUMM: 3_000, P: 55 }).optimum); // priors
  assert.equal(clampCompactionPlan(null, 200_000), null);
});

test('clampCompactionPlan keeps lo at the cap when the cost there is not finite', () => {
  // No params to price the cap with.
  const bare = { target: 243_000, optimum: 243_000, lo: 184_000, hi: 351_000, floor: 113_000 };
  assert.equal(clampCompactionPlan(bare, 200_000).lo, 170_000);
  // True floor 112.28K rounds down to 112K; a 112.2K cap sits between them.
  const plan = planCompaction({ S: 30_000, D: 1_496, SUMM: 3_000, P: 55 });
  assert.equal(plan.floor, 112_000);
  const c = clampCompactionPlan(plan, 132_000);
  assert.deepEqual([c.target, c.lo, c.hi, c.floorAboveCap], [112_200, 112_200, 112_200, false]);
});

test('repeat-distance coverage reports how many re-references fit under the target', () => {
  const dists = Array.from({ length: 40 }, (_, i) => (i + 1) * 10_000); // 10K..400K; target 313K
  const plan = planCompaction(PAPER, { repeatDistances: dists });
  assert.equal(plan.coverage.samples, 40);
  assert.equal(plan.coverage.atTarget, Number((31 / 40).toFixed(3))); // ≤ 313K
  assert.equal(planCompaction(PAPER, { repeatDistances: dists.slice(0, 5) }).coverage, null);
});

test('learnCompactionParams falls back to priors, then shrinks measured P toward them with a behavioral floor', () => {
  const prior = learnCompactionParams([]);
  assert.deepEqual([prior.S, prior.D, prior.O, prior.SUMM, prior.P, prior.source], [30_000, 1_500, 800, 3_000, 55, 'prior']);

  const growthSamples = [1_000, 1_200, 1_100, 900, 1_000, 1_050];
  const one = learnCompactionParams([{ growthSamples, compactions: [{ before: 400_000, after: 20_000, summary: 5_000, pRedisc: 10 }] }]);
  assert.equal(one.S, 20_000);
  assert.equal(one.SUMM, 5_000);
  assert.equal(one.D, 1_042);
  assert.equal(one.measuredP, 10);
  assert.equal(one.P, 55);
  assert.equal(one.source, 'learning');

  // Heavy rediscovery still shrinks upward toward the behavioral multiplier.
  const heavy = learnCompactionParams([{ growthSamples, compactions: [{ before: 400_000, after: 20_000, summary: 5_000, pRedisc: 50 }] }]);
  assert.equal(heavy.measuredP, 50);
  assert.equal(heavy.P, Number(((50 * BEHAVIORAL_MULTIPLIER + 3 * 55) / 4).toFixed(1)));

  // Long tail: mean, not median, carries the expensive compaction.
  const comps = [2, 3, 4, 40].map((pRedisc) => ({ before: 400_000, after: 25_000, summary: 4_000, pRedisc }));
  const many = learnCompactionParams([{ growthSamples, compactions: comps }, { compactions: [] }]);
  assert.equal(many.measuredP, 12.3);
  assert.equal(many.P, 55);
  assert.equal(many.source, 'learned');
  assert.equal(many.sessions, 2);
  assert.equal(many.measuredCompactions, 4);
});

function series(n, { start = 20_000, d = 1_000, compactAt = null, after = 22_000, recoveryExtra = 0 } = {}) {
  const turns = [];
  let ctx = start;
  for (let i = 0; i < n; i++) {
    if (compactAt != null && i === compactAt) {
      turns.push({ contextTokens: after, outputTokens: 500, compacted: true, compaction: { beforeTokens: ctx, afterTokens: after, summaryTokens: 4_000 } });
      ctx = after;
      continue;
    }
    const recovering = compactAt != null && i > compactAt && i <= compactAt + 15;
    ctx += d + (recovering ? recoveryExtra : 0);
    turns.push({ contextTokens: ctx, outputTokens: 500 });
  }
  return turns;
}

test('buildCompactionLearning measures steady growth and recovery turns', () => {
  const turns = series(120, { compactAt: 60, recoveryExtra: 2_000 });
  const learning = buildCompactionLearning(turns);
  assert.equal(learning.D, 1_000);
  assert.equal(learning.compactions.length, 1);
  const [c] = learning.compactions;
  assert.equal(c.after, 22_000);
  assert.equal(c.summary, 4_000);
  // 14–15 recovering turns × 2K extra ÷ 1K/turn ≈ 28–30 turns of rediscovery.
  assert.ok(c.pRedisc >= 26 && c.pRedisc <= 32, String(c.pRedisc));
  assert.equal(turns[60].compaction.recoveryTurns, Math.round(c.pRedisc));
});

test('buildCompactionLearning ignores small drops and leaves them unannotated', () => {
  const turns = series(80);
  turns[40] = { ...turns[40], compacted: true, compaction: { beforeTokens: 182_000, afterTokens: 180_000 } };
  assert.equal(buildCompactionLearning(turns).compactions.length, 0);
  assert.equal(turns[40].compaction.recoveryTurns, undefined);
});

test('short sessions keep their recovery and are priced at the pooled growth rate', () => {
  // Compacts at turn 12: too early for this session to measure its own D.
  const short = buildCompactionLearning(series(40, { start: 100_000, compactAt: 12, recoveryExtra: 2_000 }));
  assert.equal(short.D, null);
  const [c] = short.compactions;
  assert.equal(c.pRedisc, null);
  assert.ok(c.recovery.span >= 10);
  const long = buildCompactionLearning(series(120));
  const pooled = learnCompactionParams([short, long]);
  assert.equal(pooled.D, 1_000);
  assert.equal(pooled.measuredCompactions, 1);
  assert.ok(pooled.measuredP >= 26 && pooled.measuredP <= 32, String(pooled.measuredP));
});

test('compaction before/after are read on the model D is learned for', () => {
  const turns = series(120, { compactAt: 60, recoveryExtra: 2_000 }).map((t) => ({ ...t, modelName: 'Orchestrator' }));
  // The first turn after the checkpoint belongs to a small executor context.
  turns[60] = { ...turns[60], modelName: 'Executor', contextTokens: 5_000, compaction: { ...turns[60].compaction, afterTokens: 5_000 } };
  turns.splice(61, 0, { contextTokens: 22_000, outputTokens: 500, modelName: 'Orchestrator' });
  const learning = buildCompactionLearning(turns, { model: 'Orchestrator' });
  assert.equal(learning.compactions[0].after, 22_000);
  assert.ok(learning.compactions[0].before > 70_000);
});

test('classifyTaskMix labels runs from their tool mix', () => {
  const mix = (o) => ({ edit: 0, read: 0, shell: 0, git: 0, web: 0, total: 20, ...o });
  assert.equal(classifyTaskMix(mix({ edit: 5, read: 10 })).kind, 'building');
  assert.equal(classifyTaskMix(mix({ read: 12 })).kind, 'understanding');
  assert.equal(classifyTaskMix(mix({ shell: 10, git: 6 })).kind, 'pr');
  assert.equal(classifyTaskMix(mix({ web: 8 })).kind, 'research');
  assert.equal(classifyTaskMix(mix({ read: 3, total: 5 })).kind, 'mixed');
  assert.equal(classifyTaskMix().label, 'Mixed');
});

test('computeReadAmplification divides context read by output written', () => {
  const turns = Array.from({ length: 12 }, () => ({ contextTokens: 100_000, outputTokens: 1_000 }));
  assert.equal(computeReadAmplification(turns), 100);
  assert.equal(computeReadAmplification(turns.slice(0, 2)), null);
});

test('dollar weighting prices cheap cached re-reads against costly compaction and recovery', () => {
  const claude = { input: 4, cachedInput: 0.4, output: 20 };
  const tokens = planCompaction(PAPER);
  const dollars = planCompaction(PAPER, { pricing: claude });
  assert.equal(tokens.params.weighting, 'token');
  assert.equal(tokens.params.weights, null);
  assert.equal(dollars.params.weighting, 'dollar');
  assert.deepEqual([dollars.params.weights.input, dollars.params.weights.output], [10, 50]);
  // Re-reads are cheap, compactions are not: the dollar optimum sits later.
  assert.ok(dollars.optimum > tokens.optimum, `${dollars.optimum} vs ${tokens.optimum}`);
  assert.equal(dollars.floor, tokens.floor, 'the floor is where recovery eats the cycle, whatever the prices');

  // Still the true minimum of the weighted cost, and the band is still ±10%.
  const p = { ...PAPER, weights: dollars.params.weights };
  const grid = gridOptimum(p, 150_000, 1_500_000);
  assert.ok(Math.abs(dollars.optimum - grid.T) <= 1_000, `${dollars.optimum} vs grid ${grid.T}`);
  const best = cycleCost(dollars.optimum, p);
  for (const edge of [dollars.lo, dollars.hi]) {
    assert.ok(Math.abs(cycleCost(edge, p) / best - 1.1) < 0.01, `edge ${edge}`);
  }
  // The plan carries g and K so clients can evaluate the same curve.
  assert.ok(Math.abs(cycleCost(dollars.optimum, dollars.params) - best) < 1e-6);

  // Pricier output and fresh input relative to cached reads push it later still.
  const steeper = planCompaction(PAPER, { pricing: { input: 4, cachedInput: 0.2, output: 40 } });
  assert.ok(steeper.optimum > dollars.optimum);
});

test('missing or partial pricing falls back to token weighting', () => {
  const base = planCompaction(PAPER);
  for (const pricing of [null, {}, { input: 4, output: 20 }, { input: 0, cachedInput: 0, output: 0 }]) {
    const plan = planCompaction(PAPER, { pricing });
    assert.equal(plan.params.weighting, 'token');
    assert.deepEqual([plan.optimum, plan.lo, plan.hi], [base.optimum, base.lo, base.hi]);
  }
});

test('a 128K window puts the cap below the floor and keeps the band at the cap', () => {
  const plan = planCompaction({ S: 30_000, D: 1_500, SUMM: 3_000, P: 55 }, { pricing: { input: 1.25, cachedInput: 0.125, output: 10 } });
  assert.equal(plan.floor, 113_000);
  const c = clampCompactionPlan(plan, 128_000);
  assert.deepEqual([c.target, c.lo, c.hi, c.capped, c.floorAboveCap], [108_800, 108_800, 108_800, true, true]);
});

test('learnCompactionParams uses winsorized mean growth so right-skewed file-read spikes count without letting a single outlier dominate', () => {
  const growthSamples = [
    ...Array(16).fill(1_000),
    10_000,
    10_000,
    10_000,
    200_000,
  ];
  const learned = learnCompactionParams([{ growthSamples, compactions: [] }]);
  // Sorted p95 index = Math.floor(19 * 0.95) = 18 -> cap = 10_000.
  // Mean with 200_000 winsorized to 10_000: (16 * 1_000 + 4 * 10_000) / 20 = 2_800.
  assert.equal(learned.D, 2_800);
  assert.ok(learned.D > 1_000, 'captures right-skewed spike tail above median');
  assert.ok(learned.D < 5_000, 'winsorizes single extreme outlier');
});

test('per-turn output tokens O are learned, ignored when token-weighted, and priced when dollar-weighted', () => {
  const turns = series(40, { d: 1_500 }).map((t) => ({ ...t, outputTokens: 1_000 }));
  const learning = buildCompactionLearning(turns);
  assert.equal(learning.O, 1_000);
  const pooled = learnCompactionParams([learning]);
  assert.equal(pooled.O, 1_000);

  const claude = { input: 4, cachedInput: 0.4, output: 20 };
  const tokNoOut = planCompaction(PAPER);
  const tokWithOut = planCompaction({ ...PAPER, O: 1_000 });
  assert.equal(tokWithOut.optimum, tokNoOut.optimum);

  const dolNoOut = planCompaction(PAPER, { pricing: claude });
  const dolWithOut = planCompaction({ ...PAPER, O: 1_000 }, { pricing: claude });
  assert.ok(dolWithOut.optimum > dolNoOut.optimum, `${dolWithOut.optimum} vs ${dolNoOut.optimum}`);
  assert.equal(dolWithOut.params.O, 1_000);

  const p = { ...PAPER, O: 1_000, weights: dolWithOut.params.weights };
  const grid = gridOptimum(p, 150_000, 1_500_000);
  assert.ok(Math.abs(dolWithOut.optimum - grid.T) <= 1_000, `${dolWithOut.optimum} vs grid ${grid.T}`);
  const best = cycleCost(dolWithOut.optimum, p);
  for (const edge of [dolWithOut.lo, dolWithOut.hi]) {
    assert.ok(Math.abs(cycleCost(edge, p) / best - 1.1) < 0.01, `edge ${edge}`);
  }
});
