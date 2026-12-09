// @ts-check
// Per-session trackers: files read but never used (dead weight) and what compaction paid back.

import { basename } from 'node:path';
import { editPathArg, normalizeFilePath, rangeCovers, readLineRange, readPathArg, unquoteArg } from './tools.mjs';

/** @typedef {import('./types.mjs').Turn} Turn */
/** @typedef {import('./types.mjs').ToolCall} ToolCall */
/** @typedef {import('./types.mjs').LineRange} LineRange */
/** @typedef {import('./types.mjs').CompactionInfo} CompactionInfo */

/**
 * Tracks file reads since the last compaction and which of them a later edit
 * (stale) or a later covering read (duplicate) has superseded.
 */
export function createDeadWeightTracker() {
  /**
   * @type {Array<{
   *   key: string, path: string, range: LineRange, label: string, tokens: number,
   *   status: 'live' | 'stale' | 'duplicate', turn: number | null, resultStep: number | null,
   *   supersededTurn: number | null,
   * }>}
   */
  const reads = [];
  return {
    reset() {
      reads.length = 0;
    },
    /**
     * `turn`: the turn whose context first held this read's result.
     * `resultStep`: the index, in the steps analyzed, of the step holding the
     * read's result text (null when unknown).
     * @param {ToolCall} tc
     * @param {number} tokens
     * @param {number | null} [turn]
     * @param {number | null} [resultStep]
     */
    read(tc, tokens, turn = null, resultStep = null) {
      const key = normalizeFilePath(readPathArg(tc?.args));
      if (!key) return;
      const range = readLineRange(tc.args);
      for (const r of reads) {
        if (r.status === 'live' && r.key === key && rangeCovers(range, r.range)) {
          r.status = 'duplicate';
          r.supersededTurn = turn;
        }
      }
      reads.push({
        key,
        path: unquoteArg(readPathArg(tc.args)),
        range,
        label: basename(key) || key,
        tokens: Math.max(0, tokens || 0),
        status: 'live',
        turn,
        resultStep,
        supersededTurn: null,
      });
    },
    /**
     * `turn`: the turn whose context first reflected the edit (null: after the latest turn).
     * @param {ToolCall} tc
     * @param {number | null} [turn]
     */
    edit(tc, turn = null) {
      const key = normalizeFilePath(editPathArg(tc?.args));
      if (!key) return;
      for (const r of reads) {
        if (r.status === 'live' && r.key === key) {
          r.status = 'stale';
          r.supersededTurn = turn;
        }
      }
    },
    /** Reads whose result is still in context unchanged: not edited since, not re-read by a covering read. */
    live() {
      return reads
        .filter((r) => r.status === 'live')
        .map(({ key, path, range, label, tokens, turn, resultStep }) => ({ key, path, range, label, tokens, turn, resultStep }));
    },
    /** @param {number} cap The most tokens the summary may report (the context size). */
    summarize(cap) {
      let live = 0;
      let stale = 0;
      let dup = 0;
      let staleCount = 0;
      let dupCount = 0;
      for (const r of reads) {
        if (r.status === 'live') {
          live += r.tokens;
        } else if (r.status === 'stale') {
          stale += r.tokens;
          staleCount += 1;
        } else if (r.status === 'duplicate') {
          dup += r.tokens;
          dupCount += 1;
        }
      }
      const totalTracked = live + stale + dup;
      const limit = Math.max(0, cap || 0);
      const ratio = totalTracked > limit ? (totalTracked > 0 ? limit / totalTracked : 0) : 1;
      /** @type {Map<string, { label: string, detail: string, reason: string, tokens: number, count: number, turns: number[], supersededTurn: number | null }>} */
      const groups = new Map();
      for (const r of reads) {
        if (r.status === 'live') continue;
        const gk = `${r.status}\u0000${r.key}`;
        const g = groups.get(gk) || {
          label: r.label,
          detail: r.path || r.key,
          reason: r.status,
          tokens: 0,
          count: 0,
          turns: [],
          supersededTurn: null,
        };
        g.tokens += r.tokens;
        g.count += 1;
        if (r.turn != null && !g.turns.includes(r.turn)) g.turns.push(r.turn);
        // Latest superseding turn; null (after the latest turn) is the latest of all.
        if (g.count === 1 || r.supersededTurn == null || (g.supersededTurn != null && r.supersededTurn > g.supersededTurn)) {
          g.supersededTurn = r.supersededTurn;
        }
        groups.set(gk, g);
      }
      const topItems = [...groups.values()]
        .map((g) => ({ ...g, turns: g.turns.sort((a, b) => a - b), tokens: Math.round(g.tokens * ratio) }))
        .filter((g) => g.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens)
        .slice(0, 5);
      const staleTokens = Math.round(stale * ratio);
      const duplicateTokens = Math.round(dup * ratio);
      return {
        totalTokens: Math.min(limit, staleTokens + duplicateTokens),
        staleTokens,
        staleCount,
        duplicateTokens,
        duplicateCount: dupCount,
        topItems,
      };
    },
  };
}

