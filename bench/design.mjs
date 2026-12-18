// Reproducible Fisher-Yates permutations and resampling without touching global randomness.
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function shuffle(values, random) {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// Williams design. Each arm occupies every position once per block. Odd
// designs need the reverse block as well to balance immediate predecessors.
export function schedule(scenarios, arms, trials, seed) {
  const random = randomSource(seed);
  const n = arms.length;
  const indices = arms.map((_, i) => i % 2 ? (i + 1) / 2 : (n - i / 2) % n);
  return shuffle(scenarios, random).map((scenario) => {
    const orders = [];
    while (orders.length < trials) {
      const labels = shuffle(arms, random);
      const rows = arms.map((_, i) => indices.map((j) => labels[(i + j) % n]));
      orders.push(...shuffle(rows, random));
      if (n % 2) orders.push(...shuffle(rows, random).map((row) => [...row].reverse()));
    }
    return { scenario, orders: orders.slice(0, trials) };
  });
}

// Two-sided exact sign test conditional on non-tied task means.
function signTest(wins, losses) {
  const n = wins + losses;
  let logTerm = -n * Math.LN2;
  let tail = Math.exp(logTerm);
  for (let i = 1; i <= Math.min(wins, losses); i++) {
    logTerm += Math.log((n - i + 1) / i);
    tail += Math.exp(logTerm);
  }
  return Math.min(1, 2 * tail);
}

const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

function interval(values) {
  if (!values.length || !values.every(Number.isFinite)) return null;
  const estimate = mean(values);
  if (values.length < 2) return { estimate, ci95: null };
  const random = randomSource(71439);
  const samples = Array.from({ length: 4000 }, () =>
    mean(values.map(() => values[Math.floor(random() * values.length)])));
  samples.sort((a, b) => a - b);
  return { estimate, ci95: [samples[99], samples[3899]] };
}

export function taskEvidence(pairs, { margin = 0.05, comparisons = 1 } = {}) {
  const grouped = new Map();
  for (const [c, t] of pairs) {
    if (!grouped.has(c.scenarioId)) grouped.set(c.scenarioId, []);
    grouped.get(c.scenarioId).push([c, t]);
  }
  const tasks = [...grouped.values()];
  const deltas = (key) => tasks.map((runs) => mean(runs.map(([c, t]) => {
    if (key === 'passed') return Number(t.passed) - Number(c.passed);
    return Number.isFinite(c[key]) && Number.isFinite(t[key]) ? t[key] - c[key] : NaN;
  })));
  const differences = deltas('passed');
  const wins = differences.filter((d) => d > 0).length;
  const losses = differences.filter((d) => d < 0).length;
  const p = signTest(wins, losses);
  const adjustedP = Math.min(1, p * comparisons);
  const passRate = interval(differences);
  // A tie, even on every task, is not evidence of equivalence.
  let status = 'inconclusive';
  if (adjustedP <= 0.05 && passRate?.ci95) {
    if (wins > losses && passRate.ci95[0] > 0) status = 'improved';
    if (losses > wins && passRate.ci95[1] < -margin) status = 'regression';
  }
  return {
    status, tasks: tasks.length, wins, losses, ties: tasks.length - wins - losses,
    p, adjustedP, margin, passRate,
    netCostUsd: interval(deltas('netCostUsd')), peakContext: interval(deltas('peakContext')),
  };
}
