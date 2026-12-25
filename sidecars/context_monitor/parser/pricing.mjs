// @ts-check
// Model prices, price overrides and the cost summary.

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hashString, onClearParserCaches } from './state.mjs';
import { normalizeModelKey } from './models.mjs';
import { CACHE_DROP_EVENTS } from './prompt-cache.mjs';

/** @typedef {import('./types.mjs').Turn} Turn */
/** @typedef {import('./types.mjs').ModelPricing} ModelPricing */
/** @typedef {import('./types.mjs').PricingOverrides} PricingOverrides */

/**
 * Built-in USD prices per million tokens, first match wins (tested against the
 * model id without its effort suffix). Claude rates are Anthropic's list
 * prices; `estimated` rows are placeholders for models without a published
 * rate (Antigravity's internal Gemini models) and should be overridden.
 */
const DEFAULT_MODEL_PRICING = [
  { match: 'claude-(?:fable|mythos)-5-2', input: 8, cachedInput: 0.2, output: 40 },
  { match: 'claude-(?:fable|mythos)-5(?:-1)?$', input: 10, cachedInput: 1, output: 50 },
  { match: 'claude-opus-5-5', input: 4, cachedInput: 0.2, output: 20 },
  { match: 'claude-opus-(?:5|4-8|4-7|4-6)$', input: 5, cachedInput: 0.5, output: 25 },
  { match: 'claude-sonnet-5-5', input: 2, cachedInput: 0.1, output: 10 },
  { match: 'claude-sonnet-5$', input: 2, cachedInput: 0.2, output: 10 },
  { match: 'claude-sonnet-4', input: 3, cachedInput: 0.3, output: 15 },
  { match: 'claude-haiku-5-5', input: 0.1, cachedInput: 0.01, output: 0.5 },
  { match: 'claude-haiku-4', input: 1, cachedInput: 0.1, output: 5 },
  { match: '(?:^|[-_])opus(?:[-_]|$)', input: 5, cachedInput: 0.5, output: 25, estimated: true },
  { match: '(?:^|[-_])sonnet(?:[-_]|$)', input: 3, cachedInput: 0.3, output: 15, estimated: true },
  { match: 'claude', input: 3, cachedInput: 0.3, output: 15, estimated: true },
  { match: '(?:^|[-_])carbon(?:[-_]|$)', input: 5, cachedInput: 0.5, output: 25, estimated: true },
  { match: '(?:^|[-_])neon(?:[-_]|$)', input: 4, cachedInput: 0.4, output: 20, estimated: true },
  { match: '(?:^|[-_])helium(?:[-_]|$)', input: 1.25, cachedInput: 0.125, output: 10, estimated: true },
  { match: '(?:^|[-_])hydrogen(?:[-_]|$)', input: 1.25, cachedInput: 0.125, output: 10, estimated: true },
  { match: '(?:^|[-_])argon(?:[-_]|$)', input: 2, cachedInput: 0.2, output: 12, estimated: true },
  { match: 'flash', input: 0.3, cachedInput: 0.03, output: 2.5, estimated: true },
  { match: 'gemini', input: 1.25, cachedInput: 0.125, output: 10, estimated: true },
  { match: 'gpt', input: 2, cachedInput: 0.2, output: 10, estimated: true },
  { match: '', input: 2, cachedInput: 0.2, output: 10, estimated: true },
];

/** @type {Map<string, RegExp>} */
const pricingRegexCache = new Map();

/**
 * @param {string} pattern
 */
function pricingRegex(pattern) {
  let re = pricingRegexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, 'i');
    pricingRegexCache.set(pattern, re);
  }
  return re;
}

/**
 * @param {unknown} v
 * @returns {number | null}
 */
function priceNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** @param {string} name */
const dashed = (name) => name.trim().replace(/[\s._]+/g, '-');

/**
 * A model id or a name as the pane shows it, in one form: "Gemini 4.5 Pro" and
 * `gemini-4-5-pro-high` are the same model.
 * @param {unknown} name
 */
function priceKey(name) {
  return normalizeModelKey(typeof name === 'string' ? dashed(name) : '');
}

/**
 * Clean a user pricing override: `{ "<model id, name or fragment>": { input, cachedInput, output } }`
 * ($ per million tokens). Entries without a valid `input` and `output` are dropped;
 * `cachedInput` defaults to 10% of `input`.
 * @param {any} raw The parsed pricing.json.
 * @returns {PricingOverrides}
 */
