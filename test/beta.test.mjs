// Opt-in Beta features: the shared config file, the lifecycle hooks behind
// five of them, the gated self-inspection CLI, and the side-pane checkboxes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { repoDir } from './helpers/zip.mjs';
import { bootApp, flush } from './helpers/dom.mjs';
import {
  BETA_FLAGS,
  BETA_HOOK_FLAGS,
  analyzeTranscriptSteps,
  betaConfigPath,
  describeSystemMessage,
  loadBetaConfig,
  normalizeBetaConfig,
  normalizeFilePath,
  quotaBalanceForModel,
  saveBetaConfig,
} from '../sidecars/context_monitor/parser.mjs';
import {
  HEAVY_CONTEXT_TOKENS,
  NUDGE_PREFIX,
  PASS_THROUGH,
  QUOTA_PRESSURE_REMAINING,
  RETRY_WINDOW_MS,
  RUNAWAY_OUTPUT_TOKENS,
  activeModel,
  appendReadLog,
  compactionCycle,
  evaluatePreInvocation,
  evaluatePreToolUse,
  hookStateDir,
  loadHookState,
  loadReadLog,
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
});

// ---------------------------------------------------------------------------
// Duplicate read guard

// Turn 1 issued the read at 15:00:00; turn 2, ten seconds later, first held its result.
const ISSUED_AT = '2026-12-03T15:00:00Z';

function readSnap(path, { range = { start: 1, end: 50 }, turn = 2, issuedAt = ISSUED_AT } = {}) {
  return {
    // Keyed like the parser keys it: on Windows that is lowercased with forward slashes.
    liveReads: [{ key: normalizeFilePath(path), path, range, label: 'a.js', tokens: 1_962, turn, issuedAt }],
    turns: [{ turn, createdAt: '2026-12-03T15:00:10Z', contextTokens: 12_000 }],
  };
}

const view = (path, args = {}) => ({ name: 'view_file', args: { AbsolutePath: path, ...args } });

// On-disk checks compare against the file's real ctime, which no test can set
// back. A read issued `ahead` whole seconds from now comes after every status
// change the test makes first, so only the mtime the test sets decides.
const secondsFromNow = (ahead) => (Math.floor(Date.now() / 1000) + ahead) * 1000;
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const setMtime = (file, ms) => utimesSync(file, ms / 1000, ms / 1000);

const sleepUntil = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms - Date.now())));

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

/** `cp -p`: new contents, old timestamps. Windows has no cp, so copy and restore the times there. */
function copyKeepingTimes(src, dest) {
  if (process.platform !== 'win32') {
    execFileSync('cp', ['-p', src, dest]);
    return;
  }
  const { atime, mtime } = statSync(src);
  copyFileSync(src, dest);
  utimesSync(dest, atime, mtime);
}

/** The read-log entry the guard makes when it lets the original read of lines 1-50 through at `at`. */
function seenRead(path, at) {
  const { output, seen } = evaluatePreToolUse({ cfg: only('duplicateReadGuard'), toolCall: view(path, { StartLine: 1, EndLine: 50 }), snapshot: { liveReads: [] }, state: {}, nowMs: at });
  assert.deepEqual(output, PASS_THROUGH);
  return seen;
}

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

