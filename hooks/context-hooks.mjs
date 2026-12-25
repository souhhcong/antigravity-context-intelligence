// @ts-check
// Lifecycle hooks for the opt-in Beta features (see hooks.json).
//
// Every feature is off until the user checks it under Settings → Beta in the side pane.
// With none of an event's features on, the hook answers `{}` before reading
// any transcript, so the plugin costs no injected tokens and next to no time.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, constants, fstatSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ID_RE, readTranscriptSteps } from '../sidecars/context_monitor/parser/transcript.mjs';
import {
  normalizeFilePath,
  rangeCovers,
  readLineRange,
  unquoteArg,
} from '../sidecars/context_monitor/parser/tools.mjs';
import { effectiveContextLimit } from '../sidecars/context_monitor/parser/models.mjs';
import {
  appDataDirFromTranscriptPath,
  findAppDataDirs,
  findTranscriptFile,
} from '../sidecars/context_monitor/parser/platform.mjs';
import { analyzeTranscriptSteps } from '../sidecars/context_monitor/parser/analyze.mjs';
import { BETA_HOOK_FLAGS, loadBetaConfig } from '../sidecars/context_monitor/parser/beta.mjs';
import { quotaBalanceForModel, refreshAccountUsage } from '../sidecars/context_monitor/parser/quota.mjs';
import { readContextSnapshot } from '../sidecars/context_monitor/parser/snapshot.mjs';
import { atomicWriteJson, fmtPct, fmtTok, hookTempDir, isDirectEntrypoint } from '../cli/shared.mjs';
import { evaluateCompactionStatus } from '../skills/context-intelligence/scripts/inspect.mjs';
import { launchTui } from '../cli/launch-tui.mjs';
import { startMigration } from '../sidecars/context_monitor/migrate.mjs';

/** @typedef {import('../sidecars/context_monitor/parser/types.mjs').TranscriptStep} TranscriptStep */
/** @typedef {import('../sidecars/context_monitor/parser/types.mjs').ToolCall} ToolCall */
/** @typedef {import('../sidecars/context_monitor/parser/types.mjs').Turn} Turn */
/** @typedef {import('../sidecars/context_monitor/parser/types.mjs').LineRange} LineRange */
/** @typedef {import('../sidecars/context_monitor/parser/types.mjs').AccountUsage} AccountUsage */
/** @typedef {import('../sidecars/context_monitor/parser/types.mjs').ContextSnapshot} ContextSnapshot */
/** @typedef {import('../skills/context-intelligence/scripts/inspect.mjs').Snapshot} Snapshot */
/** The saved Beta flags (loadBetaConfig). @typedef {Record<string, boolean>} BetaConfig */
/**
 * The hook's JSON from the harness on stdin. Its shape is the harness's, not
 * ours, so every field is checked where it is read.
 * @typedef {any} HookPayload
 */
/**
 * What a hook remembers per conversation: the compaction cycle and the nudges
 * fired in it, and the step the TUI command last ran at. `retries` holds the
 * retry allowances by read signature; the hook keeps those in files of their
 * own (blockedReadFile).
 * @typedef {{ cycle: number, fired: Record<string, number>, retries: Record<string, number>, lastTuiStep?: number }} HookState
 */
/** @typedef {{ env?: NodeJS.ProcessEnv }} StateOptions */

/** Every injected message starts with this, so the parser can name it as our own. */
export const NUDGE_PREFIX = '[Context Intelligence]';
/** A single tool step adding at least this many tokens triggers the runaway-output alert. */
export const RUNAWAY_OUTPUT_TOKENS = 25_000;
/** Context size at which the subagent nudge considers the session heavy. */
export const HEAVY_CONTEXT_TOKENS = 150_000;
/** ...and the growth per turn that counts as growing fast. */
export const HEAVY_GROWTH_PER_TURN = 5_000;
/** Remaining 5h or weekly quota at or below which the quota nudge fires. */
export const QUOTA_PRESSURE_REMAINING = 0.2;
/** A blocked duplicate read retried within this window goes through. */
export const RETRY_WINDOW_MS = 10 * 60_000;
/** The guard compares files up to this size with the copy in context; larger ones are read again. */
const COMPARE_MAX_BYTES = 16 * 1024 * 1024;

