// @ts-check
// Finding sessions on disk: titles, subagent children, paging for the session picker.

import { closeSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PARSER_VERSION, childIdCache, onClearParserCaches, setLruCache, snapshotCache, ttlObsCache } from './state.mjs';
import { ID_RE, NEWLINE, cleanUserPromptTitle, lineCache, parseJsonLines, readBytes, readTranscriptSteps } from './transcript.mjs';
import { findSubagentLinks } from './tools.mjs';
import { systemMessageInner } from './prompt-cache.mjs';
import { findAppDataDirs } from './platform.mjs';

/** @typedef {import('./types.mjs').TranscriptCandidate} TranscriptCandidate */
/** @typedef {import('./types.mjs').SessionLike} SessionLike */
/** @typedef {import('./types.mjs').ConversationEntry} ConversationEntry */

export const CROSS_SESSION_LIMIT = 40;

const TITLE_READ_BYTES = 32_768;
// A first prompt with a pasted log or file can be far longer than that.
const TITLE_MAX_BYTES = 4_194_304;
// A prompt step cut off mid-line. Quotes inside a step's text are escaped, so
// a tool result that quotes a transcript doesn't match.
const CUT_PROMPT_RE = /"type":\s*"USER_INPUT"|"source":\s*"USER_EXPLICIT"/;

/**
 * Extract a concise title from the first user prompt in a transcript file. Reads
 * 32KB, and further only to finish a prompt that is cut off there (at most 4MB).
 * @param {string} filePath
 * @returns {string}
 */
export function extractConversationTitle(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    let buf = readBytes(fd, 0, TITLE_READ_BYTES);
    const cut = buf.subarray(buf.lastIndexOf(NEWLINE) + 1);
    if (buf.length === TITLE_READ_BYTES && CUT_PROMPT_RE.test(cut.toString('utf-8'))) {
      const parts = [buf];
      for (let pos = buf.length; pos < TITLE_MAX_BYTES; ) {
        const more = readBytes(fd, pos, TITLE_READ_BYTES);
        parts.push(more);
        pos += more.length;
        if (more.length < TITLE_READ_BYTES || more.includes(NEWLINE)) break;
      }
      buf = Buffer.concat(parts);
    }
    for (const line of buf.toString('utf-8').split('\n')) {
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
export function collectTranscriptCandidates(appDataDirs) {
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
export function openingSender(c) {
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
export function cachedConversationTitle(c) {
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

const SESSION_PAGE_SIZE = 20;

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

onClearParserCaches(() => {
  openerCache.clear();
  knownChildIds.clear();
});