test('duplicate read guard allows reads that are not already live and unchanged', (t) => {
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

  // On disk: a file modified after the read goes through; an untouched one is blocked.
  const root = tempRoot(t);
  const file = join(root, 'a.js');
  writeFileSync(file, 'x');
  const issuedAt = secondsFromNow(60);
  const onDisk = readSnap(file, { issuedAt: iso(issuedAt) });
  // The guard let the read through 300 ms after turn 1 was stamped and logged the file it reached.
  const readLog = [seenRead(file, issuedAt + 300)];
  assert.match(readLog[0].id, /^\d+:\d+$/, 'device and file id');
  const reRead = (snap = onDisk, log = readLog) =>
    evaluatePreToolUse({ cfg, toolCall: view(file, { StartLine: 1, EndLine: 10 }), snapshot: snap, state: {}, readLog: log, nowMs: NOW }).output;
  setMtime(file, issuedAt + 60_000);
  assert.deepEqual(reRead(), PASS_THROUGH, 'changed after the turn that first held the read');
  // Changed after the read but before turn 2 (ten seconds on) first held it: the held copy is already stale.
  setMtime(file, issuedAt + 5_000);
  assert.deepEqual(reRead(), PASS_THROUGH, 'changed between the read and the next turn');
  // Stamps are truncated to the second, so the read ran somewhere in that second.
  for (const offset of [0, 500, 999]) {
    setMtime(file, issuedAt + offset);
    assert.deepEqual(reRead(), PASS_THROUGH, `changed ${offset} ms into the issuing second`);
  }
  assert.deepEqual(reRead(readSnap(file, { issuedAt: null })), PASS_THROUGH, 'read time unknown');
  setMtime(file, issuedAt - 1);
  assert.equal(reRead().decision, 'deny', 'last changed just before the read was issued');
  setMtime(file, issuedAt - 60_000);
  assert.equal(reRead().decision, 'deny');
  // Unchanged on disk, but with no reliable record of which file the read saw, the read goes through.
  assert.deepEqual(reRead(onDisk, []), PASS_THROUGH, 'the guard never saw the read go through');
  assert.deepEqual(reRead(onDisk, [{ ...readLog[0], at: issuedAt - 1 }]), PASS_THROUGH, 'logged before the read was issued: an earlier read');
  assert.deepEqual(reRead(onDisk, [{ ...readLog[0], sig: `${normalizeFilePath(file)}#1-40` }]), PASS_THROUGH, 'logged for another range');
  assert.deepEqual(reRead(onDisk, [{ ...readLog[0], id: '1:2' }]), PASS_THROUGH, 'the read saw another file');

  // An old mtime does not hide a later change: the status-change time (ctime) moved past the read.
  setMtime(file, Date.now() - 3_600_000);
  const ctimeSecond = Math.floor(statSync(file).ctimeMs / 1000) * 1000;
  assert.deepEqual(reRead(readSnap(file, { issuedAt: iso(ctimeSecond) })), PASS_THROUGH, 'ctime at or after the read');
});

test('duplicate read guard compares the file the path reaches with the one the read saw', (t) => {
  const cfg = only('duplicateReadGuard');
  const root = tempRoot(t);
  // Revision A at live/a.js and revision B in a staged copy of the directory, both in place before the read.
  for (const [dir, text] of [['live', 'A'], ['staged', 'B']]) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'a.js'), text);
  }
  const file = join(root, 'live', 'a.js');
  const issuedAt = secondsFromNow(60);
  const readLog = [seenRead(file, issuedAt + 300)];
  const reRead = () =>
    evaluatePreToolUse({ cfg, toolCall: view(file, { StartLine: 1, EndLine: 10 }), snapshot: readSnap(file, { issuedAt: iso(issuedAt) }), state: {}, readLog, nowMs: NOW }).output;
  assert.equal(reRead().decision, 'deny', 'the path still reaches revision A, unchanged');

  // Swap the parent directory (mv live old && mv staged live). Revision B's own times predate the read.
  renameSync(join(root, 'live'), join(root, 'old'));
  renameSync(join(root, 'staged'), join(root, 'live'));
  assert.equal(readFileSync(file, 'utf8'), 'B');
  const b = statSync(file);
  assert.ok(Math.max(b.mtimeMs, b.ctimeMs) < issuedAt, 'revision B looks untouched since the read');
  assert.deepEqual(reRead(), PASS_THROUGH, 'another file sits at the path');

  // Swap back: the path reaches the very file the read saw, so the copy in context still holds.
  renameSync(join(root, 'live'), join(root, 'staged'));
  renameSync(join(root, 'old'), join(root, 'live'));
  assert.equal(reRead().decision, 'deny', 'the path reaches revision A again');
});

// Windows will not rename a link over a directory link, which this test repoints.
const dirLinkSkip = NO_SYMLINKS || (process.platform === 'win32' && 'Windows cannot rename over a directory link');