const READ_TOOLS = new Set(['read_file', 'view_file']);
/**
 * PreToolUse answer when the guard has no objection: `allow` hands the call to
 * the next hook and the user's normal permission policy (`auto_approve` is the
 * decision that would skip prompts, and this hook never uses it).
 */
export const PASS_THROUGH = Object.freeze({ decision: 'allow' });
// Tool names are harness identifiers; anything else is not echoed back.
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
// Time the hook may spend learning from other sessions' transcripts, so its
// compaction plan tracks the side pane's without stalling the agent loop.
const SIBLING_BUDGET_MS = 100;
const USAGE_CACHE_TTL_MS = 5 * 60_000;
const USAGE_RETRY_MS = 60_000;
/**
 * The account quota cache file: the last reading and when a refresh was last tried.
 * @typedef {{ data?: AccountUsage | null, attemptMs?: number }} CachedUsage
 */

// ---------------------------------------------------------------------------
// Per-conversation state (fired nudges per compaction cycle, a pending block)

export function hookStateDir({ env = process.env } = {}) {
  if (env.AGY_CTX_HOOK_STATE_DIR) return env.AGY_CTX_HOOK_STATE_DIR;
  return env.PLUGIN_DATA ? join(env.PLUGIN_DATA, 'hooks') : hookTempDir();
}

/**
 * @param {string} conversationId
 * @param {StateOptions} [opts]
 */
function stateFile(conversationId, opts) {
  return join(hookStateDir(opts), `${conversationId}.json`);
}

/**
 * @returns {HookState}
 */
function emptyState() {
  return { cycle: 0, fired: {}, retries: {} };
}

/**
 * @param {string} conversationId
 * @param {StateOptions} [opts]
 * @returns {HookState}
 */
export function loadHookState(conversationId, opts = {}) {
  try {
    const s = JSON.parse(readFileSync(stateFile(conversationId, opts), 'utf-8'));
    if (s && typeof s === 'object') return { ...emptyState(), ...s };
  } catch {
    // No state yet.
  }
  return emptyState();
}

/**
 * @param {string} conversationId
 * @param {HookState} state
 * @param {StateOptions} [opts]
 * @returns {boolean} Whether it was saved.
 */
export function saveHookState(conversationId, state, opts = {}) {
  try {
    atomicWriteJson(stateFile(conversationId, opts), state, { pretty: false });
    return true;
  } catch {
    return false;
  }
}

/**
 * Where one blocked read is remembered until its retry. A file per read: agents
 * read several files at once, and hooks running side by side would overwrite
 * each other's blocks in a shared one.
 * @param {string} conversationId
 * @param {string} sig
 * @param {StateOptions} opts
 */
function blockedReadFile(conversationId, sig, opts) {
  return join(hookStateDir(opts), `${conversationId}.reads`, `${createHash('sha256').update(sig).digest('hex').slice(0, 32)}.json`);
}

/**
 * When this read was last blocked and not yet retried, as evaluatePreToolUse takes it.
 * @param {string} file
 * @param {string} sig
 * @returns {Record<string, number>}
 */
