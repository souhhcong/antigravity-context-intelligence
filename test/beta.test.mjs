// Opt-in Beta features: the shared config file, the lifecycle hooks behind
// five of them, the gated self-inspection CLI, and the side-pane checkboxes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { repoDir } from './helpers/zip.mjs';
import { bootApp, flush } from './helpers/dom.mjs';
import { normalizeFilePath } from '../sidecars/context_monitor/parser/tools.mjs';
import { describeSystemMessage } from '../sidecars/context_monitor/parser/prompt-cache.mjs';
import { analyzeTranscriptSteps } from '../sidecars/context_monitor/parser/analyze.mjs';
import {
  BETA_FLAGS,
  BETA_HOOK_FLAGS,
  betaConfigPath,
  loadBetaConfig,
  normalizeBetaConfig,
  saveBetaConfig,
} from '../sidecars/context_monitor/parser/beta.mjs';
import { quotaBalanceForModel } from '../sidecars/context_monitor/parser/quota.mjs';
import {
  HEAVY_CONTEXT_TOKENS,
  NUDGE_PREFIX,
  PASS_THROUGH,
  QUOTA_PRESSURE_REMAINING,
  RETRY_WINDOW_MS,
  RUNAWAY_OUTPUT_TOKENS,
  activeModel,
  compactionCycle,
  evaluatePreInvocation,
  evaluatePreToolUse,
  hookStateDir,
  loadHookState,
  pendingToolOutputs,
  runHook,
} from '../hooks/context-hooks.mjs';
import { DISABLED_MESSAGE, main as inspectMain } from '../skills/context-intelligence/scripts/inspect.mjs';

const HOOK_SCRIPT = join(repoDir, 'hooks', 'context-hooks.mjs');
const INSPECT_SCRIPT = join(repoDir, 'skills', 'context-intelligence', 'scripts', 'inspect.mjs');
const CONV = 'bbbbbbbb-1111-2222-3333-444444444444';
const NOW = Date.parse('2026-12-03T16:00:00Z');
const ALL_OFF = normalizeBetaConfig(null);
const only = (...flags) => normalizeBetaConfig(Object.fromEntries(flags.map((f) => [f, true])));

function tempRoot(t, prefix = 'agy-beta-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function envFor(root, cfg) {
  const file = join(root, 'beta.json');
  if (cfg) writeFileSync(file, JSON.stringify(cfg));
  return {
    ...process.env,
    AGY_CTX_BETA_CONFIG: file,
    PLUGIN_DATA: join(root, 'plugin-data'),
    AGY_CTX_DISABLE_USAGE: '1',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
  };
}

