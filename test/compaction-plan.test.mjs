import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BEHAVIORAL_MULTIPLIER,
  buildCompactionLearning,
  classifyTaskMix,
  computeReadAmplification,
  cycleCost,
  learnCompactionParams,
  planCompaction,
} from '../sidecars/context_monitor/parser.mjs';

// Optimal compaction threshold: cycle-cost model, learning, task profile.

const PAPER = { S: 30_000, D: 2_000, SUMM: 3_000, P: 58 }; // the paper's worked example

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

test('target is clamped to 85% of the window and never yields a non-finite ratio', () => {
  const capped = planCompaction(PAPER, { limit: 200_000 });
  assert.equal(capped.target, 170_000);
  assert.ok(capped.clamped);
  assert.ok(capped.hi <= 170_000);
  const tiny = planCompaction(PAPER, { limit: 100_000 });
  assert.ok(tiny.floorAboveCap);
  assert.equal(tiny.costRatio, null);
  const junk = planCompaction({ S: NaN, D: 0, SUMM: -1, P: undefined });
  assert.equal(junk.optimum, planCompaction({ S: 30_000, D: 1_500, SUMM: 3_000, P: 55 }).optimum); // priors
});

test('repeat-distance coverage reports how many re-references fit under the target', () => {
  const dists = Array.from({ length: 40 }, (_, i) => (i + 1) * 10_000); // 10K..400K; target 313K
  const plan = planCompaction(PAPER, { repeatDistances: dists });
  assert.equal(plan.coverage.samples, 40);
  assert.equal(plan.coverage.atTarget, Number((31 / 40).toFixed(3))); // ≤ 313K
  assert.equal(planCompaction(PAPER, { repeatDistances: dists.slice(0, 5) }).coverage, null);
});

test('learnCompactionParams falls back to priors, then shrinks measured P toward them', () => {
  const prior = learnCompactionParams([]);
  assert.deepEqual([prior.S, prior.D, prior.SUMM, prior.P, prior.source], [30_000, 1_500, 3_000, 55, 'prior']);

  const growthSamples = [1_000, 1_200, 1_100, 900, 1_000, 1_050];
  const one = learnCompactionParams([{ growthSamples, compactions: [{ before: 400_000, after: 20_000, summary: 5_000, pRedisc: 10 }] }]);
  assert.equal(one.S, 20_000);
  assert.equal(one.SUMM, 5_000);
  assert.equal(one.D, 1_025);
  assert.equal(one.measuredP, 10);
  assert.equal(one.P, Number(((10 * BEHAVIORAL_MULTIPLIER + 3 * 55) / 4).toFixed(1)));
  assert.equal(one.source, 'learning');

  // Long tail: mean, not median, carries the expensive compaction.
  const comps = [2, 3, 4, 40].map((pRedisc) => ({ before: 400_000, after: 25_000, summary: 4_000, pRedisc }));
  const many = learnCompactionParams([{ growthSamples, compactions: comps }, { compactions: [] }]);
  assert.equal(many.measuredP, 12.3);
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

test('buildCompactionLearning ignores small drops that are not real compactions', () => {
  const turns = series(80);
  turns[40] = { ...turns[40], compacted: true, compaction: { beforeTokens: 182_000, afterTokens: 180_000 } };
  assert.equal(buildCompactionLearning(turns).compactions.length, 0);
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