export function normalizePricingOverrides(raw) {
  /** @type {PricingOverrides} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [name, val] of Object.entries(raw)) {
    const key = priceKey(name);
    if (!key || !val || typeof val !== 'object') continue;
    const input = priceNumber(val.input);
    const output = priceNumber(val.output);
    if (input == null || output == null) continue;
    const cached = priceNumber(val.cachedInput ?? val.cached ?? val.cacheRead);
    out[key] = { input, cachedInput: cached ?? input * 0.1, output };
  }
  return out;
}

/**
 * $/MTok rates for a model: an override whose key the model id contains wins
 * (longest key first), then the built-in table.
 * @param {unknown} rawModel
 * @param {PricingOverrides} [overrides]
 * @returns {ModelPricing | null}
 */
export function resolveModelPricing(rawModel, overrides = {}) {
  const key = normalizeModelKey(rawModel);
  const keys = Object.keys(overrides || {}).sort((a, b) => b.length - a.length);
  const named = priceKey(rawModel);
  for (const k of keys) {
    if (named && named.includes(dashed(k))) return { ...overrides[k], source: 'override', estimated: false };
  }
  for (const row of DEFAULT_MODEL_PRICING) {
    if (pricingRegex(row.match).test(key)) {
      return {
        input: row.input,
        cachedInput: row.cachedInput,
        output: row.output,
        source: 'default',
        estimated: Boolean(row.estimated),
      };
    }
  }
  return null;
}

/** @typedef {ReturnType<typeof computeCostSummary>} CostSummary */

/**
 * Dollar cost of a session's turns: spend, what cache hits saved, what cache
 * drops cost, per model, and (for Orchestrator sessions) what running the
 * delegated execution turns on cheaper models saved versus running each on
 * the planner that delegated it. Only turns the parser tagged `delegatedBy`
 * (the turn number of the planner turn that called exit_plan_mode) on a
 * different model count, so turns from an earlier planner are never mistaken
 * for execution after the planning model changes.
 * @param {Turn[]} [turns]
 * @param {{ overrides?: PricingOverrides }} [options]
 */
export function computeCostSummary(turns = [], { overrides = {} } = {}) {
  const byModel = new Map();
  let estimated = false;
  const rateFor = new Map();
  const pricingOf = (/** @type {string} */ raw) => {
    if (!rateFor.has(raw)) rateFor.set(raw, resolveModelPricing(raw, overrides));
    return rateFor.get(raw);
  };
  const priceTurn = (/** @type {Turn} */ t, /** @type {ModelPricing} */ p) =>
    ((t.newInputTokens || 0) * p.input + (t.cacheReadTokens || 0) * p.cachedInput + (t.outputTokens || 0) * p.output) / 1e6;

  for (const t of turns || []) {
    if (!t || t.isCheckpoint || !t.model) continue;
    const p = pricingOf(t.model);
    if (!p) continue;
    if (p.estimated) estimated = true;
    const name = t.modelName || t.model;
    let m = byModel.get(name);
    if (!m) {
      m = {
        modelName: name,
        model: normalizeModelKey(t.model),
        pricing: p,
        turns: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        cost: 0,
        saved: 0,
        lost: 0,
      };
      byModel.set(name, m);
    }
    m.turns += 1;
    m.inputTokens += t.newInputTokens || 0;
    m.cachedTokens += t.cacheReadTokens || 0;
    m.outputTokens += t.outputTokens || 0;
    m.cost += priceTurn(t, p);
    const discount = Math.max(0, p.input - p.cachedInput) / 1e6;
    m.saved += (t.cacheReadTokens || 0) * discount;
    if (CACHE_DROP_EVENTS.has(t.cacheEvent)) {
      m.lost += (t.missedCacheTokens || 0) * discount;
    }
  }

  const models = [...byModel.values()].sort((a, b) => b.cost - a.cost);
  const total = models.reduce((a, m) => a + m.cost, 0);
  const saved = models.reduce((a, m) => a + m.saved, 0);
  const lost = models.reduce((a, m) => a + m.lost, 0);

  const byTurn = new Map();
  for (const t of turns || []) {
    if (t && Number.isFinite(t.turn)) byTurn.set(t.turn, t);
  }
  // The planner turn that handed t to a different model, if any. Models are
  // compared by normalized id (case and effort ignored), not display label.
  const delegatorOf = (/** @type {Turn} */ t) => {
    if (t.delegatedBy == null) return null;
    const planner = byTurn.get(t.delegatedBy);
    return planner?.model && normalizeModelKey(planner.model) !== normalizeModelKey(t.model) ? planner : null;
  };
  // Planners and executors are grouped by normalized model id, so case and
  // effort variants of one model are one entry. Like the header, each is named
  // by its latest turn in that role: planning turns (no delegatedBy) for a
  // planner, delegated turns for an executor.
  const plannerName = new Map();
  const executorName = new Map();
  for (const t of turns || []) {
    if (!t || t.isCheckpoint || !t.model) continue;
    const name = t.modelName || t.model;
    if (delegatorOf(t)) executorName.set(normalizeModelKey(t.model), name);
    else if (t.delegatedBy == null) plannerName.set(normalizeModelKey(t.model), name);
  }
  const plannerSpend = new Map();
  const executorSpend = new Map();
  /** @param {Map<string, number>} bySpend @param {string} key @param {number} cost */
  const addSpend = (bySpend, key, cost) => bySpend.set(key, (bySpend.get(key) || 0) + cost);
  /** @param {Map<string, number>} bySpend @param {Map<string, string>} names */
  const namesBySpend = (bySpend, names) => [...bySpend].sort((a, b) => b[1] - a[1]).map(([key]) => names.get(key));
  let lastPlannerKey = '';
  let executorCost = 0;
  let executorAtOrch = 0;
  let executorTurns = 0;
  for (const t of turns || []) {
    if (!t || t.isCheckpoint || !t.model) continue;
    const planner = delegatorOf(t);
    if (!planner) continue;
    const p = pricingOf(t.model);
    const plannerPricing = pricingOf(planner.model);
    if (!p || !plannerPricing) continue;
    const cost = priceTurn(t, p);
    executorTurns += 1;
    executorCost += cost;
    executorAtOrch += priceTurn(t, plannerPricing);
    addSpend(executorSpend, normalizeModelKey(t.model), cost);
    lastPlannerKey = normalizeModelKey(planner.model);
    addSpend(plannerSpend, lastPlannerKey, 0);
    if (!plannerName.has(lastPlannerKey)) plannerName.set(lastPlannerKey, planner.modelName || planner.model);
  }
  let delegation = null;
  if (executorTurns > 0) {
    // The delegating models' own spend: every turn on them except the ones
    // they ran as another planner's executor, which executorCost already holds.
    let orchestratorCost = 0;
    for (const t of turns) {
      if (!t || t.isCheckpoint || !t.model || delegatorOf(t)) continue;
      const key = normalizeModelKey(t.model);
      const p = plannerSpend.has(key) && pricingOf(t.model);
      if (!p) continue;
      const cost = priceTurn(t, p);
      orchestratorCost += cost;
      addSpend(plannerSpend, key, cost);
    }
    delegation = {
      orchestrator: plannerName.get(lastPlannerKey),
      orchestrators: namesBySpend(plannerSpend, plannerName),
      executors: namesBySpend(executorSpend, executorName),
      orchestratorCost,
      executorCost,
      executorTurns,
      executorAtOrchestratorCost: executorAtOrch,
      saved: executorAtOrch - executorCost,
    };
  }

  return {
    currency: 'USD',
    total,
    saved,
    lost,
    estimated,
    models: models.map((m) => ({ ...m, pricing: { ...m.pricing } })),
    delegation,
  };
}

/** @typedef {{ path: string, sig: string, data: any, overrides: PricingOverrides, problem: string }} PricingFile */

/** @returns {PricingFile} */
const noPricingFile = () => ({ path: '', sig: '', data: null, overrides: {}, problem: '' });
let pricingFileCache = noPricingFile();

/**
 * The user's price file: `$AGY_CTX_PRICING_FILE`, else
 * `~/.gemini/context-monitor-pricing.json` (re-read only when it changes).
 * People edit it by hand, so `problem` says what in it could not be used.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [opts]
 * @returns {PricingFile}
 */
export function readPricingFile({ env = process.env, home = homedir() } = {}) {
  const path = env.AGY_CTX_PRICING_FILE || join(home, '.gemini', 'context-monitor-pricing.json');
  let sig = '';
  try {
    const st = statSync(path);
    // mtime alone can stay the same across a quick rewrite (coarse timestamps on Windows).
    sig = `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  } catch {
    return noPricingFile();
  }
  if (pricingFileCache.path === path && pricingFileCache.sig === sig) return pricingFileCache;
  let text = '';
  try {
    // Some Windows editors start the file with a byte order mark.
    text = readFileSync(path, 'utf-8').replace(/^\ufeff/, '').trim();
  } catch {
    // Not remembered: it may only be locked for a moment.
    return { ...noPricingFile(), problem: "The price file can't be read, so its prices are not used." };
  }
  let data = null;
  let problem = '';
  try {
    data = text ? JSON.parse(text) : null;
    problem = unusablePrices(data);
  } catch {
    problem = 'The price file is not valid JSON (often a comment or an extra comma), so its prices are not used.';
  }
  pricingFileCache = { path, sig, data, overrides: normalizePricingOverrides(data), problem };
  return pricingFileCache;
}

/**
 * Which prices in the file were dropped, '' if none.
 * @param {any} data
 */
function unusablePrices(data) {
  if (data == null) return '';
  if (typeof data !== 'object' || Array.isArray(data)) return 'The price file must be a JSON object, so its prices are not used.';
  // `quota` holds budgets; a value that isn't an object is a note or a version, not a price.
  const dropped = Object.keys(data).filter(
    (name) =>
      name !== 'quota' &&
      data[name] !== null &&
      typeof data[name] === 'object' &&
      !Array.isArray(data[name]) &&
      !Object.keys(normalizePricingOverrides({ [name]: data[name] })).length,
  );
  if (!dropped.length) return '';
  const more = dropped.length > 1 ? ` and ${dropped.length - 1} more` : '';
  return `The price file has no usable price for "${dropped[0].slice(0, 40)}"${more}: input and output must both be numbers.`;
}

/**
 * Pricing overrides from the user's price file.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [opts]
 */
export function loadPricingOverrides(opts) {
  return readPricingFile(opts).overrides;
}

/**
 * @param {PricingOverrides | null | undefined} pricing
 */
export function pricingSignature(pricing) {
  const keys = Object.keys(pricing || {});
  if (!keys.length) return '';
  return hashString(JSON.stringify(keys.sort().map((k) => [k, pricing[k]])));
}

onClearParserCaches(() => {
  pricingFileCache = noPricingFile();
});