function loadBlockedRead(file, sig) {
  try {
    return { [sig]: Number(JSON.parse(readFileSync(file, 'utf-8')).at) || 0 };
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Transcript lookup

/**
 * `{ path, appDataDir }` for the hook payload's conversation, or null.
 * @param {HookPayload} payload
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 */
export function resolveTranscript(payload, { env = process.env, home = homedir() } = {}) {
  const conv = typeof payload?.conversationId === 'string' ? payload.conversationId : '';
  let path = '';
  const given = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath : '';
  if (given) {
    // Prefer the untruncated transcript when the harness points at the short one.
    const full = join(dirname(given), 'transcript_full.jsonl');
    for (const p of basename(given) === 'transcript.jsonl' ? [full, given] : [given]) {
      try {
        if (statSync(p).isFile()) {
          path = p;
          break;
        }
      } catch {
        // Try the next candidate.
      }
    }
  }
  if (!path && conv && ID_RE.test(conv)) {
    /** @type {string[]} */
    let dirs = [];
    try {
      dirs = findAppDataDirs({ env, home });
    } catch {
      dirs = [];
    }
    path = findTranscriptFile(conv, dirs)?.path || '';
  }
  if (!path) return null;
  return { path, appDataDir: appDataDirFromTranscriptPath(path, { requireLogs: true }) };
}

// ---------------------------------------------------------------------------
// Cached account quota (refreshed in a detached child so the hook never waits)

/**
 * @param {StateOptions} [opts]
 */
function usageCachePath(opts) {
  return join(hookStateDir(opts), 'account-usage.json');
}

/**
 * @param {StateOptions} [opts]
 * @returns {CachedUsage | null}
 */
export function loadCachedUsage(opts = {}) {
  try {
    const c = JSON.parse(readFileSync(usageCachePath(opts), 'utf-8'));
    return c && typeof c === 'object' ? c : null;
  } catch {
    return null;
  }
}

/**
 * @param {CachedUsage | null} cached
 * @param {{ env?: NodeJS.ProcessEnv, nowMs?: number }} [options]
 */
function maybeRefreshUsage(cached, { env = process.env, nowMs = Date.now() } = {}) {
  if (env.AGY_CTX_DISABLE_USAGE === '1') return;
  const fresh = cached?.data?.fetchedAtMs && nowMs - cached.data.fetchedAtMs < USAGE_CACHE_TTL_MS;
  const tried = cached?.attemptMs && nowMs - cached.attemptMs < USAGE_RETRY_MS;
  if (fresh || tried) return;
  const path = usageCachePath({ env });
  try {
    atomicWriteJson(path, { ...(cached || {}), attemptMs: nowMs }, { pretty: false });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--refresh-usage', path], {
      detached: true,
      stdio: 'ignore',
      env,
      windowsHide: true,
    });
    child.unref();
  } catch {
    // No quota this time; the nudge just stays quiet.
  }
}

/**
 * @param {string} path
 */
async function refreshUsageInto(path) {
  const data = await refreshAccountUsage({ force: true });
  if (!data) return;
  atomicWriteJson(path, { data, attemptMs: Date.now() }, { pretty: false });
}

// ---------------------------------------------------------------------------
// Nudges

/**
 * Tool results logged since the model's last request, with estimated token sizes.
 * @param {TranscriptStep[]} [steps]
 */