test('duplicate read guard follows symlinks to the file the path reaches', { skip: dirLinkSkip }, (t) => {
  const cfg = only('duplicateReadGuard');
  const root = tempRoot(t);
  // Two revisions side by side, `live` pointing at the first, and the read path
  // reaching it through a relative chain: links/hop -> ../live -> v1.
  for (const [dir, text] of [['v1', 'A'], ['v2', 'B'], ['links', '']]) {
    mkdirSync(join(root, dir));
    if (text) writeFileSync(join(root, dir, 'a.js'), text);
  }
  const repoint = (target) => {
    symlinkSync(target, join(root, 'live.next'));
    renameSync(join(root, 'live.next'), join(root, 'live'));
  };
  repoint('v1');
  symlinkSync(join('..', 'live'), join(root, 'links', 'hop'));
  symlinkSync('missing.js', join(root, 'gone.js'));
  symlinkSync('loop2', join(root, 'loop1'));
  symlinkSync('loop1', join(root, 'loop2'));
  const file = join(root, 'links', 'hop', 'a.js');
  const issuedAt = secondsFromNow(60);
  const readLog = [seenRead(file, issuedAt + 300)];
  const reRead = (path = file) =>
    evaluatePreToolUse({ cfg, toolCall: view(path, { StartLine: 1, EndLine: 10 }), snapshot: readSnap(path, { issuedAt: iso(issuedAt) }), state: {}, readLog, nowMs: NOW }).output;

  assert.equal(readFileSync(file, 'utf8'), 'A');
  assert.equal(reRead().decision, 'deny', 'the chain still reaches v1/a.js, unchanged');
  assert.deepEqual(reRead(join(root, 'gone.js')), PASS_THROUGH, 'a dangling link reaches no file');
  assert.deepEqual(reRead(join(root, 'loop1')), PASS_THROUGH, 'a link loop reaches no file');

  // Atomically repoint `live` at v2, whose file's own times predate the read.
  repoint('v2');
  assert.equal(readFileSync(file, 'utf8'), 'B');
  assert.deepEqual(reRead(), PASS_THROUGH, 'the path now reaches v2/a.js');
  repoint('v1');
  assert.equal(reRead().decision, 'deny', 'back at the file the read saw');
});

/**
 * A transcript where turn 1 reads lines 1-50 of a file at `issuedAt` and turn 2,
 * ten seconds later, holds the result. The file's mtime is set `mtimeOffset` ms
 * from `issuedAt`; the default read time comes after the file's ctime. With
 * `viaLink`, every read goes through the symlink `src/current.js -> a.js`. With
 * `record`, the hook lets that read through 300 ms after turn 1 was stamped and
 * logs the file it reached, as it does when the guard is on during the read.
 */
function guardScenario(t, { issuedAt = secondsFromNow(60), mtimeOffset = -3_600_000, viaLink = false, record = true } = {}) {
  const root = tempRoot(t);
  const appData = join(root, 'appdata');
  const file = join(root, 'src', 'a.js');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(file, 'const a = 1;\n');
  setMtime(file, issuedAt + mtimeOffset);
  const readPath = viaLink ? join(root, 'src', 'current.js') : file;
  if (viaLink) symlinkSync('a.js', readPath);
  const path = writeTranscript(appData, CONV, [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
    planner(1, iso(issuedAt), 10_000, 0, [{ name: 'view_file', args: { AbsolutePath: readPath, StartLine: 1, EndLine: 50 } }]),
    { step_index: 2, type: 'VIEW_FILE', created_at: iso(issuedAt + 1_000), content: 'x'.repeat(4000) },
    planner(3, iso(issuedAt + 10_000), 2_000, 10_000, []),
  ]);
  const env = envFor(root, { duplicateReadGuard: true });
  const payload = {
    conversationId: CONV,
    transcriptPath: path,
    hookEventName: 'PreToolUse',
    toolCall: { id: 't1', name: 'view_file', args: { AbsolutePath: readPath, StartLine: 5, EndLine: 20 } },
  };
  const run = (args = payload.toolCall.args) =>
    JSON.parse(execFileSync(process.execPath, [HOOK_SCRIPT, 'PreToolUse'], { input: JSON.stringify({ ...payload, toolCall: { ...payload.toolCall, args } }), env, encoding: 'utf8' }));
  if (record) {
    const original = { ...payload, toolCall: { ...payload.toolCall, args: { AbsolutePath: readPath, StartLine: 1, EndLine: 50 } } };
    assert.deepEqual(runHook(original, { env, nowMs: issuedAt + 300 }), PASS_THROUGH);
  }
  return { file, readPath, path, env, payload, run };
}

