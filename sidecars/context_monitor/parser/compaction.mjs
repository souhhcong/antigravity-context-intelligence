// @ts-check
// When to compact: learned parameters, the cost model and context growth.

import { EDIT_TOOLS, FILE_READ_TOOLS, SHELL_TOOLS, WEB_TOOLS, unquoteArg } from './tools.mjs';

/** @typedef {import('./types.mjs').Turn} Turn */
/** @typedef {import('./types.mjs').ToolCall} ToolCall */
/** @typedef {import('./types.mjs').ModelPricing} ModelPricing */
/** @typedef {import('./types.mjs').CycleParams} CycleParams */

// ---- Optimal compaction point ----------------------------------------------
//
// Cycle-cost model (LangWatch, "Finding the Optimal Context Window for Coding
// Agents"): a session cycling from post-compaction context S up to threshold T,
// growing D tokens per turn, pays per productive turn
//   f(T) = (n·(S+T)/2 + T + SUMM + P·S) / (n − P),  n = (T − S) / D
// where SUMM is the summary size and P the turns each compaction costs in
// recovery. Its minimum is closed-form; the curve is a bathtub with a steep
// left wall, so when unsure we lean late. S, D, SUMM and P are learned from the
// user's own transcripts; the curve's shape is what carries over.
//
// That form counts every token alike. Billed in dollars, steady-state re-reads
// are cache reads (10-20x cheaper than fresh input), while a compaction pays
// output for the summary and fresh input to rewrite the base, and every turn
// pays fresh input for its growth D. With prices known, costs are counted in
// cached-read units (a = input / cached, b = output / cached):
//   f(T) = (n·((S+T)/2 + g) + T + K) / (n − P)
//   token: g = 0,   K = SUMM + P·S
//   dollar: g = a·D + b·O, K = b·SUMM + a·S + P·S
// still minimized in closed form (see planCompaction).

/** Turns after a compaction counted as rediscovery when measuring P. */
const RECOVERY_WINDOW = 25;

/** Measured re-ingestion understates P: the paper's 28 measured turns behaved like 55. */
export const BEHAVIORAL_MULTIPLIER = 1.95;

const PRIOR_PARAMS = { S: 30_000, D: 1_500, SUMM: 3_000, P: 55, O: 800 };

// Pseudo-compactions of prior weight when shrinking a measured P toward the prior.
const P_PRIOR_WEIGHT = 3;

const STEADY_WARMUP_TURNS = 10;

export const MAX_REPEAT_DISTANCES = 500;

const MAX_GROWTH_SAMPLES = 200;

const NEAR_OPTIMAL = 1.1;

const MAX_TARGET_SHARE = 0.85;

/**
 * @param {number[]} values
 * @returns {number | null}
 */
