import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInitialState,
  decodeKey,
  handleKey,
  parseArgs,
  pollSnapshot,
  renderFrame,
  usageText,
} from '../cli/tui.mjs';
import {
  BETA_ITEMS,
  loadCliConfig,
  saveCliConfig,
  stripAnsi,
  visibleLen,
  writeSessionBeacon,
} from '../cli/shared.mjs';
import { detectLauncher, escapeAppleScript, launchTui, shellQuote } from '../cli/launch-tui.mjs';
import { parseTuiSlashCommand, runHook } from '../hooks/context-hooks.mjs';
import { buildSurvivalSummary } from '../sidecars/context_monitor/parser/prompt-cache.mjs';
import { loadBetaConfig, saveBetaConfig } from '../sidecars/context_monitor/parser/beta.mjs';
import { repoDir } from './helpers/zip.mjs';

const CONV_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const CONV_B = 'bbbbbbbb-1111-2222-3333-444444444444';

function writeTranscript(appDataDir, id, lines, mtimeMs = Date.now()) {
  const logs = join(appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const file = join(logs, 'transcript_full.jsonl');
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const sec = mtimeMs / 1000;
  utimesSync(file, sec, sec);
  return file;
}

function makeRichSnap() {
  const now = Date.now();
  const survival = buildSurvivalSummary([
    { gapMs: 30_000, warm: true, retention: 0.95, observedAtMs: now - 120_000 },
    { gapMs: 90_000, warm: true, retention: 0.92, observedAtMs: now - 90_000 },
    { gapMs: 320_000, warm: false, retention: 0, selfEviction: true, prevRunMs: 180_000, missedTokens: 40_000, observedAtMs: now - 30_000 },
    { gapMs: 15_000, warm: false, effortSwitch: true, fromEffort: 'high', toEffort: 'low', missedTokens: 20_000, observedAtMs: now - 10_000 },
  ]);
  return {
    conversationId: CONV_A,
    hasData: true,
    modelName: 'Orchestrator · Hydrogen',
    plannerModelName: 'Orchestrator',
    executorModelName: 'Gemini 4 Hydrogen',
    modelContextLimit: 1_000_000,
    autoCompactLimit: 512_000,
    currentContext: 260_000,
    compactedPending: false,
    turnCount: 4,
    breakdown: {
      files: 110_000,
      thinking: 60_000,
      assistant: 40_000,
      terminal: 25_000,
      systemPrompt: 15_000,
      userMessages: 10_000,
    },
    cache: {
      cacheRate: 0.84,
      cachedPrefix: 210_000,
      newInput: 50_000,
      lastOutput: 900,
      totalOutput: 12_400,
      lastTurnMs: now - 45_000,
      compacted: false,
      ttl: { ttlMs: 300_000, source: 'learned', regime: 'fixed', sampleCount: 6 },
      survival,
      busts: {
        ttlExpired: 1,
        likelyTtlExpired: 0,
        evicted: 0,
        unknown: 0,
        prefixMutated: 1,
        wastedTokens: 55_000,
        causes: { 'SKILL.md loaded': 1 },
      },
      models: [
        { modelName: 'Orchestrator', survival, ttl: { ttlMs: 300_000, source: 'learned', regime: 'fixed', sampleCount: 4 } },
        { modelName: 'Gemini 4 Hydrogen', survival, ttl: { ttlMs: 300_000, source: 'prior', regime: 'fixed', sampleCount: 2 } },
      ],
    },
    compactionPlan: { target: 280_000, lo: 220_000, hi: 340_000, floor: 100_000, capped: false, floorAboveCap: false },
    growth: { turnsSinceCompact: 4, models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 260_000, perTurn: 12_000, sampleTurns: 4 }] },
    deadWeight: {
      totalTokens: 32_000,
      staleCount: 2,
      duplicateCount: 1,
      topItems: [{ label: 'src/auth.ts', reason: 'stale', tokens: 20_000 }],
    },
    topHogs: [
      { label: 'src/auth.ts', category: 'files', tokens: 45_000 },
      { label: 'npm test', category: 'terminal', tokens: 25_000 },
    ],
    cost: {
      total: 2.34,
      saved: 4.12,
      estimated: false,
      delegation: { saved: 0.85 },
      quota: { groupName: 'Pro', fiveHour: { remainingFraction: 0.72 }, weekly: { remainingFraction: 0.88 } },
    },
    subagents: {
      count: 2,
      heavy: 1,
      totalTokens: 80_000,
      cacheRate: 0.65,
      cost: 0.42,
      costEstimated: false,
      items: [{ id: CONV_B, role: 'Codebase Researcher', turns: 8, peakContext: 160_000, heavyStart: true, longRun: false }],
    },
    turns: [
      { turn: 1, modelName: 'Orchestrator', contextTokens: 40_000, cacheReadTokens: 0, newInputTokens: 40_000, outputTokens: 500, cacheRate: 0, deltaTokens: 40_000, cacheEvent: null, compacted: false },
      { turn: 2, modelName: 'Gemini 4 Hydrogen', contextTokens: 120_000, cacheReadTokens: 90_000, newInputTokens: 30_000, outputTokens: 800, cacheRate: 0.75, deltaTokens: 80_000, cacheEvent: 'prefix_mutated', cacheBreak: { label: 'SKILL.md loaded' }, missedCacheTokens: 30_000, compacted: false },
      { turn: 3, modelName: 'Gemini 4 Hydrogen', contextTokens: 200_000, cacheReadTokens: 170_000, newInputTokens: 30_000, outputTokens: 600, cacheRate: 0.85, deltaTokens: 80_000, cacheEvent: null, compacted: true, compactionRoi: { before: 412_000, after: 18_000, dropPct: 96, rereadCount: 3, rereadTokens: 19_000 } },
      { turn: 4, modelName: 'Orchestrator', contextTokens: 260_000, cacheReadTokens: 210_000, newInputTokens: 50_000, outputTokens: 900, cacheRate: 0.81, deltaTokens: 60_000, cacheEvent: null, compacted: false },
    ],
  };
}

