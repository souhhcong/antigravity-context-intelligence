// @ts-check
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// Types are checked with `npm run typecheck` (tsc on JSDoc; nothing is
// compiled). Other modules can import them with
// `/** @typedef {import('./parser.mjs').Turn} Turn */`.

/**
 * A tool call as Antigravity records it. `args` holds whatever the agent sent,
 * unvalidated, so read it through the helpers (readPathArg, unquoteArg, ...).
 * @typedef {object} ToolCall
 * @property {string} [name]
 * @property {{ [key: string]: any }} [args]
 */

/**
 * One line of an Antigravity transcript (JSONL). The format is undocumented
 * and changes between releases: every field may be missing, and a field's
 * presence says nothing about the others. Token counts go through
 * tokenCount(), and `content` is checked with typeof before use.
 * @typedef {object} TranscriptStep
 * @property {string} [type] PLANNER_RESPONSE, USER_INPUT, SYSTEM_MESSAGE, CHECKPOINT, ...
 * @property {number} [step_index]
 * @property {string} [created_at] ISO timestamp.
 * @property {string} [model]
 * @property {string} [status] DONE once a model request completed.
 * @property {string} [source] USER_EXPLICIT for input the user typed.
 * @property {number} [input_tokens]
 * @property {number} [cache_read_tokens]
 * @property {number} [output_tokens]
 * @property {unknown} [content]
 * @property {unknown} [thinking] The model's reasoning text, when recorded.
 * @property {unknown} [media] Attached images and files (an array when well-formed; not validated).
 * @property {ToolCall[]} [tool_calls]
 */

/**
 * Why a turn's prompt cache was (or was not) reused. Set while parsing to
 * one of the first five; classifyCacheMisses() later replaces `cache_miss`
 * with a TTL-based cause (see UNATTRIBUTED_MISS_EVENTS). Null: a normal turn.
 * @typedef {'compacted' | 'model_switch' | 'effort_switch' | 'prefix_mutated' | 'cache_miss'
 *   | 'ttl_expired' | 'likely_ttl_expired' | 'cache_evicted'} CacheEvent
 */

/**
 * A turn's compaction: what it dropped and what was read again after it.
 * `pending` marks a checkpoint written after the last model turn.
 * @typedef {CompactionInfo & { pending?: boolean }} Compaction
 */

/**
 * @typedef {object} Contributor
 * @property {string} label
 * @property {string} category
 * @property {number} tokens
 */

/**
 * One measured model turn (or a trailing compaction checkpoint) in a snapshot.
 * @typedef {object} Turn
 * @property {number} turn 1-based.
 * @property {number} stepIndex
 * @property {string | null} createdAt
 * @property {string} model Raw model id, '' for a checkpoint.
 * @property {string} modelName
 * @property {number} contextTokens newInputTokens + cacheReadTokens.
 * @property {number} cacheReadTokens
 * @property {number} newInputTokens
 * @property {number} outputTokens
 * @property {number} deltaTokens
 * @property {number} cacheRate 0..1
 * @property {boolean} compacted
 * @property {CacheEvent | null} cacheEvent
 * @property {boolean} [missUnattributed]
 * @property {number} [missTtlMs] The TTL an unattributed miss was classified against.
 * @property {'manual' | 'learned' | 'prior'} [missTtlSource] Where that TTL came from.
 * @property {number | null} gapMs Null when either turn has no timestamp.
 * @property {number} missedCacheTokens
 * @property {number} [delegatedBy] Planner turn that delegated this executor turn.
 * @property {Contributor[]} [topContributors]
 * @property {Compaction} [compaction]
 * @property {ReturnType<typeof attributeCacheBreak> & { missedTokens: number }} [cacheBreak]
 * @property {boolean} [isCheckpoint]
 */

/** @typedef {ReturnType<typeof analyzeTranscriptSteps>} ContextSnapshot */

/**
 * A full snapshot as readContextSnapshot serves it to the pane and the CLI:
 * the analysis with cross-session learning applied, cost, quota and subagents
 * (not the `unchanged` or no-data replies).
 * @typedef {Extract<ReturnType<typeof readContextSnapshot>, { subagents: unknown }>} ServedSnapshot
 */

/**
 * A transcript file found under an app data dir (collectTranscriptCandidates).
 * @typedef {object} TranscriptCandidate
 * @property {string} id
 * @property {string} path
 * @property {string} appName
 * @property {number} ino
 * @property {number} mtimeMs
 * @property {number} ctimeMs
 * @property {number} size
 * @property {boolean} [isSubagent]
 */

/** @typedef {'files' | 'skills' | 'terminal' | 'web' | 'mcpTools' | 'thinking' | 'assistant' | 'userMessages'} DynamicKey */

/**
 * Sibling transcripts listed for cross-session learning (getCrossSessionScan).
 * @typedef {{ scannedAtMs: number, brainSig: string, files: TranscriptCandidate[], filesSig: string[] }} CrossSessionScan
 */

/**
 * How cross-session learning may scan: `nowMs` also ages TTL observations,
 * `force` rescans, `parseMissing: false` skips siblings not parsed yet.
 * @typedef {{ nowMs?: number, force?: boolean, parseMissing?: boolean }} ScanOptions
 */

/**
 * The prompt cache of one model in a session, as of its latest turn.
 * @typedef {object} ModelCacheEntry
 * @property {string} model
 * @property {string} modelKey
 * @property {string} modelName
 * @property {number} cachedPrefix
 * @property {number} newInput
 * @property {number} contextTokens
 * @property {number} cacheRate
 * @property {number} lastOutput
 * @property {number} totalOutput
 * @property {number} turnCount
 * @property {number | null} lastTurnMs
 * @property {boolean} compacted
 */

/** @typedef {ReturnType<typeof estimateTtlProfile>} TtlProfile */
/** @typedef {ReturnType<typeof buildSurvivalSummary>} SurvivalSummary */

/** A session as the picker lists it. @typedef {{ id: string, mtimeMs: number, isSubagent?: boolean, title?: string, path?: string }} SessionLike */

/**
 * One gap between two turns of a model, and whether its cache survived it.
 * @typedef {object} SurvivalEvent
 * @property {string} modelKey
 * @property {boolean} effortSwitch
 * @property {string} [fromEffort]
 * @property {string} [toEffort]
 * @property {number} gapMs
 * @property {number | null} idleMs
 * @property {number} prevRunMs
 * @property {boolean} warm
 * @property {number} retention Share of the earlier context read back from cache.
 * @property {number} missedTokens
 * @property {boolean} [selfEviction]
 * @property {number} observedAtMs
 */

/**
 * A gap of at least 15s and whether the cache was still warm after it.
 * @typedef {object} TtlObservation
 * @property {string} modelKey
 * @property {string} modelName
 * @property {number} gapMs
 * @property {boolean} warm
 * @property {number} observedAtMs
 */

/** Lines a read covered: null for the whole file; `end` null reads to the end. @typedef {{ start: number, end: number | null } | null} LineRange */

/**
 * A model's prices in $ per million tokens (resolveModelPricing).
 * @typedef {object} ModelPricing
 * @property {number} input
 * @property {number} cachedInput
 * @property {number} output
 * @property {boolean} [estimated] A guess from a similar model, not a published price.
 * @property {string} [source]
 */

/**
 * One model turn's token use and time, kept for quota windows (learningEntry).
 * @typedef {{ ms: number, model: string, newIn: number, cacheRead: number, out: number }} TurnUsage
 */

/** User price overrides by normalized model key (normalizePricingOverrides). @typedef {Record<string, { input: number, cachedInput: number, output: number }>} PricingOverrides */

/** Manual quota budgets in $ per group key ('*' for all). @typedef {Record<string, { fiveHour?: number, weekly?: number }>} QuotaOverrides */

/**
 * One quota window from `agy usage`.
 * @typedef {object} QuotaWindowUsage
 * @property {number | null} remainingFraction Null once the window has reset since the reading.
 * @property {number | null} usedFraction
 * @property {number | null} resetTimeMs
 * @property {number | null} windowStartMs
 * @property {string} description
 * @property {boolean} [expired]
 */

/** @typedef {{ name: string, fiveHour?: QuotaWindowUsage, weekly?: QuotaWindowUsage }} QuotaGroupUsage */

/**
 * An `agy usage` reading (parseAgyUsageOutput), per quota group.
 * @typedef {{ fetchedAtMs: number, sampledAtMs?: number, groups: Record<string, QuotaGroupUsage> }} AccountUsage
 */

/**
 * Cycle-cost model parameters (see planCompaction): post-compaction base S,
 * growth per turn D, summary size SUMM, recovery turns P, output per turn O,
 * and, once priced, per-turn cost g and per-compaction overhead K.
 * @typedef {object} CycleParams
 * @property {number} S
 * @property {number} D
 * @property {number} SUMM
 * @property {number} P
 * @property {number} [O]
 * @property {CostWeights | null} [weights]
 * @property {number} [g]
 * @property {number} [K]
 */

/**
 * What a compaction dropped and how much of it the next turns read again.
 * @typedef {object} CompactionInfo
 * @property {number} beforeTokens
 * @property {number} afterTokens
 * @property {number} reReadFiles
 * @property {number} reReadTokens
 * @property {string[]} files
 * @property {number} windowTurns
 * @property {number} windowSize
 * @property {number | null} [summaryTokens] Null when the summary's size is unknown.
 * @property {number} [recoveryTurns] Turns spent re-reading after it (buildCompactionLearning).
 * @property {number} [recoveryWindow] Turns that recovery was measured over.
 */

/**
 * A session transcript found on disk (listRecentConversations), newest first.
 * @typedef {object} ConversationEntry
 * @property {string} id The conversation id (not `conversationId`).
 * @property {string} path
 * @property {string} appName
 * @property {number} mtimeMs
 * @property {number} size
 * @property {string} title
 * @property {boolean} isSubagent
 */

export const ID_RE = /^[0-9a-f-]{8,}$/i;

const PARSER_VERSION = 23;
const DEFAULT_TTL_MS = 300_000;
const TTL_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const CANDIDATE_TTLS_SEC = Array.from({ length: 41 }, (_, i) => Math.round(60 * Math.pow(60, i / 40)));
const CANDIDATE_SHARPNESS = [2, 4, 8, 16];
const CROSS_SESSION_LIMIT = 40;
// Transcripts at least this large are also learned from beyond the most recent
// CROSS_SESSION_LIMIT, up to that many of them. Compactions only happen in
// long sessions (well over this size), and without it a burst of short
// one-shot runs (`agy -p`) pushes every compaction out of the window.
const CROSS_SESSION_LARGE_BYTES = 256 * 1024;
const CROSS_SESSION_SCAN_TTL_MS = 60_000;
// Learning entries kept, one per transcript: every one selectLearningCandidates
// can pick (CROSS_SESSION_LIMIT recent plus as many older large ones) and the
// active session. A smaller cache evicts entries a pass over the selection is
// about to read, so every unchanged sibling is re-parsed on every new turn.
const MAX_LEARNING_ENTRIES = 2 * CROSS_SESSION_LIMIT + 1;

const snapshotCache = new Map();
const ttlObsCache = new Map();
/** @type {Map<string, CrossSessionScan>} */
const crossSessionScanCache = new Map();
const subagentCache = new Map();
const childIdCache = new Map();
const MAX_CACHE_ENTRIES = 64;

const FILE_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
]);

const SHELL_TOOLS = new Set([
  'run_command',
  'command_status',
  'send_command_input',
  'read_terminal',
  'manage_task',
]);

const WEB_TOOLS = new Set([
  'search_web',
  'read_url_content',
  'browser',
]);

const EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

/** @type {DynamicKey[]} */
const DYNAMIC_KEYS = [
  'files',
  'skills',
  'terminal',
  'web',
  'mcpTools',
  'thinking',
  'assistant',
  'userMessages',
];

/** @type {Array<DynamicKey | 'summary'>} */
const SCALABLE_KEYS = [...DYNAMIC_KEYS, 'summary'];

// Whole-file / line-range reads whose result text sits in context verbatim.
const CONTENT_READ_TOOLS = new Set(['read_file', 'view_file']);

/**
 * A comparable key for a file path: forward slashes, no file:// prefix, no
 * trailing slash. A POSIX path (rooted at / with no drive letter) keeps its
 * backslashes and surrounding whitespace, which are filename characters there,
 * so `/r/d\a.js` and `/r/d/a.js`, or `/r/a.js ` and `/r/a.js`, stay apart. A
 * Windows path folds backslashes to slashes and its drive letter to lower case.
 * The shape decides, not the platform parsing it, so a sidecar under WSL keys a
 * Windows-side session the way Windows would.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeFilePath(raw) {
  const given = unquoteArg(raw);
  const trimmed = given.trim().replace(/^file:\/\//i, '');
  if (!trimmed) return '';
  const posix = trimmed.startsWith('/') && !/^\/[a-z]:[\\/]/i.test(trimmed);
  let p = posix ? given.replace(/^file:\/\//i, '') : trimmed.replace(/\\/g, '/');
  if (/^\/[a-z]:\//i.test(p)) p = p.slice(1);
  p = p.replace(/\/{2,}/g, '/').replace(/\/\.(?=\/|$)/g, '');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  // Windows drive paths are case-insensitive.
  if (/^[a-z]:\//i.test(p)) p = p.toLowerCase();
  return p;
}

/**
 * @param {unknown} v
 * @returns {number | null}
 */