function median(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * Arithmetic mean with extreme right-tail outliers capped at percentile `p` once n >= 20.
 * @param {number[]} values
 * @param {number} [p]
 * @returns {number | null}
 */
function winsorizedMean(values, p = 0.95) {
  const v = values.filter(Number.isFinite);
  if (!v.length) return null;
  if (v.length < 20) return v.reduce((a, b) => a + b, 0) / v.length;
  const sorted = [...v].sort((a, b) => a - b);
  const cap = sorted[Math.floor((sorted.length - 1) * p)];
  let sum = 0;
  for (const x of v) sum += Math.min(x, cap);
  return sum / v.length;
}

/** @typedef {ReturnType<typeof emptyTaskMix>} TaskMix */
export function emptyTaskMix() {
  return { edit: 0, read: 0, shell: 0, git: 0, web: 0, total: 0 };
}

const GIT_CMD_RE = /(?:^|[\s;&|(])(?:git|gh)\s+(?:push|pull|commit|rebase|merge|checkout|switch|pr|diff|log|status|fetch|cherry-pick)\b/;

/**
 * @param {TaskMix} mix
 * @param {ToolCall} tc
 */
export function countTaskTool(mix, tc) {
  const name = tc?.name;
  if (!name || name === 'exit_plan_mode' || name === 'enter_plan_mode') return;
  mix.total += 1;
  if (EDIT_TOOLS.has(name)) mix.edit += 1;
  else if (FILE_READ_TOOLS.has(name)) mix.read += 1;
  else if (WEB_TOOLS.has(name)) mix.web += 1;
  else if (SHELL_TOOLS.has(name)) {
    mix.shell += 1;
    if (GIT_CMD_RE.test(unquoteArg(tc.args?.CommandLine))) mix.git += 1;
  }
}

/** @type {Record<string, string>} */
const TASK_LABELS = {
  building: 'Building',
  understanding: 'Code understanding',
  research: 'Research',
  pr: 'PR driving',
  mixed: 'Mixed',
};

/**
 * What the run since the last compaction looks like, from its tool-call mix.
 * Building and code understanding lean on verbatim history (compact later);
 * PR driving barely does (compact earlier).
 * @param {TaskMix} [mix]
 */
export function classifyTaskMix(mix = emptyTaskMix()) {
  const total = mix.total || 0;
  let kind = 'mixed';
  if (total >= 8) {
    const share = (/** @type {keyof TaskMix} */ k) => (mix[k] || 0) / total;
    if (share('web') >= 0.3) kind = 'research';
    else if (share('git') >= 0.2 && share('edit') < 0.1) kind = 'pr';
    else if (share('edit') >= 0.15) kind = 'building';
    else if (share('read') >= 0.4) kind = 'understanding';
  }
  return { kind, label: TASK_LABELS[kind], calls: total, mix: { ...mix } };
}

/**
 * Context tokens read per output token over the last `window` turns (U-shaped in context size).
 * @param {Turn[]} [turns]
 * @param {number} [window]
 */
export function computeReadAmplification(turns = [], window = 10) {
  const recent = turns.filter((t) => t && !t.isCheckpoint && t.contextTokens > 0).slice(-window);
  const read = recent.reduce((a, t) => a + t.contextTokens, 0);
  const out = recent.reduce((a, t) => a + (t.outputTokens || 0), 0);
  return out > 0 && recent.length >= 3 ? Math.round(read / out) : null;
}

/**
 * One transcript's evidence for the cycle-cost model: steady-state growth per
 * session turn (of the model that costs the most), and per compaction its
 * post-compaction base S, summary size and measured recovery turns. Writes
 * `recoveryTurns` onto each compaction turn's `compaction` info.
 * @param {Turn[]} [turns]
 * @param {{ model?: string, repeatDistances?: number[] }} [options]
 */
export function buildCompactionLearning(turns = [], { model = '', repeatDistances = [] } = {}) {
  const series = [];
  /** @type {number[]} */
  const compIdx = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t || t.isCheckpoint) continue;
    if (t.compacted && t.compaction) compIdx.push(i);
    if (t.contextTokens > 0 && (!model || t.modelName === model)) series.push(i);
  }
  const lastCompBefore = (/** @type {number} */ i) => {
    let c = -1;
    for (const k of compIdx) if (k <= i) c = k;
    return c;
  };

  const samples = [];
  for (let k = 1; k < series.length; k++) {
    const a = series[k - 1];
    const b = series[k];
    const c = lastCompBefore(b);
    if (c > a) continue; // spans a compaction
    if (b < STEADY_WARMUP_TURNS) continue;
    if (c >= 0 && b - c <= RECOVERY_WINDOW) continue; // still recovering
    const d = (turns[b].contextTokens - turns[a].contextTokens) / (b - a);
    if (d >= 0) samples.push(d);
  }
  const outputSamples = [];
  for (const i of series) {
    if (Number.isFinite(turns[i].outputTokens) && turns[i].outputTokens > 0) {
      outputSamples.push(turns[i].outputTokens);
    }
  }
  const D = samples.length >= 5 ? winsorizedMean(samples) : null;
  const O = outputSamples.length >= 5 ? winsorizedMean(outputSamples) : null;

  const compactions = [];
  for (let j = 0; j < compIdx.length; j++) {
    const c = compIdx[j];
    const info = turns[c].compaction;
    const next = j + 1 < compIdx.length ? compIdx[j + 1] : Infinity;
    // Measure before/after on the same model as D: in Orchestrator sessions the
    // first turn after a checkpoint may belong to another model.
    let prev = null;
    for (const i of series) if (i < c) prev = i;
    const first = series.find((i) => i >= c && i < next);
    const before = prev != null ? turns[prev].contextTokens : info.beforeTokens;
    const after = first != null ? turns[first].contextTokens : info.afterTokens;
    // A drop of under 40% is a smaller context, not a compaction worth learning from.
    if (!(after < before * 0.6)) continue;
    let last = null;
    for (const i of series) if (i > (first ?? c) && i < next && i - c <= RECOVERY_WINDOW) last = i;
    // Recovery is the growth above steady state over the window after the
    // compaction; kept raw so a pooled D can price it when this session has none.
    let recovery = null;
    let pRedisc = null;
    if (first != null && last != null && last - first >= STEADY_WARMUP_TURNS) {
      recovery = { span: last - first, growth: turns[last].contextTokens - turns[first].contextTokens };
      if (D > 0) {
        pRedisc = Math.max(0, (recovery.growth - recovery.span * D) / D);
        info.recoveryTurns = Math.round(pRedisc);
        info.recoveryWindow = recovery.span;
      }
    }
    compactions.push({
      before,
      after,
      summary: info.summaryTokens ?? null,
      pRedisc,
      recovery,
    });
  }

  return {
    D,
    O,
    growthSamples: samples.slice(-MAX_GROWTH_SAMPLES),
    outputSamples: outputSamples.slice(-MAX_GROWTH_SAMPLES),
    compactions,
    repeatDistances: (repeatDistances || []).slice(-MAX_REPEAT_DISTANCES),
  };
}