test('tui parseArgs and decodeKey handle all flags and escape sequences', () => {
  const def = parseArgs([], { env: {} });
  assert.equal(def.tab, 'overview');
  assert.equal(def.interval, 1000);
  assert.equal(def.once, false);

  const custom = parseArgs(['-c', CONV_A, '--tab=cache', '--interval', '500', '--app', 'cli', '--no-color', '--once'], { env: {} });
  assert.equal(custom.conversation, CONV_A);
  assert.equal(custom.tab, 'cache');
  assert.equal(custom.interval, 500);
  assert.equal(custom.app, 'cli');
  assert.equal(custom.color, false);
  assert.equal(custom.once, true);

  assert.ok(usageText().includes('tui.mjs'));
  assert.throws(() => parseArgs(['--tab', 'bogus']), /Invalid --tab/);
  assert.throws(() => parseArgs(['--interval', '50']), /Invalid --interval/);

  assert.equal(decodeKey('\x03'), 'ctrl+c');
  assert.equal(decodeKey('\x1b'), 'escape');
  assert.equal(decodeKey('\x1b[Z'), 'shift+tab');
  assert.equal(decodeKey('\x1b[A'), 'up');
  assert.equal(decodeKey('\x1b[B'), 'down');
  assert.equal(decodeKey('\x1b[C'), 'right');
  assert.equal(decodeKey('\x1b[D'), 'left');
  assert.equal(decodeKey('\x1b[H'), 'home');
  assert.equal(decodeKey('\x1b[F'), 'end');
  assert.equal(decodeKey('q'), 'q');
});

test('renderFrame fits exact dimensions across all tabs and overlays in narrow and wide layouts', () => {
  const state = createInitialState({ color: true });
  state.rawSnapshot = makeRichSnap();
  state.snapshot = state.rawSnapshot;
  state.sessionTitle = 'Refactor CLI telemetry';
  state.followSource = 'beacon-cwd';
  state.sessions = [{ id: CONV_A, title: 'Refactor CLI telemetry', appLabel: 'CLI', mtimeMs: Date.now(), size: 12_000, isSubagent: false }];

  const sizes = [
    [48, 26],
    [112, 34],
  ];

  for (const [cols, rows] of sizes) {
    for (const tab of ['overview', 'history', 'cache', 'settings']) {
      state.tab = tab;
      state.overlay = null;
      const lines = renderFrame(state, cols, rows);
      assert.equal(lines.length, rows, `${tab} at ${cols}x${rows}: row count`);
      for (const line of lines) {
        assert.ok(visibleLen(line) <= cols, `${tab} at ${cols}x${rows}: line width ${visibleLen(line)} > ${cols}`);
      }
      const plain = stripAnsi(lines.join('\n'));
      if (tab === 'overview') {
        assert.ok(plain.includes('51% used'));
        assert.ok(plain.includes('Breakdown'));
        assert.ok(plain.includes('AUTO·CLI'));
      } else if (tab === 'history') {
        assert.ok(plain.includes('Turn history'));
        assert.ok(plain.includes('Top context hogs'));
      } else if (tab === 'cache') {
        assert.ok(plain.includes('Cache survival'));
        assert.ok(plain.includes('Self-evictions'));
      } else if (tab === 'settings') {
        assert.ok(plain.includes('Display settings'));
        for (const item of BETA_ITEMS) {
          assert.ok(plain.includes(item.label), `missing beta label ${item.label}`);
        }
      }
    }

    for (const overlay of ['sessions', 'help']) {
      state.overlay = overlay;
      const lines = renderFrame(state, cols, rows);
      assert.equal(lines.length, rows);
      for (const line of lines) {
        assert.ok(visibleLen(line) <= cols);
      }
    }
  }
});