function writeTranscript(appData, id, steps) {
  const logs = join(appData, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const path = join(logs, 'transcript.jsonl');
  writeFileSync(path, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  return path;
}

function planner(i, at, input, cacheRead, toolCalls = []) {
  return {
    step_index: i,
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    created_at: at,
    model: 'gemini-4-hydrogen-high',
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: 20,
    tool_calls: toolCalls,
  };
}

// ---------------------------------------------------------------------------
// Config

test('BETA_FLAGS lists the six features, and the hook events cover exactly the five hook-backed ones', () => {
  assert.deepEqual(BETA_FLAGS, [
    'compactionNudge',
    'duplicateReadGuard',
    'runawayOutputAlert',
    'heavyContextSubagentNudge',
    'quotaPressureNudge',
    'selfInspectionSkill',
  ]);
  const hooked = Object.values(BETA_HOOK_FLAGS).flat().sort();
  assert.deepEqual(hooked, BETA_FLAGS.filter((f) => f !== 'selfInspectionSkill').sort());
});

test('beta config defaults to all off, honours AGY_CTX_BETA_CONFIG, and tolerates bad files', (t) => {
  const root = tempRoot(t);
  const home = join(root, 'home');
  assert.equal(betaConfigPath({ env: {}, home }), join(home, '.gemini', 'context-monitor-beta.json'));
  assert.equal(betaConfigPath({ env: { AGY_CTX_BETA_CONFIG: '/x/y.json' }, home }), '/x/y.json');

  // Missing file: everything off.
  assert.deepEqual(loadBetaConfig({ env: {}, home }), ALL_OFF);
  for (const flag of BETA_FLAGS) assert.equal(ALL_OFF[flag], false);

  const file = join(root, 'beta.json');
  const env = { AGY_CTX_BETA_CONFIG: file };
  writeFileSync(file, '{not json');
  assert.deepEqual(loadBetaConfig({ env, home }), ALL_OFF);
  writeFileSync(file, JSON.stringify([true]));
  assert.deepEqual(loadBetaConfig({ env, home }), ALL_OFF);
  // Only literal `true` turns a flag on; unknown keys are dropped.
  writeFileSync(file, JSON.stringify({ compactionNudge: true, duplicateReadGuard: 'yes', bogus: true }));
  assert.deepEqual(loadBetaConfig({ env, home }), { ...ALL_OFF, compactionNudge: true });
});

test('saveBetaConfig merges known boolean flags, writes the file and creates its directory', (t) => {
  const root = tempRoot(t);
  const file = join(root, 'nested', 'dir', 'beta.json');
  const env = { AGY_CTX_BETA_CONFIG: file };
  const a = saveBetaConfig({ compactionNudge: true, selfInspectionSkill: true }, { env });
  assert.deepEqual(a, { ...ALL_OFF, compactionNudge: true, selfInspectionSkill: true });
  // Patches merge; non-boolean values and unknown flags are ignored.
  const b = saveBetaConfig({ compactionNudge: false, quotaPressureNudge: 1, evil: true }, { env });
  assert.deepEqual(b, { ...ALL_OFF, selfInspectionSkill: true });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf-8')), b);
  assert.deepEqual(saveBetaConfig(null, { env }), b);
  assert.deepEqual(saveBetaConfig([true], { env }), b);
});

// ---------------------------------------------------------------------------
// Hook entry point

test('with no flag for the event on, the hook answers {} without reading any transcript', (t) => {
  const root = tempRoot(t);
  const env = envFor(root, { selfInspectionSkill: true, duplicateReadGuard: true });
  const missing = join(root, 'nope', 'transcript.jsonl');
  // PreInvocation serves none of the enabled flags: short-circuit before any lookup or state write.
  const out = runHook({ conversationId: CONV, transcriptPath: missing, hookEventName: 'PreInvocation' }, { env });
  assert.deepEqual(out, {});
  assert.equal(existsSync(env.PLUGIN_DATA), false, 'no state written');
  // Unknown events and missing payloads are no-ops too.
  assert.deepEqual(runHook({ conversationId: CONV, hookEventName: 'PostToolUse' }, { env }), {});
  assert.deepEqual(runHook(null, { env }), {});

  // As a process: valid JSON out, exit 0, also on garbage stdin.
  const offEnv = envFor(root, {});
  const res = spawnSync(process.execPath, [HOOK_SCRIPT, 'PreInvocation'], {
    input: JSON.stringify({ conversationId: CONV, transcriptPath: missing }),
    env: offEnv,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout), {});
  // PreToolUse always answers with a decision: `allow` defers to the next hook
  // and the user's own permission policy.
  assert.deepEqual(PASS_THROUGH, { decision: 'allow' });
  assert.deepEqual(runHook({ conversationId: CONV, transcriptPath: missing, hookEventName: 'PreToolUse', toolCall: { name: 'view_file', args: {} } }, { env: offEnv }), PASS_THROUGH);
  const junk = spawnSync(process.execPath, [HOOK_SCRIPT, 'PreToolUse'], { input: '<<<', env: offEnv, encoding: 'utf8' });
  assert.equal(junk.status, 0);
  assert.deepEqual(JSON.parse(junk.stdout), PASS_THROUGH);
});

test('hooks.json registers PreInvocation and a read_file|view_file PreToolUse on the hook script', () => {
  const spec = JSON.parse(readFileSync(join(repoDir, 'hooks.json'), 'utf8'));
  const hooks = Object.values(spec);
  assert.equal(hooks.length, 1);
  const [h] = hooks;
  assert.deepEqual(Object.keys(h).sort(), ['PreInvocation', 'PreToolUse']);
  assert.equal(h.PreInvocation.length, 1);
  assert.match(h.PreInvocation[0].command, /^node \.\/hooks\/context-hooks\.mjs PreInvocation$/);
  const [group] = h.PreToolUse;
  assert.equal(group.matcher, 'read_file|view_file');
  assert.match(group.hooks[0].command, /^node \.\/hooks\/context-hooks\.mjs PreToolUse$/);
  for (const handler of [h.PreInvocation[0], group.hooks[0]]) {
    assert.ok(handler.timeout > 0 && handler.timeout <= 30);
  }
  assert.ok(existsSync(HOOK_SCRIPT));
});

// ---------------------------------------------------------------------------
// PreInvocation nudges

const plan = { target: 250_000, lo: 200_000, hi: 300_000, floor: 120_000, params: { source: 'learned' } };

function snapFor({ ctx = 100_000, perTurn = 1_000, checkpoints = 0, model = 'gemini-4-hydrogen-high', lastTurnMs = NOW - 30_000 } = {}) {
  const turns = [{ turn: 1, contextTokens: ctx }];
  for (let i = 0; i < checkpoints; i++) turns.push({ turn: 2 + i, isCheckpoint: true });
  return {
    hasData: true,
    rawModel: model,
    currentContext: ctx,
    modelContextLimit: 1_000_000,
    turnCount: 5,
    turns,
    compactionPlan: plan,
    cache: { lastTurnMs, cachedPrefix: 50_000, ttl: { regime: 'fixed', ttlMs: 300_000 } },
    growth: { models: [{ perTurn }] },
    cost: {},
  };
}

/** Cached `agy usage` data: `{ gemini: [fiveHourLeft, weeklyLeft], '3p': [...] }`. */
function usageFor(groups, { fetchedAtMs = NOW - 60_000, resetTimeMs = NOW + 3_600_000 } = {}) {
  const names = { gemini: 'Gemini Models', '3p': 'Claude and GPT models' };
  const win = (rem) => (rem == null ? undefined : { remainingFraction: rem, usedFraction: 1 - rem, resetTimeMs, windowStartMs: null });
  return {
    fetchedAtMs,
    groups: Object.fromEntries(
      Object.entries(groups).map(([g, [five, week]]) => [g, { name: names[g], fiveHour: win(five), weekly: win(week) }]),
    ),
  };
}

function bigOutputSteps(chars) {
  return [
    planner(1, '2026-12-03T15:00:00Z', 9_000, 0, [{ name: 'run_command', args: { CommandLine: 'cat huge.log' } }]),
    { step_index: 2, type: 'RUN_COMMAND', content: 'x'.repeat(chars) },
  ];
}

test('each PreInvocation nudge fires only when its own flag is on', () => {
  const ready = snapFor({ ctx: 260_000 });
  const heavy = snapFor({ ctx: HEAVY_CONTEXT_TOKENS + 10_000, perTurn: 8_000 });
  const lowQuota = { accountUsage: usageFor({ gemini: [0.1, 0.9] }) };
  const steps = bigOutputSteps(RUNAWAY_OUTPUT_TOKENS * 3.2 + 100);

  const cases = [
    ['compactionNudge', ready, [], /Context is at 260K of 1M, past the planned compaction point \(250K\).*\/compact/],
    ['runawayOutputAlert', snapFor(), steps, /last tool step added ~25K tokens from a run_command call\. .*head, tail or grep.*StartLine\/EndLine/],
    ['heavyContextSubagentNudge', heavy, [], /Context is 160K and growing ~8K per turn.*`research` subagent/],
    ['quotaPressureNudge', snapFor(), [], /Gemini Models quota is low \(5h window 10% left\)/, lowQuota],
  ];
  for (const [flag, snapshot, stp, re, extra = {}] of cases) {
    const off = evaluatePreInvocation({ cfg: ALL_OFF, snapshot, steps: stp, state: {}, nowMs: NOW, ...extra });
    assert.deepEqual(off.messages, [], `${flag}: silent when off`);
    const others = evaluatePreInvocation({
      cfg: normalizeBetaConfig(Object.fromEntries(BETA_FLAGS.filter((f) => f !== flag).map((f) => [f, true]))),
      snapshot: snapFor(),
      steps: [],
      state: {},
      nowMs: NOW,
    });
    assert.deepEqual(others.messages, [], `${flag}: baseline snapshot triggers nothing`);
    const on = evaluatePreInvocation({ cfg: only(flag), snapshot, steps: stp, state: {}, nowMs: NOW, ...extra });
    assert.equal(on.messages.length, 1, `${flag}: fires when on`);
    assert.equal(on.messages[0].flag, flag);
    assert.match(on.messages[0].text, re);
  }
});

test('compaction nudge fires when it is cheap to compact but not in band with a warm cache or below band', () => {
  const cfg = only('compactionNudge');
  const run = (snapshot) => evaluatePreInvocation({ cfg, snapshot, state: {}, nowMs: NOW }).messages;
  assert.equal(run(snapFor({ ctx: 150_000 })).length, 0, 'below band');
  assert.equal(run(snapFor({ ctx: 220_000 })).length, 0, 'in band, warm, nothing reclaimable');
  const cold = run(snapFor({ ctx: 220_000, lastTurnMs: NOW - 3_600_000 }));
  assert.match(cold[0].text, /a cheap time to compact \(cache is already cold\)/);
});

test('heavy-context and quota nudges respect their thresholds', () => {
  const heavy = (ctx, perTurn) =>
    evaluatePreInvocation({ cfg: only('heavyContextSubagentNudge'), snapshot: snapFor({ ctx, perTurn }), state: {}, nowMs: NOW }).messages.length;
  assert.equal(heavy(HEAVY_CONTEXT_TOKENS - 1, 50_000), 0, 'not heavy yet');
  assert.equal(heavy(HEAVY_CONTEXT_TOKENS, 1_000), 0, 'heavy but barely growing');
  assert.equal(heavy(HEAVY_CONTEXT_TOKENS, 5_000), 1);

  const quota = (five, week, opts = {}) =>
    evaluatePreInvocation({
      cfg: only('quotaPressureNudge'),
      snapshot: snapFor({ model: 'claude-opus-5-5' }),
      accountUsage: usageFor({ '3p': [five, week] }, opts),
      state: {},
      nowMs: NOW,
    }).messages;
  assert.equal(quota(0.5, 0.21).length, 0);
  assert.match(quota(0.5, QUOTA_PRESSURE_REMAINING)[0].text, /Claude and GPT models quota is low \(weekly 20% left\)/);
  assert.equal(quota(null, null).length, 0, 'no quota data');
  assert.equal(quota(0.1, 0.1, { resetTimeMs: NOW - 1 }).length, 0, 'the windows reset since the fetch');

  // An unknown balance is not an empty one.
  for (const unknown of [null, '', false, '0.1', undefined]) {
    const usage = { fetchedAtMs: NOW, groups: { '3p': { name: 'Claude and GPT models', fiveHour: { remainingFraction: unknown }, weekly: { remainingFraction: unknown } } } };
    assert.equal(quotaBalanceForModel(usage, 'claude-opus-5-5', NOW), null, `remainingFraction ${JSON.stringify(unknown)}`);
    assert.deepEqual(
      evaluatePreInvocation({ cfg: only('quotaPressureNudge'), snapshot: snapFor({ model: 'claude-opus-5-5' }), accountUsage: usage, state: {}, nowMs: NOW }).messages,
      [],
    );
  }
  const mixed = { fetchedAtMs: NOW, groups: { '3p': { fiveHour: { remainingFraction: null }, weekly: { remainingFraction: 0.5, resetTimeMs: null } } } };
  assert.deepEqual(quotaBalanceForModel(mixed, 'claude-opus-5-5', NOW), {
    group: '3p',
    groupName: 'Claude and GPT models',
    fiveHour: null,
    weekly: { remainingFraction: 0.5, resetTimeMs: null },
  });
  assert.equal(evaluatePreInvocation({ cfg: only('quotaPressureNudge'), snapshot: snapFor(), state: {}, nowMs: NOW }).messages.length, 0);
});

test('quota nudge follows the active model across quota groups, not the biggest spender', () => {
  const cfg = only('quotaPressureNudge');
  // The session spent most on Claude, then switched to Gemini.
  const switched = {
    ...snapFor({ model: 'gemini-4-hydrogen-high' }),
    cost: { quota: { group: '3p', groupName: 'Claude and GPT models', fiveHour: { remainingFraction: 0.1 }, weekly: { remainingFraction: 0.1 } } },
  };
  const run = (accountUsage, model) => evaluatePreInvocation({ cfg, snapshot: switched, accountUsage, model, state: {}, nowMs: NOW }).messages;

  const geminiLow = run(usageFor({ gemini: [0.1, 0.8], '3p': [0.9, 0.9] }));
  assert.equal(geminiLow.length, 1, 'the active group is low');
  assert.match(geminiLow[0].text, /^Gemini Models quota is low \(5h window 10% left\)/);
  assert.deepEqual(run(usageFor({ gemini: [0.9, 0.9], '3p': [0.1, 0.1] })), [], 'only the inactive group is low');

  // The upcoming model named by the hook payload wins over the transcript's latest.
  assert.match(run(usageFor({ gemini: [0.9, 0.9], '3p': [0.05, 0.9] }), 'claude-sonnet-5-5')[0].text, /^Claude and GPT models quota is low/);
  assert.deepEqual(run(usageFor({ gemini: [0.1, 0.1], '3p': [0.9, 0.9] }), 'claude-sonnet-5-5'), []);
  // No model known at all: nothing to attribute the balance to.
  assert.deepEqual(
    evaluatePreInvocation({ cfg, snapshot: { ...switched, rawModel: '' }, accountUsage: usageFor({ gemini: [0.1, 0.1], '3p': [0.1, 0.1] }), state: {}, nowMs: NOW }).messages,
    [],
  );
});

test('activeModel prefers the hook payload, then the transcript', () => {
  assert.equal(activeModel({ model: 'claude-opus-5-5' }, { rawModel: 'gemini-4-hydrogen-high' }), 'claude-opus-5-5');
  assert.equal(activeModel({ modelName: 'gpt-5-codex' }, { rawModel: 'gemini-4-hydrogen-high' }), 'gpt-5-codex');
  assert.equal(activeModel({ model: 42 }, { rawModel: 'gemini-4-hydrogen-high' }), 'gemini-4-hydrogen-high');
  assert.equal(activeModel({}, {}), '');
});

test('PreInvocation end to end: the quota nudge reads the cached balance of the group in use after a switch', (t) => {
  const usagePlanner = (i, at, model, input) => ({ ...planner(i, at, input, 0), model });
  const steps = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
    // An expensive Claude turn, then a cheap Gemini one.
    usagePlanner(1, '2026-12-03T15:00:00Z', 'claude-opus-5-5', 200_000),
    usagePlanner(2, '2026-12-03T15:01:00Z', 'gemini-4-hydrogen-high', 1_000),
  ];
  const nudge = (groups) => {
    const root = tempRoot(t);
    const appData = join(root, 'appdata');
    const path = writeTranscript(appData, CONV, steps);
    const env = envFor(root, { quotaPressureNudge: true });
    const cache = join(root, 'plugin-data', 'hooks', 'account-usage.json');
    mkdirSync(join(root, 'plugin-data', 'hooks'), { recursive: true });
    writeFileSync(cache, JSON.stringify({ data: usageFor(groups, { fetchedAtMs: Date.now(), resetTimeMs: Date.now() + 3_600_000 }), attemptMs: Date.now() }));
    const payload = { conversationId: CONV, transcriptPath: path, hookEventName: 'PreInvocation', invocationNum: 3 };
    const res = spawnSync(process.execPath, [HOOK_SCRIPT, 'PreInvocation'], { input: JSON.stringify(payload), env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const low = nudge({ gemini: [0.1, 0.9], '3p': [0.9, 0.9] });
  assert.match(low.injectSteps?.[0]?.systemMessage?.systemMessage || '', /Gemini Models quota is low \(5h window 10% left\)/);
  assert.deepEqual(nudge({ gemini: [0.9, 0.9], '3p': [0.1, 0.1] }), {});
});

test('nudges fire once per compaction cycle and again after the next compaction', () => {
  const cfg = only('compactionNudge', 'heavyContextSubagentNudge');
  const snapshot = snapFor({ ctx: 260_000, perTurn: 9_000 });
  const first = evaluatePreInvocation({ cfg, snapshot, state: {}, nowMs: NOW });
  assert.deepEqual(first.messages.map((m) => m.flag), ['compactionNudge', 'heavyContextSubagentNudge']);
  const again = evaluatePreInvocation({ cfg, snapshot, state: first.state, nowMs: NOW + 60_000 });
  assert.deepEqual(again.messages, [], 'deduped within the cycle');
  const nextCycle = evaluatePreInvocation({ cfg, snapshot: snapFor({ ctx: 260_000, perTurn: 9_000, checkpoints: 1 }), state: again.state, nowMs: NOW + 120_000 });
  assert.equal(nextCycle.messages.length, 2, 'a compaction starts a new cycle');
  assert.equal(nextCycle.state.cycle, 1);
});

test('pendingToolOutputs sizes only results logged after the last model request', () => {
  const steps = [
    planner(1, '2026-12-03T15:00:00Z', 9_000, 0, [{ name: 'run_command', args: { CommandLine: 'old' } }]),
    { step_index: 2, type: 'RUN_COMMAND', content: 'y'.repeat(200_000) },
    planner(3, '2026-12-03T15:00:10Z', 70_000, 9_000, [
      { name: 'view_file', args: { AbsolutePath: '/r/a.js' } },
      { name: 'run_command', args: { CommandLine: 'ls' } },
    ]),
    { step_index: 4, type: 'SYSTEM_MESSAGE', content: 'note' },
    { step_index: 5, type: 'VIEW_FILE', content: 'a'.repeat(320) },
    { step_index: 6, type: 'RUN_COMMAND', content: 'b'.repeat(32) },
  ];
  const out = pendingToolOutputs(steps);
  assert.deepEqual(out.map((o) => [o.name, o.tokens]), [['view_file', 100], ['run_command', 10]]);
  assert.deepEqual(pendingToolOutputs([]), []);
  // Below the threshold: no alert.
  const small = evaluatePreInvocation({ cfg: only('runawayOutputAlert'), snapshot: snapFor(), steps, state: {}, nowMs: NOW });
  assert.deepEqual(small.messages, []);
});

test('PreInvocation end to end: a runaway tool output injects one prefixed system message, then stays quiet', (t) => {
  const root = tempRoot(t);
  const appData = join(root, 'appdata');
  const path = writeTranscript(appData, CONV, [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
    ...bigOutputSteps(120_000),
  ]);
  const env = envFor(root, { runawayOutputAlert: true });
  const payload = { conversationId: CONV, transcriptPath: path, hookEventName: 'PreInvocation', invocationNum: 2 };
  const res = spawnSync(process.execPath, [HOOK_SCRIPT, 'PreInvocation'], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.injectSteps.length, 1);
  const text = out.injectSteps[0].systemMessage.systemMessage;
  assert.ok(text.startsWith(`${NUDGE_PREFIX} The last tool step added ~37.5K tokens from a run_command call.`), text);
  // Workspace-controlled arguments never reach the injected instruction.
  assert.ok(!text.includes('huge.log'), text);
  // The monitor names its own injection instead of a generic harness message.
  assert.equal(describeSystemMessage(`<SYSTEM_MESSAGE>${text}</SYSTEM_MESSAGE>`), 'Context Intelligence nudge');
  assert.equal(loadHookState(CONV, { env }).fired.runawayOutputAlert > 0, true);

  const again = spawnSync(process.execPath, [HOOK_SCRIPT, 'PreInvocation'], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(again.stdout), {});

  // Without a place to remember it, it would come back on every turn: stay quiet.
  writeFileSync(join(root, 'blocked'), '');
  assert.deepEqual(runHook(payload, { env: { ...env, PLUGIN_DATA: join(root, 'blocked') } }), {});
});

// ---------------------------------------------------------------------------
// Duplicate read guard

/** A live read of `range` of `path` as the parser reports it, its result text at `resultStep`. */
function liveRead(path, { range = { start: 1, end: 50 }, turn = 2, resultStep = 0 } = {}) {
  // Keyed like the parser keys it: on Windows that is lowercased with forward slashes.
  return { key: normalizeFilePath(path), path, range, label: 'a.js', tokens: 1_962, turn, resultStep };
}

function readSnap(path, opts) {
  return { liveReads: [liveRead(path, opts)], turns: [{ turn: 2, createdAt: '2026-12-03T15:00:10Z', contextTokens: 12_000 }] };
}

const view = (path, args = {}) => ({ name: 'view_file', args: { AbsolutePath: path, ...args } });
const lines50 = { StartLine: 1, EndLine: 50 };
const setMtime = (file, ms) => utimesSync(file, ms / 1000, ms / 1000);

/**
 * The result text the host logs for a read of lines `start`-`end` of a file
 * holding `text`: its stamps, a header, the numbered lines, and a marker when
 * the last line shown ends the file without a newline. A read stops after
 * `limit` lines.
 */
function readResult(text, { start = 1, end = null, limit = 800 } = {}) {
  const lines = text.split('\n');
  const finalNewline = lines.at(-1) === '';
  if (finalNewline) lines.pop();
  const last = Math.min(end ?? lines.length, lines.length, start + limit - 1);
  const shown = lines.slice(start - 1, last).map((line, i) => `${start + i}: ${line}`);
  if (last === lines.length && !finalNewline) shown.push('(no newline at end of file)');
  return [
    'Created At: 2026-12-03T16:00:00+01:00',
    'Completed At: 2026-12-03T16:00:01+01:00',
    `Showing lines ${start}-${last} of ${lines.length}`,
    ...shown,
  ].join('\n');
}

// Creating a symlink needs Developer Mode or admin rights on Windows.
const NO_SYMLINKS = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-link-probe-'));
  try {
    symlinkSync('missing', join(dir, 'probe'));
    return false;
  } catch {
    return 'this user may not create symlinks';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** Atomically point the symlink `link` at `target` (ln -s target link.next && mv link.next link). */
function repoint(link, target) {
  symlinkSync(target, `${link}.next`);
  renameSync(`${link}.next`, link);
}

/**
 * A transcript where turn 1 reads lines 1-50 of each of `reads` (`{ path,
 * result }`) in one batch and, once `answered`, turn 2 holds their results.
 */
function readTranscript(root, reads, { answered = true } = {}) {
  return writeTranscript(join(root, 'appdata'), CONV, [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
    planner(1, '2026-12-03T15:00:00Z', 10_000, 0, reads.map((r) => view(r.path, lines50))),
    ...(answered
      ? [
          ...reads.map((r, k) => ({ step_index: 2 + k, type: 'GENERIC', status: 'DONE', content: r.result })),
          planner(2 + reads.length, '2026-12-03T15:00:10Z', 2_000, 10_000, []),
        ]
      : []),
  ]);
}

/** What the real hook CLI answers to a view_file of `lines` of `readPath`. */
function preToolUse(root, transcriptPath, readPath, lines = { StartLine: 5, EndLine: 20 }) {
  const input = JSON.stringify({ conversationId: CONV, transcriptPath, hookEventName: 'PreToolUse', toolCall: { id: 't1', ...view(readPath, lines) } });
  return JSON.parse(execFileSync(process.execPath, [HOOK_SCRIPT, 'PreToolUse'], { input, env: envFor(root, { duplicateReadGuard: true }), encoding: 'utf8', timeout: 10_000 }));
}

/** A 30-line source file whose every line names `tag`. */
const source = (tag) => Array.from({ length: 30 }, (_, i) => `const v${i + 1} = '${tag}';`).join('\n') + '\n';

const analyzeFile = (path) => analyzeTranscriptSteps(readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
const retriesLeft = (root) => {
  const dir = join(hookStateDir({ env: envFor(root) }), `${CONV}.reads`);
  return existsSync(dir) ? readdirSync(dir) : [];
};

test('duplicate read guard blocks a covered live read once, then lets the retry through', () => {
  const cfg = only('duplicateReadGuard');
  const snapshot = readSnap('/r/a.js');
  const first = evaluatePreToolUse({ cfg, toolCall: view('/r/a.js', { StartLine: 10, EndLine: 40 }), snapshot, state: {}, nowMs: NOW, checkDisk: false });
  assert.equal(first.output.decision, 'deny');
  assert.match(first.output.reason, /^\[Context Intelligence\] a\.js lines 10-40 is already in your context from turn 2 \(~2K tokens\)/);
  assert.match(first.output.reason, /make the same call again and it will go through/);
  assert.deepEqual(Object.keys(first.state.retries), ['/r/a.js#10-40']);

  const retry = evaluatePreToolUse({ cfg, toolCall: view('/r/a.js', { StartLine: 10, EndLine: 40 }), snapshot, state: first.state, nowMs: NOW + 5_000, checkDisk: false });
  assert.deepEqual(retry.output, PASS_THROUGH);
  assert.deepEqual(retry.state.retries, {});

  // A retry long after the block is a new decision.
  const stale = evaluatePreToolUse({ cfg, toolCall: view('/r/a.js', { StartLine: 10, EndLine: 40 }), snapshot, state: first.state, nowMs: NOW + RETRY_WINDOW_MS + 1, checkDisk: false });
  assert.equal(stale.output.decision, 'deny');
});

test('duplicate read guard allows reads that are not already live', () => {
  const cfg = only('duplicateReadGuard');
  const snapshot = readSnap('/r/a.js');
  const allow = (toolCall, opts = {}) => evaluatePreToolUse({ cfg, toolCall, snapshot: opts.snapshot || snapshot, state: {}, nowMs: NOW, checkDisk: false }).output;

  assert.deepEqual(allow(view('/r/a.js')), PASS_THROUGH, 'whole file is wider than the live range');
  assert.deepEqual(allow(view('/r/a.js', { StartLine: 40, EndLine: 80 })), PASS_THROUGH, 'range runs past the live one');
  assert.deepEqual(allow(view('/r/b.js', { StartLine: 1, EndLine: 10 })), PASS_THROUGH, 'different file');
  assert.deepEqual(allow({ name: 'run_command', args: { CommandLine: 'cat /r/a.js' } }), PASS_THROUGH, 'not a read tool');
  assert.deepEqual(allow(view('/r/a.js', { StartLine: 1, EndLine: 10 }), { snapshot: { liveReads: [], turns: [] } }), PASS_THROUGH, 'edited or re-read since');
  assert.deepEqual(
    evaluatePreToolUse({ cfg: ALL_OFF, toolCall: view('/r/a.js', { StartLine: 1, EndLine: 10 }), snapshot, state: {}, nowMs: NOW, checkDisk: false }).output,
    PASS_THROUGH,
    'flag off',
  );
});

test('duplicate read guard blocks only while the file shows exactly the copy in context', (t) => {
  const cfg = only('duplicateReadGuard');
  const file = join(tempRoot(t), 'a.js');
  const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  writeFileSync(file, text);
  const held = readResult(text, { start: 1, end: 50 });
  const reRead = ({ copy = held, resultStep = 0 } = {}) =>
    evaluatePreToolUse({
      cfg,
      toolCall: view(file, { StartLine: 10, EndLine: 40 }),
      snapshot: readSnap(file, { resultStep }),
      steps: [{ type: 'GENERIC', content: copy }],
      state: {},
      nowMs: NOW,
    }).output;

  assert.equal(reRead().decision, 'deny', 'unchanged since the read');
  setMtime(file, Date.now() + 3_600_000);
  assert.equal(reRead().decision, 'deny', 'touched, same text: a fresh read would show the same lines');

  // Any change to what the copy shows lets the read through, whatever the file's times say.
  const edits = [
    [text.replace('line 20\n', 'line twenty\n'), 'a requested line changed'],
    [text.replace('line 45\n', 'line forty-five\n'), 'a line the copy shows outside the requested range changed'],
    [text.replace('line 20\n', 'line 20 \n'), 'trailing whitespace'],
    [text.replace('line 20\n', 'line 20\r\n'), 'a line ending'],
    [`${text}line 61\n`, 'the line count changed'],
    [text.replace('line 30\n', ''), 'a line removed'],
  ];
  for (const [next, why] of edits) {
    writeFileSync(file, next);
    setMtime(file, Date.now() - 3_600_000);
    assert.deepEqual(reRead(), PASS_THROUGH, why);
  }
  writeFileSync(file, text.replace('line 55\n', 'line fifty-five\n'));
  assert.equal(reRead().decision, 'deny', 'only a line the copy does not show changed');
  writeFileSync(file, text);
  assert.equal(reRead().decision, 'deny', 'changed and changed back: the copy is current again');

  // Only a complete text result the guard can line up with the file counts.
  const stamps = 'Created At: 2026-12-03T16:00:00+01:00\nCompleted At: 2026-12-03T16:00:01+01:00\n';
  assert.deepEqual(reRead({ resultStep: null }), PASS_THROUGH, 'result step unknown');
  assert.deepEqual(reRead({ resultStep: 5 }), PASS_THROUGH, 'result step missing');
  for (const [copy, why] of [
    [`${stamps}Encountered error in step execution: file does not exist`, 'an error'],
    [`${stamps}Showing binary file of type image/png`, 'a binary file'],
    [`${stamps}Partial read (lines 1-50 of 60). Showing bytes 0-99 of 341 in this line range, truncated at the 100-byte limit.\n1: line 1`, 'cut at the byte limit'],
    [held.slice(0, -3), 'cut short'],
    [held.replace('of 60', 'of 61'), 'another line count'],
    [`note\n${held}`, 'not the result format'],
  ]) {
    assert.deepEqual(reRead({ copy }), PASS_THROUGH, why);
  }
  rmSync(file);
  assert.deepEqual(reRead(), PASS_THROUGH, 'the file is gone');
});

test('duplicate read guard: a copy cut at the line limit covers only the lines it shows', (t) => {
  const cfg = only('duplicateReadGuard');
  const root = tempRoot(t);
  const file = join(root, 'long.js');
  const text = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n');
  writeFileSync(file, text);
  const held = readResult(text);
  assert.match(held, /\nShowing lines 1-800 of 1000\n/);
  const decide = (args, copy = held, path = file) =>
    evaluatePreToolUse({ cfg, toolCall: view(path, args), snapshot: readSnap(path, { range: null }), steps: [{ content: copy }], state: {}, nowMs: NOW }).output.decision;

  assert.equal(decide({}), 'deny', 'the same whole-file read shows the same 800 lines');
  assert.equal(decide({ StartLine: 100, EndLine: 200 }), 'deny', 'lines the copy shows');
  assert.equal(decide({ StartLine: 790, EndLine: 810 }), 'allow', 'runs past the lines the copy shows');
  assert.equal(decide({ StartLine: 900 }), 'allow', 'lines the copy never showed');

  // The marker for a missing final newline is part of the copy.
  const short = join(root, 'short.js');
  writeFileSync(short, 'a\nb');
  const whole = readResult('a\nb');
  assert.match(whole, /\n2: b\n\(no newline at end of file\)$/);
  assert.equal(decide({}, whole, short), 'deny');
  writeFileSync(short, 'a\nb\n');
  assert.equal(decide({}, whole, short), 'allow', 'a final newline added');
});

test('path keys: a POSIX path keeps backslashes and surrounding whitespace, a Windows path folds', () => {
  assert.equal(normalizeFilePath('/r/d\\a.js'), '/r/d\\a.js');
  assert.notEqual(normalizeFilePath('/r/d\\a.js'), normalizeFilePath('/r/d/a.js'));
  assert.equal(normalizeFilePath('/r/space.js '), '/r/space.js ');
  assert.equal(normalizeFilePath('file:///r//d/./a.js/'), '/r/d/a.js');
  assert.equal(normalizeFilePath('"/r/d/a.js"'), '/r/d/a.js', 'JSON-quoted argument');
  for (const win of ['C:\\R\\a.js', 'c:/r/a.js', ' C:\\R\\a.js ', 'file:///C:/R/a.js', '/C:\\R\\a.js']) {
    assert.equal(normalizeFilePath(win), 'c:/r/a.js', win);
  }
  assert.equal(normalizeFilePath('src\\a.js'), 'src/a.js', 'a relative path folds as before');
});

test('duplicate read guard matches reads by the same path key, and lets edge-whitespace paths through', () => {
  const cfg = only('duplicateReadGuard');
  const decide = (readPath, livePath) =>
    evaluatePreToolUse({ cfg, toolCall: view(readPath, { StartLine: 1, EndLine: 10 }), snapshot: readSnap(livePath), state: {}, nowMs: NOW, checkDisk: false }).output.decision;
  assert.equal(decide('/r/d\\a.js', '/r/d/a.js'), 'allow', 'the copy came from d/a.js');
  assert.equal(decide('/r/d/a.js', '/r/d\\a.js'), 'allow', 'the copy came from d\\a.js');
  assert.equal(decide('/r/d\\a.js', '/r/d\\a.js'), 'deny');
  assert.equal(decide('file:///r//d/a.js', '/r/d/a.js'), 'deny', 'spellings of one POSIX path still match');
  assert.equal(decide('C:\\r\\a.js', 'c:/r/a.js'), 'deny', 'both spellings of a Windows path name one file');
  assert.equal(decide('/r/space.js', '/r/space.js '), 'allow', 'the copy came from space.js with a trailing space');
  // The host may trim the argument or open it as given, so either file could be read.
  assert.equal(decide('/r/space.js ', '/r/space.js '), 'allow', 'trailing space');
  assert.equal(decide(' /r/a.js', ' /r/a.js'), 'allow', 'leading space');
});

test('the parser keeps live reads of d\\a.js and d/a.js apart, and an edit of one leaves the other', () => {
  const user = { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' };
  const result = (i) => ({ step_index: i, type: 'GENERIC', status: 'DONE', content: readResult(source('A'), { end: 50 }) });
  const liveKeys = (steps) => analyzeTranscriptSteps(steps).liveReads.map((r) => r.key);
  const batch = (a, b) => [user, planner(1, '2026-12-03T15:00:00Z', 10_000, 0, [view(a, lines50), view(b, lines50)]), result(2), result(3), planner(4, '2026-12-03T15:00:10Z', 2_000, 10_000)];

  const posix = batch('/r/d\\a.js', '/r/d/a.js');
  assert.deepEqual(liveKeys(posix), ['/r/d\\a.js', '/r/d/a.js'], 'two files: neither read supersedes the other');
  assert.deepEqual(liveKeys(batch('C:\\r\\a.js', 'c:/R/a.js')), ['c:/r/a.js'], 'one Windows file: the later read supersedes');

  posix[4] = planner(4, '2026-12-03T15:00:10Z', 2_000, 10_000, [{ name: 'replace_file_content', args: { TargetFile: '/r/d/a.js' } }]);
  posix.push({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 'ok' }, planner(6, '2026-12-03T15:00:20Z', 2_500, 12_000));
  assert.deepEqual(liveKeys(posix), ['/r/d\\a.js'], 'the edit of d/a.js leaves the copy of d\\a.js live');
});

test('PreToolUse end to end: re-reading a live range is denied once, the retry passes', (t) => {
  const root = tempRoot(t);
  const file = join(root, 'src', 'a.js');
  mkdirSync(dirname(file));
  writeFileSync(file, source('A'));
  const path = readTranscript(root, [{ path: file, result: readResult(readFileSync(file, 'utf8'), { end: 50 }) }]);
  const [live] = analyzeFile(path).liveReads;
  assert.equal(live.turn, 2, 'turn 2 first held the result');
  assert.equal(live.resultStep, 2, 'the step holding the result text');

  const first = preToolUse(root, path, file);
  assert.equal(first.decision, 'deny');
  assert.match(first.reason, /a\.js lines 5-20 is already in your context from turn 2/);
  assert.deepEqual(preToolUse(root, path, file), PASS_THROUGH, 'retry goes through');

  // Other read tools and other events are untouched.
  const env = envFor(root, { duplicateReadGuard: true });
  assert.deepEqual(runHook({ conversationId: CONV, transcriptPath: path, hookEventName: 'PreToolUse', toolCall: { name: 'list_dir', args: {} } }, { env }), PASS_THROUGH);
});

test('PreToolUse: files read side by side are each blocked once, and every retry goes through', async (t) => {
  const root = tempRoot(t);
  const files = ['a', 'b', 'c', 'd'].map((n) => join(root, `${n}.js`));
  for (const f of files) writeFileSync(f, source(basename(f)));
  const path = readTranscript(root, files.map((f) => ({ path: f, result: readResult(readFileSync(f, 'utf8'), { end: 50 }) })));
  const env = envFor(root, { duplicateReadGuard: true });
  /** All reads at once, as hooks for one batch of tool calls may run. */
  const batch = () =>
    Promise.all(
      files.map(
        (f) =>
          new Promise((resolve, reject) => {
            const input = JSON.stringify({ conversationId: CONV, transcriptPath: path, hookEventName: 'PreToolUse', toolCall: { id: 't1', ...view(f, { StartLine: 5, EndLine: 20 }) } });
            const child = execFile(process.execPath, [HOOK_SCRIPT, 'PreToolUse'], { env, timeout: 20_000 }, (err, out) => (err ? reject(err) : resolve(JSON.parse(out).decision)));
            child.stdin?.end(input);
          }),
      ),
    );
  for (let round = 0; round < 3; round += 1) {
    assert.deepEqual(await batch(), files.map(() => 'deny'), `round ${round}: first reads`);
    assert.equal(retriesLeft(root).length, files.length);
    assert.deepEqual(await batch(), files.map(() => 'allow'), `round ${round}: retries`);
    assert.deepEqual(retriesLeft(root), []);
  }
});

test('PreToolUse: a read is not blocked when the block could not be remembered', (t) => {
  const root = tempRoot(t);
  const file = join(root, 'a.js');
  writeFileSync(file, source('A'));
  const path = readTranscript(root, [{ path: file, result: readResult(readFileSync(file, 'utf8'), { end: 50 }) }]);
  // A file where the state folder should be: nothing can be saved, whoever runs the test.
  writeFileSync(join(root, 'plugin-data'), '');
  for (const attempt of [1, 2]) assert.deepEqual(preToolUse(root, path, file), PASS_THROUGH, `attempt ${attempt}`);
});

test('PreToolUse end to end: a file changed after the read but before the next turn reads fresh', (t) => {
  const root = tempRoot(t);
  const file = join(root, 'a.js');
  writeFileSync(file, source('A'));
  const before = statSync(file);
  const path = readTranscript(root, [{ path: file, result: readResult(readFileSync(file, 'utf8'), { end: 50 }) }]);
  // Replaced right after the read, keeping the old timestamps (cp -p): only the text tells.
  writeFileSync(file, source('B'));
  utimesSync(file, before.atime, before.mtime);
  assert.deepEqual(preToolUse(root, path, file), PASS_THROUGH);
  assert.deepEqual(retriesLeft(root), [], 'no retry allowance spent on a fresh read');
});

test('PreToolUse end to end: identical reads in one batch that reach different files', { skip: NO_SYMLINKS }, (t) => {
  const root = tempRoot(t);
  writeFileSync(join(root, 'a.js'), source('A'));
  writeFileSync(join(root, 'b.js'), source('B'));
  const link = join(root, 'current.js');
  // The batch reads current.js lines 1-50 twice: the first read opens A, then
  // the link moves and the second opens B. The link is back at A afterwards.
  repoint(link, 'a.js');
  const first = readResult(readFileSync(link, 'utf8'), { end: 50 });
  repoint(link, 'b.js');
  const second = readResult(readFileSync(link, 'utf8'), { end: 50 });
  repoint(link, 'a.js');
  const path = readTranscript(root, [
    { path: link, result: first },
    { path: link, result: second },
  ]);
  assert.deepEqual(analyzeFile(path).liveReads.map((r) => r.resultStep), [3], 'the later copy (B) is the live one');

  assert.deepEqual(preToolUse(root, path, link), PASS_THROUGH, 'the link reaches A; the live copy shows B');
  assert.deepEqual(retriesLeft(root), []);
  repoint(link, 'b.js');
  assert.equal(preToolUse(root, path, link).decision, 'deny', 'the link reaches B, which the live copy shows');
});

test('PreToolUse end to end: on POSIX a filename with a backslash is its own file', { skip: process.platform === 'win32' && 'a Windows path cannot hold a backslash' }, (t) => {
  const root = tempRoot(t);
  mkdirSync(join(root, 'd'));
  const slashed = join(root, 'd', 'a.js');
  const backslashed = `${root}/d\\a.js`;
  for (const p of [slashed, backslashed]) writeFileSync(p, source('A'));
  assert.notEqual(statSync(slashed).ino, statSync(backslashed).ino, 'two files');
  const path = readTranscript(root, [{ path: backslashed, result: readResult(readFileSync(backslashed, 'utf8'), { end: 50 }) }]);

  assert.deepEqual(preToolUse(root, path, slashed), PASS_THROUGH, 'd/a.js holds the same text, but the copy came from d\\a.js');
  assert.deepEqual(retriesLeft(root), []);
  const blocked = preToolUse(root, path, backslashed);
  assert.equal(blocked.decision, 'deny', 'd\\a.js is unchanged since the read');
  assert.match(blocked.reason, /\] d\\a\.js lines 5-20 is already/);

  // Edit the file with the backslash; d/a.js stays as it was.
  writeFileSync(backslashed, source('B'));
  assert.deepEqual(preToolUse(root, path, backslashed, { StartLine: 6, EndLine: 21 }), PASS_THROUGH);
  assert.equal(readFileSync(slashed, 'utf8'), source('A'));
});

test('PreToolUse end to end: one batch reads d\\a.js and d/a.js; each is blocked once, then retried', { skip: process.platform === 'win32' && 'a Windows path cannot hold a backslash' }, (t) => {
  const root = tempRoot(t);
  mkdirSync(join(root, 'd'));
  const slashed = join(root, 'd', 'a.js');
  const backslashed = `${root}/d\\a.js`;
  writeFileSync(slashed, source('A'));
  writeFileSync(backslashed, source('B'));
  const path = readTranscript(root, [
    { path: backslashed, result: readResult(readFileSync(backslashed, 'utf8'), { end: 50 }) },
    { path: slashed, result: readResult(readFileSync(slashed, 'utf8'), { end: 50 }) },
  ]);
  assert.equal(analyzeFile(path).liveReads.length, 2, 'both reads stay live');

  assert.equal(preToolUse(root, path, backslashed).decision, 'deny');
  assert.equal(preToolUse(root, path, slashed).decision, 'deny');
  assert.deepEqual(preToolUse(root, path, backslashed), PASS_THROUGH, 'd\\a.js retried');
  assert.deepEqual(preToolUse(root, path, slashed), PASS_THROUGH, 'd/a.js retried');
  assert.deepEqual(retriesLeft(root), []);
});

test('PreToolUse end to end: a filename ending in a space is not its trimmed sibling', { skip: process.platform === 'win32' && 'Windows drops trailing spaces from filenames' }, (t) => {
  const root = tempRoot(t);
  const spaced = join(root, 'space.js ');
  const plain = join(root, 'space.js');
  for (const p of [spaced, plain]) writeFileSync(p, source('A'));
  assert.notEqual(statSync(spaced).ino, statSync(plain).ino, 'two files');
  const path = readTranscript(root, [{ path: spaced, result: readResult(readFileSync(spaced, 'utf8'), { end: 50 }) }]);
  assert.equal(analyzeFile(path).liveReads[0].key, normalizeFilePath(spaced));
  assert.ok(normalizeFilePath(spaced).endsWith('space.js '), 'the key keeps the space');

  // Edit `space.js `; `space.js` keeps the text the copy shows.
  writeFileSync(spaced, source('B'));
  assert.deepEqual(preToolUse(root, path, spaced), PASS_THROUGH, 'the file the copy came from changed');
  assert.deepEqual(preToolUse(root, path, plain), PASS_THROUGH, 'space.js holds that text, but the copy came from `space.js `');
  // Even unedited: the host may trim the argument or not, so the guard cannot tell which file a fresh read opens.
  writeFileSync(spaced, source('A'));
  assert.deepEqual(preToolUse(root, path, spaced), PASS_THROUGH);
  assert.deepEqual(retriesLeft(root), [], 'no retry allowance spent');
});

test('PreToolUse end to end: the copy is what the read opened, though the link moved around the open', { skip: NO_SYMLINKS }, (t) => {
  const root = tempRoot(t);
  writeFileSync(join(root, 'a.js'), source('A'));
  writeFileSync(join(root, 'b.js'), source('B'));
  const link = join(root, 'current.js');
  repoint(link, 'a.js');

  // PreToolUse for the original read sees the link at A and lets the read through.
  const issued = readTranscript(root, [{ path: link }], { answered: false });
  assert.deepEqual(preToolUse(root, issued, link, lines50), PASS_THROUGH);
  // Between the hook and the open, the link moves to B; the read opens B; the link returns to A.
  repoint(link, 'b.js');
  const result = readResult(readFileSync(link, 'utf8'), { end: 50 });
  repoint(link, 'a.js');
  const path = readTranscript(root, [{ path: link, result }]);

  assert.deepEqual(preToolUse(root, path, link), PASS_THROUGH, 'the link reaches A; the read returned B');
  repoint(link, 'b.js');
  assert.equal(preToolUse(root, path, link).decision, 'deny', 'the link reaches B, the file the read opened');
});

test('PreToolUse end to end: a parent directory swapped for another copy reads fresh', (t) => {
  const root = tempRoot(t);
  for (const [dir, text] of [['src', source('A')], ['src.next', source('B')]]) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'a.js'), text);
  }
  const file = join(root, 'src', 'a.js');
  const path = readTranscript(root, [{ path: file, result: readResult(readFileSync(file, 'utf8'), { end: 50 }) }]);
  const swap = (from, to) => {
    renameSync(join(root, 'src'), join(root, to));
    renameSync(join(root, from), join(root, 'src'));
  };
  swap('src.next', 'src.old');
  assert.deepEqual(preToolUse(root, path, file), PASS_THROUGH, 'another file sits at the path');
  swap('src.old', 'src.next');
  assert.equal(preToolUse(root, path, file).decision, 'deny', 'the original is back');
});

test('PreToolUse end to end: a FIFO at the path is not waited on', { skip: process.platform === 'win32' && 'no mkfifo on Windows' }, (t) => {
  const root = tempRoot(t);
  const file = join(root, 'a.js');
  writeFileSync(file, source('A'));
  const path = readTranscript(root, [{ path: file, result: readResult(readFileSync(file, 'utf8'), { end: 50 }) }]);
  rmSync(file);
  execFileSync('mkfifo', [file]);
  assert.deepEqual(preToolUse(root, path, file), PASS_THROUGH);
});

test('duplicate read guard keeps a retry allowance per file range', () => {
  const cfg = only('duplicateReadGuard');
  const snapshot = {
    liveReads: [
      { key: '/r/a.js', path: '/r/a.js', range: null, label: 'a.js', tokens: 900, turn: 2 },
      { key: '/r/b.js', path: '/r/b.js', range: null, label: 'b.js', tokens: 900, turn: 2 },
    ],
    turns: [{ turn: 2, createdAt: '2026-12-03T15:00:10Z' }],
  };
  let state = {};
  const step = (path, at) => {
    const r = evaluatePreToolUse({ cfg, toolCall: view(path), snapshot, state, nowMs: NOW + at, checkDisk: false });
    state = r.state;
    return r.output.decision;
  };
  // A batch of two duplicates, then the same batch retried in the same order.
  assert.deepEqual([step('/r/a.js', 0), step('/r/b.js', 1), step('/r/a.js', 2), step('/r/b.js', 3)], ['deny', 'deny', 'allow', 'allow']);
  // Expired allowances are dropped rather than kept forever.
  step('/r/a.js', 4);
  step('/r/b.js', RETRY_WINDOW_MS + 10);
  assert.deepEqual(Object.keys(state.retries), ['/r/b.js#all']);
});

test('compaction cycles count /compact checkpoints and inferred context drops once each', () => {
  const p = (i, input, model = 'gemini-4-hydrogen-high') => ({
    step_index: i,
    type: 'PLANNER_RESPONSE',
    created_at: `2026-12-03T15:00:${String(i).padStart(2, '0')}Z`,
    model,
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: 10,
  });
  const user = { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' };
  const cycles = (steps) => compactionCycle(analyzeTranscriptSteps(steps));
  assert.equal(cycles([user, p(1, 100_000), p(2, 120_000)]), 0);
  // Context dropped with no checkpoint step: the parser infers a compaction.
  assert.equal(cycles([user, p(1, 200_000), p(2, 40_000)]), 1);
  const checkpoint = { step_index: 3, type: 'CHECKPOINT', status: 'DONE', output_tokens: 3_000, content: 'summary' };
  // A /compact checkpoint the model has not answered yet counts already...
  assert.equal(cycles([user, p(1, 200_000), p(2, 220_000), checkpoint]), 1);
  // ...and its reconciliation turn does not count it twice.
  assert.equal(cycles([user, p(1, 200_000), p(2, 220_000), checkpoint, p(4, 30_000)]), 1);
  assert.equal(compactionCycle({ turns: [] }), 0);

  // Fired advisories reset after an inferred compaction too.
  const cfg = only('heavyContextSubagentNudge');
  const heavy = { ...snapFor({ ctx: HEAVY_CONTEXT_TOKENS + 10_000, perTurn: 9_000 }) };
  const first = evaluatePreInvocation({ cfg, snapshot: heavy, state: {}, nowMs: NOW });
  const dropped = { ...heavy, turns: [{ turn: 1, contextTokens: 300_000 }, { turn: 2, contextTokens: 160_000, compacted: true }] };
  assert.equal(evaluatePreInvocation({ cfg, snapshot: dropped, state: first.state, nowMs: NOW }).messages.length, 1);
});

// ---------------------------------------------------------------------------
// Self-inspection CLI gate

test('inspect.mjs explains how to enable itself when selfInspectionSkill is off', (t) => {
  const root = tempRoot(t);
  const off = envFor(root, { compactionNudge: true });
  const text = execFileSync(process.execPath, [INSPECT_SCRIPT, '--conversation', CONV], { env: off, encoding: 'utf8' });
  assert.equal(text.trim(), DISABLED_MESSAGE);
  assert.match(DISABLED_MESSAGE, /Beta/);
  const json = JSON.parse(execFileSync(process.execPath, [INSPECT_SCRIPT, '--json'], { env: off, encoding: 'utf8' }));
  assert.deepEqual(json, { disabled: true, message: DISABLED_MESSAGE });
  // --help still works while disabled.
  assert.match(execFileSync(process.execPath, [INSPECT_SCRIPT, '--help'], { env: off, encoding: 'utf8' }), /Usage: inspect\.mjs/);

  // Turned on, it reads the session (here: a missing one, so a real lookup error).
  const on = envFor(join(root), { selfInspectionSkill: true });
  const res = spawnSync(process.execPath, [INSPECT_SCRIPT, '--conversation', CONV, '--app-data-dir', join(root, 'appdata')], { env: on, encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Transcript not found/);
  assert.equal(inspectMain(['--help'], { env: on }), 0);
});

// ---------------------------------------------------------------------------
// Side-pane UI

const SNAP = {
  conversationId: 'aaaaaaaa-1111-2222-3333-444444444444',
  hasData: true,
  etag: 'e1',
  currentContext: 40_000,
  modelContextLimit: 1_000_000,
  turnCount: 1,
  turns: [{ turn: 1, contextTokens: 40_000, cacheReadTokens: 0, newInputTokens: 40_000, outputTokens: 10 }],
  breakdown: {},
  cache: {},
};

test('Settings → Beta: one checkbox and tooltip per flag, loaded from and saved to the config', async () => {
  const app = await bootApp({ snapshot: SNAP, beta: { compactionNudge: true, selfInspectionSkill: true } });
  assert.ok(app.$('tab-settings').classList.contains('hidden'));
  app.$('tabbtn-settings').dispatchEvent({ type: 'click' });
  assert.ok(!app.$('tab-settings').classList.contains('hidden'));
  assert.ok(app.$('tab-overview').classList.contains('hidden'));
  assert.equal(app.$('tabbtn-settings').getAttribute('aria-selected'), 'true');
  const section = app.$('sec-beta');
  const boxes = section.querySelectorAll('.beta-check');
  assert.deepEqual(boxes.map((b) => b.dataset.flag), BETA_FLAGS);
  for (const b of boxes) {
    const tip = app.$(b.getAttribute('aria-describedby'));
    assert.ok(tip && tip.getAttribute('role') === 'tooltip' && tip.textContent.length > 40, `${b.dataset.flag} has a tooltip`);
  }
  // No standing subtext: the status line is empty until something fails.
  assert.equal(app.$('beta-status').textContent, '');
  assert.deepEqual(app.betaRequests, [{ method: 'GET', body: null }]);
  assert.deepEqual(boxes.filter((b) => b.checked).map((b) => b.dataset.flag), ['compactionNudge', 'selfInspectionSkill']);
  assert.equal(app.$('beta-meta').textContent, '2/6');
  // Loading the config is not a context poll.
  assert.equal(app.requests.length, 1);

  const guard = boxes.find((b) => b.dataset.flag === 'duplicateReadGuard');
  guard.checked = true;
  guard.dispatchEvent({ type: 'change' });
  await flush();
  assert.deepEqual(app.betaRequests.at(-1), { method: 'POST', body: { duplicateReadGuard: true } });
  assert.equal(app.betaStore.duplicateReadGuard, true);
  assert.equal(app.$('beta-meta').textContent, '3/6');
  assert.equal(guard.disabled, false);
});

test('Settings → Beta reverts a checkbox and says so when saving fails', async () => {
  const app = await bootApp({ snapshot: SNAP, betaFails: true });
  assert.match(app.$('beta-status').textContent, /unavailable/);
  assert.ok(app.$('beta-status').classList.contains('is-failed'));
  const box = app.$('sec-beta').querySelectorAll('.beta-check')[0];
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  await flush();
  assert.equal(box.checked, false);
  assert.match(app.$('beta-status').textContent, /Could not save/);
});

// ---------------------------------------------------------------------------
// Bench A/B per flag

test('bench --beta picks the treatment arm flags; control always runs with all off', async () => {
  const { betaConfigForArm, parseBenchArgs, runBenchmark } = await import('../bench/run-bench.mjs');
  assert.deepEqual(parseBenchArgs(['run']).beta, ['selfInspectionSkill']);
  assert.deepEqual(parseBenchArgs(['run', '--beta', 'compactionNudge,duplicateReadGuard']).beta, ['compactionNudge', 'duplicateReadGuard']);
  assert.deepEqual(parseBenchArgs(['run', '--beta=all']).beta, [...BETA_FLAGS]);
  assert.deepEqual(parseBenchArgs(['run', '--beta', 'none']).beta, []);
  assert.throws(() => parseBenchArgs(['run', '--beta', 'turbo']), /Unknown --beta flag "turbo"/);

  assert.deepEqual(betaConfigForArm(false, ['compactionNudge']), ALL_OFF);
  assert.deepEqual(betaConfigForArm(true, ['compactionNudge']), only('compactionNudge'));

  const plan = runBenchmark(parseBenchArgs(['run', '--dry-run', '--beta', 'runawayOutputAlert'])).plan;
  for (const p of plan) assert.deepEqual(p.beta, p.arm === 'control' ? ALL_OFF : only('runawayOutputAlert'));
  assert.equal(hookStateDir({ env: { AGY_CTX_HOOK_STATE_DIR: '/custom', PLUGIN_DATA: '/other' } }), '/custom');
  // /tmp is shared on Linux: another user's folder can't be written and holds their quota.
  const uid = process.getuid?.();
  assert.equal(basename(hookStateDir({ env: {} })), `agy-context-monitor-hooks${uid == null ? '' : `-${uid}`}`);
});