/**
 * Pool transcripts' evidence into the cycle-cost parameters. Missing evidence
 * falls back to priors; a measured P is shrunk toward the prior until a few
 * compactions back it.
 */
/** @typedef {ReturnType<typeof buildCompactionLearning>} CompactionLearning */

/** @param {Array<CompactionLearning | null | undefined>} [learnings] */
export function learnCompactionParams(learnings = []) {
  const list = (learnings || []).filter(Boolean);
  const comps = list.flatMap((l) => l.compactions || []);
  const growth = list.flatMap((l) => l.growthSamples || []);
  const outputs = list.flatMap((l) => l.outputSamples || []);
  const afters = comps.map((c) => c.after).filter((v) => v > 0);
  const summaries = comps.map((c) => c.summary).filter((v) => v > 0);
  const pooledD = growth.length >= 5 ? Math.max(50, winsorizedMean(growth)) : null;
  const O = outputs.length >= 5 ? Math.max(0, winsorizedMean(outputs)) : PRIOR_PARAMS.O;
  // Sessions too short (or compacting too often) to measure their own steady
  // growth still contribute recovery, priced at the pooled D.
  const ps = comps
    .map((c) =>
      Number.isFinite(c.pRedisc)
        ? c.pRedisc
        : pooledD && c.recovery?.span > 0
          ? Math.max(0, (c.recovery.growth - c.recovery.span * pooledD) / pooledD)
          : null,
    )
    .filter(Number.isFinite);

  const S = afters.length ? median(afters) : PRIOR_PARAMS.S;
  const D = pooledD ?? PRIOR_PARAMS.D;
  const SUMM = summaries.length ? median(summaries) : PRIOR_PARAMS.SUMM;
  // Recovery cost is linear in P and long-tailed (most compactions are cheap,
  // a few are expensive), so the expected cost needs the mean, not the median.
  // Keep PRIOR_PARAMS.P as the behavioral floor so clean boundary compactions
  // don't hide lost reasoning, retries, or pass-rate risk.
  const measuredP = ps.length ? ps.reduce((a, v) => a + v, 0) / ps.length : null;
  const shrunkP =
    measuredP != null
      ? (ps.length * measuredP * BEHAVIORAL_MULTIPLIER + P_PRIOR_WEIGHT * PRIOR_PARAMS.P) / (ps.length + P_PRIOR_WEIGHT)
      : PRIOR_PARAMS.P;
  const P = Math.min(150, Math.max(PRIOR_PARAMS.P, shrunkP));

  const learned = [afters.length > 0, growth.length >= 5, ps.length > 0].filter(Boolean).length;
  return {
    S: Math.round(S),
    D: Math.round(D),
    O: Math.round(O),
    SUMM: Math.round(SUMM),
    P: Number(P.toFixed(1)),
    measuredP: measuredP != null ? Number(measuredP.toFixed(1)) : null,
    source: ps.length >= 3 && growth.length >= 5 ? 'learned' : learned > 0 ? 'learning' : 'prior',
    compactions: comps.length,
    measuredCompactions: ps.length,
    growthSamples: growth.length,
    sessions: list.length,
    repeatDistances: list.flatMap((l) => l.repeatDistances || []),
  };
}