test('handleKey drives tabs, scrubbing, overlays, and persists CLI + Beta configs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-tui-keys-'));
  const cliFile = join(root, 'cli.json');
  const betaFile = join(root, 'beta.json');
  const env = { ...process.env, AGY_CTX_CLI_CONFIG: cliFile, AGY_CTX_BETA_CONFIG: betaFile };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const state = createInitialState({ color: false }, { cliConfig: loadCliConfig({ env, home: root }), betaConfig: loadBetaConfig({ env, home: root }) });
  state.rawSnapshot = makeRichSnap();
  state.snapshot = state.rawSnapshot;
  state.sessions = [{ id: CONV_A, title: 'Session A', appLabel: 'CLI', mtimeMs: Date.now(), size: 1000, isSubagent: false }];

  const actions = {
    onSaveCliConfig: (cfg) => saveCliConfig(cfg, { env, home: root }),
    onSaveBetaConfig: (patch) => saveBetaConfig(patch, { env, home: root }),
    onRefreshSessions: () => {},
  };

  // Tab switching
  handleKey(state, '2', actions);
  assert.equal(state.tab, 'history');
  handleKey(state, 'left', actions);
  assert.equal(state.selectedTurnIdx, 2);
  handleKey(state, 'home', actions);
  assert.equal(state.selectedTurnIdx, 0);
  handleKey(state, 'm', actions);
  assert.equal(state.historyModelFilter, 'Orchestrator');

  // Overview expand toggles
  handleKey(state, '1', actions);
  handleKey(state, 'w', actions);
  assert.equal(state.wasteExpanded, true);
  handleKey(state, 'u', actions);
  assert.equal(state.subagentsExpanded, true);

  // Session switcher overlay
  handleKey(state, 's', actions);
  assert.equal(state.overlay, 'sessions');
  handleKey(state, 'down', actions);
  const pickOut = handleKey(state, 'enter', actions);
  assert.equal(pickOut.needsRefresh, true);
  assert.equal(state.pinnedConvId, CONV_A);
  assert.equal(state.overlay, null);

  // Settings: cycle ceiling & toggle first Beta flag
  handleKey(state, '4', actions);
  handleKey(state, 'right', actions);
  assert.equal(loadCliConfig({ env, home: root }).limit, '128000');

  handleKey(state, 'down', actions); // compact
  handleKey(state, 'down', actions); // ttl
  handleKey(state, 'down', actions); // first beta flag (compactionNudge)
  handleKey(state, ' ', actions);
  assert.equal(loadBetaConfig({ env, home: root }).compactionNudge, true);

  // Quit
  assert.equal(handleKey(state, 'q', actions).quit, true);
});

test('pollSnapshot prioritizes cwd beacon over newer transcript, and --once renders cleanly', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-tui-poll-'));
  const cliDir = join(root, 'antigravity-cli');
  const beaconFile = join(root, 'beacon.json');
  const env = { ...process.env, AGY_CTX_CLI_BEACON: beaconFile, AGY_CTX_DISABLE_USAGE: '1' };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const now = Date.now();
  writeTranscript(
    cliDir,
    CONV_A,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Repo A session' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now - 5_000).toISOString(), model: 'gemini-4-hydrogen-high', input_tokens: 15_000, cache_read_tokens: 5_000, output_tokens: 200 },
    ],
    now - 10_000,
  );
  writeTranscript(
    cliDir,
    CONV_B,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Repo B newer session' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now - 1_000).toISOString(), model: 'gemini-4-hydrogen-high', input_tokens: 35_000, cache_read_tokens: 5_000, output_tokens: 300 },
    ],
    now,
  );

  writeSessionBeacon({ conversationId: CONV_A, cwd: '/tmp/repo-a', nowMs: now }, { env, home: root });

  const state = createInitialState({ color: false });
  pollSnapshot(state, { appDataDirs: [cliDir], cwd: '/tmp/repo-a', env, home: root, nowMs: now });
  assert.equal(state.resolvedConvId, CONV_A);
  assert.equal(state.followSource, 'beacon-cwd');

  // Subprocess --once smoke test
  const proc = spawnSync(
    process.execPath,
    [join(repoDir, 'cli', 'tui.mjs'), '--once', '--no-color', '-d', cliDir],
    { encoding: 'utf8', env: { ...env, COLUMNS: '90', LINES: '24' } },
  );
  assert.equal(proc.status, 0, proc.stderr);
  assert.ok(proc.stdout.includes('Context Intelligence'));
  assert.ok(proc.stdout.includes('Breakdown'));
});