test('PreToolUse end to end: re-reading a live range is denied once, the retry passes', (t) => {
  const { env, payload, run } = guardScenario(t);
  const first = run();
  assert.equal(first.decision, 'deny');
  assert.match(first.reason, /a\.js lines 5-20 is already in your context from turn 2/);
  assert.deepEqual(run(), PASS_THROUGH, 'retry goes through');

  // Other read tools and other events are untouched.
  assert.deepEqual(runHook({ ...payload, toolCall: { name: 'list_dir', args: {} } }, { env }), PASS_THROUGH);
});

test('PreToolUse end to end: a read the guard never saw go through is not blocked, and is logged once it is', (t) => {
  // The guard was off (or lost the log entry) when turn 1 read the file, so it cannot tell what the agent holds.
  const { file, env, run } = guardScenario(t, { record: false });
  assert.deepEqual(run(), PASS_THROUGH);
  assert.deepEqual(loadHookState(CONV, { env }).retries || {}, {}, 'no retry allowance spent');
  const [entry, ...more] = loadReadLog(CONV, { env });
  assert.equal(entry.sig, `${normalizeFilePath(file)}#5-20`, 'the read that went through is the baseline for its own duplicates');
  assert.deepEqual(more, []);
});

test('PreToolUse end to end: a file changed after the read but before the next turn reads fresh', async (t) => {
  // Turn 1 issued the read and turn 2, ten seconds later, holds the copy. Changed
  // 500 ms after issuance (inside the stamp's one-second window) or 5 s after it.
  for (const mtimeOffset of [500, 5_000]) {
    await t.test(`changed ${mtimeOffset} ms after the read was issued`, (st) => {
      const issuedAt = secondsFromNow(60);
      const { path, env, run } = guardScenario(st, { issuedAt, mtimeOffset });
      const snap = analyzeTranscriptSteps(readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
      assert.equal(snap.liveReads.length, 1);
      assert.equal(snap.liveReads[0].turn, 2, 'turn 2 first held the result');
      assert.equal(snap.liveReads[0].issuedAt, iso(issuedAt), 'turn 1 issued the read');

      assert.deepEqual(run(), PASS_THROUGH);
      assert.deepEqual(loadHookState(CONV, { env }).retries || {}, {}, 'no retry allowance spent on a fresh read');
    });
  }
});

test('PreToolUse end to end: a replacement that keeps the old mtime (cp -p) reads fresh', async (t) => {
  // Revision A is in place (mtime an hour old) before the read is issued, two whole seconds on.
  const issuedAt = secondsFromNow(2);
  const { file, env, run } = guardScenario(t, { issuedAt });
  const before = statSync(file);
  assert.ok(before.ctimeMs < issuedAt && before.mtimeMs < issuedAt, 'revision A predates the read');
  assert.equal(run().decision, 'deny', 'unchanged since the read: lines 5-20 are blocked');

  // After the read, copy revision B over it with the same old timestamps.
  await sleepUntil(issuedAt + 50);
  const revB = join(dirname(file), 'b.js');
  writeFileSync(revB, 'const a = 2;\n');
  utimesSync(revB, before.atime, before.mtime);
  copyKeepingTimes(revB, file);
  const after = statSync(file);
  assert.equal(readFileSync(file, 'utf8'), 'const a = 2;\n');
  assert.ok(after.mtimeMs < issuedAt, 'the copy kept the old mtime');
  assert.ok(after.ctimeMs >= issuedAt, 'but its ctime moved past the read');

  // A first read of another covered range (no retry allowance for it) goes through.
  assert.deepEqual(run({ AbsolutePath: file, StartLine: 6, EndLine: 21 }), PASS_THROUGH);
  assert.deepEqual(Object.keys(loadHookState(CONV, { env }).retries), [`${normalizeFilePath(file)}#5-20`], 'only the earlier block left an allowance');
});

test('PreToolUse end to end: a parent directory swapped for an older copy reads fresh', async (t) => {
  // Revision A at src/a.js and revision B in a staged copy of src both exist
  // before the read is issued, two whole seconds on.
  const issuedAt = secondsFromNow(2);
  const { file, env, run } = guardScenario(t, { issuedAt, record: false });
  const src = dirname(file);
  const staged = join(dirname(src), 'src.next');
  mkdirSync(staged);
  writeFileSync(join(staged, 'a.js'), 'const a = 2;\n');
  setMtime(join(staged, 'a.js'), issuedAt - 3_600_000);

  // Once turn 1 is stamped, its read goes through the real hook, which logs the file it reached.
  await sleepUntil(issuedAt + 50);
  assert.deepEqual(run({ AbsolutePath: file, StartLine: 1, EndLine: 50 }), PASS_THROUGH);
  assert.equal(run().decision, 'deny', 'unchanged since the read: lines 5-20 are blocked');

  // Before the next turn, swap the directory: mv src src.old && mv src.next src.
  renameSync(src, join(dirname(src), 'src.old'));
  renameSync(staged, src);
  assert.equal(readFileSync(file, 'utf8'), 'const a = 2;\n');
  const reached = statSync(file);
  assert.ok(reached.mtimeMs < issuedAt && reached.ctimeMs < issuedAt, 'the file the path now reaches looks untouched since the read');

  // A first read of another covered range (no retry allowance for it) goes through.
  assert.deepEqual(run({ AbsolutePath: file, StartLine: 6, EndLine: 21 }), PASS_THROUGH);
  assert.deepEqual(Object.keys(loadHookState(CONV, { env }).retries), [`${normalizeFilePath(file)}#5-20`], 'only the earlier block left an allowance');
});

test('PreToolUse end to end: a symlink repointed at an older file reads fresh', { skip: NO_SYMLINKS }, async (t) => {
  // Revision A, revision B, the link to A and a spare link to B all exist
  // before the read is issued, two whole seconds on.
  const issuedAt = secondsFromNow(2);
  const { file, readPath, env, run } = guardScenario(t, { issuedAt, viaLink: true });
  const revB = join(dirname(file), 'b.js');
  writeFileSync(revB, 'const a = 2;\n');
  setMtime(revB, issuedAt - 3_600_000);
  const spare = join(dirname(file), 'next.js');
  symlinkSync('b.js', spare);
  for (const p of [file, revB]) {
    const st = statSync(p);
    assert.ok(st.mtimeMs < issuedAt && st.ctimeMs < issuedAt, `${p} predates the read`);
  }
  assert.equal(readFileSync(readPath, 'utf8'), 'const a = 1;\n');
  assert.equal(run().decision, 'deny', 'link and file unchanged since the read: lines 5-20 are blocked');

  // After the read, repoint the link atomically (ln -s b.js next.js && mv next.js current.js).
  await sleepUntil(issuedAt + 50);
  renameSync(spare, readPath);
  assert.equal(readFileSync(readPath, 'utf8'), 'const a = 2;\n');
  const reached = statSync(readPath);
  assert.ok(reached.mtimeMs < issuedAt && reached.ctimeMs < issuedAt, 'the file the path now reaches looks untouched since the read');
  const link = lstatSync(readPath);
  assert.ok(link.mtimeMs < issuedAt, 'the link itself was made before the read');
  assert.ok(link.ctimeMs >= issuedAt, 'renaming it into place moved its ctime past the read');

  // A first read of another covered range (no retry allowance for it) goes through.
  assert.deepEqual(run({ AbsolutePath: readPath, StartLine: 6, EndLine: 21 }), PASS_THROUGH);
  assert.deepEqual(Object.keys(loadHookState(CONV, { env }).retries), [`${normalizeFilePath(readPath)}#5-20`], 'only the earlier block left an allowance');
});

test('the read log keeps each appended entry and halves itself once it grows past its cap', (t) => {
  const opts = { env: envFor(tempRoot(t)) };
  assert.deepEqual(loadReadLog(CONV, opts), [], 'no log yet');
  appendReadLog(CONV, { sig: '/r/a.js#all', at: 1, id: '1:2' }, opts);
  appendReadLog(CONV, { sig: '/r/b.js#all', at: 2, id: '1:3' }, opts);
  assert.deepEqual(
    loadReadLog(CONV, opts).map((e) => e.sig),
    ['/r/a.js#all', '/r/b.js#all'],
  );

  const long = 'x'.repeat(1_000);
  for (let i = 0; i < 300; i++) appendReadLog(CONV, { sig: `/r/${long}#${i}`, at: 10 + i, id: '1:4' }, opts);
  const left = loadReadLog(CONV, opts);
  assert.ok(left.length < 200, `kept ${left.length} of 302 entries`);
  assert.equal(left.at(-1).at, 309, 'the newest entry survives');
  assert.ok(!left.some((e) => e.sig === '/r/a.js#all'), 'the oldest entries go first');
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
});
