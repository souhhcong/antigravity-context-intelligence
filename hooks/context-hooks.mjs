// Lifecycle hooks for the opt-in Beta features (see hooks.json).
//
// Every feature is off until the user checks it under Settings → Beta in the side pane.
// With none of an event's features on, the hook answers `{}` before reading
// any transcript, so the plugin costs no injected tokens and next to no time.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BETA_HOOK_FLAGS,
  ID_RE,
  analyzeTranscriptSteps,
  appDataDirFromTranscriptPath,
  effectiveContextLimit,
  findAppDataDirs,
  findTranscriptFile,
  loadBetaConfig,
  normalizeFilePath,
  quotaBalanceForModel,
  rangeCovers,
  readContextSnapshot,
  readLineRange,
  readTranscriptSteps,
  refreshAccountUsage,
} from '../sidecars/context_monitor/parser.mjs';
import { atomicWriteJson, fmtPct, fmtTok, isDirectEntrypoint } from '../cli/shared.mjs';
import { evaluateCompactionStatus } from '../skills/context-intelligence/scripts/inspect.mjs';
import { launchTui } from '../cli/launch-tui.mjs';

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
/** Past this size the read log keeps only its newer half. */
const READ_LOG_MAX_BYTES = 256 * 1024;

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

// ---------------------------------------------------------------------------
// Per-conversation state (fired nudges per compaction cycle, a pending block)

export function hookStateDir({ env = process.env } = {}) {
  if (env.AGY_CTX_HOOK_STATE_DIR) return env.AGY_CTX_HOOK_STATE_DIR;
  return env.PLUGIN_DATA ? join(env.PLUGIN_DATA, 'hooks') : join(tmpdir(), 'agy-context-monitor-hooks');
}

function stateFile(conversationId, opts) {
  return join(hookStateDir(opts), `${conversationId}.json`);
}

function emptyState() {
  return { cycle: 0, fired: {}, retries: {} };
}

export function loadHookState(conversationId, opts = {}) {
  try {
    const s = JSON.parse(readFileSync(stateFile(conversationId, opts), 'utf-8'));
    if (s && typeof s === 'object') return { ...emptyState(), ...s };
  } catch {
    // No state yet.
  }
  return emptyState();
}

export function saveHookState(conversationId, state, opts = {}) {
  try {
    atomicWriteJson(stateFile(conversationId, opts), state, { pretty: false });
  } catch {
    // State is best effort: a lost write at worst repeats one advisory.
  }
}

// The read log: one `{ sig, at, id }` line per read the duplicate-read guard
// let through, naming the file the path reached then. A log, not a field in
// the state file, so reads issued in parallel append side by side instead of
// overwriting each other's entries.

function readLogFile(conversationId, opts) {
  return join(hookStateDir(opts), `${conversationId}.reads.jsonl`);
}