test('launch-tui detectLauncher picks multiplexer, macOS terminal, TTY, or headless cleanly', () => {
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  assert.equal(escapeAppleScript('a"b\\c'), 'a\\"b\\\\c');

  const tmuxPopup = detectLauncher({ env: { TMUX: '/tmp/tmux-1000/default,1,0' }, platform: 'linux', tuiArgs: ['--tab', 'cache'] });
  assert.equal(tmuxPopup.method, 'tmux-popup');
  assert.equal(tmuxPopup.cmd, 'tmux');
  assert.ok(tmuxPopup.args.includes('display-popup'));

  const tmuxSplit = detectLauncher({ env: { TMUX: '/tmp/tmux-1000/default,1,0' }, split: true, platform: 'linux' });
  assert.equal(tmuxSplit.method, 'tmux-split');
  assert.ok(tmuxSplit.args.includes('split-window'));

  assert.equal(detectLauncher({ env: { ZELLIJ: '1' }, platform: 'linux' }).method, 'zellij');
  assert.equal(detectLauncher({ env: { WEZTERM_PANE: '1' }, platform: 'linux' }).method, 'wezterm');
  assert.equal(detectLauncher({ env: { KITTY_WINDOW_ID: '1' }, platform: 'linux' }).method, 'kitty');
  assert.equal(detectLauncher({ env: { TERM_PROGRAM: 'iTerm.app' }, platform: 'darwin' }).method, 'iterm2');
  assert.equal(detectLauncher({ env: { TERM_PROGRAM: 'ghostty' }, platform: 'darwin' }).method, 'ghostty');
  assert.equal(detectLauncher({ env: { TERM_PROGRAM: 'Apple_Terminal' }, platform: 'darwin' }).method, 'terminal-app');
  assert.equal(detectLauncher({ env: {}, platform: 'linux', isTty: true }).method, 'tty');
  assert.equal(detectLauncher({ env: {}, platform: 'linux', isTty: false }), null);
});

test('PreInvocation hook intercepts /context-monitor:tui and /tui with 0 LLM turns and launches once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-tui-hook-'));
  const env = {
    ...process.env,
    AGY_CTX_BETA_CONFIG: join(root, 'missing-beta.json'),
    AGY_CTX_HOOK_STATE_DIR: join(root, 'hook-state'),
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(parseTuiSlashCommand('/context-intelligence:tui'), { matched: true, split: false, tab: '' });
  assert.deepEqual(parseTuiSlashCommand('/context-monitor:tui'), { matched: true, split: false, tab: '' });
  assert.deepEqual(parseTuiSlashCommand('/tui --split --tab cache'), { matched: true, split: true, tab: 'cache' });
  assert.deepEqual(
    parseTuiSlashCommand('<USER_REQUEST>/context-monitor:tui --tab=history</USER_REQUEST>\n<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>'),
    { matched: true, split: false, tab: 'history' },
  );
  assert.equal(parseTuiSlashCommand('please open the tui'), null);

  let launchCount = 0;
  let called = null;
  const launcher = (opts) => {
    launchCount += 1;
    called = opts;
    return { launched: true, method: 'tmux-split', label: 'tmux split pane', command: 'node tui.mjs' };
  };

  const out = runHook(
    { conversationId: CONV_A, lastUserInput: '/context-monitor:tui --split --tab cache', invocationNum: 0, initialNumSteps: 1 },
    { event: 'PreInvocation', env, home: root, launchTuiImpl: launcher },
  );
  assert.equal(out.terminationBehavior, 'terminate');
  assert.equal(out.injectSteps[0].systemMessage.metadata, undefined);
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /tmux split pane/);
  assert.equal(launchCount, 1);
  assert.equal(called.conversationId, CONV_A);
  assert.equal(called.split, true);
  assert.equal(called.tab, 'cache');

  // Repeating the same turn (same conversationId + initialNumSteps) does NOT launch a second time.
  const dup = runHook(
    { conversationId: CONV_A, lastUserInput: '/context-monitor:tui --split --tab cache', invocationNum: 0, initialNumSteps: 1 },
    { event: 'PreInvocation', env, home: root, launchTuiImpl: launcher },
  );
  assert.equal(dup.terminationBehavior, 'terminate');
  assert.equal(launchCount, 1);

  // Headless fallback still terminates with 0 LLM turns and shows copyable command.
  const headless = runHook(
    { conversationId: CONV_B, lastUserInput: '/tui', invocationNum: 0, initialNumSteps: 1 },
    {
      event: 'PreInvocation',
      env,
      home: root,
      launchTuiImpl: () => ({ launched: false, method: 'none', label: '', command: 'node /p/tui.mjs' }),
    },
  );
  assert.equal(headless.terminationBehavior, 'terminate');
  assert.match(headless.injectSteps[0].systemMessage.systemMessage, /node \/p\/tui\.mjs/);

  // Normal prompts with Beta off still return {}.
  assert.deepEqual(
    runHook({ conversationId: CONV_A, lastUserInput: 'fix the bug', invocationNum: 0 }, { event: 'PreInvocation', env, home: root }),
    {},
  );

  // invocationNum >= 1 does not re-trigger (0-indexed in agy).
  assert.deepEqual(
    runHook({ conversationId: CONV_A, lastUserInput: '/tui', invocationNum: 1 }, { event: 'PreInvocation', env, home: root }),
    {},
  );

  // Prompts that merely quote <USER_REQUEST>/tui</USER_REQUEST> are NOT intercepted.
  assert.equal(parseTuiSlashCommand('What does <USER_REQUEST>/tui</USER_REQUEST> mean?'), null);
});

