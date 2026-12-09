// @ts-check
// Reading transcript JSONL: incremental reads, step validation, token counts.

import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { PARSER_VERSION, onClearParserCaches } from './state.mjs';

/** @typedef {import('./types.mjs').TranscriptStep} TranscriptStep */
/** @typedef {import('./types.mjs').DynamicKey} DynamicKey */

export const ID_RE = /^[0-9a-f-]{8,}$/i;

/** @type {DynamicKey[]} */
export const DYNAMIC_KEYS = [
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
export const SCALABLE_KEYS = [...DYNAMIC_KEYS, 'summary'];

// Antigravity wraps what the user typed in <USER_REQUEST> and appends blocks of
// its own after it (<ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>, ...). Title
// from the request alone when it is there, so a block Antigravity adds later
// can't leak into titles.
/**
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanUserPromptTitle(raw) {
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

// Far above any real context window, low enough that sums over a session stay finite.
const MAX_STEP_TOKENS = 1e12;

/** Context kept by a turn whose drop counts as a compaction (under 70% of before). */
export const COMPACTION_SHRINK = 0.7;

/**
 * A transcript token count as a finite, non-negative number (0 when absent or junk).
 * @param {unknown} v
 * @returns {number}
 */
export function tokenCount(v) {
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
export function parseJsonLines(text, into = []) {
  for (const line of text.split('\n')) {
    const obj = parseJsonLine(line);
    if (obj) into.push(obj);
  }
  return into;
}

export const NEWLINE = 0x0a;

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

export const lineCache = new Map();

export const parserStats = { fullReads: 0, incrementalReads: 0, siblingParses: 0 };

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
export function readBytes(fd, position, length) {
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

onClearParserCaches(() => {
  lineCache.clear();
  parserStats.fullReads = 0;
  parserStats.incrementalReads = 0;
  parserStats.siblingParses = 0;
  droppedStepFields = {};
});