/**
 * Cost weights relative to a cached-read token from a model's $/MTok pricing,
 * or null when pricing is unknown (the planner then weighs tokens equally).
 */
/** @typedef {NonNullable<ReturnType<typeof compactionCostWeights>>} CostWeights */

/** @param {Partial<ModelPricing> | null | undefined} pricing */
function compactionCostWeights(pricing) {
  const r = Number(pricing?.cachedInput);
  const i = Number(pricing?.input);
  const o = Number(pricing?.output);
  if (!(r > 0 && i > 0 && o > 0)) return null;
  return {
    input: Number((i / r).toFixed(3)),
    output: Number((o / r).toFixed(3)),
    estimated: Boolean(pricing.estimated),
    rates: { cachedInput: r, input: i, output: o },
  };
}

/**
 * Per-turn growth/output cost g and per-compaction overhead K of the cycle-cost model.
 * @param {CycleParams} params
 */
function cycleCostTerms({ S, D, SUMM, P, O = 0, weights }) {
  if (!weights) return { g: 0, K: SUMM + P * S };
  return { g: weights.input * D + weights.output * O, K: weights.output * SUMM + weights.input * S + P * S };
}

/**
 * Amortized cost per productive turn for threshold T (Infinity at or below the
 * floor): context tokens, or cached-read-token units when `weights` is set.
 * @param {number} T
 * @param {CycleParams} params
 * @returns {number}
 */
export function cycleCost(T, params) {
  const { S, D, P } = params;
  const n = (T - S) / D;
  if (!(n > P)) return Infinity;
  const { g, K } = Number.isFinite(params.K) ? { g: params.g || 0, K: params.K } : cycleCostTerms(params);
  return (n * ((S + T) / 2 + g) + T + K) / (n - P);
}

/**
 * @param {CycleParams} params
 * @param {number} from
 * @param {number} to
 * @param {number} level
 */
function solveBand(params, from, to, level) {
  // f is monotone between `from` and `to`; find where it crosses `level`.
  let a = from;
  let b = to;
  for (let i = 0; i < 60; i++) {
    const m = (a + b) / 2;
    const above = cycleCost(m, params) > level;
    const aAbove = cycleCost(a, params) > level;
    if (above === aAbove) a = m;
    else b = m;
  }
  return (a + b) / 2;
}

/**
 * Optimal compaction threshold for cycle-cost parameters: the closed-form
 * optimum, the floor where recovery eats the whole cycle, the band within 10%
 * of optimal, and a target nudged inside the band by the task profile. Not
 * clamped to any window: the UI clamps with `clampCompactionPlan` against the
 * limit actually in use.
 * @param {(Partial<CycleParams> & {
 *   measuredP?: number | null, source?: string, compactions?: number,
 *   measuredCompactions?: number, sessions?: number, repeatDistances?: number[],
 * }) | null | undefined} rawParams Learned parameters (learnCompactionParams); missing ones fall back to priors.
 * @param {{ task?: string, repeatDistances?: number[] | null, pricing?: Partial<ModelPricing> | null }} [options]
 */