test('Codex review regressions: CJK cell width, control-char sanitization, scrolling, negative deltas, ROI, non-bust events, save errors, launcher errors, Windows command', () => {
  // 1. CJK cell width & control-char sanitization in renderFrame
  const state = createInitialState({ color: false });
  const rich = makeRichSnap();
  rich.turns[1].cacheEvent = 'model_switch';
  delete rich.turns[1].cacheBreak;
  rich.turns[1].deltaTokens = -28_000;
  rich.turns[2].compaction = { beforeTokens: 412_000, afterTokens: 18_000, reReadFiles: 3, reReadTokens: 19_000 };
  delete rich.turns[2].compactionRoi;
  rich.topHogs = [{ label: 'bad\nfile\x1b[31m.ts', category: 'files', tokens: 12_000 }];
  state.rawSnapshot = rich;
  state.snapshot = rich;
  state.sessionTitle = '检查'.repeat(24) + '\n\x1b[31m';

  const headerLines = renderFrame(state, 80, 24);
  assert.equal(headerLines.length, 24);
  for (const l of headerLines) assert.ok(visibleLen(l) <= 80, `exceeded 80 cells: ${visibleLen(l)}`);

  // 2. History: negative delta sign, non-bust event, parser turn.compaction ROI, sanitized hog label
  state.tab = 'history';
  state.selectedTurnIdx = 1;
  const hist1 = renderFrame(state, 90, 24).join('\n');
  assert.ok(hist1.includes('(-28K)'), hist1);
  assert.ok(hist1.includes('Event: model switch'), hist1);
  assert.ok(!hist1.includes('Cache bust: model_switch'), hist1);
  assert.ok(hist1.includes('bad file.ts'), hist1);

  state.selectedTurnIdx = 2;
  const hist2 = renderFrame(state, 90, 24).join('\n');
  assert.ok(hist2.includes('Compaction ROI: 412K -> 18K (-96%) · 3 re-reads (+19K)'), hist2);

  // 3. Short-screen scrolling for Settings and Sessions overlay
  state.tab = 'settings';
  state.settingsCursor = 8; // last Beta item (Self-inspection CLI)
  const shortSettings = renderFrame(state, 90, 18).join('\n');
  assert.ok(shortSettings.includes('Self-inspection CLI'), shortSettings);

  state.sessions = Array.from({ length: 20 }, (_, i) => ({
    id: `aaaaaaaa-1111-2222-3333-${String(i).padStart(12, '0')}`,
    title: `Session #${i}`,
    appLabel: 'CLI',
    mtimeMs: Date.now(),
    size: 1000,
    isSubagent: false,
  }));
  state.overlay = 'sessions';
  state.sessionCursor = 20;
  const shortSessions = renderFrame(state, 90, 18).join('\n');
  assert.ok(shortSessions.includes('Session #19'), shortSessions);

  // 4. Settings save error does not throw or mutate state
  state.overlay = null;
  state.tab = 'settings';
  state.settingsCursor = 0;
  const beforeLimit = state.cliConfig.limit;
  handleKey(state, 'right', {
    onSaveCliConfig: () => {
      throw new Error('EISDIR');
    },
  });
  assert.equal(state.cliConfig.limit, beforeLimit);
  assert.match(state.statusFlash, /Save failed/);

  // 5. Launcher failure returns launched: false and Windows command uses double quotes
  const failed = launchTui({
    env: { TMUX: '/tmp/tmux-1000/default,1,0' },
    platform: 'linux',
    isTty: false,
    spawnSyncImpl: () => ({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: null }),
  });
  assert.equal(failed.launched, false);

  const winCmd = launchTui({
    platform: 'win32',
    env: {},
    isTty: false,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    tuiPath: 'C:\\Users\\tester\\cli\\tui.mjs',
  }).command;
  assert.ok(winCmd.includes("PowerShell: & 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\tester\\cli\\tui.mjs'"), winCmd);
  assert.ok(winCmd.includes('cmd.exe:    "C:\\Program Files\\nodejs\\node.exe" C:\\Users\\tester\\cli\\tui.mjs'), winCmd);
});