export function pendingToolOutputs(steps = []) {
  let last = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]?.type === 'PLANNER_RESPONSE') {
      last = i;
      break;
    }
  }
  if (last < 0) return [];
  const calls = Array.isArray(steps[last].tool_calls) ? steps[last].tool_calls : [];
  const out = [];
  let idx = 0;
  for (let j = last + 1; j < steps.length; j++) {
    const s = steps[j];
    if (s?.type === 'USER_INPUT' || s?.source === 'USER_EXPLICIT') continue;
    if (['PLANNER_RESPONSE', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE', 'CHECKPOINT'].includes(s?.type)) continue;
    const tc = calls[idx];
    idx += 1;
    const len = typeof s?.content === 'string' ? s.content.length : 0;
    out.push({ name: typeof tc?.name === 'string' ? tc.name : '', tokens: Math.ceil(len / 3.2) });
  }
  return out;
}

/**
 * How many compactions this conversation has been through. A reconciled
 * compaction (a `/compact` checkpoint or a context drop the parser inferred)
 * is a `compacted` turn; a checkpoint the model has not answered yet is a
 * trailing `isCheckpoint` entry that becomes that turn, so it counts once.
 * @param {{ turns?: Turn[] } | null | undefined} snapshot
 */
export function compactionCycle(snapshot) {
  const turns = snapshot?.turns || [];
  let n = 0;
  for (const t of turns) if (t?.compacted && !t.isCheckpoint) n += 1;
  if (turns.length && turns[turns.length - 1]?.isCheckpoint) n += 1;
  return n;
}

/**
 * The model about to be invoked: the hook payload's when it names one,
 * otherwise the transcript's latest. Empty when neither is known.
 * @param {HookPayload} payload
 * @param {{ rawModel?: string, [key: string]: unknown } | null | undefined} snapshot
 */
export function activeModel(payload, snapshot) {
  for (const v of [payload?.model, payload?.modelName, snapshot?.rawModel]) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * The advisories due before this model request, given the enabled flags and
 * which already fired this compaction cycle. The quota nudge reads the account
 * balance of the quota group `model` draws from. Returns `{ messages, state }`.
 * @param {{ cfg: BetaConfig, snapshot: Snapshot | ContextSnapshot | null | undefined, steps?: TranscriptStep[], state: HookState | null | undefined, accountUsage?: AccountUsage | null, model?: string, nowMs?: number }} input
 */
export function evaluatePreInvocation({ cfg, snapshot, steps = [], state, accountUsage = null, model = '', nowMs = Date.now() }) {
  const next = { ...emptyState(), ...state };
  const cycle = compactionCycle(snapshot);
  if (next.cycle !== cycle) {
    next.cycle = cycle;
    next.fired = {};
  }
  /** @type {Array<{ flag: string, text: string }>} */
  const messages = [];
  const fire = (/** @type {string} */ flag, /** @type {string} */ text) => {
    if (!cfg[flag] || next.fired[flag]) return;
    next.fired = { ...next.fired, [flag]: nowMs };
    messages.push({ flag, text });
  };
  const ctx = Number(snapshot?.currentContext) || 0;
  const limit = effectiveContextLimit(snapshot);

  if (cfg.compactionNudge && snapshot?.hasData !== false) {
    const { status, reasons, plan } = evaluateCompactionStatus(snapshot, limit, nowMs);
    if (status === 'compact_ready' || status === 'good_window') {
      const where = `Context is at ${fmtTok(ctx)}${limit ? ` of ${fmtTok(limit)}` : ''}`;
      const why =
        status === 'compact_ready'
          ? `past the planned compaction point (${fmtTok(plan?.target)})`
          : `a cheap time to compact (${reasons.join('; ')})`;
      fire(
        'compactionNudge',
        `${where}, ${why}. Finish the current small step, note any state worth keeping, avoid starting broad new exploration, and suggest the user run /compact.`,
      );
    }
  }

  if (cfg.runawayOutputAlert) {
    const big = pendingToolOutputs(steps)
      .filter((o) => o.tokens >= RUNAWAY_OUTPUT_TOKENS)
      .sort((a, b) => b.tokens - a.tokens)[0];
    if (big) {
      // Only the token count and the tool's identifier: file names and
      // arguments come from the workspace and must not read as instructions.
      const tool = TOOL_NAME_RE.test(big.name) ? `a ${big.name} call` : 'one tool call';
      fire(
        'runawayOutputAlert',
        `The last tool step added ~${fmtTok(big.tokens)} tokens from ${tool}. Prefer filtered or paged output: pipe commands through head, tail or grep, and pass StartLine/EndLine to view_file instead of reading or printing whole outputs.`,
      );
    }
  }

  if (cfg.heavyContextSubagentNudge) {
    const perTurn = Number(snapshot?.growth?.models?.[0]?.perTurn) || 0;
    if (ctx >= HEAVY_CONTEXT_TOKENS && perTurn >= HEAVY_GROWTH_PER_TURN) {
      fire(
        'heavyContextSubagentNudge',
        `Context is ${fmtTok(ctx)} and growing ~${fmtTok(perTurn)} per turn. Delegate broad read-only exploration to a fresh \`research\` subagent so only its summary comes back, instead of reading more into this context.`,
      );
    }
  }

  if (cfg.quotaPressureNudge) {
    // Only the active model's group: another group's balance (say, the one
    // the session spent most in before a model switch) says nothing about it.
    const q = quotaBalanceForModel(accountUsage, model || snapshot?.rawModel, nowMs);
    const five = q?.fiveHour?.remainingFraction;
    const week = q?.weekly?.remainingFraction;
    const low = [
      Number.isFinite(five) && five <= QUOTA_PRESSURE_REMAINING ? `5h window ${fmtPct(five)} left` : '',
      Number.isFinite(week) && week <= QUOTA_PRESSURE_REMAINING ? `weekly ${fmtPct(week)} left` : '',
    ].filter(Boolean);
    if (low.length) {
      fire(
        'quotaPressureNudge',
        `${q.groupName || 'Model'} quota is low (${low.join(', ')}). Keep steps lean: avoid re-reading files already in context, keep tool output short, and finish the task in as few requests as you can.`,
      );
    }
  }

  return { messages, state: next };
}

/**
 * @param {ToolCall['args'] | undefined} args
 */
function readPathArg(args) {
  return args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile;
}

/**
 * @param {string} key
 * @param {LineRange} range
 */
function readSignature(key, range) {
  return `${key}#${range ? `${range.start}-${range.end ?? ''}` : 'all'}`;
}

/**
 * @param {LineRange} range
 */
function rangeText(range) {
  if (!range) return '';
  return range.end != null ? ` lines ${range.start}-${range.end}` : ` from line ${range.start}`;
}

/**
 * The file a read call opens: its path argument as given, whitespace and all, or the path a file:// URL names.
 * @param {unknown} raw
 */
function nativeReadPath(raw) {
  const p = unquoteArg(raw);
  if (!/^file:\/\//i.test(p)) return p;
  try {
    return fileURLToPath(p);
  } catch {
    return p.replace(/^file:\/\//i, '');
  }
}

/**
 * The file's text now, or null when `path` is not a regular file the guard can read in full.
 * @param {string} path
 */
function currentText(path) {
  let fd;
  try {
    // Non-blocking, so a FIFO at the path cannot hold the hook waiting for a writer.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > COMPARE_MAX_BYTES) return null;
    return readFileSync(fd, 'utf-8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A text read's result: the host's Created At / Completed At stamps, then
// `Showing lines S-E of N` and lines S to E as `<n>: <text>`, then a marker
// when line E is the last and has no newline. An error, a binary or empty
// file, or a read cut at the byte limit says something else.
const SHOWN_RE = /^(?:(?:Created|Completed) At: [^\n]*\n)*Showing lines (\d+)-(\d+) of (\d+)\n/;
const NO_FINAL_NEWLINE = '\n(no newline at end of file)';

/**
 * True when `copy`, the result text of a read the agent holds, is exactly what
 * reading `range` of the file would show now that its contents are `text`.
 * `sameRange`: the copy came from a read of this very range, which shows the
 * same lines while the line count holds (a read is cut at a line limit, so a
 * whole-file copy of a long file shows only its head, and so would this read).
 * Otherwise the copy must show every line `range` asks for.
 * @param {unknown} copy
 * @param {string | null} text
 * @param {LineRange} range
 * @param {boolean} sameRange
 */
function copyIsCurrent(copy, text, range, sameRange) {
  const m = typeof copy === 'string' && text ? SHOWN_RE.exec(copy) : null;
  if (!m) return false;
  const [start, end, total] = [m[1], m[2], m[3]].map(Number);
  const lines = text.split('\n');
  const finalNewline = lines.at(-1) === '';
  if (finalNewline) lines.pop();
  if (lines.length !== total || start < 1 || start > end || end > total) return false;
  if (!sameRange) {
    const from = range?.start ?? 1;
    if (from < start || from > total || Math.min(range?.end ?? total, total) > end) return false;
  }
  let shown = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}: ${line}`)
    .join('\n');
  if (end === total && !finalNewline) shown += NO_FINAL_NEWLINE;
  // `m` matched, so `copy` is a string.
  return /** @type {string} */ (copy).slice(m[0].length) === shown;
}

/**
 * Duplicate-read guard. Blocks a read whose exact range is already live (not
 * edited or re-read since) once; the same read retried goes through, so the
 * agent can never get stuck. With `checkDisk`, it blocks only when the live
 * read's result text in `steps` is exactly what this read would show of the
 * file now: a change after that read, or a path that reached another file for
 * it, lets the read through. Returns `{ output, state }`.
 * @param {{ cfg: BetaConfig, toolCall: ToolCall | null | undefined, snapshot: { liveReads?: ContextSnapshot['liveReads'] } | null | undefined, steps?: TranscriptStep[], state: HookState | null | undefined, nowMs?: number, checkDisk?: boolean }} input
 */
export function evaluatePreToolUse({ cfg, toolCall, snapshot, steps = [], state, nowMs = Date.now(), checkDisk = true }) {
  const next = { ...emptyState(), ...state };
  // One retry allowance per file range, so blocking A then B never cancels A's.
  /** @type {Record<string, number>} */
  const retries = {};
  for (const [k, at] of Object.entries(next.retries || {})) {
    if (nowMs - (Number(at) || 0) < RETRY_WINDOW_MS) retries[k] = at;
  }
  next.retries = retries;
  const pass = { output: PASS_THROUGH, state: next };
  if (!cfg.duplicateReadGuard || !READ_TOOLS.has(toolCall?.name)) return pass;
  const args = toolCall.args || {};
  const rawPath = readPathArg(args);
  // Keyed as the parser keys live reads: on POSIX `d\a.js` and `d/a.js`, or
  // `a.js ` and `a.js`, are two files with their own copies and retry allowances.
  const key = normalizeFilePath(rawPath);
  // Whether the host trims a path's surrounding whitespace is unknown, so for
  // such a path the guard cannot tell which file a fresh read would open.
  const given = unquoteArg(rawPath);
  if (!key || given !== given.trim()) return pass;
  const range = readLineRange(args);
  const sig = readSignature(key, range);

  if (sig in retries) {
    const { [sig]: _used, ...rest } = retries;
    next.retries = rest;
    return pass;
  }

  const live = (snapshot?.liveReads || []).filter((r) => r.key === key && rangeCovers(r.range, range));
  const hit = live[live.length - 1];
  if (!hit) return pass;
  if (checkDisk) {
    const copy = Number.isInteger(hit.resultStep) ? steps[hit.resultStep]?.content : null;
    const sameRange = readSignature(key, hit.range) === sig;
    if (!copyIsCurrent(copy, currentText(nativeReadPath(rawPath)), range, sameRange)) return pass;
  }

  next.retries = { ...retries, [sig]: nowMs };
  const reason =
    `${NUDGE_PREFIX} ${basename(key)}${rangeText(range)} is already in your context from turn ${hit.turn}` +
    ` (~${fmtTok(hit.tokens)} tokens) and has not changed since. Use that copy instead of reading it again.` +
    ' If you really need a fresh read, make the same call again and it will go through.';
  return { output: { decision: 'deny', reason }, state: next };
}

// ---------------------------------------------------------------------------
// Entry point

/**
 * @param {string} event
 * @returns {readonly string[]}
 */
function eventFlags(event) {
  return /** @type {Record<string, readonly string[]>} */ (BETA_HOOK_FLAGS)[event] || [];
}

/** What to print when the hook has nothing to say for this event. */
const TUI_TABS = new Set(['overview', 'history', 'cache', 'settings']);

/**
 * Parse `/context-intelligence:tui`, the old `/context-monitor:tui`, or `/tui` (with optional `--split` / `--tab <name>`).
 * @param {unknown} lastUserInput
 */
export function parseTuiSlashCommand(lastUserInput) {
  const raw = String(lastUserInput || '').trim();
  const envelopeMatch =
    /^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>(?:\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>)*$/i.exec(
      raw,
    );
  const cleaned = (envelopeMatch ? envelopeMatch[1] : raw).trim();
  const m = /^\/(?:context-(?:intelligence|monitor):)?tui(?:\s+(.*))?$/i.exec(cleaned);
  if (!m) return null;
  let split = false;
  let tab = '';
  const tokens = (m[1] || '').trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--split') {
      split = true;
    } else if (tok.startsWith('--tab=')) {
      const val = tok.slice(6).toLowerCase();
      if (TUI_TABS.has(val)) tab = val;
    } else if (tok === '--tab' && i + 1 < tokens.length) {
      const val = tokens[i + 1].toLowerCase();
      if (TUI_TABS.has(val)) tab = val;
      i += 1;
    }
  }
  return { matched: true, split, tab };
}

/**
 * @param {string} [event]
 */
export function noOpinion(event) {
  return event === 'PreToolUse' ? PASS_THROUGH : {};
}

/**
 * The hook's stdout object for one payload.
 * @param {HookPayload} payload
 * @param {{ event?: string, env?: NodeJS.ProcessEnv, home?: string, nowMs?: number, launchTuiImpl?: typeof launchTui }} [opts]
 */
export function runHook(payload, opts = {}) {
  const name = opts.event || payload?.hookEventName || '';
  const out = runHookInner(payload, { ...opts, event: name });
  return out && Object.keys(out).length ? out : noOpinion(name);
}

/**
 * @param {HookPayload} payload
 * @param {{ event?: string, env?: NodeJS.ProcessEnv, home?: string, nowMs?: number, launchTuiImpl?: typeof launchTui }} [options]
 */
function runHookInner(
  payload,
  { event: name, env = process.env, home = homedir(), nowMs = Date.now(), launchTuiImpl = launchTui } = {},
) {
  if (name === 'PreInvocation' && (payload?.invocationNum == null || Number(payload.invocationNum) === 0)) {
    const tuiCmd = parseTuiSlashCommand(payload?.lastUserInput);
    if (tuiCmd) {
      const conversationId =
        typeof payload?.conversationId === 'string' && ID_RE.test(payload.conversationId) ? payload.conversationId : '';
      const stepKey = payload?.initialNumSteps != null ? Number(payload.initialNumSteps) : null;
      if (conversationId && stepKey != null) {
        const stateOpts = { env };
        const state = loadHookState(conversationId, stateOpts);
        if (state.lastTuiStep === stepKey) {
          return { terminationBehavior: 'terminate' };
        }
        saveHookState(conversationId, { ...state, lastTuiStep: stepKey }, stateOpts);
      }
      const appDataDir = resolveTranscript(payload, { env, home })?.appDataDir || '';
      const res = launchTuiImpl({
        conversationId,
        appDataDir,
        tab: tuiCmd.tab,
        split: tuiCmd.split,
        env,
        isTty: false,
      });
      const msg = res.launched
        ? `${NUDGE_PREFIX} Opened Context Intelligence TUI in ${res.label}.`
        : `${NUDGE_PREFIX} Could not detect a terminal multiplexer or window to open the TUI automatically. Run in another pane:\n${res.command}`;
      // Intentionally omit metadata.user_markdown: agy 1.5.25 panics in Go's
      // utils.scrubMessage ("type mismatch: cannot convert string to message")
      // when systemMessage.metadata contains string values, causing the hook to
      // fail open, burn an LLM turn, and launch the TUI twice.
      return {
        injectSteps: [{ systemMessage: { systemMessage: msg } }],
        terminationBehavior: 'terminate',
      };
    }
  }

  const cfg = loadBetaConfig({ env, home });
  // Zero-cost path: nothing this event serves is on.
  if (!eventFlags(name).some((f) => cfg[f])) return {};

  const conv = typeof payload?.conversationId === 'string' && ID_RE.test(payload.conversationId) ? payload.conversationId : '';
  if (!conv) return {};
  if (name === 'PreToolUse' && !READ_TOOLS.has(payload?.toolCall?.name)) return {};

  const found = resolveTranscript(payload, { env, home });
  if (!found) return {};
  const stateOpts = { env };

  if (name === 'PreToolUse') {
    const args = payload.toolCall.args || {};
    const sig = readSignature(normalizeFilePath(readPathArg(args)), readLineRange(args));
    const file = blockedReadFile(conv, sig, stateOpts);
    const blocked = loadBlockedRead(file, sig);
    const st = statSync(found.path);
    const steps = readTranscriptSteps(found.path, st);
    const snap = analyzeTranscriptSteps(steps, st.size, st.mtimeMs);
    const state = { ...emptyState(), retries: blocked };
    const { output, state: next } = evaluatePreToolUse({ cfg, toolCall: payload.toolCall, snapshot: snap, steps, state, nowMs });
    try {
      if (next.retries[sig]) atomicWriteJson(file, { at: next.retries[sig] }, { pretty: false });
      else if (sig in blocked) rmSync(file, { force: true });
    } catch {
      // A block that isn't remembered would also block the retry it promises to let through.
      return {};
    }
    return output;
  }

  // PreInvocation
  const state = loadHookState(conv, stateOpts);
  let snapshot;
  let accountUsage;
  if (cfg.quotaPressureNudge) {
    const cached = loadCachedUsage(stateOpts);
    accountUsage = cached?.data || null;
    maybeRefreshUsage(cached, { env, nowMs });
  }
  if (found.appDataDir) {
    snapshot = readContextSnapshot(conv, {
      appDataDirs: [found.appDataDir],
      siblingBudgetMs: SIBLING_BUDGET_MS,
      nowMs,
      ...(accountUsage !== undefined ? { accountUsage } : {}),
    });
  } else {
    const st = statSync(found.path);
    snapshot = analyzeTranscriptSteps(readTranscriptSteps(found.path, st), st.size, st.mtimeMs);
  }
  if (!snapshot || snapshot.hasData === false) return {};
  const steps = cfg.runawayOutputAlert ? readTranscriptSteps(found.path) : [];
  const { messages, state: next } = evaluatePreInvocation({
    cfg,
    snapshot,
    steps,
    state,
    accountUsage: accountUsage || null,
    model: activeModel(payload, snapshot),
    nowMs,
  });
  // Nudges that can't be remembered would come back on every turn.
  if (JSON.stringify(next) !== JSON.stringify(state) && !saveHookState(conv, next, stateOpts)) return {};
  if (!messages.length) return {};
  const text = `${NUDGE_PREFIX} ${messages.map((m) => m.text).join(`\n\n${NUDGE_PREFIX} `)}`;
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

function readStdin() {
  try {
    return readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

export async function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  if (argv[0] === '--refresh-usage' && argv[1]) {
    await refreshUsageInto(argv[1]);
    return;
  }
  // The bench harness checks which arms actually loaded the plugin.
  if (env.AGY_CTX_BENCH_PROBE) {
    try {
      appendFileSync(env.AGY_CTX_BENCH_PROBE, `${argv[0] || 'hook'}\n`);
    } catch {
      // Probe only.
    }
  }
  // Moves a copy installed under the old id, in the background (no-op once done).
  startMigration({ env });
  let out;
  try {
    const raw = readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    out = runHook(payload, { event: argv[0] || payload?.hookEventName, env });
  } catch {
    // A hook must never break the agent loop: any failure means "no opinion".
    out = noOpinion(argv[0]);
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (isDirectEntrypoint(import.meta.url)) {
  await main();
}
