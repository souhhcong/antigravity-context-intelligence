// @ts-check
// Subagent sessions a conversation started, and what they cost.

import { readFileSync } from 'node:fs';
import { PARSER_VERSION, setLruCache, subagentCache } from './state.mjs';
import { parserStats } from './transcript.mjs';
import { findAppDataDirs, findTranscriptFile } from './platform.mjs';
import { computeCostSummary } from './pricing.mjs';
import { parseTranscript } from './analyze.mjs';

/** @typedef {import('./types.mjs').PricingOverrides} PricingOverrides */

const MAX_SUBAGENTS = 24;

// A child that starts this big inherited its parent's context (fresh ones start ~30K).
export const HEAVY_SUBAGENT_START = 150_000;

// Subagent runs past the LangWatch corpus's p90 step count.
export const LONG_SUBAGENT_TURNS = 72;

/**
 * @param {{ ino: number, size: number, mtimeMs: number }} stat
 */
function childFileKey(stat) {
  return `v${PARSER_VERSION}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

/**
 * Stat signature of every linked child transcript (changes when any child grows).
 * @param {Array<{ id: string }> | null | undefined} links
 * @param {string[]} dirs
 */
export function subagentSignature(links, dirs) {
  const parts = [];
  for (const link of (links || []).slice(0, MAX_SUBAGENTS)) {
    const f = findTranscriptFile(link.id, dirs);
    parts.push(f ? `${f.stat.size}:${f.stat.mtimeMs}` : '-');
  }
  return parts.join(',');
}

/**
 * One linked subagent run (summarizeSubagents). A child whose transcript was
 * not found or could not be parsed has `found: false` and zero counts.
 * @typedef {object} SubagentItem
 * @property {string} id
 * @property {string} role
 * @property {string} type
 * @property {number | null} turn The parent turn that started it.
 * @property {boolean} found
 * @property {string} modelName
 * @property {number} turns
 * @property {number} inputTokens
 * @property {number} cachedTokens
 * @property {number} outputTokens
 * @property {number} cacheRate
 * @property {number} peakContext
 * @property {number} cost
 * @property {number} [startContext]
 * @property {boolean} [heavyStart]
 * @property {boolean} [longRun]
 * @property {number} [compactions]
 * @property {boolean} [costEstimated]
 */

/**
 * Summarize the child transcripts a session's `invoke_subagent` calls created,
 * reading each from disk only when it changed. Kept apart from the parent's
 * context numbers: a child's tokens never sit in the parent's window.
 * @param {ReturnType<typeof import('./tools.mjs').findSubagentLinks>} [links]
 * @param {{ appDataDirs?: string[], pricing?: PricingOverrides }} [options]
 */
export function summarizeSubagents(links = [], { appDataDirs, pricing = {} } = {}) {
  if (!Array.isArray(links) || links.length === 0) return null;
  const dirs = appDataDirs || findAppDataDirs();
  /** @type {SubagentItem[]} */
  const items = [];
  for (const link of links.slice(0, MAX_SUBAGENTS)) {
    const base = { id: link.id, role: link.role || '', type: link.type || '', turn: link.turn ?? null };
    const found = findTranscriptFile(link.id, dirs);
    if (!found) {
      items.push({ ...base, found: false, modelName: '', turns: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheRate: 0, peakContext: 0, cost: 0 });
      continue;
    }
    const key = childFileKey(found.stat);
    let entry = subagentCache.get(found.path);
    if (!entry || entry.key !== key) {
      let summary;
      try {
        const snap = parseTranscript(readFileSync(found.path, 'utf-8'), found.stat.size, found.stat.mtimeMs);
        parserStats.siblingParses += 1;
        const real = snap.turns.filter((t) => !t.isCheckpoint);
        summary = {
          modelName: snap.modelName || '',
          turns: real,
          turnCount: real.length,
          inputTokens: real.reduce((a, t) => a + (t.contextTokens || 0), 0),
          cachedTokens: real.reduce((a, t) => a + (t.cacheReadTokens || 0), 0),
          outputTokens: snap.cache.totalOutput || 0,
          peakContext: snap.cache.peakContext || 0,
          startContext: real[0]?.contextTokens || 0,
          compactions: snap.compactionCount || 0,
        };
      } catch {
        summary = null;
      }
      entry = { key, summary };
      setLruCache(subagentCache, found.path, entry);
    }
    const sm = entry.summary;
    if (!sm) {
      items.push({ ...base, found: false, modelName: '', turns: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheRate: 0, peakContext: 0, cost: 0 });
      continue;
    }
    const cost = computeCostSummary(sm.turns, { overrides: pricing });
    items.push({
      ...base,
      found: true,
      modelName: sm.modelName,
      turns: sm.turnCount,
      inputTokens: sm.inputTokens,
      cachedTokens: sm.cachedTokens,
      outputTokens: sm.outputTokens,
      cacheRate: sm.inputTokens > 0 ? sm.cachedTokens / sm.inputTokens : 0,
      peakContext: sm.peakContext,
      startContext: sm.startContext || 0,
      heavyStart: (sm.startContext || 0) >= HEAVY_SUBAGENT_START,
      longRun: sm.turnCount >= LONG_SUBAGENT_TURNS,
      compactions: sm.compactions,
      cost: cost.total,
      costEstimated: cost.estimated,
    });
  }
  const sum = (/** @type {'turns' | 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'cost'} */ k) =>
    items.reduce((a, it) => a + (it[k] || 0), 0);
  const inputTokens = sum('inputTokens');
  const cachedTokens = sum('cachedTokens');
  return {
    count: links.length,
    // Totals cover the first `shown` children only when `truncated`.
    shown: items.length,
    truncated: links.length > items.length,
    found: items.filter((it) => it.found).length,
    turns: sum('turns'),
    inputTokens,
    cachedTokens,
    outputTokens: sum('outputTokens'),
    totalTokens: inputTokens + sum('outputTokens'),
    cacheRate: inputTokens > 0 ? cachedTokens / inputTokens : 0,
    cost: sum('cost'),
    costEstimated: items.some((it) => it.costEstimated),
    heavy: items.filter((it) => it.heavyStart || it.longRun).length,
    items,
  };
}