function lineArg(v) {
  const n = Number.parseInt(unquoteArg(v), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Line range a read covers: null for the whole file, else { start, end } (end null = to EOF).
 * @param {ToolCall['args']} [args]
 * @returns {LineRange}
 */
export function readLineRange(args = {}) {
  const start = lineArg(args?.StartLine ?? args?.startLine ?? args?.start_line);
  const end = lineArg(args?.EndLine ?? args?.endLine ?? args?.end_line);
  if (start == null && end == null) return null;
  if ((start == null || start <= 1) && end == null) return null;
  return { start: start ?? 1, end: end != null && end >= (start ?? 1) ? end : null };
}

/**
 * True when a later read of `outer` contains everything an earlier read of `inner` returned.
 * @param {LineRange} outer
 * @param {LineRange} inner
 */
export function rangeCovers(outer, inner) {
  if (outer == null) return true;
  if (inner == null) return false;
  if (outer.start > inner.start) return false;
  if (outer.end == null) return true;
  return inner.end != null && inner.end <= outer.end;
}

/**
 * @param {ToolCall['args']} args
 * @returns {unknown}
 */
function readPathArg(args) {
  return args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile;
}

/**
 * @param {ToolCall['args']} args
 * @returns {unknown}
 */
function editPathArg(args) {
  return args?.TargetFile || args?.Path || args?.AbsolutePath || args?.File;
}

/**
 * Tracks file reads since the last compaction and which of them a later edit
 * (stale) or a later covering read (duplicate) has superseded.
 */
function createDeadWeightTracker() {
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
function createCompactionRoiTracker() {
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
export const RECOVERY_WINDOW = 25;
/** Measured re-ingestion understates P: the paper's 28 measured turns behaved like 55. */
export const BEHAVIORAL_MULTIPLIER = 1.95;
const PRIOR_PARAMS = { S: 30_000, D: 1_500, SUMM: 3_000, P: 55, O: 800 };
// Pseudo-compactions of prior weight when shrinking a measured P toward the prior.
const P_PRIOR_WEIGHT = 3;
const STEADY_WARMUP_TURNS = 10;
const MAX_REPEAT_DISTANCES = 500;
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

function emptyTaskMix() {
  return { edit: 0, read: 0, shell: 0, git: 0, web: 0, total: 0 };
}

const GIT_CMD_RE = /(?:^|[\s;&|(])(?:git|gh)\s+(?:push|pull|commit|rebase|merge|checkout|switch|pr|diff|log|status|fetch|cherry-pick)\b/;

/**
 * @param {TaskMix} mix
 * @param {ToolCall} tc
 */
function countTaskTool(mix, tc) {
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
export function compactionCostWeights(pricing) {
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
 * 10% of it. Mirrored in app.js and extension.cjs (keep in sync).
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

const SUBAGENT_ID_RE =/"conversationId"\s*:\s*"([0-9a-f][0-9a-f-]{7,})"/i;

/**
 * `invoke_subagent` calls in a transcript and the child conversation each one
 * created (read from the tool result), in order, one entry per child.
 * @param {TranscriptStep[]} [steps]
 */
export function findSubagentLinks(steps = []) {
  const links = [];
  const seen = new Set();
  /** @type {ToolCall[]} */
  let calls = [];
  let resultIdx = 0;
  let turns = 0;
  for (const s of steps) {
    if (!s || typeof s !== 'object') continue;
    if (s.type === 'PLANNER_RESPONSE') {
      if (isMeasuredTurn(s)) turns += 1;
      calls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      resultIdx = 0;
      continue;
    }
    if (
      s.type === 'USER_INPUT' ||
      s.source === 'USER_EXPLICIT' ||
      s.type === 'SYSTEM_MESSAGE' ||
      s.type === 'ERROR_MESSAGE' ||
      s.type === 'CHECKPOINT'
    ) {
      continue;
    }
    const tc = calls[resultIdx];
    resultIdx += 1;
    if (tc?.name !== 'invoke_subagent' || typeof s.content !== 'string') continue;
    const m = s.content.match(SUBAGENT_ID_RE);
    if (!m || !ID_RE.test(m[1]) || seen.has(m[1])) continue;
    seen.add(m[1]);
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    links.push({
      id: m[1],
      role: truncateText(unquoteArg(args.Role), 48),
      type: unquoteArg(args.TypeName),
      model: unquoteArg(args.Model),
      // The turn that called invoke_subagent (turns are numbered from 1).
      turn: Math.max(1, turns),
      createdAt: s.created_at || null,
    });
  }
  return links;
}

// The harness notice that makes the executor hand back to the planner: on a
// review cadence, or when the user writes while it is working.
const PLAN_REVIEW_DUE_RE = /\[plan review due\]/i;

/**
 * @param {unknown} content
 */
function systemMessageInner(content) {
  const s = String(content || '');
  const i = s.lastIndexOf('<SYSTEM_MESSAGE>');
  const inner = i >= 0 ? s.slice(i + '<SYSTEM_MESSAGE>'.length) : s;
  return inner.replace(/<\/SYSTEM_MESSAGE>[\s\S]*$/, '').trim();
}

/**
 * A short name for what a harness SYSTEM_MESSAGE injected.
 * @param {unknown} content
 */
export function describeSystemMessage(content) {
  const inner = systemMessageInner(content);
  if (/^\[Context Intelligence\]/.test(inner)) return 'Context Intelligence nudge';
  if (/^Reminder: work efficiently/i.test(inner)) return 'efficiency reminder';
  if (/plan mode is (on|off)|\[plan review/i.test(inner)) return 'plan-mode notice';
  if (/BROWSER_HOST_FACTS/.test(inner)) return 'browser host facts';
  if (/All your (subagents|background tasks)/i.test(inner)) return 'background-task notice';
  if (/latest_browser_step_result/i.test(inner)) return 'browser step result';
  const sender = inner.match(/^\[Message\][^\n]*?\bsender=(\S+)/i)?.[1] || '';
  if (sender && sender !== 'system') return /\/task-\d+/.test(sender) ? 'background task result' : 'subagent message';
  return 'harness message';
}

// Tools whose effect is to change the tool set or system prompt the next request carries.
const TOOLSET_TOOL_RE = /plugin|marketplace|install|enable|disable|connect|mcp_server|load_tool|skill/i;
const NON_TOOLSET_TOOLS = new Set(['call_mcp_tool', 'read_resource', 'list_resources']);
const HARNESS_REPROMPT_RE = /you did not call any tools|continue calling tools/i;

/**
 * Best guess at what changed the prompt prefix between two turns of one model,
 * from the steps in between and the previous turn's own tool calls.
 * Returns `{ kind, label, detail, others }`.
 * @param {{ between?: TranscriptStep[], prevToolCalls?: ToolCall[], prevStepIndex?: number | null }} [options]
 */
export function attributeCacheBreak({ between = [], prevToolCalls = [], prevStepIndex = null } = {}) {
  /** @type {Array<{ kind: string, label: string, detail: string }>} */
  const causes = [];
  /** @param {string} kind @param {string} label @param {string} detail */
  const add = (kind, label, detail) => {
    if (!causes.some((c) => c.kind === kind)) causes.push({ kind, label, detail });
  };

  // Steps are often logged a few indices out of order, so only a user message
  // numbered before the previous turn marks a rewind (the history was cut back
  // to it and renumbered).
  if (
    Number.isFinite(prevStepIndex) &&
    between.some((s) => (s?.type === 'USER_INPUT' || s?.source === 'USER_EXPLICIT') && Number.isFinite(s.step_index) && s.step_index < prevStepIndex)
  ) {
    add('rewind', 'Rewind / edit', 'The conversation was rewound to an earlier message and continued from there');
  }

  for (const tc of prevToolCalls) {
    if (FILE_READ_TOOLS.has(tc?.name) && classifyTool(tc.name, tc.args) === 'skills') {
      const desc = describeToolCall(tc);
      add('skill', `Skill loaded: ${desc.label}`, desc.detail);
    }
  }
  const toolset = prevToolCalls
    .map((tc) => tc?.name)
    .filter((n) => typeof n === 'string' && !NON_TOOLSET_TOOLS.has(n) && !FILE_READ_TOOLS.has(n) && TOOLSET_TOOL_RE.test(n));
  if (toolset.length) {
    add('tools', 'Tool set changed', `Plugin/MCP tool calls before this turn: ${[...new Set(toolset)].join(', ')}`);
  }

  for (const s of between) {
    if (s?.type === 'SYSTEM_MESSAGE') {
      const what = describeSystemMessage(s.content);
      add('system_message', `Harness injection: ${what}`, truncateText(systemMessageInner(s.content), 160));
    }
  }
  for (const s of between) {
    if (s?.type === 'USER_INPUT' || s?.source === 'USER_EXPLICIT') {
      const text = String(s.content || '');
      if (HARNESS_REPROMPT_RE.test(text)) {
        add('reprompt', 'Harness re-prompt', truncateText(cleanUserPromptTitle(text) || text, 160));
      } else {
        add('user', 'New user message', truncateText(cleanUserPromptTitle(text), 160));
      }
    }
  }
  if (prevToolCalls.some((tc) => tc?.name === 'enter_plan_mode' || tc?.name === 'exit_plan_mode')) {
    add('plan_mode', 'Plan mode toggled', 'The system prompt changes with plan mode');
  }
  if (between.some((s) => s?.type === 'ERROR_MESSAGE')) {
    add('error', 'API error / retry', 'A failed request was retried in between');
  }

  if (!causes.length) {
    return {
      kind: 'unknown',
      label: 'No visible cause',
      detail: 'Nothing in the transcript changed the prefix: likely a provider-side eviction or routing change',
      others: [],
    };
  }
  const [first, ...rest] = causes;
  return { ...first, others: rest.map((c) => c.label) };
}

// attributeCacheBreak kinds that really rewrite the prompt prefix. A new user
// message only appends, and "unknown" means nothing visible changed.
const PREFIX_BREAK_KINDS = new Set(['rewind', 'skill', 'tools', 'plan_mode', 'system_message', 'reprompt', 'error']);
// A miss this close below the effective TTL is still most likely an expiry.
const LIKELY_TTL_FRACTION = 0.8;

/** Cache-miss events with no visible prefix change, classified against a TTL. */
export const UNATTRIBUTED_MISS_EVENTS = new Set(['ttl_expired', 'likely_ttl_expired', 'cache_evicted', 'cache_miss']);
/** Every per-turn cacheEvent that re-billed a cached prefix (a "cache drop"). */
export const CACHE_DROP_EVENTS = new Set([...UNATTRIBUTED_MISS_EVENTS, 'prefix_mutated']);

/**
 * Classify a cache miss that has no visible prefix mutation by its gap against
 * the model's effective TTL (learned profile or manual override):
 * `ttl_expired` (at or past it), `likely_ttl_expired` (just below it),
 * `cache_evicted` (well below it: provider eviction or routing, not expiry), or
 * `cache_miss` when the gap is unknown (no usable timestamps).
 * @param {number | null | undefined} gapMs
 * @param {number | null | undefined} ttlMs
 * @returns {'ttl_expired' | 'likely_ttl_expired' | 'cache_evicted' | 'cache_miss'}
 */
export function classifyUnattributedMiss(gapMs, ttlMs) {
  if (gapMs == null || !Number.isFinite(gapMs)) return 'cache_miss';
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
  if (gapMs >= ttl) return 'ttl_expired';
  if (gapMs >= ttl * LIKELY_TTL_FRACTION) return 'likely_ttl_expired';
  return 'cache_evicted';
}

/**
 * Re-classify turns' unattributed cache misses (`missUnattributed: true`)
 * against `ttlForKey(modelKey)` (a TTL profile or a number of ms) and recount
 * the drop totals. Returns `{ turns, busts }`; inputs are not mutated.
 * @template {object} B
 * @param {Turn[]} [turns]
 * @param {B} [busts] The snapshot's bust counts; other fields pass through.
 * @param {(modelKey: string) => number | { ttlMs?: number, source?: string } | null} [ttlForKey]
 */
export function classifyCacheMisses(turns = [], busts = /** @type {B} */ ({}), ttlForKey = () => null) {
  const counts = { ttlExpired: 0, likelyTtlExpired: 0, evicted: 0, unknown: 0 };
  /** @type {Record<string, keyof typeof counts>} */
  const field = { ttl_expired: 'ttlExpired', likely_ttl_expired: 'likelyTtlExpired', cache_evicted: 'evicted', cache_miss: 'unknown' };
  const memo = new Map();
  const ttlFor = (/** @type {string} */ model) => {
    const k = normalizeModelKey(model);
    if (!memo.has(k)) {
      const v = ttlForKey(k);
      // Where the TTL came from: 'manual' (a number), 'learned', or 'prior' (nothing learned yet).
      if (typeof v === 'number') memo.set(k, { ms: v, source: 'manual' });
      else if (Number(v?.ttlMs) > 0) memo.set(k, { ms: Number(v.ttlMs), source: v.source === 'prior' ? 'prior' : 'learned' });
      else memo.set(k, { ms: DEFAULT_TTL_MS, source: 'prior' });
    }
    return memo.get(k);
  };
  const out = turns.map((t) => {
    if (!t?.missUnattributed) return t;
    const { ms: missTtlMs, source: missTtlSource } = ttlFor(t.model);
    const cacheEvent = classifyUnattributedMiss(t.gapMs, missTtlMs);
    counts[field[cacheEvent]] += 1;
    return cacheEvent === t.cacheEvent && missTtlMs === t.missTtlMs && missTtlSource === t.missTtlSource
      ? t
      : { ...t, cacheEvent, missTtlMs, missTtlSource };
  });
  return { turns: out, busts: /** @type {B & typeof counts} */ ({ ...busts, ...counts }) };
}

/**
 * Re-classify unattributed cache misses against a manual TTL override (ms or 'auto').
 * Any snapshot shape (or an `unchanged` reply, returned as is) is accepted.
 * @template {{ [key: string]: any } | null | undefined} T
 * @param {T} snap
 * @param {string | number} [ttlSetting]
 * @returns {T}
 */
export function applyManualTtl(snap, ttlSetting = 'auto') {
  const manualMs = ttlSetting && ttlSetting !== 'auto' ? Number(ttlSetting) : 0;
  if (!(manualMs > 0) || !Array.isArray(snap?.turns)) return snap;
  const { turns, busts } = classifyCacheMisses(snap.turns, snap.cache?.busts || {}, () => manualMs);
  return { ...snap, turns, cache: { ...(snap.cache || {}), manualTtlMs: manualMs, busts } };
}

/**
 * Infer `<appDataDir>` from `<appDataDir>/brain/<id>/.system_generated/logs/<file>`.
 * @param {string | null | undefined} transcriptPath
 * @param {{ requireLogs?: boolean }} [options]
 * @returns {string}
 */
export function appDataDirFromTranscriptPath(transcriptPath, { requireLogs = false } = {}) {
  if (!transcriptPath) return '';
  const logsDir = dirname(transcriptPath);
  const convDir = dirname(dirname(logsDir));
  const brainDir = dirname(convDir);
  if (basename(brainDir) !== 'brain') return '';
  if (requireLogs && basename(logsDir) !== 'logs') return '';
  return dirname(brainDir);
}

/**
 * True when running inside Windows Subsystem for Linux.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, procVersion?: string }} [options]
 *   procVersion stands in for /proc/version in tests.
 */
export function isWsl({ env = process.env, platform = process.platform, procVersion } = {}) {
  if (platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  let version = procVersion;
  if (version === undefined) {
    try {
      version = readFileSync('/proc/version', 'utf-8');
    } catch {
      version = '';
    }
  }
  return /microsoft|wsl/i.test(version);
}

const WINDOWS_SYSTEM_PROFILES = new Set(['all users', 'default', 'default user', 'public', 'desktop.ini']);

/**
 * Windows `%USERPROFILE%\.gemini` folders as seen from WSL (`/mnt/<drive>/Users/<name>/.gemini`).
 * Antigravity runs on Windows, so from inside WSL its transcripts live on the Windows side.
 */
export function wslWindowsGeminiRoots({ mountRoot = '/mnt' } = {}) {
  /** @type {string[]} */
  const roots = [];
  let drives = [];
  try {
    drives = readdirSync(mountRoot).filter((d) => /^[a-z]$/i.test(d)).sort();
  } catch {
    return roots;
  }
  for (const drive of drives) {
    const usersDir = join(mountRoot, drive, 'Users');
    let users = [];
    try {
      users = readdirSync(usersDir).sort();
    } catch {
      continue;
    }
    for (const user of users) {
      if (WINDOWS_SYSTEM_PROFILES.has(user.toLowerCase())) continue;
      const root = join(usersDir, user, '.gemini');
      if (existsSync(root)) roots.push(root);
    }
  }
  return roots;
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function appDataDirsUnder(root) {
  try {
    return readdirSync(root)
      .sort()
      .map((name) => join(root, name))
      .filter((dir) => existsSync(join(dir, 'brain')));
  } catch {
    return [];
  }
}

/**
 * Locate Antigravity app data directories containing a `brain/` folder.
 *
 * Looks in `~/.gemini/*` on every OS (macOS, Linux, Windows `%USERPROFILE%`).
 * Inside WSL it also looks in the Windows profiles under `/mnt/<drive>/Users`,
 * since Antigravity itself runs on the Windows side.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, platform?: NodeJS.Platform, procVersion?: string, wslMountRoot?: string }} [options]
 * @returns {string[]}
 */
export function findAppDataDirs({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  procVersion,
  wslMountRoot = '/mnt',
} = {}) {
  const dataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const dirs = appDataDirsUnder(join(home, '.gemini'));
  if (isWsl({ env, platform, procVersion })) {
    for (const root of wslWindowsGeminiRoots({ mountRoot: wslMountRoot })) {
      for (const dir of appDataDirsUnder(root)) {
        if (!dirs.includes(dir)) dirs.push(dir);
      }
    }
  }
  return dirs;
}

/**
 * Locate the newest readable transcript file (`transcript_full.jsonl` preferred over
 * `transcript.jsonl`) for a conversation ID.
 * @param {string} conversationId
 * @param {string[]} [appDataDirs]
 */
export function findTranscriptFile(conversationId, appDataDirs = findAppDataDirs()) {
  if (!conversationId || !ID_RE.test(conversationId)) return null;
  for (const appData of appDataDirs) {
    const logsDir = join(appData, 'brain', conversationId, '.system_generated', 'logs');
    for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = join(logsDir, fileName);
      try {
        const stat = statSync(candidate);
        if (stat.isFile()) return { path: candidate, stat };
      } catch {
        // File absent or unreadable; check next candidate.
      }
    }
  }
  return null;
}

// Antigravity wraps what the user typed in <USER_REQUEST> and appends blocks of
// its own after it (<ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>, ...). Title
// from the request alone when it is there, so a block Antigravity adds later
// can't leak into titles.
/**
 * @param {unknown} raw
 * @returns {string}
 */
function cleanUserPromptTitle(raw) {
  const source = String(raw || '');
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(source);
  let text = (request ? request[1] : source)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/<\/?CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length > 56) text = `${text.slice(0, 55)}…`;
  return text;
}

/**
 * Extract a concise title from the first user prompt in a transcript file (reads at most 32KB).
 * @param {string} filePath
 * @returns {string}
 */
export function extractConversationTitle(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(32768);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return '';
    const chunk = buf.subarray(0, bytesRead).toString('utf-8');
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
      try {
        const obj = JSON.parse(trimmed);
        if ((obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') && typeof obj.content === 'string') {
          const title = cleanUserPromptTitle(obj.content);
          if (title) return title;
        }
      } catch {
        // Ignore truncated trailing line or malformed JSON.
      }
    }
  } catch {
    // Ignore unreadable file.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  return '';
}

/**
 * @param {string[]} appDataDirs
 */
function collectTranscriptCandidates(appDataDirs) {
  /** @type {TranscriptCandidate[]} */
  const candidates = [];
  const brainMtimes = [];
  for (const appData of appDataDirs) {
    const brainDir = join(appData, 'brain');
    let entries = [];
    try {
      const brainStat = statSync(brainDir);
      brainMtimes.push(`${brainDir}:${brainStat.mtimeMs}`);
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const appName = basename(appData);
    for (const ent of entries) {
      if (!ent.isDirectory() || !ID_RE.test(ent.name)) continue;
      const logsDir = join(brainDir, ent.name, '.system_generated', 'logs');
      for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const candidate = join(logsDir, fileName);
        try {
          const stat = statSync(candidate);
          if (stat.isFile()) {
            candidates.push({
              id: ent.name,
              path: candidate,
              appName,
              ino: stat.ino,
              mtimeMs: stat.mtimeMs,
              ctimeMs: stat.ctimeMs,
              size: stat.size,
            });
            break;
          }
        } catch {
          // Check next transcript file candidate.
        }
      }
    }
  }
  // Ties go by id, so the order is the same on every call (the session
  // picker pages through it with a cursor).
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { candidates, brainSig: brainMtimes.join('|') };
}

/**
 * Child conversation ids a transcript spawned with `invoke_subagent`, cached per
 * file stat. Reuses a fresh snapshot or learning entry when one exists, the
 * incremental line cache for transcripts already being followed, and skips
 * parsing files that never mention `invoke_subagent`.
 */
/**
 * Child ids known for a transcript without reading it (child-id, snapshot or learning caches), else null.
 * @param {TranscriptCandidate} c
 * @returns {string[] | null}
 */
function cachedChildIds(c) {
  const key = `v${PARSER_VERSION}:${c.ino}:${c.size}:${c.mtimeMs}`;
  const cached = childIdCache.get(c.path);
  if (cached && cached.key === key) return cached.ids;
  let ids = null;
  const snap = snapshotCache.get(c.path);
  if (snap && snap.key === key) ids = (snap.snapshot?.subagentLinks || []).map((/** @type {{ id: string }} */ l) => l.id);
  const learned = ids ? null : ttlObsCache.get(c.path);
  if (learned && learned.key === key) ids = learned.childIds || [];
  if (ids) setLruCache(childIdCache, c.path, { key, ids });
  return ids;
}

/**
 * @param {TranscriptCandidate} c
 * @returns {string[]}
 */
function transcriptChildIds(c) {
  const key = `v${PARSER_VERSION}:${c.ino}:${c.size}:${c.mtimeMs}`;
  let ids = cachedChildIds(c);
  if (ids) return ids;
  try {
    if (lineCache.has(c.path)) {
      // The candidate's own stat, so the ids are cached under the key they were read at.
      ids = findSubagentLinks(readTranscriptSteps(c.path, c)).map((l) => l.id);
    } else {
      const text = readFileSync(c.path, 'utf-8');
      ids = text.includes('invoke_subagent') ? findSubagentLinks(parseJsonLines(text)).map((l) => l.id) : [];
    }
  } catch {
    ids = [];
  }
  setLruCache(childIdCache, c.path, { key, ids });
  return ids;
}

// Child ids seen in any transcript read so far (insertion-ordered, bounded).
// A child stays a child after its parent drops out of the recent window, e.g.
// behind 40+ newer children of its own.
const knownChildIds = new Set();
const MAX_KNOWN_CHILD_IDS = 4096;

/**
 * Ids of conversations that a transcript spawned as a subagent. Transcripts
 * with cached child ids cost nothing; unseen ones are read newest first (a
 * child that just wrote usually has a recently active parent) until
 * `deadline`, at least one per call, and the rest are left for a later call.
 * @param {TranscriptCandidate[]} candidates
 * @param {{ deadline?: number }} [options]
 */
function knownSubagentIds(candidates, { deadline = Infinity } = {}) {
  let read = 0;
  for (const c of candidates.slice(0, CROSS_SESSION_LIMIT)) {
    let childIds = cachedChildIds(c);
    if (!childIds) {
      if (read > 0 && performance.now() >= deadline) continue;
      childIds = transcriptChildIds(c);
      read += 1;
    }
    for (const id of childIds) {
      knownChildIds.delete(id);
      knownChildIds.add(id);
      if (knownChildIds.size > MAX_KNOWN_CHILD_IDS) knownChildIds.delete(knownChildIds.values().next().value);
    }
  }
  return knownChildIds;
}

// A subagent's transcript opens with the message its parent sent it
// (`[Message] ... sender=<parent id>`); a top-level session opens with the
// user's prompt. Step 0 never changes, so the answer is cached per file.
const OPENER_CHUNK_BYTES = 64 * 1024;
const OPENER_MAX_BYTES = 1024 * 1024;
const openerCache = new Map();

/**
 * The conversation that sent a transcript its first step, or '' for a
 * top-level session (or one whose first step is unreadable or not written yet).
 * Needs no other transcript, so it holds however far the parent has fallen
 * behind newer sessions.
 * @param {TranscriptCandidate} c
 * @returns {string}
 */
function openingSender(c) {
  const cached = openerCache.get(c.path);
  if (cached && cached.ino === c.ino) return cached.sender;
  let line = '';
  // Reached the end of the first line (or the read cap), so it cannot change.
  let settled = false;
  let fd;
  try {
    fd = openSync(c.path, 'r');
    const parts = [];
    for (let pos = 0; ; ) {
      const buf = readBytes(fd, pos, OPENER_CHUNK_BYTES);
      const nl = buf.indexOf(NEWLINE);
      parts.push(nl >= 0 ? buf.subarray(0, nl) : buf);
      pos += buf.length;
      settled = nl >= 0 || pos >= OPENER_MAX_BYTES;
      if (settled || buf.length < OPENER_CHUNK_BYTES) break;
    }
    line = Buffer.concat(parts).toString('utf-8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  let step;
  try {
    step = JSON.parse(line);
  } catch {
    // Still being written (no newline yet); ask again on a later call.
    if (!settled) return '';
    step = null;
  }
  let sender = '';
  if (step?.type === 'SYSTEM_MESSAGE') {
    const from = systemMessageInner(step.content).match(/^\[Message\][^\n]*?\bsender=(\S+)/i)?.[1] || '';
    if (ID_RE.test(from) && from !== c.id) sender = from;
  }
  setLruCache(openerCache, c.path, { ino: c.ino, sender });
  return sender;
}

/**
 * Recent Antigravity conversations across app data directories, newest first,
 * yielded one at a time so a caller can stop at the first that suits it. Takes
 * the same options as `listRecentConversations` except `limit`, and yields the
 * same entries without `title`, plus the transcript's inode and change time
 * (`ino`, `ctimeMs`) so callers can tell when the file was replaced or
 * rewritten.
 */
export function* iterateRecentConversations({ appDataDirs = findAppDataDirs(), excludeSubagents = true, budgetMs = Infinity } = {}) {
  const deadline = performance.now() + Math.max(0, budgetMs);
  const { candidates } = collectTranscriptCandidates(appDataDirs);
  const childIds = knownSubagentIds(candidates, { deadline });
  for (const c of candidates) {
    const isSubagent = childIds.has(c.id) || Boolean(openingSender(c));
    if (isSubagent && excludeSubagents) continue;
    yield { id: c.id, path: c.path, appName: c.appName, mtimeMs: c.mtimeMs, size: c.size, ino: c.ino, ctimeMs: c.ctimeMs, isSubagent };
  }
}

/**
 * List recent Antigravity conversations across app data directories, newest first.
 *
 * Subagent transcripts are left out by default: a child writes last while its
 * parent waits, so "latest" would otherwise jump to the child. A child is
 * known by its parent's `invoke_subagent` result (when the parent is among the
 * recent transcripts) or by its own first step, the message its parent sent
 * it. Pass `excludeSubagents: false` to list them too, flagged
 * `isSubagent: true`.
 *
 * `budgetMs` caps how long one call may spend reading transcripts it has not
 * seen yet to find those children (at least one is read per call); the rest
 * are read on later calls, so on a cold start a child that does not open with
 * its parent's message can briefly count as a top-level session. By default
 * every recent transcript is read.
 */
export function listRecentConversations({ appDataDirs = findAppDataDirs(), limit = 20, excludeSubagents = true, budgetMs = Infinity } = {}) {
  /** @type {ConversationEntry[]} */
  const out = [];
  if (!(limit > 0)) return out;
  for (const c of iterateRecentConversations({ appDataDirs, excludeSubagents, budgetMs })) {
    const { isSubagent, ino: _ino, ctimeMs: _ctimeMs, ...rest } = c;
    out.push({ ...rest, title: extractConversationTitle(c.path), isSubagent });
    if (out.length >= limit) break;
  }
  return out;
}

// Picker titles by transcript path, so searching past the first page does
// not re-read every transcript's opening on each keystroke. An entry holds
// only while the file is untouched: same inode, size, modification and change
// time. Any write, in place or by replacing the file, moves the change time,
// which nothing can set back. File times can be coarse (a clock tick of a few
// ms), so a write landing in the same tick as the one before could leave them
// all as they were; an entry is therefore trusted only when the file had been
// left alone for a while before it was read. Sessions in use are read again
// each time, the hundreds left alone are not. An empty title is not kept (the
// prompt may still be on its way).
const titleCache = new Map();
const TITLE_SETTLED_MS = 1000;

/**
 * @param {TranscriptCandidate} c
 * @returns {string}
 */
function cachedConversationTitle(c) {
  const key = `${c.ino}:${c.size}:${c.mtimeMs}:${c.ctimeMs}`;
  const hit = titleCache.get(c.path);
  if (hit && c.ino !== undefined && hit.key === key && hit.settled) return hit.title;
  const readAt = Date.now();
  const title = extractConversationTitle(c.path);
  const settled = Number.isFinite(c.ctimeMs) && c.ctimeMs < readAt - TITLE_SETTLED_MS;
  if (title) setLruCache(titleCache, c.path, { key, title, settled }, SESSION_TITLE_CACHE_MAX);
  else titleCache.delete(c.path);
  return title;
}

export const SESSION_PAGE_SIZE = 20;
const SESSION_LIMIT_MAX = 200;
const SESSION_TITLE_CACHE_MAX = 2000;
// `asOf` is set this far before the listing starts: a transcript written
// while it runs may carry an mtime a little older than the clock read just
// before, and must still count as changed since `asOf`.
const SESSION_CLOCK_SLACK_MS = 2000;

/**
 * A cursor `"<mtimeMs>:<id>"` (the last session a walk reached), or null.
 * @param {unknown} raw
 * @returns {{ mtimeMs: number, id: string } | null}
 */
function parseSessionCursor(raw) {
  if (typeof raw !== 'string') return null;
  const at = raw.lastIndexOf(':');
  const mtimeMs = Number(raw.slice(0, at));
  const id = raw.slice(at + 1);
  return at > 0 && Number.isFinite(mtimeMs) && ID_RE.test(id) ? { mtimeMs, id } : null;
}

/**
 * Whether `c` comes after the cursor in the listing order (newest first, ties by id).
 * @param {{ mtimeMs: number, id: string }} c
 * @param {{ mtimeMs: number, id: string }} cur
 */
const afterCursor = (c, cur) => c.mtimeMs < cur.mtimeMs || (c.mtimeMs === cur.mtimeMs && c.id > cur.id);

/**
 * Oldest first, ties by id: the order `moved` is walked in.
 * @param {{ mtimeMs: number, id: string }} a
 * @param {{ mtimeMs: number, id: string }} b
 */
const movedOrder = (a, b) => a.mtimeMs - b.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * One page of the session picker's list, from `entries` (newest first, ties
 * by id, each with `id`, `mtimeMs` and `isSubagent`; `titleOf` gives its
 * title). A `query` keeps only entries whose title contains it or whose id
 * starts with it (both ignoring case).
 *
 * The first page is the newest `limit` (up to 200) matches, with `hasMore`
 * when there are others. It comes with an `asOf` time (see
 * listSessionChoices), and the picker then walks two lists, each with a
 * cursor that later writes cannot pass, so it reaches every session once
 * however busy the transcripts are:
 *
 * - Sessions untouched since `asOf` (sent back as `since`): their order
 *   cannot change. `cursor` is the last one reached (`"<mtimeMs>:<id>"`); the
 *   page holds the next `limit` after it (0 for none: just the moved ones),
 *   and `hasMore` says more remain.
 * - Sessions written since: `moved`, oldest write first, up to 200 after
 *   `movedAfter` (the last one received, same form), with `movedMore` when
 *   others remain. One written again comes back later with its new time; one
 *   not yet received can only move further along, never behind the cursor.
 *
 * Those pages also carry `reached`: the id of every session that still
 * matches and that the walks have passed (all those written since, and the
 * untouched ones up to `cursor`). Any listed row not among them was deleted
 * or no longer matches the search, and the picker drops it.
 * Options arrive straight from CLI flags and query strings, so numbers may be strings.
 * @param {Iterable<SessionLike>} entries
 * @param {{
 *   limit?: number | string | null, query?: string, cursor?: string | null,
 *   since?: number | string | null, movedAfter?: string | null, titleOf?: (entry: SessionLike) => string,
 * }} [options]
 */
export function pageSessionChoices(
  entries,
  { limit = SESSION_PAGE_SIZE, query = '', cursor = null, since = null, movedAfter = null, titleOf = (c) => c.title || '' } = {},
) {
  const n = limit === null || limit === undefined || limit === '' ? NaN : Math.floor(Number(limit));
  const max = Number.isFinite(n) && n >= 0 ? Math.min(SESSION_LIMIT_MAX, n) : SESSION_PAGE_SIZE;
  const cur = parseSessionCursor(cursor);
  const movedCur = parseSessionCursor(movedAfter);
  const sinceMs = since === null || since === undefined || since === '' ? NaN : Number(since);
  const tracking = Number.isFinite(sinceMs);
  const needle = String(query || '').trim().toLowerCase();
  const entry = (/** @type {SessionLike} */ c) => ({ id: c.id, title: titleOf(c), mtimeMs: c.mtimeMs, isSubagent: Boolean(c.isSubagent) });
  const sessions = [];
  const written = [];
  const reached = [];
  let hasMore = false;
  for (const c of entries) {
    if (needle && !titleOf(c).toLowerCase().includes(needle) && !c.id.toLowerCase().startsWith(needle)) continue;
    // Written since the browse began: newest first, so these all come
    // before the untouched ones.
    if (tracking && c.mtimeMs > sinceMs) {
      reached.push(c.id);
      if (!movedCur || movedOrder(c, movedCur) > 0) written.push(c);
      continue;
    }
    if (cur && !afterCursor(c, cur)) {
      reached.push(c.id);
      continue;
    }
    if (sessions.length >= max) {
      hasMore = true;
      break;
    }
    sessions.push(entry(c));
  }
  if (!tracking) return { sessions, hasMore };
  written.sort(movedOrder);
  return {
    sessions,
    hasMore,
    moved: written.slice(0, SESSION_LIMIT_MAX).map(entry),
    movedMore: written.length > SESSION_LIMIT_MAX,
    reached,
  };
}

/**
 * Sessions for the pane's session picker: one page (see pageSessionChoices)
 * of the recent conversations, newest first, subagents included but flagged,
 * with only what the picker shows (no file paths), searching every transcript
 * rather than just the first page. `asOf` is the time to send back as
 * `since` for the pages after this one. `budgetMs` caps subagent detection as
 * in `listRecentConversations`.
 * @param {{
 *   appDataDirs?: string[], limit?: number | string | null, query?: string,
 *   cursor?: string | null, since?: number | string | null, movedAfter?: string | null, budgetMs?: number,
 * }} [options]
 */
export function listSessionChoices({
  appDataDirs = findAppDataDirs(),
  limit = SESSION_PAGE_SIZE,
  query = '',
  cursor = null,
  since = null,
  movedAfter = null,
  budgetMs = 250,
} = {}) {
  const asOf = Date.now() - SESSION_CLOCK_SLACK_MS;
  const entries = iterateRecentConversations({ appDataDirs, excludeSubagents: false, budgetMs });
  return { ...pageSessionChoices(entries, { limit, query, cursor, since, movedAfter, titleOf: cachedConversationTitle }), asOf };
}

const UPPER_TOKENS = new Set(['gpt', 'o1', 'o3', 'o4', 'ai']);

/**
 * Normalize a raw model identifier by lowercasing and stripping effort-level suffixes.
 * @param {unknown} rawModel
 */
export function normalizeModelKey(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  return rawModel.trim().toLowerCase().replace(/-(xhigh|high|medium|low|xlow|minimal|max)$/i, '');
}

/**
 * Extract trailing effort suffix (xhigh, high, medium, low, xlow, minimal, max) from a raw model identifier.
 * @param {unknown} rawModel
 */
export function extractModelEffort(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const m = rawModel.trim().toLowerCase().match(/-(xhigh|high|medium|low|xlow|minimal|max)$/i);
  return m ? m[1] : '';
}

const SURVIVAL_BINS = [
  { id: '0-1m', label: '0–1m', minMs: 0, maxMs: 60_000 },
  { id: '1-2m', label: '1–2m', minMs: 60_000, maxMs: 120_000 },
  { id: '2-3m', label: '2–3m', minMs: 120_000, maxMs: 180_000 },
  { id: '3-4m', label: '3–4m', minMs: 180_000, maxMs: 240_000 },
  { id: '4-5m', label: '4–5m', minMs: 240_000, maxMs: 300_000 },
  { id: '5-10m', label: '5–10m', minMs: 300_000, maxMs: 600_000 },
  { id: '10-15m', label: '10–15m', minMs: 600_000, maxMs: 900_000 },
  { id: '>15m', label: '>15m', minMs: 900_000, maxMs: Infinity },
];

/**
 * Aggregate empirical cache survival events into piecewise bins, self-evictions, effort switches, and capped plot dots.
 * @param {SurvivalEvent[]} [events]
 * @param {{ excludedCompactions?: number }} [options]
 */
export function buildSurvivalSummary(events = [], { excludedCompactions = 0 } = {}) {
  const bins = SURVIVAL_BINS.map((b) => ({
    ...b,
    hits: 0,
    misses: 0,
    total: 0,
    rate: /** @type {number | null} */ (null),
  }));

  const sameEffort = [];
  const effortSamples = [];
  let effortCount = 0;
  let effortMissedCount = 0;

  for (const e of events || []) {
    if (!e) continue;
    if (e.effortSwitch) {
      effortCount += 1;
      const missed = !e.warm;
      if (missed) effortMissedCount += 1;
      effortSamples.push({
        gapMs: Math.round(e.gapMs || 0),
        idleMs: e.idleMs != null ? Math.round(e.idleMs) : null,
        fromEffort: e.fromEffort || '',
        toEffort: e.toEffort || '',
        missed,
        missedTokens: Math.round(e.missedTokens || 0),
        observedAtMs: e.observedAtMs || 0,
      });
      continue;
    }
    if (!Number.isFinite(e.gapMs) || e.gapMs < 0 || typeof e.warm !== 'boolean') continue;
    sameEffort.push(e);
  }

  let totalCalls = 0;
  let hits = 0;
  let misses = 0;
  let longestHitEvent = null;
  let selfCount = 0;
  let selfMinRunMs = Infinity;
  let selfMaxRunMs = 0;
  let selfWasted = 0;
  const selfGapsMs = [];

  for (const e of sameEffort) {
    const binIdx = bins.findIndex((b) => e.gapMs >= b.minMs && e.gapMs < b.maxMs);
    if (binIdx < 0) continue;
    const bin = bins[binIdx];
    totalCalls += 1;
    bin.total += 1;
    if (e.warm) {
      hits += 1;
      bin.hits += 1;
      if (!longestHitEvent || e.gapMs > longestHitEvent.gapMs) {
        longestHitEvent = e;
      }
    } else {
      misses += 1;
      bin.misses += 1;
      if (e.selfEviction) {
        selfCount += 1;
        const runMs = Math.max(0, Math.round(e.prevRunMs || 0));
        if (runMs < selfMinRunMs) selfMinRunMs = runMs;
        if (runMs > selfMaxRunMs) selfMaxRunMs = runMs;
        selfWasted += Math.max(0, Math.round(e.missedTokens || 0));
        if (selfGapsMs.length < 12) selfGapsMs.push(Math.round(e.gapMs));
      }
    }
  }

  for (const bin of bins) {
    bin.rate = bin.total > 0 ? bin.hits / bin.total : null;
  }

  const ordered = [...sameEffort].sort((a, b) => (b.observedAtMs || 0) - (a.observedAtMs || 0));
  const hitCounts = new Map();
  const missCounts = new Map();
  const dots = [];

  for (const e of ordered) {
    const bin = bins.find((b) => e.gapMs >= b.minMs && e.gapMs < b.maxMs);
    if (!bin) continue;
    const maxPerOutcome = bin.id === '0-1m' ? 18 : bin.id === '>15m' ? 24 : 28;
    const counts = e.warm ? hitCounts : missCounts;
    const cur = counts.get(bin.id) || 0;
    const mustKeep = e === longestHitEvent || (!e.warm && e.selfEviction);
    if (!mustKeep && cur >= maxPerOutcome) continue;
    counts.set(bin.id, cur + 1);
    const dotRetention = Math.min(1, Math.max(0, e.retention || 0));
    dots.push({
      gapMs: Math.round(e.gapMs),
      warm: e.warm,
      retention: Number(dotRetention.toFixed(3)),
      selfEviction: Boolean(e.selfEviction),
      runMs: Math.round(e.prevRunMs || 0),
      idleMs: e.idleMs != null ? Math.round(e.idleMs) : null,
      binId: bin.id,
    });
  }
  dots.reverse();

  const sortedEffort = [...effortSamples]
    .sort((a, b) => (b.observedAtMs || 0) - (a.observedAtMs || 0))
    .slice(0, 10)
    .map(({ observedAtMs: _ts, ...rest }) => rest);

  return {
    totalCalls,
    hits,
    misses,
    bins,
    longestHit: longestHitEvent
      ? {
          gapMs: Math.round(longestHitEvent.gapMs),
          retention: Number(Math.min(1, Math.max(0, longestHitEvent.retention || 0)).toFixed(3)),
        }
      : null,
    selfEvictions: {
      count: selfCount,
      minRunMs: selfCount > 0 && Number.isFinite(selfMinRunMs) ? selfMinRunMs : 0,
      maxRunMs: selfCount > 0 ? selfMaxRunMs : 0,
      wastedTokens: selfWasted,
      gapsMs: selfGapsMs,
    },
    effortSwitches: {
      count: effortCount,
      missedCount: effortMissedCount,
      samples: sortedEffort,
    },
    excludedCompactions,
    dots,
  };
}

/**
 * Predict cache survival probability P(warm | elapsedMs) from a TTL profile.
 * @param {number} elapsedMs
 * @param {{ ttlMs?: number, sharpness?: number } | null | undefined} ttlProfile
 */
export function predictCacheWarmProbability(elapsedMs, ttlProfile) {
  const ttlMs = Math.max(1, Number(ttlProfile?.ttlMs) || DEFAULT_TTL_MS);
  const sharpness = Math.max(0.5, Number(ttlProfile?.sharpness) || 8);
  const t = Math.max(0, Number(elapsedMs) || 0);
  return 1 / (1 + Math.pow(t / ttlMs, sharpness));
}

/**
 * Estimate an adaptive per-model cache TTL profile from censored warm/cold gap observations.
 * @param {TtlObservation[]} [observations]
 * @param {{ nowMs?: number, priorMs?: number }} [options]
 */
export function estimateTtlProfile(observations = [], { nowMs = Date.now(), priorMs = DEFAULT_TTL_MS } = {}) {
  const valid = [];
  for (const obs of observations || []) {
    if (!obs || !Number.isFinite(obs.gapMs) || obs.gapMs < 15_000 || typeof obs.warm !== 'boolean') continue;
    const obsAt = Number.isFinite(obs.observedAtMs) ? obs.observedAtMs : nowMs;
    const ageMs = Math.max(0, nowMs - obsAt);
    const weight = Math.max(0.05, Math.pow(0.5, ageMs / TTL_HALF_LIFE_MS));
    valid.push({
      gapMs: obs.gapMs,
      gapSec: obs.gapMs / 1000,
      warm: obs.warm,
      ageMs,
      weight,
    });
  }

  const points = [...valid]
    .sort((a, b) => a.ageMs - b.ageMs)
    .slice(0, 60)
    .map((item) => ({
      gapMs: Math.round(item.gapMs),
      warm: item.warm,
      ageDays: Number((item.ageMs / 86_400_000).toFixed(1)),
      weight: Number(item.weight.toFixed(2)),
    }));

  let warmCount = 0;
  let coldCount = 0;
  let allWarmMax = 0;
  let recentWarmMax = 0;
  let allColdMin = Infinity;
  let recentColdMin = Infinity;

  for (const item of valid) {
    if (item.warm) {
      warmCount += 1;
      if (item.gapMs > allWarmMax) allWarmMax = item.gapMs;
      if (item.weight >= 0.25 && item.gapMs > recentWarmMax) recentWarmMax = item.gapMs;
    } else {
      coldCount += 1;
      if (item.gapMs < allColdMin) allColdMin = item.gapMs;
      if (item.weight >= 0.25 && item.gapMs < recentColdMin) recentColdMin = item.gapMs;
    }
  }

  const sampleCount = valid.length;
  const longestWarmMs = recentWarmMax > 0 ? recentWarmMax : allWarmMax;
  const shortestColdMs = Number.isFinite(recentColdMin)
    ? recentColdMin
    : Number.isFinite(allColdMin)
      ? allColdMin
      : 0;

  if (sampleCount < 2) {
    return {
      ttlMs: priorMs,
      source: 'prior',
      regime: 'fixed',
      sharpness: 8,
      sampleCount,
      warmCount,
      coldCount,
      longestWarmMs,
      shortestColdMs,
      points,
    };
  }

  if (coldCount === 0) {
    if (longestWarmMs > priorMs * 0.85) {
      return {
        ttlMs: Math.min(3_600_000, Math.round(Math.max(priorMs, longestWarmMs * 1.15))),
        source: 'lower-bound',
        regime: 'fixed',
        sharpness: 8,
        sampleCount,
        warmCount,
        coldCount,
        longestWarmMs,
        shortestColdMs,
        points,
      };
    }
    return {
      ttlMs: priorMs,
      source: 'prior',
      regime: 'fixed',
      sharpness: 8,
      sampleCount,
      warmCount,
      coldCount,
      longestWarmMs,
      shortestColdMs,
      points,
    };
  }

  const recent = valid.filter((item) => item.weight >= 0.25);
  const fitPool =
    recent.some((item) => item.warm) && recent.some((item) => !item.warm) ? recent : valid;

  const priorSec = Math.max(1, priorMs / 1000);
  let bestScore = -Infinity;
  let bestT = Math.round(priorSec);
  let bestK = 8;

  for (const T of CANDIDATE_TTLS_SEC) {
    const tPriorPenalty = 0.6 * Math.pow(Math.log(T / priorSec), 2);
    for (const k of CANDIDATE_SHARPNESS) {
      let ll = 0;
      for (const item of fitPool) {
        const pRaw = 1 / (1 + Math.pow(item.gapSec / T, k));
        const p = Math.min(1 - 1e-6, Math.max(1e-6, pRaw));
        ll += item.weight * (item.warm ? Math.log(p) : Math.log(1 - p));
      }
      const score = ll - tPriorPenalty - 0.35 * Math.pow(Math.log(k / 8), 2);
      if (score > bestScore) {
        bestScore = score;
        bestT = T;
        bestK = k;
      }
    }
  }

  const regime =
    warmCount > 0 && coldCount > 0 && (longestWarmMs > shortestColdMs * 1.25 || bestK <= 3)
      ? 'variable'
      : 'fixed';

  return {
    ttlMs: bestT * 1000,
    source: 'learned',
    regime,
    sharpness: bestK,
    sampleCount,
    warmCount,
    coldCount,
    longestWarmMs,
    shortestColdMs,
    points,
  };
}

/**
 * Clear in-memory parser caches (primarily for isolated test runs).
 */
export function clearParserCaches() {
  snapshotCache.clear();
  ttlObsCache.clear();
  crossSessionScanCache.clear();
  subagentCache.clear();
  childIdCache.clear();
  openerCache.clear();
  knownChildIds.clear();
  pricingFileCache = { path: '', sig: '', overrides: {} };
  quotaFileCache = { path: '', sig: '', overrides: {} };
  quotaCalibrationCache.clear();
  accountUsageState = { data: null, fetchedAtMs: 0, sampledAtMs: 0, lastAttemptMs: 0, lastErrorMs: 0, inFlight: null };
  lineCache.clear();
  parserStats.fullReads = 0;
  parserStats.incrementalReads = 0;
  parserStats.siblingParses = 0;
  droppedStepFields = {};
}

/**
 * Convert a raw model identifier into a clean human-readable display string.
 * @param {unknown} rawModel
 */
export function formatModelName(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const stripped = rawModel.trim().replace(/-(xhigh|high|medium|low|xlow|minimal|max)$/i, '');
  if (!stripped) return '';
  const rawParts = stripped.split(/[-_]+/).filter(Boolean);
  /** @type {string[]} */
  const merged = [];
  for (const part of rawParts) {
    if (/^\d+$/.test(part) && merged.length > 0 && /^\d+$/.test(merged[merged.length - 1])) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}.${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged
    .map((part) => {
      const lower = part.toLowerCase();
      if (UPPER_TOKENS.has(lower)) return lower.toUpperCase();
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/**
 * Format a compact header model string for single-model or plan-execute orchestrator sessions.
 * @param {string} plannerModel
 * @param {string} executorModel
 * @param {string} [fallbackModel]
 */
export function formatHeaderModelName(plannerModel, executorModel, fallbackModel = '') {
  const pName = formatModelName(plannerModel);
  const eName = formatModelName(executorModel);
  if (pName && eName && pName !== eName) {
    return `Orchestrator (${pName}) · ${eName}`;
  }
  return formatModelName(fallbackModel || plannerModel || executorModel);
}

/**
 * Infer a model's maximum context window size (in tokens) from its identifier.
 * @param {unknown} rawModel
 */
export function inferModelContextLimit(rawModel) {
  const m = String(rawModel || '').toLowerCase().trim();
  if (!m) return 200_000;
  if (/gemini-1\.5-pro/.test(m)) return 2_000_000;
  if (/gemini-(?:1\.5|2|2\.5|3|4)/.test(m)) return 1_000_000;
  if (/claude/.test(m)) return /-1m\b/.test(m) ? 1_000_000 : 200_000;
  if (/gpt-4\.1/.test(m)) return 1_000_000;
  if (/gpt-5/.test(m)) return 400_000;
  if (/\bo[134](?:-|$)/.test(m)) return 200_000;
  if (/gpt-4o/.test(m)) return 128_000;
  return 200_000;
}

/**
 * Antigravity compacts a conversation on its own once context passes a
 * per-model threshold, well before some models' full window: Gemini 4 models
 * have a 1M window but compact at 512K. First match wins; models not listed
 * compact only near their window.
 */
/** @type {Array<[RegExp, number]>} */
export const AUTO_COMPACT_DEFAULTS = [[/gemini-4/, 512_000]];

/**
 * `AGY_CLI_AUTO_COMPACT_OVERRIDE` as Antigravity reads it: a token count
 * (`700000`), `K`/`M` shorthand (`800K`, `0.5M`) or a percentage of the
 * model's window (`80%`), capped at the window. Null when unset or invalid.
 * @param {unknown} raw
 * @param {number} [windowTokens]
 * @returns {number | null}
 */
export function parseAutoCompactOverride(raw, windowTokens = 0) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM%]?)$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  let tokens;
  if (unit === '%') tokens = windowTokens > 0 ? (windowTokens * n) / 100 : 0;
  else tokens = n * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1);
  tokens = Math.round(tokens);
  if (!(tokens > 0)) return null;
  return windowTokens > 0 ? Math.min(tokens, windowTokens) : tokens;
}

/**
 * The context size at which Antigravity compacts `rawModel` on its own:
 * `{ tokens, source }` with source `override` or `default`, or null when it
 * only compacts near the full window.
 * @param {unknown} rawModel
 * @param {{ env?: { [key: string]: string | undefined } }} [options]
 */
export function inferAutoCompactLimit(rawModel, { env = typeof process !== 'undefined' ? process.env : {} } = {}) {
  const windowTokens = inferModelContextLimit(rawModel);
  const override = parseAutoCompactOverride(env?.AGY_CLI_AUTO_COMPACT_OVERRIDE, windowTokens);
  if (override) return { tokens: override, source: 'override' };
  const m = String(rawModel || '').toLowerCase();
  const hit = m ? AUTO_COMPACT_DEFAULTS.find(([re]) => re.test(m)) : null;
  return hit && hit[1] < windowTokens ? { tokens: hit[1], source: 'default' } : null;
}

/**
 * How far past the auto-compact point context may run before that point is
 * taken not to apply to the session (an override set elsewhere, an older
 * transcript). Observed compactions land within ~2% of it.
 */
export const AUTO_COMPACT_SLACK = 1.1;
const AUTO_LIMIT_TIERS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];

/**
 * The window context is measured against (the panel's and status bar's
 * `Auto`): the auto-compact point while context stays near it, else the
 * model's window, rounded up to a standard tier if context ran past even that.
 * app.js and extension.cjs carry copies of this rule; a test keeps them equal.
 * @param {{ autoCompactLimit?: number, currentContext?: number, modelContextLimit?: number, cache?: { peakContext?: number } } | null | undefined} snapshot
 * @returns {number}
 */
export function effectiveContextLimit(snapshot) {
  const autoCompact = Number(snapshot?.autoCompactLimit) || 0;
  const peak = Number(snapshot?.cache?.peakContext) || Number(snapshot?.currentContext) || 0;
  if (autoCompact > 0 && peak <= autoCompact * AUTO_COMPACT_SLACK) return autoCompact;
  const base = Number(snapshot?.modelContextLimit) || 200_000;
  if (peak <= base) return base;
  return AUTO_LIMIT_TIERS.find((tier) => peak <= tier) || AUTO_LIMIT_TIERS[AUTO_LIMIT_TIERS.length - 1];
}

/**
 * Built-in USD prices per million tokens, first match wins (tested against the
 * model id without its effort suffix). Claude rates are Anthropic's list
 * prices; `estimated` rows are placeholders for models without a published
 * rate (Antigravity's internal Gemini models) and should be overridden.
 */
export const DEFAULT_MODEL_PRICING = [
  { match: 'claude-(?:fable|mythos)-5-2', input: 8, cachedInput: 0.2, output: 40 },
  { match: 'claude-(?:fable|mythos)-5(?:-1)?$', input: 10, cachedInput: 1, output: 50 },
  { match: 'claude-opus-5-5', input: 4, cachedInput: 0.2, output: 20 },
  { match: 'claude-opus-(?:5|4-8|4-7|4-6)$', input: 5, cachedInput: 0.5, output: 25 },
  { match: 'claude-sonnet-5-5', input: 2, cachedInput: 0.1, output: 10 },
  { match: 'claude-sonnet-5$', input: 2, cachedInput: 0.2, output: 10 },
  { match: 'claude-sonnet-4', input: 3, cachedInput: 0.3, output: 15 },
  { match: 'claude-haiku-5-5', input: 0.1, cachedInput: 0.01, output: 0.5 },
  { match: 'claude-haiku-4', input: 1, cachedInput: 0.1, output: 5 },
  { match: 'claude-opus', input: 5, cachedInput: 0.5, output: 25, estimated: true },
  { match: 'claude', input: 3, cachedInput: 0.3, output: 15, estimated: true },
  { match: '(?:^|-)neon(?:-|$)', input: 4, cachedInput: 0.4, output: 20, estimated: true },
  { match: '(?:^|-)hydrogen(?:-|$)', input: 1.25, cachedInput: 0.125, output: 10, estimated: true },
  { match: '(?:^|-)argon(?:-|$)', input: 2, cachedInput: 0.2, output: 12, estimated: true },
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
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Clean a user pricing override: `{ "<model id or fragment>": { input, cachedInput, output } }`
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
    const key = normalizeModelKey(name);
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
  for (const k of keys) {
    if (key && (key === k || key.includes(k))) return { ...overrides[k], source: 'override', estimated: false };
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

let pricingFileCache = { path: '', sig: '', overrides: {} };

/**
 * Pricing overrides from `$AGY_CTX_PRICING_FILE`, else
 * `~/.gemini/context-monitor-pricing.json` (re-read only when it changes).
 */
export function loadPricingOverrides({ env = process.env, home = homedir() } = {}) {
  const path = env.AGY_CTX_PRICING_FILE || join(home, '.gemini', 'context-monitor-pricing.json');
  let sig = '';
  try {
    const st = statSync(path);
    // mtime alone can stay the same across a quick rewrite (coarse timestamps on Windows).
    sig = `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  } catch {
    return {};
  }
  if (pricingFileCache.path === path && pricingFileCache.sig === sig) return pricingFileCache.overrides;
  let overrides = {};
  try {
    overrides = normalizePricingOverrides(JSON.parse(readFileSync(path, 'utf-8')));
  } catch {
    overrides = {};
  }
  pricingFileCache = { path, sig, overrides };
  return overrides;
}

/**
 * Opt-in beta features. Every flag defaults to off: until one is turned on the
 * plugin's hooks inject nothing and return before reading any transcript.
 */
export const BETA_FLAGS = Object.freeze([
  'compactionNudge',
  'duplicateReadGuard',
  'runawayOutputAlert',
  'heavyContextSubagentNudge',
  'quotaPressureNudge',
  'selfInspectionSkill',
]);

/** Which beta flags each lifecycle hook event serves. */
export const BETA_HOOK_FLAGS = Object.freeze({
  PreInvocation: Object.freeze(['compactionNudge', 'runawayOutputAlert', 'heavyContextSubagentNudge', 'quotaPressureNudge']),
  PreToolUse: Object.freeze(['duplicateReadGuard']),
});

/** `$AGY_CTX_BETA_CONFIG`, else `~/.gemini/context-monitor-beta.json`. */
export function betaConfigPath({ env = process.env, home = homedir() } = {}) {
  return env.AGY_CTX_BETA_CONFIG || join(home, '.gemini', 'context-monitor-beta.json');
}

/**
 * Keeps only known flags, as booleans; anything missing or malformed is off.
 * @param {unknown} raw
 * @returns {Record<string, boolean>}
 */
export function normalizeBetaConfig(raw) {
  const src = /** @type {{ [key: string]: unknown }} */ (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  /** @type {Record<string, boolean>} */
  const out = {};
  for (const flag of BETA_FLAGS) out[flag] = src[flag] === true;
  return out;
}

/** The saved beta flags (all off when the file is absent or unreadable). */
export function loadBetaConfig({ env = process.env, home = homedir() } = {}) {
  try {
    return normalizeBetaConfig(JSON.parse(readFileSync(betaConfigPath({ env, home }), 'utf-8')));
  } catch {
    return normalizeBetaConfig(null);
  }
}

/**
 * Merges `patch` (known boolean flags only) into the saved config and writes it atomically.
 * @param {{ [key: string]: unknown } | null | undefined} patch
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 */
export function saveBetaConfig(patch, { env = process.env, home = homedir() } = {}) {
  const next = loadBetaConfig({ env, home });
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const flag of BETA_FLAGS) {
      const v = patch[flag];
      if (typeof v === 'boolean') next[flag] = v;
    }
  }
  const path = betaConfigPath({ env, home });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, path);
  return next;
}

/** @type {Record<string, string>} */
export const QUOTA_GROUP_NAMES = {
  gemini: 'Gemini Models',
  '3p': 'Claude and GPT models',
};

const FIVE_HOUR_MS = 5 * 3_600_000;
const WEEKLY_MS = 7 * 86_400_000;
const USAGE_TTL_MS = 180_000;
const USAGE_FORCE_MIN_MS = 15_000;
const USAGE_ERROR_BACKOFF_MS = 60_000;

let quotaFileCache = { path: '', sig: '', overrides: {} };
const quotaCalibrationCache = new Map();
/** @type {{ data: AccountUsage | null, fetchedAtMs: number, sampledAtMs: number, lastAttemptMs: number, lastErrorMs: number, inFlight: Promise<unknown> | null }} */
let accountUsageState = { data: null, fetchedAtMs: 0, sampledAtMs: 0, lastAttemptMs: 0, lastErrorMs: 0, inFlight: null };

/**
 * Map a raw or formatted model name onto its Antigravity quota bucket group.
 * @param {unknown} rawModel
 * @returns {string}
 */
export function quotaGroupForModel(rawModel) {
  return /claude|opus|sonnet|haiku|gpt|o1|o3|o4|codex/i.test(String(rawModel || '')) ? '3p' : 'gemini';
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeQuotaGroupKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s === '*') return '*';
  if (/^gemini\b|gemini-/i.test(s)) return 'gemini';
  if (/^3p\b|3p-|claude|gpt/i.test(s)) return '3p';
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * @param {unknown} v
 * @returns {number | null}
 */
function positiveUsd(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Normalize manual 5h / weekly quota dollar budgets (either `{ quota: ... }`
 * from pricing.json, `{ gemini: { fiveHour, weekly }, '3p': ... }`, or flat
 * `{ fiveHour, weekly }` applying to all groups).
 * @param {any} raw The parsed quota file or pricing.json.
 * @returns {QuotaOverrides}
 */
export function normalizeQuotaOverrides(raw) {
  /** @type {QuotaOverrides} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw.quota && typeof raw.quota === 'object' && !Array.isArray(raw.quota) ? raw.quota : raw;
  const pickPair = (/** @type {any} */ obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const fiveHour = positiveUsd(obj.fiveHour ?? obj['5h'] ?? obj.fiveHourUsd);
    const weekly = positiveUsd(obj.weekly ?? obj['7d'] ?? obj.weeklyUsd);
    if (fiveHour == null && weekly == null) return null;
    return {
      ...(fiveHour != null ? { fiveHour } : {}),
      ...(weekly != null ? { weekly } : {}),
    };
  };
  const flat = pickPair(src);
  if (flat) {
    out['*'] = flat;
    return out;
  }
  for (const [k, v] of Object.entries(src)) {
    const key = normalizeQuotaGroupKey(k);
    const pair = pickPair(v);
    if (key && pair) out[key] = pair;
  }
  return out;
}

/** Quota overrides from `$AGY_CTX_PRICING_FILE`, else `~/.gemini/context-monitor-pricing.json`. */
export function loadQuotaOverrides({ env = process.env, home = homedir() } = {}) {
  const path = env.AGY_CTX_PRICING_FILE || join(home, '.gemini', 'context-monitor-pricing.json');
  let sig = '';
  try {
    const st = statSync(path);
    sig = `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  } catch {
    return {};
  }
  if (quotaFileCache.path === path && quotaFileCache.sig === sig) return quotaFileCache.overrides;
  let overrides = {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    overrides = parsed?.quota ? normalizeQuotaOverrides(parsed.quota) : {};
  } catch {
    overrides = {};
  }
  quotaFileCache = { path, sig, overrides };
  return overrides;
}

/**
 * Parse `agy usage --json` stdout into normalized 5h and weekly buckets per model group.
 * @param {unknown} text The stdout, or JSON already parsed from it.
 * @param {number} [nowMs]
 * @returns {AccountUsage | null}
 */
export function parseAgyUsageOutput(text, nowMs = Date.now()) {
  /** @type {any} */
  let parsed;
  try {
    parsed = typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return null;
  }
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;

  /** @type {Record<string, QuotaGroupUsage>} */
  const groups = {};
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    /** @type {any[]} */
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    const ids = buckets.map((b) => String(b?.id || ''));
    let key = '';
    if (ids.some((id) => id.startsWith('gemini-')) || /gemini/i.test(g.name || '')) key = 'gemini';
    else if (ids.some((id) => id.startsWith('3p-')) || /claude|gpt/i.test(g.name || '')) key = '3p';
    else key = normalizeQuotaGroupKey(g.name);
    if (!key) continue;

    /** @type {QuotaGroupUsage} */
    const entry = { name: String(g.name || QUOTA_GROUP_NAMES[key] || key) };
    for (const b of buckets) {
      const winKey = b?.window === '5h' ? 'fiveHour' : b?.window === 'weekly' ? 'weekly' : '';
      if (!winKey) continue;
      const rem = Number(b.remaining_fraction);
      if (!Number.isFinite(rem)) continue;
      const remainingFraction = Math.max(0, Math.min(1, rem));
      const usedFraction = Math.max(0, Math.min(1, 1 - remainingFraction));
      const rawReset = Date.parse(b.reset_time);
      const resetTimeMs = Number.isFinite(rawReset) && rawReset > 86_400_000 ? rawReset : null;
      const durationMs = winKey === 'fiveHour' ? FIVE_HOUR_MS : WEEKLY_MS;
      const windowStartMs = resetTimeMs != null ? resetTimeMs - durationMs : null;
      entry[winKey] = {
        remainingFraction,
        usedFraction,
        resetTimeMs,
        windowStartMs,
        description: String(b.description || ''),
      };
    }
    if (entry.fiveHour || entry.weekly) groups[key] = entry;
  }
  return Object.keys(groups).length ? { fetchedAtMs: nowMs, groups } : null;
}

export function findAgyBinary({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (env.AGY_BIN) return env.AGY_BIN;
  const exe = platform === 'win32' ? 'agy.exe' : 'agy';
  const winCandidates =
    platform === 'win32'
      ? [
          ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'agy', 'bin', exe)] : []),
          join(home, 'AppData', 'Local', 'agy', 'bin', exe),
        ]
      : [];
  const candidates = [
    join(home, '.local', 'bin', exe),
    join(home, '.gemini', 'bin', exe),
    ...winCandidates,
    join(home, '.antigravity', 'bin', exe),
    ...(platform === 'win32' ? [] : ['/opt/homebrew/bin/agy', '/usr/local/bin/agy']),
  ];
  for (const p of candidates) {
    try {
      if (!statSync(p).isFile()) continue;
      if (platform !== 'win32') accessSync(p, constants.X_OK);
      return p;
    } catch {
      // Missing, unreadable, or non-executable candidate; try the next one.
    }
  }
  return exe;
}

/**
 * True once a window's reset time has passed: its balance refilled since the reading.
 * @param {Partial<QuotaWindowUsage> | null | undefined} bucket
 * @param {number} nowMs
 */
function quotaWindowExpired(bucket, nowMs) {
  return Number.isFinite(bucket?.resetTimeMs) && bucket.resetTimeMs <= nowMs;
}

/**
 * The latest window reset in an `agy usage` reading that has already passed, or 0.
 * @param {AccountUsage | null | undefined} usage
 * @param {number} nowMs
 */
function lastPassedQuotaReset(usage, nowMs) {
  let last = 0;
  for (const entry of Object.values(usage?.groups || {})) {
    for (const bucket of [entry?.fiveHour, entry?.weekly]) {
      if (quotaWindowExpired(bucket, nowMs)) last = Math.max(last, bucket.resetTimeMs);
    }
  }
  return last;
}

/** Most recently fetched (or injected) `agy usage --json` snapshot, or null. */
export function getCachedAccountUsage() {
  return accountUsageState.data;
}

/**
 * Store a parsed `agy usage --json` snapshot directly in the module cache.
 * @param {AccountUsage | null | undefined} usage
 * @param {number} [nowMs]
 */
export function setCachedAccountUsage(usage, nowMs = usage?.fetchedAtMs || Date.now()) {
  accountUsageState.data = usage || null;
  accountUsageState.fetchedAtMs = usage ? nowMs : 0;
  accountUsageState.sampledAtMs = usage ? nowMs : 0;
  accountUsageState.lastAttemptMs = usage ? nowMs : 0;
  accountUsageState.lastErrorMs = 0;
  return accountUsageState.data;
}

/**
 * Trigger an asynchronous `agy usage --json` refresh if stale: past its TTL,
 * or a window has reset since its fetch started. Failed fetches back off
 * before retrying. Never throws and is safe to call fire-and-forget from
 * polling loops or request handlers.
 * @param {{
 *   force?: boolean, agyBin?: string, nowMs?: number, signal?: AbortSignal,
 *   env?: NodeJS.ProcessEnv, home?: string,
 * }} [options]
 */
export function refreshAccountUsage({ force = false, agyBin, nowMs = Date.now(), signal, env = process.env, home = homedir() } = {}) {
  if (env.AGY_CTX_DISABLE_USAGE === '1') return Promise.resolve(null);
  if (accountUsageState.inFlight) return accountUsageState.inFlight;
  const { data, fetchedAtMs, sampledAtMs } = accountUsageState;
  // The TTL counts from when the reading arrived; a reset counts against when
  // its fetch started, since agy may have sampled the balance before a reset
  // that passed while the command ran.
  const fresh = data && nowMs - fetchedAtMs < USAGE_TTL_MS && lastPassedQuotaReset(data, nowMs) <= sampledAtMs;
  if (!force && fresh) {
    return Promise.resolve(data);
  }
  if (!force && accountUsageState.lastErrorMs && nowMs - accountUsageState.lastErrorMs < USAGE_ERROR_BACKOFF_MS) {
    return Promise.resolve(accountUsageState.data);
  }
  if (force && accountUsageState.lastAttemptMs && nowMs - accountUsageState.lastAttemptMs < USAGE_FORCE_MIN_MS) {
    return Promise.resolve(accountUsageState.data);
  }
  const bin = agyBin || findAgyBinary({ env, home });
  accountUsageState.lastAttemptMs = nowMs;
  accountUsageState.inFlight = new Promise((resolve) => {
    execFile(bin, ['usage', '--json'], { timeout: 15_000, maxBuffer: 1024 * 1024, signal }, (err, stdout) => {
      try {
        if (!err && stdout) {
          const parsed = parseAgyUsageOutput(stdout, Date.now());
          if (parsed) {
            accountUsageState.data = parsed;
            accountUsageState.fetchedAtMs = parsed.fetchedAtMs;
            accountUsageState.sampledAtMs = nowMs;
            accountUsageState.lastErrorMs = 0;
            resolve(parsed);
            return;
          }
        }
        accountUsageState.lastErrorMs = Date.now();
        resolve(accountUsageState.data);
      } finally {
        accountUsageState.inFlight = null;
      }
    });
  });
  return accountUsageState.inFlight;
}

/**
 * @param {string[] | null | undefined} dirs
 * @param {NodeJS.ProcessEnv} [env]
 */
function quotaCalibrationPath(dirs, env = process.env) {
  if (env.AGY_CTX_QUOTA_FILE) return env.AGY_CTX_QUOTA_FILE;
  if (dirs?.[0]) return join(dirs[0], 'sidecar_data', 'context_monitor', 'quota-calibration.json');
  return '';
}

/**
 * @param {string} filePath
 * @returns {{ [key: string]: any } | null}
 */
function loadQuotaCalibration(filePath) {
  if (!filePath) return null;
  if (quotaCalibrationCache.has(filePath)) return quotaCalibrationCache.get(filePath);
  let data = null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  } catch {
    data = null;
  }
  quotaCalibrationCache.set(filePath, data);
  return data;
}

/**
 * @param {string} filePath
 * @param {{ [key: string]: any } | null} data
 */
function saveQuotaCalibration(filePath, data) {
  if (!filePath || !data) return;
  quotaCalibrationCache.set(filePath, data);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch {
    // Ignore persistence failures on read-only or restricted filesystems.
  }
}

/**
 * @param {QuotaOverrides | null | undefined} overrides
 */
function quotaOverridesSignature(overrides) {
  const keys = Object.keys(overrides || {});
  if (!keys.length) return '';
  return hashString(JSON.stringify(keys.sort().map((k) => [k, overrides[k]])));
}

/**
 * The account balance of the quota group that `model` draws from, as
 * `{ group, groupName, fiveHour, weekly }` with each window's
 * `{ remainingFraction, resetTimeMs }` (null when unknown). A window whose
 * reset time has passed since the fetch is unknown too: its balance refilled.
 * Returns null without a model or without usage data for its group.
 * @param {AccountUsage | null | undefined} accountUsage
 * @param {unknown} model
 * @param {number} [nowMs]
 */
export function quotaBalanceForModel(accountUsage, model, nowMs = Date.now()) {
  if (typeof model !== 'string' || !model.trim()) return null;
  const group = quotaGroupForModel(model);
  const entry = accountUsage?.groups?.[group];
  if (!entry || typeof entry !== 'object') return null;
  const win = (/** @type {QuotaWindowUsage | undefined} */ bucket) => {
    // No coercion: an unknown (null) fraction must not read as 0% left.
    const rem = bucket && typeof bucket === 'object' ? bucket.remainingFraction : undefined;
    if (typeof rem !== 'number' || !Number.isFinite(rem) || quotaWindowExpired(bucket, nowMs)) return null;
    return { remainingFraction: rem, resetTimeMs: Number.isFinite(bucket.resetTimeMs) ? bucket.resetTimeMs : null };
  };
  const fiveHour = win(entry.fiveHour);
  const weekly = win(entry.weekly);
  if (!fiveHour && !weekly) return null;
  return { group, groupName: entry.name || QUOTA_GROUP_NAMES[group] || group, fiveHour, weekly };
}

/**
 * Express a session's estimated dollar spend as fractions of its rolling 5-hour
 * and weekly quota limits by pairing `agy usage --json` remaining fractions
 * with cross-session transcript spend over each active window. A window that
 * reset since the reading comes back `expired`, with its balance unknown
 * (null) until a fresh reading arrives. The summary covers the group this
 * session spent most in; for the balance of the model in use now, see
 * `quotaBalanceForModel`.
 * @param {{
 *   cost?: (CostSummary & { quota?: unknown }) | null, turnUsages?: TurnUsage[], prices?: PricingOverrides,
 *   accountUsage?: AccountUsage | null, quotaOverrides?: QuotaOverrides,
 *   calibration?: { [key: string]: any } | null, nowMs?: number, learningPending?: number,
 * }} [options] `calibration` is the saved quota-calibration.json.
 */
export function computeQuotaSummary({
  cost,
  turnUsages = [],
  prices = {},
  accountUsage = null,
  quotaOverrides = {},
  calibration = null,
  nowMs = Date.now(),
  learningPending = 0,
} = {}) {
  if (!cost || !(cost.total > 0) || !Array.isArray(cost.models) || !cost.models.length) {
    return { quota: null, nextCalibration: null };
  }

  const spendByGroup = new Map();
  for (const m of cost.models) {
    const grp = quotaGroupForModel(m.model || m.modelName);
    spendByGroup.set(grp, (spendByGroup.get(grp) || 0) + (m.cost || 0));
  }
  let group = '';
  let sessionCost = 0;
  for (const [grp, amt] of spendByGroup.entries()) {
    if (amt >= sessionCost) {
      group = grp;
      sessionCost = amt;
    }
  }
  if (!group || !(sessionCost > 0)) return { quota: null, nextCalibration: null };

  const pricingSig = pricingSignature(prices);
  const priceFor = new Map();
  const getPrice = (/** @type {string} */ rawModel) => {
    if (!priceFor.has(rawModel)) priceFor.set(rawModel, resolveModelPricing(rawModel, prices));
    return priceFor.get(rawModel);
  };

  let dirty = false;
  const nextCalibration = calibration && typeof calibration === 'object' ? structuredClone(calibration) : {};
  const calcWindow = (/** @type {'fiveHour' | 'weekly'} */ winKey, /** @type {number} */ durationMs) => {
    const reading = accountUsage?.groups?.[group]?.[winKey] || null;
    // A reading from before the window reset no longer says what is left, and
    // the current window opened no earlier than that reset.
    const expired = quotaWindowExpired(reading, nowMs);
    const bucket = expired ? null : reading;
    const windowStartMs = expired
      ? Math.max(reading.resetTimeMs, nowMs - durationMs)
      : (bucket?.windowStartMs ?? nowMs - durationMs);
    const fetchedAtMs = accountUsage?.fetchedAtMs ?? null;
    let windowSpend = 0;
    let windowTurns = 0;
    let calSpend = 0;
    let calTurns = 0;
    for (const t of turnUsages) {
      if (!t || !Number.isFinite(t.ms)) continue;
      if (quotaGroupForModel(t.model) !== group) continue;
      if (t.ms < windowStartMs || t.ms > nowMs + 60_000) continue;
      const p = getPrice(t.model);
      if (!p) continue;
      const c = ((t.newIn || 0) * p.input + (t.cacheRead || 0) * p.cachedInput + (t.out || 0) * p.output) / 1e6;
      windowSpend += c;
      windowTurns += 1;
      if (fetchedAtMs == null || t.ms <= fetchedAtMs + 60_000) {
        calSpend += c;
        calTurns += 1;
      }
    }

    const overrideBudget = positiveUsd(quotaOverrides?.[group]?.[winKey] ?? quotaOverrides?.['*']?.[winKey]);
    let budgetUsd = null;
    let source = 'uncalibrated';
    if (overrideBudget != null) {
      budgetUsd = overrideBudget;
      source = 'override';
    } else if (bucket && bucket.usedFraction >= 0.02 && calSpend >= 0.5 && calTurns >= 3) {
      const implied = calSpend / bucket.usedFraction;
      if (implied >= 5) {
        budgetUsd = Number(implied.toFixed(2));
        source = 'calibrated';
        if (learningPending === 0) {
          if (!nextCalibration[group]) nextCalibration[group] = {};
          const prev = nextCalibration[group][winKey];
          if (!prev || prev.budgetUsd !== budgetUsd || prev.pricingSig !== pricingSig) {
            nextCalibration[group][winKey] = { budgetUsd, pricingSig, updatedAtMs: fetchedAtMs || nowMs };
            dirty = true;
          }
        }
      }
    }
    if (budgetUsd == null) {
      const saved = calibration?.[group]?.[winKey];
      if (saved && saved.pricingSig === pricingSig && saved.budgetUsd >= 5) {
        budgetUsd = saved.budgetUsd;
        source = 'cached';
      }
    }

    const sessionShare = budgetUsd > 0 ? sessionCost / budgetUsd : null;
    return {
      budgetUsd,
      sessionShare,
      source,
      windowSpend: Number(windowSpend.toFixed(2)),
      windowTurns,
      expired,
      remainingFraction: bucket?.remainingFraction ?? null,
      usedFraction: bucket?.usedFraction ?? null,
      resetTimeMs: bucket?.resetTimeMs ?? null,
      windowStartMs,
    };
  };

  const fiveHour = calcWindow('fiveHour', FIVE_HOUR_MS);
  const weekly = calcWindow('weekly', WEEKLY_MS);
  if (!accountUsage && fiveHour.budgetUsd == null && weekly.budgetUsd == null) {
    return { quota: null, nextCalibration: null };
  }

  return {
    quota: {
      group,
      groupName: accountUsage?.groups?.[group]?.name || QUOTA_GROUP_NAMES[group] || group,
      sessionCost,
      totalSessionCost: cost.total,
      fetchedAtMs: accountUsage?.fetchedAtMs ?? null,
      fiveHour,
      weekly,
    },
    nextCalibration: dirty ? nextCalibration : null,
  };
}

/**
 * Safely unwrap JSON-quoted string arguments stored in transcript tool_calls.
 * @param {unknown} val
 * @returns {string}
 */
export function unquoteArg(val) {
  if (val == null) return '';
  if (typeof val !== 'string') return String(val);
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return val;
}

/**
 * Classify a tool name and its arguments into one of the clean tool-result buckets.
 * @param {string | undefined} toolName
 * @param {ToolCall['args']} [args]
 */
export function classifyTool(toolName, args = {}) {
  if (FILE_READ_TOOLS.has(toolName)) {
    const rawPath = unquoteArg(
      args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile || args?.DirectoryPath || args?.SearchPath,
    );
    if (/\/skills\//i.test(rawPath) || /\\skills\\/i.test(rawPath) || /SKILL\.md$/i.test(rawPath)) {
      return 'skills';
    }
    return 'files';
  }
  if (SHELL_TOOLS.has(toolName)) return 'terminal';
  if (WEB_TOOLS.has(toolName)) return 'web';
  return 'mcpTools';
}

/**
 * @param {unknown} str
 * @param {number} [maxLen]
 */
function truncateText(str, maxLen = 36) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Produce a concise human-readable label and detail string for a transcript tool call.
 * @param {ToolCall | null | undefined} tc
 */
export function describeToolCall(tc) {
  const tool = tc?.name || 'tool';
  /** @type {{ [key: string]: any }} */
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};

  if (FILE_READ_TOOLS.has(tool)) {
    const rawPath = unquoteArg(
      args.Path || args.AbsolutePath || args.File || args.TargetFile || args.DirectoryPath || args.SearchPath,
    );
    if (rawPath) {
      let base = basename(rawPath) || rawPath;
      if (/^skill\.md$/i.test(base)) {
        const parent = basename(dirname(rawPath));
        if (parent && parent !== '.' && parent !== '/') {
          base = `${parent}/${base}`;
        }
      }
      const start = unquoteArg(args.StartLine);
      const end = unquoteArg(args.EndLine);
      const range = start && end ? `:${start}-${end}` : start ? `:${start}` : '';
      return { label: `${base}${range}`, detail: rawPath, tool };
    }
    const query = unquoteArg(args.Query || args.Pattern);
    if (query) {
      return { label: `${tool}: ${truncateText(query, 28)}`, detail: query, tool };
    }
    return { label: tool, detail: tool, tool };
  }

  if (tool === 'run_command') {
    const summary = unquoteArg(args.toolSummary);
    const cmd = unquoteArg(args.CommandLine);
    const label = summary ? truncateText(summary, 38) : truncateText(cmd, 38) || 'Command';
    return { label, detail: cmd || label, tool };
  }

  if (tool === 'search_web') {
    const query = unquoteArg(args.query);
    return {
      label: query ? `Web: ${truncateText(query, 32)}` : 'Web search',
      detail: query || 'search_web',
      tool,
    };
  }

  if (tool === 'read_url_content') {
    const url = unquoteArg(args.Url || args.url);
    return { label: truncateText(url, 36) || 'Read URL', detail: url || 'read_url_content', tool };
  }

  if (EDIT_TOOLS.has(tool)) {
    const rawPath = unquoteArg(args.Path || args.TargetFile || args.AbsolutePath);
    const base = rawPath ? basename(rawPath) || rawPath : '';
    const verb = tool === 'write_file' ? 'Write' : 'Edit';
    return {
      label: base ? `${verb} ${base}` : tool,
      detail: rawPath || tool,
      tool,
    };
  }

  if (tool === 'call_mcp_tool') {
    const srv = unquoteArg(args.ServerName);
    const fn = unquoteArg(args.ToolName);
    const combined = srv && fn ? `${srv}/${fn}` : fn || srv || 'MCP call';
    return { label: truncateText(combined, 38), detail: combined, tool };
  }

  if (tool === 'read_resource' || tool === 'list_resources') {
    const uri = unquoteArg(args.Uri || args.ServerName);
    return { label: uri ? truncateText(uri, 34) : tool, detail: uri || tool, tool };
  }

  if (tool === 'exit_plan_mode') {
    return { label: 'Execution plan', detail: 'exit_plan_mode plan', tool };
  }

  return { label: tool, detail: tool, tool };
}

// Far above any real context window, low enough that sums over a session stay finite.
const MAX_STEP_TOKENS = 1e12;

/** Context kept by a turn whose drop counts as a compaction (under 70% of before). */
const COMPACTION_SHRINK = 0.7;

/**
 * A transcript token count as a finite, non-negative number (0 when absent or junk).
 * @param {unknown} v
 * @returns {number}
 */
function tokenCount(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(MAX_STEP_TOKENS, Math.max(0, v)) : 0;
}

/**
 * Whether a step is a model turn that measured its context. A failed request
 * is logged as a PLANNER_RESPONSE with zero (or no) input and cache-read
 * tokens: it says nothing about the context, so it is not a turn and must not
 * replace the last measurement or read as a compaction.
 * @param {TranscriptStep | null | undefined} step
 * @returns {boolean}
 */
export function isMeasuredTurn(step) {
  return step?.type === 'PLANNER_RESPONSE' && tokenCount(step.input_tokens) + tokenCount(step.cache_read_tokens) > 0;
}

/**
 * @param {number} total
 * @param {Record<string, number>} weights
 * @param {string} fallbackKey
 * @param {readonly string[]} [keys]
 * @returns {Record<string, number>}
 */
function allocateProportionally(total, weights, fallbackKey, keys = DYNAMIC_KEYS) {
  /** @type {Record<string, number>} */
  const out = {};
  let sumWeights = 0;
  let maxKey = fallbackKey;
  let maxWeight = -1;

  for (const k of keys) {
    const w = Math.max(0, weights[k] || 0);
    sumWeights += w;
    if (w > maxWeight) {
      maxWeight = w;
      maxKey = k;
    }
    out[k] = 0;
  }

  if (total <= 0) return out;
  if (sumWeights <= 0) {
    out[fallbackKey] = total;
    return out;
  }

  let allocated = 0;
  for (const k of keys) {
    const w = Math.max(0, weights[k] || 0);
    const share = Math.floor((total * w) / sumWeights);
    out[k] = share;
    allocated += share;
  }
  out[maxKey] += total - allocated;
  return out;
}

/**
 * Parse a transcript JSONL string into context breakdown, cache metrics, top hogs, and turn history.
 * @param {unknown} text
 * @param {number} [fileSizeBytes]
 * @param {number} [fallbackMtimeMs]
 */
export function parseTranscript(text, fileSizeBytes = 0, fallbackMtimeMs = 0) {
  return analyzeTranscriptSteps(parseJsonLines(String(text ?? '')), fileSizeBytes, fallbackMtimeMs);
}

const STEP_STRING_FIELDS = ['type', 'created_at', 'model', 'status', 'source'];
const STEP_NUMBER_FIELDS = ['step_index', 'input_tokens', 'cache_read_tokens', 'output_tokens'];

/** @param {unknown} v */
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * A tool call `normalizeStep` keeps as is: an object whose name, if any, is a string.
 * @param {unknown} tc
 */
function isValidToolCall(tc) {
  if (!isPlainObject(tc)) return false;
  const name = /** @type {{ name?: unknown }} */ (tc).name;
  return name == null || typeof name === 'string';
}

/**
 * A parsed transcript line as a TranscriptStep, or null when it is not a step.
 * Results pair with calls by position, so lines that are not objects keep
 * the place they always had: an array line counts as an (empty) step `{}`,
 * and any other value (`null`, a number, a string) is skipped. Both are
 * counted as `step`. A known field holding the wrong type (a string token count, a model
 * that is not a string) is removed, so every reader sees it as absent
 * instead of each guessing on its own. A tool call that is not an object
 * becomes `{}`, and one with a non-string name loses the name: results pair
 * with calls by position, so a call is never removed. Other
 * fields pass through untouched, and the object is copied only when something
 * is removed. Removals are counted (stepFieldDrops()), so a
 * change in Antigravity's format shows up there instead of as odd numbers.
 * @param {unknown} obj
 * @returns {TranscriptStep | null}
 */
export function normalizeStep(obj) {
  if (!isPlainObject(obj)) {
    droppedStepFields.step = (droppedStepFields.step || 0) + 1;
    return Array.isArray(obj) ? {} : null;
  }
  const raw = /** @type {{ [key: string]: unknown }} */ (obj);
  /** @type {{ [key: string]: unknown }} */
  let step = raw;
  // Copy before the first removal, so the parsed object is never changed.
  const own = () => (step === raw ? (step = { ...raw }) : step);
  /** @param {string} field */
  const count = (field) => {
    droppedStepFields[field] = (droppedStepFields[field] || 0) + 1;
  };
  for (const k of STEP_STRING_FIELDS) {
    if (raw[k] != null && typeof raw[k] !== 'string') {
      delete own()[k];
      count(k);
    }
  }
  for (const k of STEP_NUMBER_FIELDS) {
    const v = raw[k];
    if (v != null && !(typeof v === 'number' && Number.isFinite(v))) {
      delete own()[k];
      count(k);
    }
  }
  const calls = raw.tool_calls;
  if (calls != null) {
    if (!Array.isArray(calls)) {
      delete own().tool_calls;
      count('tool_calls');
    } else if (!calls.every(isValidToolCall)) {
      // Keep every slot: the n-th result after a response answers its n-th call.
      own().tool_calls = calls.map((tc) => {
        if (isValidToolCall(tc)) return tc;
        if (!isPlainObject(tc)) return {};
        const { name: _name, ...rest } = /** @type {{ [key: string]: unknown }} */ (tc);
        return rest;
      });
      count('tool_calls[]');
    }
  }
  return /** @type {TranscriptStep} */ (step);
}

/** @param {string} line */
function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return normalizeStep(JSON.parse(trimmed));
  } catch {
    // Ignore a torn trailing line while a write is in flight.
    return null;
  }
}

/**
 * @param {string} text
 * @param {TranscriptStep[]} [into]
 * @returns {TranscriptStep[]}
 */
function parseJsonLines(text, into = []) {
  for (const line of text.split('\n')) {
    const obj = parseJsonLine(line);
    if (obj) into.push(obj);
  }
  return into;
}

const NEWLINE = 0x0a;
const SIG_BYTES = 256;
// Interior anchors checked besides head and tail: ANCHOR_COUNT slices of
// ANCHOR_BYTES at even fractions of the committed offset.
const ANCHOR_COUNT = 7;
const ANCHOR_BYTES = 64;
// Up to this size the whole committed prefix is re-hashed on every read, so
// any rewrite is caught (about a millisecond). Past it, head, tail and the
// anchors are a best-effort guard: a same-length edit that misses all of them
// goes unnoticed until the file is replaced or shrinks.
const FULL_CHECK_BYTES = 1 << 20;
const MAX_LINE_CACHE_ENTRIES = 8;
const lineCache = new Map();
const parserStats = { fullReads: 0, incrementalReads: 0, siblingParses: 0 };
/** @type {Record<string, number>} Times normalizeStep dropped each field, since clearParserCaches(). */
let droppedStepFields = {};

/**
 * Counters for how transcripts were read since the last `clearParserCaches()`
 * (full re-parses, incremental appends, sibling-session parses).
 */
export function parserCacheStats() {
  return { ...parserStats, lineCacheEntries: lineCache.size };
}

/**
 * How many times each transcript step field was dropped for holding the wrong
 * type (see normalizeStep) since the last `clearParserCaches()`. Empty while
 * Antigravity's format matches TranscriptStep.
 * @returns {Record<string, number>}
 */
export function stepFieldDrops() {
  return { ...droppedStepFields };
}

/**
 * @param {number} fd
 * @param {number} position
 * @param {number} length
 * @returns {Buffer}
 */
function readBytes(fd, position, length) {
  const buf = Buffer.allocUnsafe(Math.max(0, length));
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, position + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/**
 * Read a transcript's parsed JSONL steps, re-parsing only bytes appended since
 * the last call. Only complete (newline-terminated) lines are committed; a
 * trailing partial line is parsed on each read but never cached. Falls back to
 * a full parse when the file shrank, was replaced (inode), was modified
 * without growing, its head, interior anchors or the bytes just before the
 * committed offset changed (rewrite), or the parser version changed. The returned array is equivalent to
 * `parseJsonLines(readFileSync(path, 'utf-8'))`.
 * @param {string} path
 * @param {{ size: number, mtimeMs: number }} [stat] The file's stat (a candidate's will do).
 * @returns {TranscriptStep[]}
 */
export function readTranscriptSteps(path, stat = statSync(path)) {
  const size = Math.max(0, Number(stat.size) || 0);
  /** @type {number | undefined} */
  let fd;
  try {
    fd = openSync(path, 'r');
    // 64-bit NTFS file IDs lose low bits as a Number; compare the exact value.
    // (Some filesystems report 0; the head/tail signatures still guard those.)
    const ino = String(fstatSync(fd, { bigint: true }).ino);
    let entry = lineCache.get(path);
    let start = 0;
    let prefixHasher = null;
    const mtimeMs = Number(stat.mtimeMs);
    if (
      entry &&
      entry.version === PARSER_VERSION &&
      entry.ino === ino &&
      size >= entry.offset &&
      entry.offset > 0 &&
      // Same size as committed but modified since: rewritten in place.
      !(size === entry.offset && Number.isFinite(mtimeMs) && Number.isFinite(entry.mtimeMs) && mtimeMs !== entry.mtimeMs)
    ) {
      const headLen = Math.min(SIG_BYTES, entry.offset);
      const tailLen = Math.min(SIG_BYTES, entry.offset);
      const head = readBytes(fd, 0, headLen);
      const tail = readBytes(fd, entry.offset - tailLen, tailLen);
      let prefixOk = true;
      if (entry.prefixHash) {
        prefixHasher = createHash('sha1').update(readBytes(fd, 0, entry.offset));
        prefixOk = prefixHasher.copy().digest().equals(entry.prefixHash);
      }
      if (
        prefixOk &&
        head.equals(entry.headSig) &&
        tail.equals(entry.tailSig) &&
        entry.anchors.every((/** @type {{ pos: number, sig: Buffer }} */ a) => readBytes(fd, a.pos, a.sig.length).equals(a.sig))
      ) {
        start = entry.offset;
      } else {
        entry = null;
      }
    } else {
      entry = null;
    }

    const chunk = readBytes(fd, start, size - start);
    const lastNl = chunk.lastIndexOf(NEWLINE);
    const committedEnd = lastNl >= 0 ? lastNl + 1 : 0;
    const steps = entry ? entry.steps : [];
    if (committedEnd > 0) parseJsonLines(chunk.subarray(0, committedEnd).toString('utf-8'), steps);
    const offset = start + committedEnd;

    if (entry) parserStats.incrementalReads += 1;
    else parserStats.fullReads += 1;

    if (offset > 0) {
      const headSig = entry && entry.headSig.length >= Math.min(SIG_BYTES, offset)
        ? entry.headSig
        : Buffer.from(start === 0 ? chunk.subarray(0, Math.min(SIG_BYTES, offset)) : readBytes(fd, 0, Math.min(SIG_BYTES, offset)));
      const tailLen = Math.min(SIG_BYTES, offset);
      const tailSig =
        committedEnd >= tailLen
          ? Buffer.from(chunk.subarray(committedEnd - tailLen, committedEnd))
          : readBytes(fd, offset - tailLen, tailLen);
      // Interior anchors catch mid-file rewrites (an edit followed by an
      // append keeps the head and the bytes before the old offset intact).
      const anchors = [];
      if (offset > SIG_BYTES * 2) {
        for (let k = 1; k <= ANCHOR_COUNT; k++) {
          const pos = Math.floor((offset * k) / (ANCHOR_COUNT + 1));
          const sig =
            pos >= start && pos + ANCHOR_BYTES <= start + committedEnd
              ? Buffer.from(chunk.subarray(pos - start, pos - start + ANCHOR_BYTES))
              : readBytes(fd, pos, Math.min(ANCHOR_BYTES, offset - pos));
          anchors.push({ pos, sig });
        }
      }
      let prefixHash = null;
      if (offset <= FULL_CHECK_BYTES) {
        // Extend the hash of the verified prefix with the newly committed bytes.
        const hasher = entry ? prefixHasher : start === 0 ? createHash('sha1') : null;
        if (hasher) prefixHash = hasher.update(chunk.subarray(0, committedEnd)).digest();
      }
      lineCache.delete(path);
      if (lineCache.size >= MAX_LINE_CACHE_ENTRIES) lineCache.delete(lineCache.keys().next().value);
      lineCache.set(path, {
        version: PARSER_VERSION,
        ino,
        offset,
        // Only meaningful when nothing past the offset was read (no partial line).
        mtimeMs: offset === size ? mtimeMs : NaN,
        steps,
        headSig,
        tailSig,
        anchors,
        prefixHash,
      });
    } else {
      lineCache.delete(path);
    }

    const tailStep = committedEnd < chunk.length ? parseJsonLine(chunk.subarray(committedEnd).toString('utf-8')) : null;
    return tailStep ? [...steps, tailStep] : steps.slice();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Analyze already-parsed transcript steps (see `readTranscriptSteps`) into a snapshot.
 * @param {TranscriptStep[]} steps
 * @param {number} [_fileSizeBytes]
 * @param {number} [fallbackMtimeMs]
 */
export function analyzeTranscriptSteps(steps, _fileSizeBytes = 0, fallbackMtimeMs = 0) {
  const buckets = {
    files: 0,
    skills: 0,
    terminal: 0,
    web: 0,
    mcpTools: 0,
    systemPrompt: 0,
    summary: 0,
    thinking: 0,
    assistant: 0,
    userMessages: 0,
  };

  let prevCtx = 0;
  let prevOutput = 0;
  let prevModel = '';
  let prevModelKey = '';
  let prevPhase = 'plan';
  let prevTurnIdx = -1;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let peakContext = 0;
  let rawModel = '';
  let inExecutionPhase = false;
  let usedPlanExecute = false;
  // Turn number of the planner turn whose exit_plan_mode started the current execution phase.
  let delegatorTurn = 0;
  // User input arrived mid-execution, and the executor has not yet handed back.
  let executionInterrupted = false;
  let plannerModel = '';
  let executorModel = '';
  let pendingCheckpoint = null;

  /** @type {Turn[]} */
  const turns = [];
  const allHogs = [];
  /** @type {Map<string, ModelCacheEntry>} */
  const modelCaches = new Map();
  const lastByModelPhase = new Map();
  const lastCtxByModel = new Map();
  const ttlObservations = [];
  const survivalEvents = [];
  let compactionCount = 0;
  const busts = {
    ttlExpired: 0,
    likelyTtlExpired: 0,
    evicted: 0,
    unknown: 0,
    prefixMutated: 0,
    wastedTokens: 0,
  };
  const deadWeight = createDeadWeightTracker();
  const roi = createCompactionRoiTracker();
  /** @type {Record<string, number>} */
  const breakCauses = {};
  // Context size when each file was last read or edited since the last compaction.
  let lastTouchCtx = new Map();
  /** @type {number[]} */
  const repeatDistances = [];
  let taskMix = emptyTaskMix();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      // The planning model handles user messages. One that lands while the
      // executor is working first makes the executor hand back with
      // enter_plan_mode; that turn still belongs to the delegation.
      if (inExecutionPhase) executionInterrupted = true;
      inExecutionPhase = false;
      continue;
    }
    if (executionInterrupted && step.type === 'SYSTEM_MESSAGE' && PLAN_REVIEW_DUE_RE.test(String(step.content || ''))) {
      inExecutionPhase = true;
      executionInterrupted = false;
    }
    if (step.type === 'CHECKPOINT') {
      const done =
        step.status === 'DONE' ||
        (Number.isFinite(step.output_tokens) && step.output_tokens > 0) ||
        (typeof step.content === 'string' && step.content.length > 0);
      if (!done) continue;
      // Compaction is not a mode change: when it lands mid-execution the
      // executor resumes the same plan, so the phase and its delegator carry
      // over. User input (after the executor hands back) or enter_plan_mode
      // ends the phase.
      compactionCount += 1;
      lastByModelPhase.clear();
      lastCtxByModel.clear();
      deadWeight.reset();
      roi.checkpoint();
      const summaryTokens =
        Number.isFinite(step.output_tokens) && step.output_tokens > 0
          ? tokenCount(step.output_tokens)
          : Math.ceil((typeof step.content === 'string' ? step.content.length : 0) / 3.8);
      for (const k of DYNAMIC_KEYS) {
        buckets[k] = 0;
      }
      buckets.summary = summaryTokens;
      for (const entry of modelCaches.values()) {
        entry.cachedPrefix = 0;
        entry.newInput = 0;
        entry.cacheRate = 0;
        entry.compacted = true;
      }
      allHogs.length = 0;
      if (summaryTokens >= 50) {
        allHogs.push({
          label: 'Compaction summary',
          detail: 'Compacted conversation context summary',
          tool: 'CHECKPOINT',
          category: 'summary',
          tokens: summaryTokens,
          turn: turns.length + 1,
        });
      }
      pendingCheckpoint = {
        stepIndex: Number.isFinite(step.step_index) ? step.step_index : i,
        createdAt: step.created_at || null,
        summaryTokens,
        preCompactCtx: pendingCheckpoint ? pendingCheckpoint.preCompactCtx : prevCtx,
        index: i,
      };
      continue;
    }
    if (!isMeasuredTurn(step)) continue;

    const newInput = tokenCount(step.input_tokens);
    const cacheRead = tokenCount(step.cache_read_tokens);
    const output = tokenCount(step.output_tokens);
    const ctx = newInput + cacheRead;
    const turnNumber = turns.length + 1;

    totalOutput += output;
    if (ctx > peakContext) peakContext = ctx;
    // Only execution mode hands back, so after user input mid-execution a turn
    // calling enter_plan_mode is the executor's, even without the harness notice.
    if (executionInterrupted && Array.isArray(step.tool_calls) && step.tool_calls.some((tc) => tc?.name === 'enter_plan_mode')) {
      inExecutionPhase = true;
    }
    executionInterrupted = false;
    if (typeof step.model === 'string' && step.model) {
      rawModel = step.model;
      if (inExecutionPhase) {
        executorModel = step.model;
      } else {
        plannerModel = step.model;
      }
    }
    // A turn with no usable model ran its phase's last model, or one not known
    // yet: in plan/execute sessions the last model overall may be the other
    // phase's, and borrowing it would bill the turn at that model's rate and
    // read the hand-off's smaller context as a compaction. Outside plan/execute
    // every turn is the planner's, so this is simply the last model.
    const turnModel = inExecutionPhase ? executorModel : plannerModel;
    // What model comparisons (compaction, model_switch) go by: the model, or
    // "this phase's unknown model", which is never the other phase's, nor a
    // named model.
    const unknownModel = `?${inExecutionPhase ? 'exec' : 'plan'}`;
    const modelIdentity = turnModel || unknownModel;
    // Which last context a turn is measured against when the previous turn ran
    // another model: its model's, or its phase's unknown model's.
    const ctxKey = turnModel ? normalizeModelKey(turnModel) : unknownModel;
    // The latest turn's model is the session's active one (cache profile, header).
    if (turnModel) rawModel = turnModel;

    const prevStep = !pendingCheckpoint && prevTurnIdx >= 0 ? steps[prevTurnIdx] : null;
    const prevToolCalls = Array.isArray(prevStep?.tool_calls) ? prevStep.tool_calls : [];

    const betweenStart = pendingCheckpoint ? pendingCheckpoint.index + 1 : prevTurnIdx + 1;
    const between = steps.slice(betweenStart, i);
    const est = {
      files: 0,
      skills: 0,
      terminal: 0,
      web: 0,
      mcpTools: 0,
      thinking: 0,
      assistant: 0,
      userMessages: 0,
    };
    const pendingHogs = [];
    const readEst = new Map();
    let toolResultIdx = 0;

    for (let k = 0; k < between.length; k++) {
      const s = between[k];
      const isUser = s.type === 'USER_INPUT' || s.source === 'USER_EXPLICIT';
      const contentLen = typeof s.content === 'string' ? s.content.length : 0;
      if (isUser) {
        const mediaCount = Array.isArray(s.media) ? s.media.length : 0;
        est.userMessages += Math.ceil(contentLen / 3.5) + mediaCount * 258;
      } else if (
        s.type !== 'PLANNER_RESPONSE' &&
        s.type !== 'SYSTEM_MESSAGE' &&
        s.type !== 'ERROR_MESSAGE' &&
        s.type !== 'CHECKPOINT'
      ) {
        const tc = prevToolCalls[toolResultIdx];
        toolResultIdx += 1;
        const cat = classifyTool(tc?.name, tc?.args);
        const estTok = Math.ceil(contentLen / 3.2);
        est[cat] += estTok;
        if (cat === 'files' && CONTENT_READ_TOOLS.has(tc?.name)) {
          readEst.set(toolResultIdx - 1, { tokens: estTok, step: betweenStart + k });
        }
        if (estTok >= 40) {
          const desc = describeToolCall(tc);
          pendingHogs.push({
            label: desc.label,
            detail: desc.detail,
            tool: desc.tool,
            category: cat,
            estTokens: estTok,
            turn: turnNumber,
          });
        }
      }
    }

    if (prevStep) {
      const rawThinkingLen = typeof prevStep.thinking === 'string' ? prevStep.thinking.length : 0;
      const contentLen = typeof prevStep.content === 'string' ? prevStep.content.length : 0;
      let assistantCallChars = 0;
      let planChars = 0;

      for (const tc of prevToolCalls) {
        let tcLen = 0;
        try {
          tcLen = JSON.stringify(tc).length;
        } catch {
          tcLen = 0;
        }
        if (tc?.name === 'exit_plan_mode') {
          planChars += tcLen;
          const planEst = Math.ceil(tcLen / 3.5);
          if (planEst >= 50) {
            pendingHogs.push({
              label: 'Execution plan',
              detail: 'exit_plan_mode plan',
              tool: 'exit_plan_mode',
              category: 'thinking',
              estTokens: planEst,
              turn: turnNumber,
            });
          }
        } else {
          assistantCallChars += tcLen;
          if (EDIT_TOOLS.has(tc?.name)) {
            const editEst = Math.ceil(tcLen / 3.5);
            if (editEst >= 50) {
              const desc = describeToolCall(tc);
              pendingHogs.push({
                label: desc.label,
                detail: desc.detail,
                tool: desc.tool,
                category: 'assistant',
                estTokens: editEst,
                turn: turnNumber,
              });
            }
          }
        }
      }

      const estAssistant = Math.ceil((contentLen + assistantCallChars) / 3.5);
      const estThinkingRaw = Math.ceil((rawThinkingLen + planChars) / 3.5);
      const unprintedGap = Math.max(0, prevOutput - estAssistant - estThinkingRaw);
      est.assistant = estAssistant;
      est.thinking = estThinkingRaw + unprintedGap;
    }

    let compacted = false;
    let compactBefore = 0;
    let fromCheckpoint = false;
    let checkpointSummary = null;
    let delta = prevTurnIdx === -1 ? ctx : ctx - prevCtx;
    let topContributors = null;
    // Scale from estimated read sizes to tokens actually in context (0 = drop).
    let readScale = 0;

    if (pendingCheckpoint) {
      compacted = true;
      fromCheckpoint = true;
      checkpointSummary = pendingCheckpoint.summaryTokens;
      compactBefore = pendingCheckpoint.preCompactCtx;
      delta = ctx - pendingCheckpoint.preCompactCtx;
      buckets.systemPrompt = Math.min(buckets.systemPrompt, ctx);
      const remAfterSys = Math.max(0, ctx - buckets.systemPrompt);
      for (const k of DYNAMIC_KEYS) {
        buckets[k] = 0;
      }
      if (remAfterSys <= buckets.summary) {
        buckets.summary = remAfterSys;
      } else {
        const extra = remAfterSys - buckets.summary;
        const nonSummaryEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
        if (nonSummaryEst > 0) {
          const dynamicShare = Math.min(extra, nonSummaryEst);
          const additions = allocateProportionally(dynamicShare, est, 'userMessages');
          for (const k of DYNAMIC_KEYS) {
            buckets[k] = additions[k];
          }
          buckets.summary += extra - dynamicShare;
          const scale = dynamicShare / nonSummaryEst;
          readScale = scale;
          topContributors = rankContributors(pendingHogs, scale);
          for (const hog of pendingHogs) {
            const tokens = Math.round(hog.estTokens * scale);
            if (tokens >= 50) {
              allHogs.push({
                label: hog.label,
                detail: hog.detail,
                tool: hog.tool,
                category: hog.category,
                tokens,
                turn: hog.turn,
              });
            }
          }
        } else {
          buckets.summary += extra;
        }
      }
      const summaryIdx = allHogs.findIndex(
        (h) => h.tool === 'CHECKPOINT' && h.category === 'summary',
      );
      if (buckets.summary >= 50) {
        if (summaryIdx >= 0) {
          allHogs[summaryIdx].tokens = buckets.summary;
          allHogs[summaryIdx].turn = turnNumber;
        } else {
          allHogs.push({
            label: 'Compaction summary',
            detail: 'Compacted conversation context summary',
            tool: 'CHECKPOINT',
            category: 'summary',
            tokens: buckets.summary,
            turn: turnNumber,
          });
        }
      } else if (summaryIdx >= 0) {
        allHogs.splice(summaryIdx, 1);
      }
      pendingCheckpoint = null;
    } else if (prevTurnIdx === -1) {
      buckets.userMessages = Math.min(ctx, est.userMessages);
      buckets.systemPrompt = Math.max(0, ctx - buckets.userMessages);
    } else if (delta >= 0) {
      const totalEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
      const additions = allocateProportionally(delta, est, 'thinking');
      for (const k of DYNAMIC_KEYS) {
        buckets[k] += additions[k];
      }
      const scale = totalEst > 0 ? delta / totalEst : 1;
      readScale = scale;
      for (const hog of pendingHogs) {
        const tokens = Math.round(hog.estTokens * scale);
        if (tokens >= 50) {
          allHogs.push({
            label: hog.label,
            detail: hog.detail,
            tool: hog.tool,
            category: hog.category,
            tokens,
            turn: hog.turn,
          });
        }
      }
    } else {
      // A turn after this phase's unknown model may be that model named, as
      // main read a missing one; only a hand-off makes it another model.
      const sameModel = !prevModel || modelIdentity === prevModel || prevModel === unknownModel;
      // Without a checkpoint only a large shrink of the model's own context
      // means compaction. A small drop is the same conversation (a cold cache
      // on it is an ordinary cache miss, attributed below), and a drop on a
      // hand-off to another model is just that model's smaller context.
      const before = sameModel ? prevCtx : lastCtxByModel.get(ctxKey);
      compacted = before != null && ctx < before * COMPACTION_SHRINK;
      if (compacted) compactBefore = before;
      buckets.systemPrompt = Math.min(buckets.systemPrompt, ctx);
      const rem = Math.max(0, ctx - buckets.systemPrompt);
      const priorNonSys = SCALABLE_KEYS.reduce((acc, k) => acc + buckets[k], 0);
      const nextScaled = allocateProportionally(rem, buckets, 'thinking', SCALABLE_KEYS);
      for (const k of SCALABLE_KEYS) {
        buckets[k] = nextScaled[k];
      }
      if (compacted && priorNonSys > 0) {
        const ratio = rem / priorNonSys;
        for (const hog of allHogs) {
          hog.tokens = Math.round(hog.tokens * ratio);
        }
      }
      if (compacted) {
        deadWeight.reset();
      } else {
        const totalEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
        readScale = totalEst > 0 ? Math.min(1, rem / totalEst) : 0;
      }
    }

    if (compacted) {
      lastTouchCtx = new Map();
      taskMix = emptyTaskMix();
    }
    /** @param {ToolCall} tc @param {(args: ToolCall['args']) => unknown} pathOf */
    const touch = (tc, pathOf) => {
      const key = normalizeFilePath(pathOf(tc?.args));
      if (!key) return;
      const last = lastTouchCtx.get(key);
      if (last != null && ctx > last && repeatDistances.length < MAX_REPEAT_DISTANCES) repeatDistances.push(ctx - last);
      lastTouchCtx.set(key, ctx);
    };
    const compaction = compacted
      ? roi.compacted(turnNumber, compactBefore, ctx, { fromCheckpoint, summaryTokens: checkpointSummary })
      : null;

    // Replay the previous turn's calls in order: a read joins the context,
    // an edit supersedes every earlier read of that file.
    for (let j = 0; j < prevToolCalls.length; j++) {
      const tc = prevToolCalls[j];
      const readOut = readEst.get(j);
      if (readOut) {
        if (readScale > 0) deadWeight.read(tc, Math.round(readOut.tokens * readScale), turnNumber, readOut.step);
        roi.read(tc, Math.round(readOut.tokens * (readScale > 0 ? readScale : 1)), turnNumber);
        touch(tc, readPathArg);
      } else if (EDIT_TOOLS.has(tc?.name)) {
        deadWeight.edit(tc, turnNumber);
        roi.edit(tc, turnNumber);
        touch(tc, editPathArg);
      }
    }
    roi.endTurn(turnNumber);

    const turnModelName = formatModelName(turnModel);
    const turnModelKey = normalizeModelKey(turnModel);
    const turnEffort = extractModelEffort(turnModel);
    const phase = inExecutionPhase ? 'exec' : 'plan';

    // Blame this turn's growth on its tool calls, measured against this
    // model's own previous context: on a hand-off between models (e.g.
    // Orchestrator ↔ executor) the raw delta mostly reflects the other
    // model's context size, not what was added.
    if (!compacted && topContributors == null && prevTurnIdx >= 0) {
      const crossModel = turnModelKey !== prevModelKey;
      const prevOwnCtx = lastCtxByModel.get(ctxKey);
      const ownDelta = crossModel ? (prevOwnCtx != null ? ctx - prevOwnCtx : null) : delta;
      const totalEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
      if (ownDelta != null && ownDelta > 0 && totalEst > 0) {
        // Across a hand-off the delta also spans the other model's turns, so
        // never scale estimates up beyond what was actually read.
        const scale = crossModel ? Math.min(1, ownDelta / totalEst) : ownDelta / totalEst;
        topContributors = rankContributors(pendingHogs, scale);
      }
    }
    const modelPhaseKey = `${turnModelKey}:${phase}`;
    const prevSame = lastByModelPhase.get(modelPhaseKey) || null;
    const prevSameStep = prevSame && prevSame.stepIdx != null ? steps[prevSame.stepIdx] : null;

    const turnTs = step.created_at ? Date.parse(step.created_at) : NaN;
    const hasTurnTs = Number.isFinite(turnTs);
    const turnMs = hasTurnTs ? turnTs : fallbackMtimeMs || 0;

    let turnEndMs = turnMs;
    if (hasTurnTs && i + 1 < steps.length) {
      const nextStep = steps[i + 1];
      const isNextBoundary =
        nextStep.type === 'USER_INPUT' ||
        nextStep.source === 'USER_EXPLICIT' ||
        nextStep.type === 'PLANNER_RESPONSE' ||
        nextStep.type === 'CHECKPOINT';
      if (!isNextBoundary && nextStep.created_at) {
        const nextTs = Date.parse(nextStep.created_at);
        if (Number.isFinite(nextTs) && nextTs >= turnMs) {
          turnEndMs = nextTs;
        }
      }
    }

    let turnGapMs = null;
    let idleMs = null;
    let prevRunMs = 0;
    if (prevSame && hasTurnTs && prevSame.hasTs && turnMs >= prevSame.turnStartMs) {
      turnGapMs = turnMs - prevSame.turnStartMs;
      prevRunMs = prevSame.turnEndMs > prevSame.turnStartMs ? prevSame.turnEndMs - prevSame.turnStartMs : 0;
      idleMs = Math.max(0, turnMs - prevSame.turnEndMs);
    }

    const isIncompleteTurn = typeof step.status === 'string' && step.status !== 'DONE';
    const hasHarnessMessage = between.some(
      (s) => s.type === 'SYSTEM_MESSAGE' || s.type === 'ERROR_MESSAGE',
    );
    const isConsecutiveSameModelPhase =
      prevTurnIdx >= 0 && turnModelKey === prevModelKey && phase === prevPhase;

    const retention = prevSame && prevSame.ctx > 0 ? Math.min(1, Math.max(0, cacheRead / prevSame.ctx)) : 0;
    // Tokens a lost cache made this request pay full price for again: the part
    // of the previous prompt it re-sent uncached. When the context shrank,
    // whatever was dropped from the prompt was never processed again.
    const rebilledTokens = prevSame ? Math.max(0, Math.min(prevSame.ctx, ctx) - cacheRead) : 0;
    const isEffortSwitch = Boolean(
      !compacted &&
        !isIncompleteTurn &&
        !hasHarnessMessage &&
        isConsecutiveSameModelPhase &&
        prevSame &&
        turnEffort &&
        prevSame.effort &&
        turnEffort !== prevSame.effort,
    );
    let selfEviction = false;
    // What visibly changed the prefix since this model's previous turn (computed once, on demand).
    let visibleBreak = null;
    const findBreak = () =>
      (visibleBreak ??= attributeCacheBreak({
        between,
        prevToolCalls: prevSameStep && Array.isArray(prevSameStep.tool_calls) ? prevSameStep.tool_calls : prevToolCalls,
        prevStepIndex: prevSameStep && Number.isFinite(prevSameStep.step_index) ? prevSameStep.step_index : null,
      }));

    if (
      !compacted &&
      !isIncompleteTurn &&
      !hasHarnessMessage &&
      isConsecutiveSameModelPhase &&
      prevSame &&
      turnGapMs !== null &&
      prevSame.ctx >= 4096
    ) {
      if (isEffortSwitch) {
        survivalEvents.push({
          modelKey: turnModelKey,
          effortSwitch: true,
          fromEffort: prevSame.effort,
          toEffort: turnEffort,
          gapMs: turnGapMs,
          idleMs,
          prevRunMs,
          warm: retention >= 0.5,
          retention,
          missedTokens: rebilledTokens,
          observedAtMs: turnMs,
        });
      } else if ((retention >= 0.5 || retention < 0.1) && !(retention < 0.1 && PREFIX_BREAK_KINDS.has(findBreak().kind))) {
        // A miss with a visible prefix change says nothing about how long the
        // cache lives: keep it out of TTL learning and the survival curve.
        const warm = retention >= 0.5;
        selfEviction = Boolean(!warm && prevRunMs >= 45_000 && idleMs !== null && idleMs <= 5_000);
        survivalEvents.push({
          modelKey: turnModelKey,
          effortSwitch: false,
          gapMs: turnGapMs,
          idleMs,
          prevRunMs,
          warm,
          retention,
          missedTokens: warm ? 0 : rebilledTokens,
          selfEviction,
          observedAtMs: turnMs,
        });

        if (turnGapMs >= 15_000) {
          if (warm) {
            ttlObservations.push({
              modelKey: turnModelKey,
              modelName: turnModelName,
              gapMs: turnGapMs,
              warm: true,
              observedAtMs: turnMs,
            });
          } else if (turnGapMs >= 30_000 && !selfEviction) {
            ttlObservations.push({
              modelKey: turnModelKey,
              modelName: turnModelName,
              gapMs: turnGapMs,
              warm: false,
              observedAtMs: turnMs,
            });
          }
        }
      }
    }

    totalCacheRead += cacheRead;
    /** @type {CacheEvent | null} */
    let cacheEvent = null;
    let missUnattributed = false;
    let missedCacheTokens = 0;
    let cacheBreak = null;
    const explainBreak = (/** @type {number} */ missedTokens) => ({ ...findBreak(), missedTokens });
    if (compacted) {
      cacheEvent = 'compacted';
    } else if (prevTurnIdx >= 0 && (turnModelKey !== prevModelKey || phase !== prevPhase)) {
      cacheEvent = 'model_switch';
    } else if (isEffortSwitch && retention < 0.25) {
      cacheEvent = 'effort_switch';
    } else if (
      !isIncompleteTurn &&
      !hasHarnessMessage &&
      prevSame &&
      prevSame.ctx >= 4096 &&
      retention < 0.25
    ) {
      missedCacheTokens = rebilledTokens;
      busts.wastedTokens += missedCacheTokens;
      // Look for a visible prefix change whatever the gap: a skill load or a
      // rewind after a minute is still a mutation, not an expiry.
      if (PREFIX_BREAK_KINDS.has(findBreak().kind)) {
        cacheBreak = explainBreak(missedCacheTokens);
        cacheEvent = 'prefix_mutated';
        busts.prefixMutated += 1;
        breakCauses[cacheBreak.kind] = (breakCauses[cacheBreak.kind] || 0) + 1;
      } else {
        // Classified against the model's TTL once it is known (classifyCacheMisses).
        cacheEvent = 'cache_miss';
        missUnattributed = true;
      }
    } else if (
      !compacted &&
      !isIncompleteTurn &&
      hasHarnessMessage &&
      isConsecutiveSameModelPhase &&
      prevSame &&
      prevSame.ctx >= 4096 &&
      retention < 0.25 &&
      turnGapMs !== null &&
      turnGapMs < 30_000
    ) {
      // Not a bust (the harness rewrote the prompt on purpose), but say why the cache reset.
      cacheBreak = explainBreak(rebilledTokens);
    }

    if (turnModelName) {
      const prevEntry = modelCaches.get(turnModelName);
      modelCaches.set(turnModelName, {
        model: turnModel,
        modelKey: turnModelKey,
        modelName: turnModelName,
        cachedPrefix: cacheRead,
        newInput,
        contextTokens: ctx,
        cacheRate: ctx > 0 ? cacheRead / ctx : 0,
        lastOutput: output,
        totalOutput: (prevEntry?.totalOutput || 0) + output,
        turnCount: (prevEntry?.turnCount || 0) + 1,
        lastTurnMs: turnMs,
        compacted: false,
      });
    }

    if (!isIncompleteTurn) {
      lastCtxByModel.set(ctxKey, ctx);
      lastByModelPhase.set(modelPhaseKey, {
        stepIdx: i,
        ctx,
        turnStartMs: turnMs,
        turnEndMs,
        hasTs: hasTurnTs,
        model: turnModel,
        effort: turnEffort,
        phase,
      });
    }

    turns.push({
      turn: turnNumber,
      stepIndex: Number.isFinite(step.step_index) ? step.step_index : i,
      createdAt: step.created_at || null,
      model: turnModel,
      modelName: turnModelName,
      contextTokens: ctx,
      cacheReadTokens: cacheRead,
      newInputTokens: newInput,
      outputTokens: output,
      deltaTokens: delta,
      cacheRate: ctx > 0 ? cacheRead / ctx : 0,
      compacted,
      cacheEvent,
      ...(missUnattributed ? { missUnattributed } : {}),
      gapMs: turnGapMs,
      missedCacheTokens,
      ...(phase === 'exec' && delegatorTurn ? { delegatedBy: delegatorTurn } : {}),
      ...(topContributors ? { topContributors } : {}),
      ...(compaction ? { compaction } : {}),
      ...(cacheBreak ? { cacheBreak } : {}),
    });

    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) countTaskTool(taskMix, tc);
      for (const tc of step.tool_calls) {
        if (tc?.name === 'exit_plan_mode') {
          if (phase === 'plan') delegatorTurn = turnNumber;
          inExecutionPhase = true;
          usedPlanExecute = true;
        } else if (tc?.name === 'enter_plan_mode') {
          inExecutionPhase = false;
        }
      }
    }

    prevCtx = ctx;
    prevOutput = output;
    prevModel = modelIdentity;
    if (!isIncompleteTurn) {
      prevModelKey = turnModelKey;
      prevPhase = phase;
    }
    prevTurnIdx = i;
  }

  // Edits issued by the latest turn already make earlier reads stale for the next request.
  if (!pendingCheckpoint && prevTurnIdx >= 0 && Array.isArray(steps[prevTurnIdx]?.tool_calls)) {
    for (const tc of steps[prevTurnIdx].tool_calls) {
      if (EDIT_TOOLS.has(tc?.name)) deadWeight.edit(tc);
    }
  }

  const realTurnCount = turns.length;
  const compactedPending = Boolean(pendingCheckpoint);
  if (pendingCheckpoint) {
    const compactedCtx = buckets.systemPrompt + buckets.summary;
    turns.push({
      turn: turns.length + 1,
      stepIndex: pendingCheckpoint.stepIndex,
      createdAt: pendingCheckpoint.createdAt,
      model: '',
      modelName: '',
      contextTokens: compactedCtx,
      cacheReadTokens: 0,
      newInputTokens: compactedCtx,
      outputTokens: pendingCheckpoint.summaryTokens,
      deltaTokens: compactedCtx - pendingCheckpoint.preCompactCtx,
      cacheRate: 0,
      compacted: true,
      isCheckpoint: true,
      cacheEvent: 'compacted',
      gapMs: null,
      missedCacheTokens: 0,
      compaction: {
        beforeTokens: Math.max(0, Math.round(pendingCheckpoint.preCompactCtx || 0)),
        afterTokens: compactedCtx,
        reReadFiles: 0,
        reReadTokens: 0,
        files: [],
        windowTurns: 0,
        windowSize: COMPACTION_ROI_WINDOW,
        pending: true,
      },
    });
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const currentContext = lastTurn ? lastTurn.contextTokens : 0;
  const rawPlannerName = formatModelName(plannerModel);
  const rawExecutorName = usedPlanExecute ? formatModelName(executorModel) : '';
  const isOrchestrated = Boolean(usedPlanExecute && rawPlannerName && rawExecutorName && rawPlannerName !== rawExecutorName);
  const plannerModelName = isOrchestrated ? `Orchestrator (${rawPlannerName})` : rawPlannerName;
  const executorModelName = rawExecutorName;
  if (isOrchestrated) {
    for (const t of turns) {
      if (t.modelName === rawPlannerName) t.modelName = plannerModelName;
    }
    const orchEntry = modelCaches.get(rawPlannerName);
    if (orchEntry) {
      modelCaches.delete(rawPlannerName);
      orchEntry.modelName = plannerModelName;
      modelCaches.set(plannerModelName, orchEntry);
    }
  }
  const modelName = usedPlanExecute
    ? formatHeaderModelName(plannerModel, executorModel, rawModel)
    : formatModelName(rawModel);
  const modelContextLimit =
    usedPlanExecute && plannerModel && executorModel
      ? Math.min(inferModelContextLimit(plannerModel), inferModelContextLimit(executorModel))
      : inferModelContextLimit(rawModel);
  const autoCompactModels = usedPlanExecute && plannerModel && executorModel ? [plannerModel, executorModel] : [rawModel];
  const autoCompacts = autoCompactModels.map((m) => inferAutoCompactLimit(m)).filter(Boolean);
  const autoCompact = autoCompacts.length ? autoCompacts.reduce((a, b) => (b.tokens < a.tokens ? b : a)) : null;

  const lastTurnAt = lastTurn?.createdAt || null;
  const parsedLastMs = lastTurnAt ? Date.parse(lastTurnAt) : NaN;
  const lastTurnMs = Number.isFinite(parsedLastMs) ? parsedLastMs : fallbackMtimeMs || 0;

  const refNowMs = Number.isFinite(parsedLastMs) ? parsedLastMs : fallbackMtimeMs > 0 ? fallbackMtimeMs : Date.now();
  const obsByModel = new Map();
  for (const obs of ttlObservations) {
    const k = obs.modelKey || '';
    let arr = obsByModel.get(k);
    if (!arr) {
      arr = [];
      obsByModel.set(k, arr);
    }
    arr.push(obs);
  }
  const survByModel = new Map();
  for (const ev of survivalEvents) {
    const k = ev.modelKey || '';
    let arr = survByModel.get(k);
    if (!arr) {
      arr = [];
      survByModel.set(k, arr);
    }
    arr.push(ev);
  }
  const ttlProfileForKey = (/** @type {string} */ k) => estimateTtlProfile(obsByModel.get(k) || [], { nowMs: refNowMs });
  const survivalForKey = (/** @type {string} */ k) =>
    buildSurvivalSummary(survByModel.get(k) || [], { excludedCompactions: compactionCount });

  const topHogs = allHogs
    .filter((h) => h.tokens >= 50)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  /** @type {Array<ModelCacheEntry & { ttl: TtlProfile, survival: SurvivalSummary }>} */
  const cacheModels = [];
  const seenCacheModels = new Set();
  const pushCacheModel = (/** @type {string} */ name) => {
    if (!name || seenCacheModels.has(name)) return;
    const entry = modelCaches.get(name);
    if (!entry) return;
    seenCacheModels.add(name);
    cacheModels.push({
      ...entry,
      ttl: ttlProfileForKey(entry.modelKey),
      survival: survivalForKey(entry.modelKey),
    });
  };
  pushCacheModel(plannerModelName);
  pushCacheModel(executorModelName);
  for (const name of modelCaches.keys()) {
    pushCacheModel(name);
  }

  const activeModelKey = normalizeModelKey(rawModel || executorModel || plannerModel);
  const activeTtl =
    (activeModelKey && ttlProfileForKey(activeModelKey)) ||
    (cacheModels.length > 0 ? cacheModels[cacheModels.length - 1].ttl : estimateTtlProfile([], { nowMs: refNowMs }));
  const activeSurvival =
    (activeModelKey && survivalForKey(activeModelKey)) ||
    (cacheModels.length > 0
      ? cacheModels[cacheModels.length - 1].survival
      : buildSurvivalSummary([], { excludedCompactions: compactionCount }));

  // This session's own TTL profile for now; readContextSnapshot re-classifies
  // with the cross-session profile, and the UI with a manual TTL override.
  const classified = classifyCacheMisses(turns, busts, ttlProfileForKey);
  classified.turns.forEach((t, i) => {
    turns[i] = t;
  });
  Object.assign(busts, classified.busts);

  const cost = computeCostSummary(turns);
  const compactionLearning = buildCompactionLearning(turns, {
    model: cost.models[0]?.modelName || '',
    repeatDistances,
  });
  const taskProfile = classifyTaskMix(taskMix);
  const readAmplification = computeReadAmplification(turns);
  const compactionPlan = planCompaction(learnCompactionParams([compactionLearning]), {
    pricing: cost.models[0]?.pricing || null,
    task: taskProfile.kind,
    repeatDistances,
  });

  return {
    hasData: turns.length > 0,
    rawModel,
    modelName,
    plannerModelName,
    executorModelName,
    modelContextLimit,
    autoCompactLimit: autoCompact ? Math.min(autoCompact.tokens, modelContextLimit) : null,
    autoCompactSource: autoCompact?.source || null,
    currentContext,
    compactedPending,
    breakdown: { ...buckets },
    cache: {
      cachedPrefix: lastTurn ? lastTurn.cacheReadTokens : 0,
      newInput: lastTurn ? lastTurn.newInputTokens : 0,
      cacheRate: lastTurn ? lastTurn.cacheRate : 0,
      lastOutput: lastTurn ? lastTurn.outputTokens : 0,
      peakContext,
      totalOutput,
      totalCacheRead,
      busts: { ...busts, causes: breakCauses },
      ttl: activeTtl,
      survival: activeSurvival,
      lastTurnMs,
      compacted: compactedPending,
      models: cacheModels,
    },
    topHogs,
    turnCount: realTurnCount,
    turns,
    ttlObservations,
    survivalEvents,
    compactionCount,
    growth: computeContextGrowth(turns),
    deadWeight: deadWeight.summarize(buckets.files),
    liveReads: deadWeight.live(),
    cost,
    subagentLinks: findSubagentLinks(steps),
    compactionLearning,
    compactionPlan: { ...compactionPlan, taskProfile, readAmplification },
  };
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

/**
 * @param {Array<{ label: string, category: string, estTokens: number }>} hogs
 * @param {number} scale
 * @returns {Contributor[] | null}
 */
function rankContributors(hogs, scale) {
  const ranked = [];
  for (const h of hogs) {
    const tokens = Math.round(h.estTokens * scale);
    if (Number.isFinite(tokens) && tokens >= 50) ranked.push({ label: h.label, category: h.category, tokens });
  }
  if (ranked.length === 0) return null;
  return ranked.sort((a, b) => b.tokens - a.tokens).slice(0, 2);
}

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} [maxEntries]
 */
function setLruCache(map, key, value, maxEntries = MAX_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

/**
 * The per-transcript facts cross-session learning keeps (TTL, survival, compaction, quota spend).
 * @param {string} key
 * @param {ContextSnapshot | null | undefined} snap
 * @param {string} [id]
 */
function learningEntry(key, snap, id = '') {
  /** @type {TurnUsage[]} */
  const turnUsage = [];
  for (const t of snap?.turns || []) {
    if (!t || t.isCheckpoint || !t.model || !t.createdAt) continue;
    const ms = Date.parse(t.createdAt);
    if (!Number.isFinite(ms)) continue;
    turnUsage.push({
      ms,
      model: t.model,
      newIn: t.newInputTokens || 0,
      cacheRead: t.cacheReadTokens || 0,
      out: t.outputTokens || 0,
    });
  }
  return {
    key,
    id,
    observations: snap?.ttlObservations || [],
    survivalEvents: snap?.survivalEvents || [],
    compactionCount: snap?.compactionCount || 0,
    compactionLearning: snap?.compactionLearning || null,
    childIds: (snap?.subagentLinks || []).map((l) => l.id),
    turnUsage,
  };
}

/**
 * The recent transcripts cross-session learning reads, re-listed when the scan
 * is older than CROSS_SESSION_SCAN_TTL_MS, a brain directory changed (a session
 * was added or removed), or `force` (a client's forced refresh).
 */
/**
 * The sibling transcripts cross-session learning reads, from candidates sorted
 * newest first: the CROSS_SESSION_LIMIT most recent of any size, plus older
 * ones of at least CROSS_SESSION_LARGE_BYTES until that many large ones are in.
 * @param {TranscriptCandidate[]} candidates
 * @param {{ limit?: number, largeBytes?: number }} [options]
 */
export function selectLearningCandidates(candidates, { limit = CROSS_SESSION_LIMIT, largeBytes = CROSS_SESSION_LARGE_BYTES } = {}) {
  const out = [];
  let large = 0;
  for (const c of candidates) {
    const isLarge = (Number(c.size) || 0) >= largeBytes;
    if (out.length < limit || (isLarge && large < limit)) {
      out.push(c);
      if (isLarge) large += 1;
    } else if (large >= limit) {
      break;
    }
  }
  return out;
}

/**
 * @param {string[]} dirs
 * @param {ScanOptions} [options]
 * @returns {CrossSessionScan}
 */
function getCrossSessionScan(dirs, { nowMs = Date.now(), force = false } = {}) {
  const dirKey = dirs.join('\0');
  let scanEntry = force ? null : crossSessionScanCache.get(dirKey);

  let currentBrainSigs = null;
  if (scanEntry && nowMs - scanEntry.scannedAtMs < CROSS_SESSION_SCAN_TTL_MS) {
    const sigParts = [];
    for (const d of dirs) {
      const brainDir = join(d, 'brain');
      try {
        sigParts.push(`${brainDir}:${statSync(brainDir).mtimeMs}`);
      } catch {
        // Ignore missing brain directory.
      }
    }
    currentBrainSigs = sigParts.join('|');
    if (currentBrainSigs !== scanEntry.brainSig) {
      scanEntry = null;
    }
  } else {
    scanEntry = null;
  }

  if (!scanEntry) {
    const { candidates, brainSig } = collectTranscriptCandidates(dirs);
    const files = selectLearningCandidates(candidates);
    scanEntry = {
      scannedAtMs: nowMs,
      brainSig,
      files,
      // Stat signature of every listed transcript: changes when a sibling grows.
      filesSig: files.map((f) => `${f.path}:${f.ino}:${f.size}:${f.mtimeMs}`),
    };
    setLruCache(crossSessionScanCache, dirKey, scanEntry);
  }
  return scanEntry;
}

/**
 * A short revision of the sibling transcripts cross-session learning reads (for the ETag).
 * @param {string[]} dirs
 * @param {string} activePath
 * @param {ScanOptions} [opts]
 */
function siblingRevision(dirs, activePath, opts) {
  const scan = getCrossSessionScan(dirs, opts);
  // Order-insensitive: the active session moving to the top is not a change.
  return hashString(scan.filesSig.filter((_, i) => scan.files[i].path !== activePath).sort().join('|'));
}

/**
 * A sibling transcript's entry in the learning cache (marked recently used), else null.
 * @param {TranscriptCandidate} file
 */
function cachedSiblingEntry(file) {
  const fileKey = `v${PARSER_VERSION}:${file.ino}:${file.size}:${file.mtimeMs}`;
  const obsEntry = ttlObsCache.get(file.path);
  if (!obsEntry || obsEntry.key !== fileKey) return null;
  ttlObsCache.delete(file.path);
  ttlObsCache.set(file.path, obsEntry);
  return obsEntry;
}

/**
 * A sibling transcript's learning entry taken from its cached snapshot (and cached), else null (it needs a parse).
 * @param {TranscriptCandidate} file
 */
function snapshotSiblingEntry(file) {
  const fileKey = `v${PARSER_VERSION}:${file.ino}:${file.size}:${file.mtimeMs}`;
  const snapCached = snapshotCache.get(file.path);
  if (!snapCached || snapCached.key !== fileKey) return null;
  const entry = learningEntry(fileKey, snapCached.snapshot, file.id);
  setLruCache(ttlObsCache, file.path, entry, MAX_LEARNING_ENTRIES);
  return entry;
}

/**
 * Read and parse a sibling transcript for its learning entry (the slow path).
 * @param {TranscriptCandidate} file
 */
function parseSiblingEntry(file) {
  const fileKey = `v${PARSER_VERSION}:${file.ino}:${file.size}:${file.mtimeMs}`;
  let entry;
  try {
    const text = readFileSync(file.path, 'utf-8');
    parserStats.siblingParses += 1;
    entry = learningEntry(fileKey, parseTranscript(text, file.size, file.mtimeMs), file.id);
  } catch {
    entry = learningEntry(fileKey, null, file.id);
  }
  setLruCache(ttlObsCache, file.path, entry, MAX_LEARNING_ENTRIES);
  return entry;
}

/**
 * Learning entries for the sibling transcripts in `files` (all but
 * `activePath`), by path. Every entry already in the learning cache is looked
 * up (and so marked recently used) before any is added, so adding one only
 * evicts transcripts outside this selection. Missing entries come from cached
 * snapshots where possible, else from parsing until `deadline` (a
 * `performance.now()` value) passes, after at least `minParses` parses;
 * `pending` counts the ones still waiting.
 * @param {TranscriptCandidate[]} files
 * @param {string} activePath
 * @param {{ deadline?: number, minParses?: number }} [options]
 */
function learnSiblings(files, activePath, { deadline = Infinity, minParses = 0 } = {}) {
  const entries = new Map();
  const missing = [];
  for (const file of files) {
    if (file.path === activePath) continue;
    const entry = cachedSiblingEntry(file);
    if (entry) entries.set(file.path, entry);
    else missing.push(file);
  }
  const unparsed = [];
  for (const file of missing) {
    const entry = snapshotSiblingEntry(file);
    if (entry) entries.set(file.path, entry);
    else unparsed.push(file);
  }
  let parsed = 0;
  for (const file of unparsed) {
    if (parsed >= minParses && performance.now() >= deadline) break;
    entries.set(file.path, parseSiblingEntry(file));
    parsed += 1;
  }
  return { entries, pending: unparsed.length - parsed };
}

/**
 * Parse a batch of the siblings cross-session learning has not seen yet (see `learnSiblings`); returns how many are still waiting.
 * @param {string[]} dirs
 * @param {string} activePath
 * @param {{ deadline?: number, minParses?: number, scanOpts?: ScanOptions }} [options]
 */
function warmSiblingLearning(dirs, activePath, { deadline = Infinity, minParses = 0, scanOpts = {} } = {}) {
  return learnSiblings(getCrossSessionScan(dirs, scanOpts).files, activePath, { deadline, minParses }).pending;
}

/**
 * `scanOpts.parseMissing: false` leaves out siblings not parsed yet (budgeted
 * callers warm them separately with `warmSiblingLearning`).
 * @param {string[]} dirs
 * @param {string} activePath
 * @param {string} activeKey
 * @param {ContextSnapshot} activeSnapshot
 * @param {ScanOptions} [scanOpts]
 */
function getCrossSessionCacheLearning(dirs, activePath, activeKey, activeSnapshot, scanOpts = {}) {
  const activeEntry = learningEntry(activeKey, activeSnapshot);
  const activeObservations = activeEntry.observations;
  const activeSurvivalEvents = activeEntry.survivalEvents;
  const activeCompactions = activeEntry.compactionCount;

  // The caller's clock (readContextSnapshot's nowMs) also ages TTL observations.
  const nowMs = Number.isFinite(scanOpts.nowMs) ? scanOpts.nowMs : Date.now();
  const scanEntry = getCrossSessionScan(dirs, scanOpts);

  const obsByModel = new Map();
  const survByModel = new Map();
  let totalCompactions = activeCompactions || 0;

  /**
   * @template {{ modelKey?: string }} T
   * @param {Map<string, T[]>} map
   * @param {T[] | undefined} items
   */
  const pushGrouped = (map, items) => {
    for (const item of items || []) {
      const k = item?.modelKey || '';
      if (!k) continue;
      let arr = map.get(k);
      if (!arr) {
        arr = [];
        map.set(k, arr);
      }
      arr.push(item);
    }
  };

  pushGrouped(obsByModel, activeObservations);
  pushGrouped(survByModel, activeSurvivalEvents);
  const siblings = [];

  const parseMissing = scanOpts.parseMissing !== false;
  const { entries } = learnSiblings(scanEntry.files, activePath, parseMissing ? {} : { deadline: -Infinity });
  // Cached after the siblings were looked up, so it only evicts a transcript outside the selection.
  setLruCache(ttlObsCache, activePath, activeEntry, MAX_LEARNING_ENTRIES);
  for (const file of scanEntry.files) {
    const obsEntry = entries.get(file.path);
    if (!obsEntry) continue;
    pushGrouped(obsByModel, obsEntry.observations);
    pushGrouped(survByModel, obsEntry.survivalEvents);
    totalCompactions += obsEntry.compactionCount || 0;
    siblings.push({ ...obsEntry, id: file.id });
  }

  // Subagent transcripts run their own harness (smaller windows, early
  // compactions): keep them out of the main-session compaction model.
  const childIds = new Set([...activeEntry.childIds, ...siblings.flatMap((e) => e.childIds || [])]);
  const learnings = [
    activeEntry.compactionLearning,
    ...siblings.filter((e) => !childIds.has(e.id)).map((e) => e.compactionLearning),
  ];

  return {
    compactionParams: learnCompactionParams(learnings),
    turnUsages: [...(activeEntry.turnUsage || []), ...siblings.flatMap((e) => e.turnUsage || [])],
    profileForKey: (/** @type {string} */ modelKey) => estimateTtlProfile(obsByModel.get(modelKey) || [], { nowMs }),
    survivalForKey: (/** @type {string} */ modelKey) =>
      buildSurvivalSummary(survByModel.get(modelKey) || [], { excludedCompactions: totalCompactions }),
  };
}

/**
 * @param {ContextSnapshot} snapshot
 * @param {string} activePath
 * @param {string} activeKey
 * @param {string[]} dirs
 * @param {{ planPricing?: Partial<ModelPricing> | null, scanOpts?: ScanOptions }} [options]
 */
function enrichSnapshotTtl(snapshot, activePath, activeKey, dirs, { planPricing = null, scanOpts = {} } = {}) {
  const { ttlObservations, survivalEvents, compactionCount, compactionLearning, liveReads, ...publicSnap } = snapshot;
  const { profileForKey, survivalForKey, compactionParams, turnUsages } = getCrossSessionCacheLearning(dirs, activePath, activeKey, snapshot, scanOpts);
  const ownPlan = publicSnap.compactionPlan || /** @type {Partial<ContextSnapshot['compactionPlan']>} */ ({});
  const compactionPlan = {
    ...planCompaction(compactionParams, { task: ownPlan.taskProfile?.kind || 'mixed', pricing: planPricing }),
    taskProfile: ownPlan.taskProfile,
    readAmplification: ownPlan.readAmplification ?? null,
  };
  const models = (publicSnap.cache?.models || []).map((m) => ({
    ...m,
    ttl: m.modelKey ? profileForKey(m.modelKey) : m.ttl,
    survival: m.modelKey ? survivalForKey(m.modelKey) : m.survival,
  }));
  const activeKeyNorm = normalizeModelKey(publicSnap.rawModel);
  const activeModelEntry = models.find((m) => m.modelKey === activeKeyNorm);
  const activeTtl =
    activeModelEntry?.ttl ||
    (activeKeyNorm ? profileForKey(activeKeyNorm) : null) ||
    (models.length > 0 ? models[models.length - 1].ttl : publicSnap.cache?.ttl);
  const activeSurvival =
    activeModelEntry?.survival ||
    (activeKeyNorm ? survivalForKey(activeKeyNorm) : null) ||
    (models.length > 0 ? models[models.length - 1].survival : publicSnap.cache?.survival);

  const classified = classifyCacheMisses(
    publicSnap.turns || [],
    publicSnap.cache?.busts || /** @type {Partial<ContextSnapshot['cache']['busts']>} */ ({}),
    profileForKey,
  );

  return {
    ...publicSnap,
    turns: classified.turns,
    compactionPlan,
    turnUsages,
    cache: {
      ...publicSnap.cache,
      busts: classified.busts,
      ttl: activeTtl,
      survival: activeSurvival,
      models,
    },
  };
}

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
function subagentSignature(links, dirs) {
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
 * @param {ReturnType<typeof findSubagentLinks>} [links]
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

/**
 * @param {string} str
 */
function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * @param {PricingOverrides | null | undefined} pricing
 */
function pricingSignature(pricing) {
  const keys = Object.keys(pricing || {});
  if (!keys.length) return '';
  return hashString(JSON.stringify(keys.sort().map((k) => [k, pricing[k]])));
}

/**
 * Read and cache a conversation's context snapshot, returning `{ unchanged: true }`
 * when the client's `etag` matches the current file stat key (plus the stat of
 * every linked subagent transcript, the pricing in use, and a revision of the
 * sibling transcripts cross-session learning reads). An empty `etag` (forced
 * refresh) re-lists the siblings instead of trusting the cached scan.
 * `nowMs` is the clock for the sibling scan's freshness (for tests).
 *
 * `pricing`: $/MTok overrides (see `normalizePricingOverrides`); defaults to
 * `loadPricingOverrides()`.
 *
 * `siblingBudgetMs`: how long one call may spend parsing other recent
 * transcripts for cross-session learning (TTL, survival, compaction priors).
 * By default every sibling is parsed before returning. With a budget, the
 * active session is served at once and siblings are learned a batch per call;
 * `learningPending` counts the ones still waiting, and the etag changes as
 * they land so a polling client picks up the refined numbers.
 * @param {string} conversationId
 * @param {{
 *   etag?: string, appDataDirs?: string[], pricing?: PricingOverrides, nowMs?: number,
 *   siblingBudgetMs?: number, accountUsage?: any, quotaOverrides?: object,
 * }} [options]
 */
export function readContextSnapshot(
  conversationId,
  { etag = '', appDataDirs, pricing, nowMs = Date.now(), siblingBudgetMs = Infinity, accountUsage, quotaOverrides } = {},
) {
  // The sibling budget counts from the start of the call, so time spent
  // parsing the active transcript uses it up first.
  const deadline = performance.now() + Math.max(0, siblingBudgetMs);
  const dirs = appDataDirs || findAppDataDirs();
  const found = findTranscriptFile(conversationId, dirs);
  if (!found) {
    return { conversationId, etag: 'empty', hasData: false };
  }
  const prices = pricing === undefined ? loadPricingOverrides() : normalizePricingOverrides(pricing);
  const usage = accountUsage !== undefined ? accountUsage : getCachedAccountUsage();
  const qOverrides = quotaOverrides !== undefined ? normalizeQuotaOverrides(quotaOverrides) : loadQuotaOverrides();

  const { path, stat } = found;
  const key = `v${PARSER_VERSION}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = snapshotCache.get(path);
  let snapshot;
  if (cached && cached.key === key) {
    snapshotCache.delete(path);
    snapshotCache.set(path, cached);
    snapshot = cached.snapshot;
  }
  // An empty etag is a forced refresh: re-list sibling transcripts now rather
  // than trust a scan up to CROSS_SESSION_SCAN_TTL_MS old.
  const scanOpts = { nowMs, force: etag === '' };
  const budgeted = Number.isFinite(siblingBudgetMs);
  // A call that just parsed the active transcript returns without touching
  // siblings once over budget; otherwise it learns at least one, so polling
  // always makes progress.
  const warm = (/** @type {boolean} */ parsedActive) =>
    budgeted ? warmSiblingLearning(dirs, path, { deadline, minParses: parsedActive ? 0 : 1, scanOpts }) : 0;
  const qSig = quotaOverridesSignature(qOverrides);
  // A window reset changes the balance shown even without a new reading.
  const passedReset = lastPassedQuotaReset(usage, nowMs);
  const usageSig = [usage?.fetchedAtMs ? `u${usage.fetchedAtMs}` : '', passedReset ? `r${passedReset}` : '', qSig ? `q${qSig}` : '']
    .filter(Boolean)
    .join('|');
  /** @param {{ subagentLinks?: Array<{ id: string }> } | null | undefined} snap @param {number} pending */
  const fullEtag = (snap, pending) => {
    const extra = [
      pricingSignature(prices),
      usageSig,
      snap?.subagentLinks?.length ? subagentSignature(snap.subagentLinks, dirs) : '',
      // Other sessions' learning (TTL, compactions) changes this one's numbers.
      `s${siblingRevision(dirs, path, scanOpts)}`,
      pending > 0 ? `learn${pending}` : '',
    ]
      .filter(Boolean)
      .join('|');
    return `${key}|${extra}`;
  };
  let pending;
  if (snapshot) {
    pending = warm(false);
    if (etag && etag === fullEtag(snapshot, pending)) {
      return { conversationId, unchanged: true, etag };
    }
  } else {
    snapshot = analyzeTranscriptSteps(readTranscriptSteps(path, stat), stat.size, stat.mtimeMs);
    setLruCache(snapshotCache, path, { key, snapshot });
    pending = warm(true);
  }
  const nextEtag = fullEtag(snapshot, pending);
  if (etag && etag === nextEtag) {
    return { conversationId, unchanged: true, etag: nextEtag };
  }

  const cost = Object.keys(prices).length
    ? computeCostSummary(snapshot.turns, { overrides: prices })
    : snapshot.cost;
  // The compaction plan is priced at the model that costs the most.
  const { subagentLinks, turnUsages, ...rest } = enrichSnapshotTtl(snapshot, path, key, dirs, {
    planPricing: cost?.models?.[0]?.pricing || null,
    scanOpts: { nowMs, parseMissing: !budgeted },
  });
  const calPath = quotaCalibrationPath(dirs);
  const { quota, nextCalibration } = computeQuotaSummary({
    cost,
    turnUsages,
    prices,
    accountUsage: usage,
    quotaOverrides: qOverrides,
    calibration: loadQuotaCalibration(calPath),
    nowMs,
    learningPending: pending,
  });
  if (nextCalibration) saveQuotaCalibration(calPath, nextCalibration);
  const costWithQuota = cost && quota ? { ...cost, quota } : cost;
  const subagents = summarizeSubagents(subagentLinks, { appDataDirs: dirs, pricing: prices });
  return {
    conversationId,
    etag: nextEtag,
    learningPending: pending,
    ...rest,
    cost: costWithQuota,
    subagents,
  };
}

/**
 * Analyze a transcript file directly by path, applying pricing overrides and
 * linked subagent rollups. Returns null if the path does not exist or is not a file.
 * @param {string} filePath
 * @param {{ appDataDirs?: string[], env?: NodeJS.ProcessEnv, home?: string, etag?: string, stripInternal?: boolean }} [options]
 */
export function readDirectTranscriptSnapshot(
  filePath,
  { appDataDirs = [], env = process.env, home = homedir(), etag = '', stripInternal = false } = {},
) {
  const resolved = resolve(filePath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const directEtag = `direct:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  if (etag && etag === directEtag) {
    return { unchanged: true, etag: directEtag };
  }
  const steps = readTranscriptSteps(resolved, stat);
  const snap = analyzeTranscriptSteps(steps, stat.size, stat.mtimeMs);
  const prices = loadPricingOverrides({ env, home });
  const cost = Object.keys(prices).length
    ? computeCostSummary(snap.turns, { overrides: prices })
    : snap.cost;
  const inferredDir = appDataDirFromTranscriptPath(resolved);
  const subDirs = inferredDir ? [inferredDir, ...appDataDirs.filter((d) => d !== inferredDir)] : appDataDirs;
  const subagents = summarizeSubagents(snap.subagentLinks || findSubagentLinks(steps), {
    appDataDirs: subDirs,
    pricing: prices,
  });
  /** @type {Partial<ContextSnapshot>} */
  let outSnap = snap;
  if (stripInternal) {
    const { compactionLearning, ttlObservations, survivalEvents, compactionCount, subagentLinks, liveReads, ...publicSnap } = snap;
    outSnap = publicSnap;
  }
  return { ...outSnap, etag: directEtag, cost, subagents };
}