test('Codex round 2 regressions: beacon transcript fallback, Overview scrolling, concurrent settings merge, pin sanitization, tmux popup probe', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-tui-r2-'));
  const beaconFile = join(root, 'beacon.json');
  const cliCfgFile = join(root, 'cli-config.json');
  const env = {
    ...process.env,
    AGY_CTX_CLI_BEACON: beaconFile,
    AGY_CTX_CLI_CONFIG: cliCfgFile,
    AGY_CTX_DISABLE_USAGE: '1',
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Beacon with valid UUID + readable transcriptPath outside discovered appDataDirs falls back to transcriptPath
  const now = Date.now();
  const customDir = join(root, 'outside-app-data');
  const customPath = writeTranscript(
    customDir,
    CONV_A,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Outside transcript' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now - 2_000).toISOString(), model: 'gemini-4-hydrogen-high', input_tokens: 22_000, cache_read_tokens: 8_000, output_tokens: 150 },
    ],
    now,
  );
  writeSessionBeacon({ conversationId: CONV_A, transcriptPath: customPath, cwd: '/tmp/outside-proj', nowMs: now }, { env, home: root });
  const emptyAppDir = join(root, 'empty-app-data');
  mkdirSync(emptyAppDir, { recursive: true });
  const fallbackState = createInitialState({ color: false });
  pollSnapshot(fallbackState, { appDataDirs: [emptyAppDir], cwd: '/tmp/outside-proj', env, home: root, nowMs: now });
  assert.equal(fallbackState.resolvedConvId, CONV_A);
  assert.equal(fallbackState.snapshot?.hasData, true);
  assert.equal(fallbackState.followSource, 'beacon-cwd');

  // 2. Overview vertical scrolling in narrow split pane (80x16) reaches Cache and Cost & Output
  const scrollState = createInitialState({ color: false });
  const rich = makeRichSnap();
  scrollState.rawSnapshot = rich;
  scrollState.snapshot = rich;
  const topFrame = renderFrame(scrollState, 80, 16).join('\n');
  assert.ok(topFrame.includes('more'), topFrame);
  assert.ok(!topFrame.includes('Cost & Output'), topFrame);

  handleKey(scrollState, 'end');
  const bottomFrame = renderFrame(scrollState, 80, 16).join('\n');
  assert.ok(bottomFrame.includes('Cost & Output'), bottomFrame);
  assert.ok(bottomFrame.includes('above'), bottomFrame);

  scrollState.snapshot = { ...rich, cost: { ...rich.cost, pricingProblem: 'The price file is not valid JSON.' } };
  assert.ok(renderFrame(scrollState, 80, 60).join('\n').includes('The price file is not valid JSON.'));

  handleKey(scrollState, 'home');
  assert.equal(scrollState.overviewScroll, 0);

  // 3. Concurrent TUI instances preserve each other's settings changes
  const instA = createInitialState({ color: false, tab: 'settings' }, { cliConfig: loadCliConfig({ env, home: root }) });
  const instB = createInitialState({ color: false, tab: 'settings' }, { cliConfig: loadCliConfig({ env, home: root }) });
  const saveCfg = (patch) => saveCliConfig(patch, { env, home: root });

  instA.settingsCursor = 0; // limit
  handleKey(instA, 'right', { onSaveCliConfig: saveCfg });
  assert.equal(loadCliConfig({ env, home: root }).limit, '128000');

  instB.settingsCursor = 1; // compactAt (instB still had limit='auto' in memory)
  handleKey(instB, 'right', { onSaveCliConfig: saveCfg });
  const mergedOnDisk = loadCliConfig({ env, home: root });
  assert.equal(mergedOnDisk.limit, '128000');
  assert.notEqual(mergedOnDisk.compactAt, 'auto');
  assert.equal(instB.cliConfig.limit, '128000');
  assert.equal(instB.cliConfig.compactAt, mergedOnDisk.compactAt);

  // 4. Pinning a session with ANSI/control characters sanitizes statusFlash and footer
  const pinState = createInitialState({ color: false });
  pinState.rawSnapshot = rich;
  pinState.snapshot = rich;
  pinState.sessions = [
    { id: CONV_A, title: '\x1b[31mEvil\nTitle\x07', appLabel: 'CLI', mtimeMs: now, size: 1000, isSubagent: false },
  ];
  pinState.overlay = 'sessions';
  pinState.sessionCursor = 1;
  handleKey(pinState, 'enter');
  assert.equal(pinState.statusFlash, 'Pinned Evil Title');
  assert.ok(!pinState.statusFlash.includes('\x1b'));
  assert.ok(!pinState.statusFlash.includes('\n'));
  const footerFrame = renderFrame(pinState, 90, 24).join('\n');
  assert.ok(footerFrame.includes('Pinned Evil Title'), footerFrame);
  assert.ok(!footerFrame.includes('\x1b'));

  // 5. tmux-popup probes both display-popup support and active target client
  const oldTmux = launchTui({
    env: { TMUX: '/tmp/tmux-1000/default,1,0' },
    platform: 'linux',
    isTty: false,
    spawnSyncImpl: (_cmd, args) =>
      args[0] === 'list-commands' ? { status: 1, stdout: '' } : { status: 0, stdout: '/dev/ttys001\n' },
  });
  assert.equal(oldTmux.launched, false);

  const noClientTmux = launchTui({
    env: { TMUX: '/tmp/tmux-1000/default,1,0' },
    platform: 'linux',
    isTty: false,
    spawnSyncImpl: (_cmd, args) =>
      args[0] === 'list-commands'
        ? { status: 0, stdout: 'display-popup (popup) [-BCE] ...\n' }
        : { status: 0, stdout: '\n' },
  });
  assert.equal(noClientTmux.launched, false);

  let spawnedArgs = null;
  const goodTmux = launchTui({
    env: { TMUX: '/tmp/tmux-1000/default,1,0' },
    platform: 'linux',
    isTty: false,
    spawnSyncImpl: (_cmd, args) =>
      args[0] === 'list-commands'
        ? { status: 0, stdout: 'display-popup (popup) [-BCE] ...\n' }
        : { status: 0, stdout: '/dev/ttys007\n' },
    spawnImpl: (_cmd, args) => {
      spawnedArgs = args;
      return { on() {}, unref() {} };
    },
  });
  assert.equal(goodTmux.launched, true);
  assert.equal(goodTmux.method, 'tmux-popup');
  assert.equal(spawnedArgs[0], 'display-popup');
  assert.equal(spawnedArgs[1], '-c');
  assert.equal(spawnedArgs[2], '/dev/ttys007');
});