/** The read log, oldest first. */
export function loadReadLog(conversationId, opts = {}) {
  let text;
  try {
    text = readFileSync(readLogFile(conversationId, opts), 'utf-8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split('\n')) {
    try {
      const e = JSON.parse(line);
      if (typeof e?.sig === 'string' && Number.isFinite(e.at) && typeof e.id === 'string') entries.push(e);
    } catch {
      // A blank line or a write cut short.
    }
  }
  return entries;
}

export function appendReadLog(conversationId, entry, opts = {}) {
  const file = readLogFile(conversationId, opts);
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    if (statSync(file).size <= READ_LOG_MAX_BYTES) return;
    const lines = readFileSync(file, 'utf-8').split('\n').filter(Boolean);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`);
    renameSync(tmp, file);
  } catch {
    // Best effort: a read with no entry has no baseline, so its duplicates go through.
  }
}

// ---------------------------------------------------------------------------
// Transcript lookup

/** `{ path, appDataDir }` for the hook payload's conversation, or null. */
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

function usageCachePath(opts) {
  return join(hookStateDir(opts), 'account-usage.json');
}

export function loadCachedUsage(opts = {}) {
  try {
    const c = JSON.parse(readFileSync(usageCachePath(opts), 'utf-8'));
    return c && typeof c === 'object' ? c : null;
  } catch {
    return null;
  }
}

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

async function refreshUsageInto(path) {
  const data = await refreshAccountUsage({ force: true });
  if (!data) return;
  atomicWriteJson(path, { data, attemptMs: Date.now() }, { pretty: false });
}

// ---------------------------------------------------------------------------
// Nudges

/** Tool results logged since the model's last request, with estimated token sizes. */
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
 */
export function evaluatePreInvocation({ cfg, snapshot, steps = [], state, accountUsage = null, model = '', nowMs = Date.now() }) {
  const next = { ...emptyState(), ...state };
  const cycle = compactionCycle(snapshot);
  if (next.cycle !== cycle) {
    next.cycle = cycle;
    next.fired = {};
  }
  const messages = [];
  const fire = (flag, text) => {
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

function readPathArg(args) {
  return args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile;
}

function readSignature(key, range) {
  return `${key}#${range ? `${range.start}-${range.end ?? ''}` : 'all'}`;
}

function rangeText(range) {
  if (!range) return '';
  return range.end != null ? ` lines ${range.start}-${range.end}` : ` from line ${range.start}`;
}

/** `{ id, changedMs }` for the file `path` reaches now, or null when there is none to stat. */
function fileStatus(path) {
  try {
    // bigint: a 64-bit inode (NTFS file ids) does not fit a double exactly.
    const st = statSync(path, { bigint: true });
    // Filesystems without stable file ids report 0, which identifies nothing.
    if (!st.ino) return null;
    return { id: `${st.dev}:${st.ino}`, changedMs: Number(st.mtimeMs > st.ctimeMs ? st.mtimeMs : st.ctimeMs) };
  } catch {
    return null;
  }
}

/**
 * The read-log entry for the read that produced `hit`: the first one the guard
 * let through with the same file and range at or after the read was issued
 * (the hook runs after the turn that makes the call is stamped).
 */
function baselineFor(readLog, hit) {
  const sig = readSignature(hit.key, hit.range);
  const since = Date.parse(hit.issuedAt);
  if (!Number.isFinite(since)) return null;
  return readLog.find((e) => e.sig === sig && e.at >= since) || null;
}

/**
 * True unless the path still reaches the file the cached read saw (`baseline`)
 * and that file has not changed since `sinceMs`, the time the read was issued.
 * The next turn's time is too late: a change between the read and that turn is
 * not in the copy the agent holds.
 */
function changedSinceRead(now, baseline, sinceMs) {
  // No baseline: the guard never saw this read go through (it was off then, or
  // the entry was lost), so it cannot tell which file the agent's copy came from.
  if (!now || !baseline || !Number.isFinite(sinceMs)) return true;
  // Another file sits at the path now: a parent directory or a symlink on the
  // way was swapped, or a file was renamed over it. Its own times can predate
  // the read, so only the identity shows the swap.
  if (now.id !== baseline.id) return true;
  // Same file. Transcript timestamps are truncated to whole seconds, so the
  // read ran at or after `sinceMs`: a change anywhere from that second on may
  // be newer than the copy the agent holds. mtime can be carried over or set
  // back (cp -p, tar, rsync -t, touch -d); ctime cannot, so a replacement that
  // keeps an old mtime still counts. A metadata-only change (chmod) costs at
  // most one extra read.
  return now.changedMs >= sinceMs;
}

/**
 * Duplicate-read guard. Blocks a read whose exact range is already live (not
 * edited or re-read since) once; the same read retried goes through, so the
 * agent can never get stuck. With `checkDisk`, it blocks only when `readLog`
 * shows the path still reaches the file the live read saw, unchanged since.
 * Returns `{ output, state, seen }`: `seen` is the read-log entry to append
 * when the read goes through, or null.
 */
export function evaluatePreToolUse({ cfg, toolCall, snapshot, state, readLog = [], nowMs = Date.now(), checkDisk = true }) {
  const next = { ...emptyState(), ...state };
  // One retry allowance per file range, so blocking A then B never cancels A's.
  const retries = {};
  for (const [k, at] of Object.entries(next.retries || {})) {
    if (nowMs - (Number(at) || 0) < RETRY_WINDOW_MS) retries[k] = at;
  }
  next.retries = retries;
  const pass = { output: PASS_THROUGH, state: next, seen: null };
  if (!cfg.duplicateReadGuard || !READ_TOOLS.has(toolCall?.name)) return pass;
  const args = toolCall.args || {};
  const key = normalizeFilePath(readPathArg(args));
  if (!key) return pass;
  const range = readLineRange(args);
  const sig = readSignature(key, range);
  // The file this read reaches now. When the read goes through, that is the
  // baseline its own duplicates are checked against.
  const now = checkDisk ? fileStatus(key) : null;
  const allow = { ...pass, seen: now && { sig, at: nowMs, id: now.id } };

  if (sig in retries) {
    const { [sig]: _used, ...rest } = retries;
    next.retries = rest;
    return allow;
  }

  const live = (snapshot?.liveReads || []).filter((r) => r.key === key && rangeCovers(r.range, range));
  const hit = live[live.length - 1];
  if (!hit) return allow;
  if (checkDisk && changedSinceRead(now, baselineFor(readLog, hit), Date.parse(hit.issuedAt))) return allow;

  next.retries = { ...retries, [sig]: nowMs };
  const reason =
    `${NUDGE_PREFIX} ${basename(key)}${rangeText(range)} is already in your context from turn ${hit.turn}` +
    ` (~${fmtTok(hit.tokens)} tokens) and has not changed since. Use that copy instead of reading it again.` +
    ' If you really need a fresh read, make the same call again and it will go through.';
  return { output: { decision: 'deny', reason }, state: next };
}

// ---------------------------------------------------------------------------
// Entry point

function eventFlags(event) {
  return BETA_HOOK_FLAGS[event] || [];
}

/** What to print when the hook has nothing to say for this event. */
const TUI_TABS = new Set(['overview', 'history', 'cache', 'settings']);

/** Parse `/context-monitor:tui` or `/tui` (with optional `--split` / `--tab <name>`). */
export function parseTuiSlashCommand(lastUserInput) {
  const raw = String(lastUserInput || '').trim();
  const envelopeMatch =
    /^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>(?:\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>)*$/i.exec(
      raw,
    );
  const cleaned = (envelopeMatch ? envelopeMatch[1] : raw).trim();
  const m = /^\/(?:context-monitor:)?tui(?:\s+(.*))?$/i.exec(cleaned);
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

export function noOpinion(event) {
  return event === 'PreToolUse' ? PASS_THROUGH : {};
}

/** The hook's stdout object for one payload. */
export function runHook(payload, opts = {}) {
  const name = opts.event || payload?.hookEventName || '';
  const out = runHookInner(payload, { ...opts, event: name });
  return out && Object.keys(out).length ? out : noOpinion(name);
}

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
  const state = loadHookState(conv, stateOpts);

  if (name === 'PreToolUse') {
    const st = statSync(found.path);
    const snap = analyzeTranscriptSteps(readTranscriptSteps(found.path, st), st.size, st.mtimeMs);
    const readLog = loadReadLog(conv, stateOpts);
    const { output, state: next, seen } = evaluatePreToolUse({ cfg, toolCall: payload.toolCall, snapshot: snap, state, readLog, nowMs });
    if (seen) appendReadLog(conv, seen, stateOpts);
    if (JSON.stringify(next) !== JSON.stringify(state)) saveHookState(conv, next, stateOpts);
    return output;
  }

  // PreInvocation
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
  if (JSON.stringify(next) !== JSON.stringify(state)) saveHookState(conv, next, stateOpts);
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