export function planCompaction(rawParams, { task = 'mixed', repeatDistances = null, pricing = null } = {}) {
  const num = (/** @type {number | undefined} */ v, /** @type {number} */ fallback, /** @type {number} */ min) =>
    Number.isFinite(v) && v >= min ? v : fallback;
  const weights = compactionCostWeights(pricing);
  const params = {
    ...rawParams,
    S: num(rawParams?.S, PRIOR_PARAMS.S, 0),
    D: num(rawParams?.D, PRIOR_PARAMS.D, 1),
    O: num(rawParams?.O, 0, 0),
    SUMM: num(rawParams?.SUMM, PRIOR_PARAMS.SUMM, 0),
    P: num(rawParams?.P, PRIOR_PARAMS.P, 0),
    weights,
  };
  const { S, D, P } = params;
  const { g, K } = cycleCostTerms(params);
  params.g = g;
  params.K = K;
  // With m = n − P, f = (D/2)·m + const + C/m, minimized at m = √(2C/D).
  // (Token weighting reduces to √(P² + 2P + (2(2P+1)S + 2·SUMM)/D).)
  const C = (D / 2) * P * P + (S + g + D) * P + S + K;
  const u = Math.sqrt((2 * C) / D);
  const floor = S + D * P;
  const optimum = S + D * (P + u);
  const best = cycleCost(optimum, params);
  const level = best * NEAR_OPTIMAL;
  const lo = solveBand(params, floor + 1e-6, optimum, level);
  let far = optimum + D;
  while (cycleCost(far, params) <= level && far < optimum * 64) far = optimum + (far - optimum) * 2;
  const hi = solveBand(params, optimum, far, level);

  let target = optimum;
  if (task === 'building' || task === 'understanding') target = optimum + 0.4 * (hi - optimum);
  else if (task === 'pr') target = optimum - 0.2 * (optimum - lo);

  const round = (/** @type {number} */ v) => Math.round(v / 1000) * 1000;
  const out = {
    target: round(target),
    optimum: round(optimum),
    floor: round(floor),
    lo: round(lo),
    hi: round(hi),
    task,
    // Relative cost of compacting at the target vs. the optimum.
    costRatio: Number((cycleCost(target, params) / best).toFixed(3)),
    params: {
      S: params.S,
      D: params.D,
      O: params.O,
      SUMM: params.SUMM,
      P: params.P,
      g: Number(g.toFixed(3)),
      K: Number(K.toFixed(3)),
      weighting: weights ? 'dollar' : 'token',
      weights,
      measuredP: params.measuredP ?? null,
      source: params.source || 'prior',
      compactions: params.compactions || 0,
      measuredCompactions: params.measuredCompactions || 0,
      sessions: params.sessions || 0,
    },
    coverage: /** @type {{ atTarget: number, medianDistance: number, samples: number } | null} */ (null),
  };
  const dists = repeatDistances || params.repeatDistances || [];
  if (dists.length >= 20) {
    out.coverage = {
      atTarget: Number((dists.filter((d) => d <= out.target).length / dists.length).toFixed(3)),
      medianDistance: Math.round(median(dists)),
      samples: dists.length,
    };
  }
  return out;
}

/** @typedef {ReturnType<typeof planCompaction>} CompactionPlan */

/**
 * A plan fitted to the window in use: target and band clamped to 85% of
 * `limit`. When the whole band lies above that cap, the cap is the cheapest
 * reachable point and the band becomes the stretch below it costing within
 * 10% of it. Mirrored in ui/core.js and extension.cjs (keep in sync).
 * @param {CompactionPlan | null | undefined} plan
 * @param {number} limit
 */