test('Codex round 3 regressions: Cache tab scrolling on short panes and Window < floor turns-to-full label', () => {
  // 1. Cache tab at 80x16 scrolls down to reveal Forensics and Learned TTL
  const cacheState = createInitialState({ color: false, tab: 'cache' });
  const rich = makeRichSnap();
  cacheState.rawSnapshot = rich;
  cacheState.snapshot = rich;

  const topCache = renderFrame(cacheState, 80, 16).join('\n');
  assert.ok(topCache.includes('Cache survival'), topCache);
  assert.ok(topCache.includes('more'), topCache);
  assert.ok(!topCache.includes('Forensics'), topCache);

  handleKey(cacheState, 'pagedown');
  handleKey(cacheState, 'pagedown');
  const bottomCache = renderFrame(cacheState, 80, 16).join('\n');
  assert.ok(bottomCache.includes('Forensics'), bottomCache);
  assert.ok(bottomCache.includes('Learned TTL'), bottomCache);
  assert.ok(bottomCache.includes('above'), bottomCache);

  handleKey(cacheState, 'pageup');
  handleKey(cacheState, 'pageup');
  assert.equal(cacheState.cacheScroll, 0);

  // 2. Overview labels countdown "to full" (not "to compact") when Window < floor
  const floorState = createInitialState({ color: false, tab: 'overview' });
  const floorSnap = {
    ...rich,
    currentContext: 100_000,
    autoCompactLimit: 128_000,
    modelContextLimit: 128_000,
    compactionPlan: {
      target: 220_000,
      lo: 180_000,
      hi: 250_000,
      floor: 160_000,
      source: 'learned',
    },
    growth: {
      turnsSinceCompact: 5,
      models: [{ modelName: 'Orchestrator', contextTokens: 100_000, perTurn: 14_000, sampleTurns: 4 }],
    },
  };
  floorState.rawSnapshot = floorSnap;
  floorState.snapshot = floorSnap;
  const overview = renderFrame(floorState, 100, 24).join('\n');
  assert.ok(overview.includes('to full'), overview);
  assert.ok(!overview.includes('to compact'), overview);
});