/** Turns after a compaction in which re-reads of earlier files count as thrash. */
export const COMPACTION_ROI_WINDOW = 10;

const MAX_ROI_FILES = 8;

/**
 * Tracks which files the context held before each compaction and how many of
 * them the agent read again in the turns right after it ("re-read thrash").
 */
export function createCompactionRoiTracker() {
  // Files read (by normalized path) since the last compaction: key -> label.
  let reads = new Map();
  // Reads a CHECKPOINT dropped, waiting for the first turn after it.
  /** @type {Map<string, string> | null} */
  let checkpointReads = null;
  // The compaction whose window is still open.
  /** @type {{ info: CompactionInfo, preReads: Map<string, string>, turn: number, seen: Set<string> } | null} */
  let active = null;
  return {
    /** A CHECKPOINT dropped everything read so far (back-to-back ones keep the union). */
    checkpoint() {
      if (checkpointReads) for (const [k, v] of reads) checkpointReads.set(k, v);
      else checkpointReads = reads;
      reads = new Map();
    },
    /**
     * Turn `turn` is the first one after a compaction from `before` to `after` tokens.
     * @param {number} turn
     * @param {number} before
     * @param {number} after
     * @param {{ fromCheckpoint?: boolean, summaryTokens?: number | null }} [options]
     * @returns {CompactionInfo}
     */
    compacted(turn, before, after, { fromCheckpoint = false, summaryTokens = null } = {}) {
      let preReads;
      if (fromCheckpoint) {
        preReads = checkpointReads || new Map();
        checkpointReads = null;
      } else {
        preReads = reads;
        reads = new Map();
      }
      const info = {
        beforeTokens: Math.max(0, Math.round(before || 0)),
        afterTokens: Math.max(0, Math.round(after || 0)),
        reReadFiles: 0,
        reReadTokens: 0,
        files: /** @type {string[]} */ ([]),
        windowTurns: 0,
        windowSize: COMPACTION_ROI_WINDOW,
        summaryTokens: Number.isFinite(summaryTokens) ? summaryTokens : null,
      };
      active = { info, preReads, turn, seen: new Set() };
      return info;
    },
    /**
     * A read whose result first reached the context in `turn`.
     * @param {ToolCall} tc
     * @param {number} tokens
     * @param {number} turn
     */
    read(tc, tokens, turn) {
      const key = normalizeFilePath(readPathArg(tc?.args));
      if (!key) return;
      const label = basename(key) || key;
      if (
        active &&
        turn > active.turn &&
        turn <= active.turn + COMPACTION_ROI_WINDOW &&
        active.preReads.has(key)
      ) {
        const info = active.info;
        info.reReadTokens += Math.max(0, Math.round(tokens || 0));
        if (!active.seen.has(key)) {
          active.seen.add(key);
          info.reReadFiles += 1;
          if (info.files.length < MAX_ROI_FILES) info.files.push(label);
        }
      }
      reads.set(key, label);
    },
    /**
     * An edit after the compaction makes a later re-read of that file legitimate.
     * @param {ToolCall} tc
     * @param {number} turn
     */
    edit(tc, turn) {
      const key = normalizeFilePath(editPathArg(tc?.args));
      if (key && active && turn > active.turn) active.preReads.delete(key);
    },
    /**
     * Close out `turn` for the open window.
     * @param {number} turn
     */
    endTurn(turn) {
      if (active && turn > active.turn) {
        active.info.windowTurns = Math.min(COMPACTION_ROI_WINDOW, turn - active.turn);
      }
    },
  };
}