export function clampCompactionPlan(plan, limit) {
  if (!plan || !(plan.target > 0)) return null;
  const cap = limit > 0 ? Math.round(limit * MAX_TARGET_SHARE) : Infinity;
  const out = { ...plan, capped: plan.target > cap, floorAboveCap: plan.floor >= cap };
  if (!out.capped) return { ...out, hi: Math.min(plan.hi, cap) };
  out.target = cap;
  out.hi = cap;
  if (out.floorAboveCap) {
    out.lo = cap;
  } else if (plan.lo >= cap) {
    // Without params every cost is NaN, so `level` below is not finite.
    const p = /** @type {CycleParams} */ (plan.params || {});
    const cost = (/** @type {number} */ T) => cycleCost(T, p);
    const level = cost(cap) * NEAR_OPTIMAL;
    if (!Number.isFinite(level)) {
      // No params, or the cap sits between the rounded floor and the true one.
      out.lo = cap;
    } else {
      let a = plan.floor;
      let b = cap;
      for (let i = 0; i < 50; i++) {
        const m = (a + b) / 2;
        if (cost(m) > level) a = m;
        else b = m;
      }
      out.lo = Math.round(b / 1000) * 1000;
    }
  }
  return out;
}

const GROWTH_WINDOW = 8;

/**
 * Recent context growth since the last compaction, per model. Each model's
 * rate is the median of its last few context changes, each divided by the
 * number of session turns between them, so it is in tokens per session turn
 * whichever model runs next (an Orchestrator planning once per five executor
 * turns grows ~1/5 as fast per session turn as it does per own turn).
 * @param {Turn[]} [turns]
 */
export function computeContextGrowth(turns = []) {
  let start = 0;
  for (let i = 0; i < turns.length; i++) {
    // A checkpoint ends the old context; the first real turn after a
    // compaction is the new baseline.
    if (turns[i]?.isCheckpoint) start = i + 1;
    else if (turns[i]?.compacted) start = i;
  }
  const byModel = new Map();
  let turnsSinceCompact = 0;
  for (let i = start; i < turns.length; i++) {
    const t = turns[i];
    if (!t || t.isCheckpoint || !(t.contextTokens > 0)) continue;
    turnsSinceCompact += 1;
    const name = t.modelName || '';
    let m = byModel.get(name);
    if (!m) {
      m = { modelName: name, points: [], lastIdx: -1 };
      byModel.set(name, m);
    }
    m.points.push({ idx: i, ctx: t.contextTokens });
    m.lastIdx = i;
  }
  const models = [...byModel.values()]
    .sort((a, b) => b.lastIdx - a.lastIdx)
    .map(({ modelName, points }) => {
      const rates = [];
      for (let i = 1; i < points.length; i++) {
        rates.push((points[i].ctx - points[i - 1].ctx) / Math.max(1, points[i].idx - points[i - 1].idx));
      }
      const recent = rates.slice(-GROWTH_WINDOW).sort((a, b) => a - b);
      let perTurn = 0;
      if (recent.length > 0) {
        const mid = Math.floor(recent.length / 2);
        perTurn = Math.round(recent.length % 2 ? recent[mid] : (recent[mid - 1] + recent[mid]) / 2);
      }
      return { modelName, contextTokens: points[points.length - 1].ctx, perTurn, sampleTurns: recent.length };
    });
  return { turnsSinceCompact, models };
}

/**
 * Turns until the first model's context reaches `target` at its recent rate.
 * Null when that would be noise: too few turns since the last compaction, no
 * model growing, a model already at the target, or more than 200 turns away.
 * @param {ReturnType<typeof computeContextGrowth> | null | undefined} growth
 * @param {number} target
 * @param {{ maxTurns?: number }} [options]
 */
export function estimateTurnsToTarget(growth, target, { maxTurns = 200 } = {}) {
  if (!growth || !(target > 0) || (growth.turnsSinceCompact || 0) < 3) return null;
  const models = Array.isArray(growth.models) ? growth.models : [];
  let best = null;
  for (const m of models) {
    if (!(m.contextTokens < target)) return null;
    if ((m.sampleTurns || 0) < 2 || !(m.perTurn > 0)) continue;
    const turns = Math.ceil((target - m.contextTokens) / m.perTurn);
    if (!best || turns < best.turns) best = { turns, perTurn: m.perTurn, sampleTurns: m.sampleTurns, modelName: m.modelName };
  }
  if (!best || best.turns > maxTurns) return null;
  return { ...best, multiModel: models.length > 1 };
}