test('Codex round 4 regressions: History independent scroll, --app beacon filter, small viewport fit, compaction checkpoints', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-tui-r4-'));
  const beaconFile = join(root, 'beacon.json');
  const env = { ...process.env, AGY_CTX_CLI_BEACON: beaconFile, AGY_CTX_DISABLE_USAGE: '1' };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const now = Date.now();
  const rich = makeRichSnap();

  // 1. History scrolls independently via historyScroll without mutating cacheScroll
  const histState = createInitialState({ color: false, tab: 'history' });
  histState.rawSnapshot = rich;
  histState.snapshot = rich;
  histState.cacheScroll = 3;
  const shortHistTop = renderFrame(histState, 80, 12).join('\n');
  assert.ok(shortHistTop.includes('more'), shortHistTop);
  handleKey(histState, 'pagedown');
  assert.ok(histState.historyScroll > 0);
  assert.equal(histState.cacheScroll, 3);
  const shortHistBottom = renderFrame(histState, 80, 12).join('\n');
  assert.ok(shortHistBottom.includes('Turn ') || shortHistBottom.includes('Top context hogs'), shortHistBottom);

  // 2. --app ide ignores a CLI beacon's direct transcriptPath and picks the IDE session
  const cliDir = join(root, 'antigravity-cli');
  const ideDir = join(root, 'antigravity-ide');
  const cliTx = writeTranscript(
    cliDir,
    CONV_A,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'CLI session' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now).toISOString(), model: 'gemini-4-hydrogen-high', input_tokens: 15_000, cache_read_tokens: 0, output_tokens: 100 },
    ],
    now,
  );
  writeTranscript(
    ideDir,
    CONV_B,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'IDE session' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now - 5_000).toISOString(), model: 'gemini-4-hydrogen-high', input_tokens: 25_000, cache_read_tokens: 0, output_tokens: 100 },
    ],
    now - 5_000,
  );
  writeSessionBeacon({ conversationId: CONV_A, transcriptPath: cliTx, cwd: '/tmp/app-filter', nowMs: now }, { env, home: root });
  const ideState = createInitialState({ color: false });
  pollSnapshot(ideState, { appDataDirs: [cliDir, ideDir], app: 'ide', cwd: '/tmp/app-filter', env, home: root, nowMs: now });
  assert.equal(ideState.resolvedConvId, CONV_B);

  // 3. Small viewport (25x9) emits strictly 9 rows each <= 25 visible cells
  const tinyLines = renderFrame(histState, 25, 9);
  assert.equal(tinyLines.length, 9);
  for (const l of tinyLines) assert.ok(visibleLen(l) <= 25, `exceeded 25 cells: ${visibleLen(l)}`);

  // 4. Completed compaction checkpoint stays selectable in History and is labeled (estimated)
  const cpState = createInitialState({ color: false, tab: 'history' });
  const cpSnap = {
    ...rich,
    turns: [
      ...rich.turns,
      {
        turn: 4,
        contextTokens: 20_000,
        deltaTokens: -130_000,
        compacted: true,
        isCheckpoint: true,
        cacheEvent: 'compacted',
        compaction: { beforeTokens: 150_000, afterTokens: 20_000, reReadFiles: 0, reReadTokens: 0 },
      },
    ],
  };
  cpState.rawSnapshot = cpSnap;
  cpState.snapshot = cpSnap;
  const cpFrame = renderFrame(cpState, 90, 24).join('\n');
  assert.ok(cpFrame.includes('(estimated)'), cpFrame);
  assert.ok(cpFrame.includes('150K -> 20K'), cpFrame);
});

test('the footer keeps help and quit on screen in narrow terminals', () => {
  for (const tab of ['overview', 'history', 'cache', 'settings']) {
    for (const cols of [30, 40, 60, 80, 90, 120]) {
      const state = createInitialState({ color: false, tab });
      const footer = renderFrame(state, cols, 16).at(-1) ?? '';
      assert.match(footer, /^1-4 tabs · (?:.* · )?\? help · (?:r refresh · )?q quit *$/, `${tab} at ${cols}`);
    }
  }
  const saved = createInitialState({ color: false, tab: 'settings' });
  saved.statusFlash = 'Ceiling: 256K';
  assert.match(renderFrame(saved, 60, 16).at(-1) ?? '', /^Ceiling: 256K · 1-4 tabs · .*q quit *$/);
});

test('a pinned session that does not exist says so instead of waiting', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-tui-missing-'));
  try {
    const id = 'deadbeef-0000-4000-8000-000000000000';
    const state = createInitialState({ color: false, conversation: id });
    pollSnapshot(state, { appDataDirs: [root], home: root, env: { AGY_CTX_DISABLE_USAGE: '1' } });
    const frame = renderFrame(state, 80, 16).join('\n');
    assert.match(frame, /\[PIN\]/);
    assert.ok(frame.includes(`Session ${id} was not found.`), frame);
    assert.ok(!frame.includes('Waiting for'), frame);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
