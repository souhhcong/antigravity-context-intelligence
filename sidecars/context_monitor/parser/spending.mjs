// @ts-check
// What every session together cost per day, for the History tab's All-session cost chart.

import { readFileSync } from 'node:fs';
import { onClearParserCaches } from './state.mjs';
import { findAppDataDirs } from './platform.mjs';
import { cachedConversationTitle, collectTranscriptCandidates, openingSender } from './sessions.mjs';
import { computeCostSummary, loadPricingOverrides, normalizePricingOverrides, pricingSignature } from './pricing.mjs';
import { parseTranscript } from './analyze.mjs';

/** @typedef {import('./types.mjs').Turn} Turn */
/** @typedef {import('./types.mjs').TranscriptCandidate} TranscriptCandidate */
/** @typedef {{ cost: number, estimated: boolean, models: Array<{ name: string, cost: number }> }} DayCost */

const SPENDING_DAYS = 14;
/** How many sessions are named for each day and for the whole period. */
const TOP_SESSIONS = 5;

/** The local calendar day of a time, as YYYY-MM-DD. @param {number} ms */
function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * One transcript's cost per local day. Turns without a time count on the day
 * the file was last written.
 * @param {Turn[]} turns
 * @param {number} mtimeMs
 * @param {Parameters<typeof computeCostSummary>[1]} options
 * @returns {Map<string, DayCost>}
 */
function costByDay(turns, mtimeMs, options) {
  /** @type {Map<string, Turn[]>} */
  const byDay = new Map();
  for (const t of turns) {
    const at = Date.parse(t.createdAt || '');
    const key = dayKey(Number.isFinite(at) ? at : mtimeMs);
    const list = byDay.get(key);
    if (list) list.push(t);
    else byDay.set(key, [t]);
  }
  /** @type {Map<string, DayCost>} */
  const out = new Map();
  for (const [key, list] of byDay) {
    const { total, estimated, models } = computeCostSummary(list, options);
    if (total > 0) out.set(key, { cost: total, estimated, models: models.map((m) => ({ name: m.modelName, cost: m.cost })) });
  }
  return out;
}

/** Cost per day by transcript path, while the file and the prices are unchanged. `parent` is the session that started a subagent. @type {Map<string, { key: string, parent: string, days: Map<string, DayCost> }>} */
const spendingCache = new Map();
onClearParserCaches(() => spendingCache.clear());

/**
 * Cost of all sessions in `appDataDirs` for each of the last SPENDING_DAYS local days, oldest
 * first, and the sessions that cost the most. Subagents have transcripts of
 * their own, so they are included once, under the session that started them.
 * Reads transcripts for up to `budgetMs` (at least one per call) and remembers
 * them, so a caller repeats the call until `pending` is 0.
 * @param {{ appDataDirs?: string[], budgetMs?: number, nowMs?: number, pricing?: any }} [options]
 */
export function readDailySpending({ appDataDirs = findAppDataDirs(), budgetMs = Infinity, nowMs = Date.now(), pricing } = {}) {
  const deadline = performance.now() + budgetMs;
  const overrides = pricing === undefined ? loadPricingOverrides() : normalizePricingOverrides(pricing);
  const priceSig = pricingSignature(overrides);
  // Calendar days, not multiples of 24 hours: some days have 23 or 25.
  const today = new Date(nowMs);
  const dayStart = (/** @type {number} */ back) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - back).getTime();
  /** @type {Map<string, { cost: number, models: Map<string, number>, sessions: Map<string, number> }>} */
  const days = new Map();
  for (let back = SPENDING_DAYS - 1; back >= 0; back -= 1) days.set(dayKey(dayStart(back)), { cost: 0, models: new Map(), sessions: new Map() });
  const all = collectTranscriptCandidates(appDataDirs).candidates;
  const files = all.filter((c) => c.mtimeMs >= dayStart(SPENDING_DAYS - 1));
  // Not an LRU cap: with more files than the cap, batches would evict each other's work and never finish.
  const listed = new Set(files.map((c) => c.path));
  for (const path of spendingCache.keys()) if (!listed.has(path)) spendingCache.delete(path);
  /** Who started each session read, '' for no one. @type {Map<string, string>} */
  const parents = new Map();
  /** @type {Array<{ d: { sessions: Map<string, number> }, id: string, cost: number }>} */
  const spends = [];
  let estimated = false;
  let pending = 0;
  let read = 0;
  for (const c of files) {
    const key = `${c.ino}:${c.size}:${c.mtimeMs}:${priceSig}`;
    let entry = spendingCache.get(c.path);
    if (entry?.key !== key) {
      if (read > 0 && performance.now() >= deadline) {
        pending += 1;
        continue;
      }
      let text = '';
      try {
        text = readFileSync(c.path, 'utf-8');
      } catch {
        // Deleted, or locked for a moment: not remembered, so the next call tries again.
        continue;
      }
      read += 1;
      entry = { key, parent: openingSender(c), days: costByDay(parseTranscript(text, c.size, c.mtimeMs).turns || [], c.mtimeMs, { overrides }) };
      spendingCache.set(c.path, entry);
    }
    parents.set(c.id, entry.parent);
    for (const [day, spent] of entry.days) {
      const d = days.get(day);
      if (!d) continue;
      d.cost += spent.cost;
      spends.push({ d, id: c.id, cost: spent.cost });
      estimated ||= spent.estimated;
      for (const m of spent.models) d.models.set(m.name, (d.models.get(m.name) || 0) + m.cost);
    }
  }
  /** @type {Map<string, TranscriptCandidate>} */
  const byId = new Map(all.map((c) => [c.id, c]));
  /** @type {Map<string, string>} */
  const roots = new Map();
  // The session a subagent's cost counts under: the topmost one still on disk,
  // even if it was last active before these days.
  const rootOf = (/** @type {string} */ id) => {
    let root = roots.get(id);
    if (root !== undefined) return root;
    root = id;
    const seen = new Set();
    for (let c = byId.get(id); c && !seen.has(c.id); c = byId.get(parents.get(c.id) ?? openingSender(c))) {
      seen.add(c.id);
      root = c.id;
    }
    roots.set(id, root);
    return root;
  };
  /** @type {Map<string, number>} */
  const sessions = new Map();
  for (const { d, id, cost } of spends) {
    for (const costs of [d.sessions, sessions]) costs.set(rootOf(id), (costs.get(rootOf(id)) || 0) + cost);
  }
  const titleOf = (/** @type {string} */ id) => {
    const c = byId.get(id);
    return c ? cachedConversationTitle(c) : '';
  };
  // Named once everything is read: until then the caller shows no numbers.
  const top = (/** @type {Map<string, number>} */ costs) =>
    pending > 0
      ? []
      : [...costs].sort((a, b) => b[1] - a[1]).slice(0, TOP_SESSIONS).map(([id, cost]) => ({ id, title: titleOf(id), cost }));
  return {
    pending,
    estimated,
    total: [...days.values()].reduce((sum, d) => sum + d.cost, 0),
    sessions: top(sessions),
    days: [...days].map(([date, d]) => ({
      date,
      cost: d.cost,
      models: [...d.models].sort((a, b) => b[1] - a[1]).map(([name, cost]) => ({ name, cost })),
      sessions: top(d.sessions),
    })),
  };
}
