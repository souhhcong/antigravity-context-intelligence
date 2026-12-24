import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadStatuslineSnapshot,
  normalizeIncomingQuota,
  parseArgs,
  parseStdinPayload,
  renderStatusline,
  resolveStatuslineWidth,
  usageText,
} from '../cli/statusline.mjs';
import {
  evaluateCacheWarmth,
  evaluateCompaction,
  readSessionBeacon,
  stripAnsi,
  visibleLen,
  writeSessionBeacon,
} from '../cli/shared.mjs';
import { repoDir } from './helpers/zip.mjs';

const CONV_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const CONV_B = 'bbbbbbbb-1111-2222-3333-444444444444';

function makeSnap(overrides = {}) {
  const now = Date.now();
  return {
    conversationId: CONV_A,
    hasData: true,
    modelName: 'Gemini 4 Hydrogen',
    modelContextLimit: 1_000_000,
    autoCompactLimit: 512_000,
    currentContext: 120_000,
    compactedPending: false,
    turnCount: 10,
    breakdown: {
      files: 60_000,
      thinking: 30_000,
      assistant: 20_000,
      systemPrompt: 10_000,
    },
    cache: {
      cacheRate: 0.91,
      cachedPrefix: 100_000,
      newInput: 20_000,
      lastOutput: 500,
      totalOutput: 8_400,
      lastTurnMs: now - 60_000,
      compacted: false,
      ttl: { ttlMs: 300_000, source: 'learned', regime: 'fixed', sampleCount: 8 },
      busts: { ttlExpired: 0, likelyTtlExpired: 0, evicted: 0, unknown: 0, prefixMutated: 0, wastedTokens: 0, causes: {} },
    },
    compactionPlan: {
      target: 280_000,
      lo: 220_000,
      hi: 340_000,
      floor: 100_000,
      capped: false,
      floorAboveCap: false,
    },
    growth: {
      turnsSinceCompact: 10,
      models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 120_000, perTurn: 10_000, sampleTurns: 6 }],
    },
    deadWeight: { totalTokens: 2_000, staleCount: 0, duplicateCount: 0, topItems: [] },
    cost: { total: 1.42, saved: 3.1, estimated: false, quota: null },
    subagents: null,
    turns: [],
    ...overrides,
  };
}

test('statusline parseArgs parses flags and rejects invalid values', () => {
  const def = parseArgs([], { env: {}, columns: 90 });
  assert.equal(def.lines, 'auto');
  assert.equal(def.width, 90);
  assert.equal(def.beacon, true);
  assert.equal(def.color, true);

  const custom = parseArgs(
    ['--lines=2', '--width', '64', '-c', CONV_A, '--app', 'cli', '--limit', '200000', '--compact', 'pct:80', '--ttl', '600000', '--no-beacon', '--no-color'],
    { env: {} },
  );
  assert.equal(custom.lines, '2');
  assert.equal(custom.width, 64);
  assert.equal(custom.conversation, CONV_A);
  assert.equal(custom.app, 'cli');
  assert.equal(custom.limit, '200000');
  assert.equal(custom.compact, 'pct:80');
  assert.equal(custom.ttl, '600000');
  assert.equal(custom.beacon, false);
  assert.equal(custom.color, false);

  assert.equal(parseArgs(['-h']).help, true);
  assert.ok(usageText().includes('statusline.mjs'));

  assert.throws(() => parseArgs(['--lines', '3']), /Invalid --lines/);
  assert.throws(() => parseArgs(['--width', '5']), /Invalid --width/);
  assert.throws(() => parseArgs(['--conversation', 'bad']), /Invalid --conversation/);
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);
});

test('parseStdinPayload extracts agy statusline JSON fields safely', () => {
  assert.deepEqual(parseStdinPayload(''), { hasPayload: false });
  assert.deepEqual(parseStdinPayload('{bad'), { hasPayload: false });
  const p = parseStdinPayload(
    JSON.stringify({
      conversationId: CONV_A,
      transcriptPath: '/tmp/t.jsonl',
      cwd: '/Users/dev/repo',
      modelName: 'Gemini 4 Neon',
      title: 'Fix tests',
    }),
  );
  assert.equal(p.hasPayload, true);
  assert.equal(p.conversationId, CONV_A);
  assert.equal(p.transcriptPath, '/tmp/t.jsonl');
  assert.equal(p.cwd, '/Users/dev/repo');
  assert.equal(p.modelName, 'Gemini 4 Neon');
});

test('session beacon correlates by cwd, falls back to recent, and expires stale entries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-beacon-'));
  const beaconFile = join(root, 'beacon.json');
  const env = { ...process.env, AGY_CTX_CLI_BEACON: beaconFile };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const t0 = 1_700_000_000_000;
  writeSessionBeacon({ conversationId: CONV_A, cwd: '/tmp/repo-a', nowMs: t0 }, { env, home: root });
  writeSessionBeacon({ conversationId: CONV_B, cwd: '/tmp/repo-b', nowMs: t0 + 5_000 }, { env, home: root });

  const matchA = readSessionBeacon({ cwd: '/tmp/repo-a', nowMs: t0 + 10_000 }, { env, home: root });
  assert.equal(matchA?.conversationId, CONV_A);
  assert.equal(matchA?.match, 'cwd');

  const subA = readSessionBeacon({ cwd: '/tmp/repo-a/src/sub', nowMs: t0 + 10_000 }, { env, home: root });
  assert.equal(subA?.conversationId, CONV_A);
  assert.equal(subA?.match, 'cwd');

  const other = readSessionBeacon({ cwd: '/tmp/other', nowMs: t0 + 10_000 }, { env, home: root });
  assert.equal(other?.conversationId, CONV_B);
  assert.equal(other?.match, 'recent');

  const expired = readSessionBeacon({ cwd: '/tmp/repo-a', nowMs: t0 + 40 * 60_000 }, { env, home: root });
  assert.equal(expired, null);
});

test('renderStatusline adapts between 1 line, 2-line alerts, narrow width, and --no-color', () => {
  assert.equal(renderStatusline(null, { color: false, width: 80 }), '');
  assert.equal(renderStatusline({ hasData: false }, { color: false, width: 80 }), '');

  // Normal state: --lines auto emits 1 line (no alerts).
  const normal = renderStatusline(makeSnap(), { lines: 'auto', width: 100, color: false });
  assert.equal(normal.split('\n').length, 1);
  assert.ok(normal.includes('23%'));
  assert.ok(normal.includes('120K/512K'));
  assert.ok(normal.includes('Cache 91%'));
  assert.ok(normal.includes('$1.42'));

  // --lines 2 with no alerts shows top categories + output.
  const twoLines = renderStatusline(makeSnap(), { lines: '2', width: 100, color: false });
  assert.equal(twoLines.split('\n').length, 2);
  assert.match(twoLines.split('\n')[1], /Files 50%.*Out 8\.4K/);

  // Alert state: --lines auto emits 2 lines with alerts.
  const alertSnap = makeSnap({
    currentContext: 300_000,
    deadWeight: { totalTokens: 45_000, staleCount: 2, duplicateCount: 1, topItems: [] },
    cache: {
      ...makeSnap().cache,
      busts: { ttlExpired: 2, likelyTtlExpired: 0, evicted: 0, unknown: 0, prefixMutated: 0, wastedTokens: 42_000, causes: {} },
    },
    cost: {
      total: 2.5,
      estimated: false,
      quota: { groupName: 'Pro', fiveHour: { remainingFraction: 0.18 }, weekly: { remainingFraction: 0.5 } },
    },
    subagents: { count: 3, heavy: 1, totalTokens: 40_000, cacheRate: 0.5, cost: 0.3 },
  });
  const alerted = renderStatusline(alertSnap, { lines: 'auto', width: 120, color: false });
  const parts = alerted.split('\n');
  assert.equal(parts.length, 2);
  assert.ok(parts[0].includes('Compact ready'));
  assert.ok(parts[1].includes('Waste 45K'));
  assert.ok(parts[1].includes('2 busts'));
  assert.ok(parts[1].includes('Quota 5h 18%'));
  assert.ok(parts[1].includes('3 sub (1 heavy)'));

  // --lines 1 suppresses Line 2 even with alerts.
  assert.equal(renderStatusline(alertSnap, { lines: '1', width: 120, color: false }).split('\n').length, 1);

  // Narrow width fits strictly within width and --no-color has zero ANSI escapes.
  const narrow = renderStatusline(alertSnap, { lines: 'auto', width: 48, color: true });
  for (const line of narrow.split('\n')) {
    assert.ok(visibleLen(line) <= 48, `line exceeded 48 cols: ${visibleLen(line)}`);
  }
  const plain = renderStatusline(alertSnap, { lines: 'auto', width: 100, color: false });
  assert.equal(plain, stripAnsi(plain));
});

test('statusline CLI reads agy JSON from stdin, prints telemetry, and writes beacon', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-statusline-e2e-'));
  const cliDir = join(root, 'antigravity-cli');
  const logs = join(cliDir, 'brain', CONV_A, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const transcriptPath = join(logs, 'transcript_full.jsonl');
  const lines = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Inspect statusline' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(Date.now() - 20_000).toISOString(),
      model: 'gemini-4-hydrogen-high',
      input_tokens: 18_000,
      cache_read_tokens: 12_000,
      output_tokens: 250,
    },
  ];
  writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const beaconFile = join(root, 'beacon.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const proc = spawnSync(
    process.execPath,
    [join(repoDir, 'cli', 'statusline.mjs'), '--no-color', '-d', cliDir],
    {
      input: JSON.stringify({ conversationId: CONV_A, transcriptPath, cwd: '/tmp/my-project' }),
      encoding: 'utf8',
      env: { ...process.env, AGY_CTX_CLI_BEACON: beaconFile },
    },
  );
  assert.equal(proc.status, 0, proc.stderr);
  assert.ok(proc.stdout.includes('30K/512K'), proc.stdout);

  const beacon = JSON.parse(readFileSync(beaconFile, 'utf8'));
  assert.equal(beacon.latest.conversationId, CONV_A);
});

test('statusline CLI outputs empty string for empty/new agy sessions instead of capturing another session', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-statusline-empty-'));
  const cliDir = join(root, 'antigravity-cli');
  const existingLogs = join(cliDir, 'brain', CONV_A, '.system_generated', 'logs');
  mkdirSync(existingLogs, { recursive: true });
  writeFileSync(
    join(existingLogs, 'transcript_full.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Older session' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), model: 'gemini-4-hydrogen-high', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 100 },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  const beaconFile = join(root, 'beacon.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const runWith = (stdinObj) =>
    spawnSync(process.execPath, [join(repoDir, 'cli', 'statusline.mjs'), '--no-color', '-d', cliDir], {
      input: JSON.stringify(stdinObj),
      encoding: 'utf8',
      env: { ...process.env, AGY_CTX_CLI_BEACON: beaconFile },
    });

  // 1. Fresh agy launch with no conversationId/transcriptPath yet.
  const emptyLaunch = runWith({ cwd: '/tmp/fresh-repo', modelName: 'Gemini 4 Neon' });
  assert.equal(emptyLaunch.status, 0, emptyLaunch.stderr);
  assert.equal(emptyLaunch.stdout, '');

  // 2. New conversationId whose transcript file does not exist yet on disk.
  const newSession = runWith({ conversationId: CONV_B, cwd: '/tmp/fresh-repo' });
  assert.equal(newSession.status, 0, newSession.stderr);
  assert.equal(newSession.stdout, '');

  // 3. Transcript exists with only USER_INPUT and 0 model turns (hasData: false).
  const userOnlyLogs = join(cliDir, 'brain', CONV_B, '.system_generated', 'logs');
  mkdirSync(userOnlyLogs, { recursive: true });
  const userOnlyPath = join(userOnlyLogs, 'transcript_full.jsonl');
  writeFileSync(userOnlyPath, `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hello' })}\n`);
  const noTurns = runWith({ conversationId: CONV_B, transcriptPath: userOnlyPath, cwd: '/tmp/fresh-repo' });
  assert.equal(noTurns.status, 0, noTurns.stderr);
  assert.equal(noTurns.stdout, '');
});

test('statusline applies manual TTL to live warmth and suppresses compact countdown when --compact off', () => {
  const now = Date.now();
  // Idle 6m: cold under 5m learned TTL, warm under --ttl 600000 (10m).
  const snap = makeSnap({
    currentContext: 105_000,
    autoCompactLimit: 128_000,
    modelContextLimit: 128_000,
    cache: {
      ...makeSnap().cache,
      lastTurnMs: now - 360_000,
      ttl: { ttlMs: 300_000, source: 'learned', regime: 'fixed', sampleCount: 6 },
    },
    growth: {
      turnsSinceCompact: 6,
      models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 105_000, perTurn: 12_000, sampleTurns: 4 }],
    },
  });

  const autoTtl = renderStatusline(snap, { lines: '1', width: 100, color: false, cliConfig: { ttl: 'auto', compactAt: 'auto' }, nowMs: now });
  assert.ok(autoTtl.includes('cold'), autoTtl);

  const manualTtl = renderStatusline(snap, { lines: '1', width: 100, color: false, cliConfig: { ttl: '600000', compactAt: 'auto' }, nowMs: now });
  assert.ok(!manualTtl.includes('cold'), manualTtl);
  assert.match(manualTtl, /4:00|3:59/);

  const compactOff = renderStatusline(snap, { lines: 'auto', width: 100, color: false, cliConfig: { ttl: '600000', compactAt: 'off' }, nowMs: now });
  assert.ok(!compactOff.includes('to compact'), compactOff);
  assert.equal(compactOff.split('\n').length, 1);
});

test('single-turn session shows Warming only until the effective TTL runs out', () => {
  const now = Date.now();
  const firstTurn = (idleMs) =>
    makeSnap({
      turnCount: 1,
      cache: {
        ...makeSnap().cache,
        cachedPrefix: 0,
        lastTurnMs: now - idleMs,
        ttl: { ttlMs: 300_000, source: 'prior', regime: 'fixed', sampleCount: 0 },
      },
    });
  const render = (snap, ttl = 'auto') =>
    renderStatusline(snap, { lines: '1', width: 120, color: false, cliConfig: { ttl, compactAt: 'auto' }, nowMs: now });

  assert.match(render(firstTurn(60_000)), /warming/);
  const expired = render(firstTurn(20 * 60_000));
  assert.doesNotMatch(expired, /warming/);
  assert.match(expired, /cold/);
  // A longer manual TTL keeps the first-turn cache warm for longer.
  assert.match(render(firstTurn(20 * 60_000), '1800000'), /warming/);

  assert.equal(evaluateCacheWarmth(firstTurn(60_000), now).state, 'warming');
  assert.equal(evaluateCacheWarmth(firstTurn(270_000), now).state, 'expiring');
  assert.equal(evaluateCacheWarmth(firstTurn(20 * 60_000), now).label, 'Cold (15m past TTL)');
  // Past a day, days and hours: not "435h33m".
  assert.equal(evaluateCacheWarmth(firstTurn(5 * 60_000 + (435 * 60 + 33) * 60_000), now).label, 'Cold (18d3h past TTL)');
  assert.equal(evaluateCacheWarmth(firstTurn(5 * 60_000 + 48 * 3_600_000), now).label, 'Cold (2d past TTL)');
});

test('session beacon disambiguates two terminals sharing the same cwd via terminal key', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-beacon-term-'));
  const beaconFile = join(root, 'beacon.json');
  const baseEnv = { ...process.env, AGY_CTX_CLI_BEACON: beaconFile };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const t0 = 1_700_000_000_000;
  writeSessionBeacon({ conversationId: CONV_A, cwd: '/tmp/shared-repo', nowMs: t0 }, { env: { ...baseEnv, TMUX_PANE: '%1' }, home: root });
  writeSessionBeacon({ conversationId: CONV_B, cwd: '/tmp/shared-repo', nowMs: t0 + 1000 }, { env: { ...baseEnv, TMUX_PANE: '%2' }, home: root });

  const pane1 = readSessionBeacon({ cwd: '/tmp/shared-repo', nowMs: t0 + 2000 }, { env: { ...baseEnv, TMUX_PANE: '%1' }, home: root });
  const pane2 = readSessionBeacon({ cwd: '/tmp/shared-repo', nowMs: t0 + 2000 }, { env: { ...baseEnv, TMUX_PANE: '%2' }, home: root });
  assert.equal(pane1?.conversationId, CONV_A);
  assert.equal(pane1?.match, 'terminal');
  assert.equal(pane2?.conversationId, CONV_B);
  assert.equal(pane2?.match, 'terminal');
});

test('Codex round 2 regressions: workspace payload dir, terminal_width layout, and active-model unexpired quota alert', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sl-r2-'));
  const beaconFile = join(root, 'beacon.json');
  const cliDir = join(root, 'antigravity-cli');
  const env = { ...process.env, AGY_CTX_CLI_BEACON: beaconFile, AGY_CTX_DISABLE_USAGE: '1' };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. workspace.current_dir / workspace.project_dir + terminal_width parsing
  const pA = parseStdinPayload(
    JSON.stringify({
      session_id: CONV_A,
      workspace: { current_dir: '/tmp/proj-a', project_dir: '/tmp/proj-a-root' },
      terminal_width: 40,
    }),
  );
  assert.equal(pA.cwd, '/tmp/proj-a');
  assert.equal(pA.terminalWidth, 40);

  const pB = parseStdinPayload(
    JSON.stringify({
      session_id: CONV_B,
      workspace: { project_dir: '/tmp/proj-b' },
      terminal_width: 52,
    }),
  );
  assert.equal(pB.cwd, '/tmp/proj-b');
  assert.equal(pB.terminalWidth, 52);

  // resolveStatuslineWidth uses payload.terminalWidth unless --width was explicitly passed
  const defaultOpts = parseArgs([], { env: {}, columns: undefined });
  assert.equal(resolveStatuslineWidth(defaultOpts, pA), 40);
  const explicitOpts = parseArgs(['--width', '88'], { env: {}, columns: undefined });
  assert.equal(resolveStatuslineWidth(explicitOpts, pA), 88);

  // Two-project beacon isolation via agy's workspace payload shape
  const now = 1_700_000_000_000;
  loadStatuslineSnapshot({ opts: { appDataDirs: [cliDir] }, payload: pA, env: { ...env, TMUX_PANE: '%10' }, home: root, nowMs: now });
  loadStatuslineSnapshot({ opts: { appDataDirs: [cliDir] }, payload: pB, env: { ...env, TMUX_PANE: '%11' }, home: root, nowMs: now + 1000 });
  const beaconForA = readSessionBeacon({ cwd: '/tmp/proj-a', nowMs: now + 2000 }, { env: { ...env, TMUX_PANE: '%99' }, home: root });
  assert.equal(beaconForA?.conversationId, CONV_A);
  assert.equal(beaconForA?.match, 'cwd');

  // 2. Active-model unexpired quota: Claude expired 10% must not alert when active model is Gemini (95%)
  const accountUsage = {
    fetchedAtMs: now - 60_000,
    groups: {
      claude: {
        name: 'Claude',
        fiveHour: { remainingFraction: 0.1, resetTimeMs: now - 10_000 },
        weekly: { remainingFraction: 0.9, resetTimeMs: now + 86_400_000 },
      },
      gemini: {
        name: 'Gemini',
        fiveHour: { remainingFraction: 0.95, resetTimeMs: now + 3_600_000 },
        weekly: { remainingFraction: 0.95, resetTimeMs: now + 86_400_000 },
      },
    },
  };
  const switchedSnap = makeSnap({
    rawModel: 'gemini-3-pro',
    modelName: 'Gemini 3 Pro',
    cost: {
      total: 1.25,
      estimated: false,
      quota: {
        group: 'claude',
        groupName: 'Claude',
        fiveHour: { remainingFraction: 0.1, resetTimeMs: now - 10_000 },
      },
    },
  });
  const noStaleAlert = renderStatusline(switchedSnap, {
    lines: 'auto',
    width: 100,
    color: false,
    nowMs: now,
    accountUsage,
  });
  assert.ok(!noStaleAlert.includes('Quota 5h 10%'), noStaleAlert);

  // When active model (Gemini) has an unexpired low window (15%), alert fires
  const lowGeminiUsage = {
    ...accountUsage,
    groups: {
      ...accountUsage.groups,
      gemini: {
        name: 'Gemini',
        fiveHour: { remainingFraction: 0.15, resetTimeMs: now + 3_600_000 },
        weekly: { remainingFraction: 0.8, resetTimeMs: now + 86_400_000 },
      },
    },
  };
  const activeAlert = renderStatusline(switchedSnap, {
    lines: 'auto',
    width: 100,
    color: false,
    nowMs: now,
    accountUsage: lowGeminiUsage,
  });
  assert.ok(activeAlert.includes('Quota 5h 15%'), activeAlert);
});

test('Codex round 3 regressions: explicit args precedence, open-stdin exit, concurrent beacons, turns-to-full label', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sl-r3-'));
  const cliDir = join(root, 'antigravity-cli');
  const beaconFile = join(root, 'beacon.json');
  const env = { ...process.env, AGY_CTX_CLI_BEACON: beaconFile, AGY_CTX_DISABLE_USAGE: '1' };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const now = Date.now();
  const makeFile = (id, inputTokens) => {
    const dir = join(cliDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'transcript_full.jsonl');
    writeFileSync(
      p,
      [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `session ${id}` },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 2_000).toISOString(),
          model: 'gemini-4-hydrogen-high',
          input_tokens: inputTokens,
          cache_read_tokens: 0,
          output_tokens: 100,
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
    );
    return p;
  };
  const pathA = makeFile(CONV_A, 10_000);
  const pathB = makeFile(CONV_B, 70_000);
  const CONV_MISSING = 'cccccccc-1111-2222-3333-444444444444';

  // 1a. --transcript B with piped session A renders B (not A) and does not mix A's UUID into beacon
  const snapB = loadStatuslineSnapshot({
    opts: { transcript: pathB, appDataDirs: [cliDir] },
    payload: { hasPayload: true, conversationId: CONV_A, transcriptPath: pathA, cwd: '/tmp/r3-a' },
    env: { ...env, TMUX_PANE: '%71' },
    home: root,
    nowMs: now,
  });
  assert.equal(snapB?.currentContext, 70_000);
  const beaconB = readSessionBeacon({ cwd: '/tmp/r3-a', nowMs: now + 100 }, { env: { ...env, TMUX_PANE: '%71' }, home: root });
  assert.equal(beaconB?.conversationId, '');
  assert.equal(beaconB?.transcriptPath, pathB);

  // 1b. --conversation <missing> with piped transcript A renders null (not A)
  const snapMissing = loadStatuslineSnapshot({
    opts: { conversation: CONV_MISSING, appDataDirs: [cliDir] },
    payload: { hasPayload: true, conversationId: CONV_A, transcriptPath: pathA, cwd: '/tmp/r3-a' },
    env: { ...env, TMUX_PANE: '%72' },
    home: root,
    nowMs: now,
  });
  assert.equal(snapMissing, null);

  // 2. Open stdin pipe after JSON write exits promptly instead of hanging
  await new Promise((resolveDone, rejectDone) => {
    const child = spawn(
      process.execPath,
      [join(repoDir, 'cli', 'statusline.mjs'), '--no-color', '-d', cliDir],
      { stdio: ['pipe', 'pipe', 'pipe'], env },
    );
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    const killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectDone(new Error('statusline.mjs hung with open stdin pipe'));
    }, 3000);
    child.on('exit', (code) => {
      clearTimeout(killTimer);
      try {
        assert.equal(code, 0);
        assert.ok(stdout.includes('10K'), stdout);
        resolveDone();
      } catch (err) {
        rejectDone(err);
      }
    });
    // Write JSON but intentionally keep child.stdin open (no .end()).
    child.stdin.write(JSON.stringify({ conversationId: CONV_A, transcriptPath: pathA, cwd: '/tmp/open-stdin' }));
  });

  // 3. 12 concurrent statusline processes preserve all 12 pane entries in beacon
  const concBeacon = join(root, 'concurrent-beacon.json');
  await Promise.all(
    Array.from({ length: 12 }, (_, idx) => {
      const pane = `%${idx + 1}`;
      const convId = `dddddddd-1111-2222-3333-${String(idx + 1).padStart(12, '0')}`;
      return new Promise((resolveProc, rejectProc) => {
        const child = spawn(
          process.execPath,
          [join(repoDir, 'cli', 'statusline.mjs'), '--no-color', '-d', cliDir],
          {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...env, AGY_CTX_CLI_BEACON: concBeacon, TMUX_PANE: pane },
          },
        );
        child.on('exit', (code) => (code === 0 ? resolveProc() : rejectProc(new Error(`exit ${code}`))));
        child.stdin.end(JSON.stringify({ conversationId: convId, cwd: `/tmp/conc-${idx}` }));
      });
    }),
  );
  for (let idx = 0; idx < 12; idx += 1) {
    const pane = `%${idx + 1}`;
    const expectedId = `dddddddd-1111-2222-3333-${String(idx + 1).padStart(12, '0')}`;
    const entry = readSessionBeacon(
      { cwd: `/tmp/conc-${idx}`, nowMs: Date.now() },
      { env: { ...env, AGY_CTX_CLI_BEACON: concBeacon, TMUX_PANE: pane }, home: root },
    );
    assert.equal(entry?.conversationId, expectedId, `missing concurrent entry for ${pane}`);
    assert.equal(entry?.match, 'terminal');
  }

  // 4. Safety cap below compaction floor labels countdown "to full" (not "to compact")
  const floorSnap = makeSnap({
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
      models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 100_000, perTurn: 14_000, sampleTurns: 4 }],
    },
  });
  const comp = evaluateCompaction(floorSnap, 128_000, 'auto', now);
  assert.equal(comp.countdownKind, 'full');
  const slOut = renderStatusline(floorSnap, { lines: 'auto', width: 100, color: false, nowMs: now });
  assert.ok(slOut.includes('to full'), slOut);
  assert.ok(!slOut.includes('to compact'), slOut);
});

test('Codex round 4 regressions: agy incoming quota payload alerts and bounded beacon.json index', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sl-r4-'));
  const cliDir = join(root, 'antigravity-cli');
  const beaconFile = join(root, 'beacon.json');
  const env = { ...process.env, AGY_CTX_CLI_BEACON: beaconFile, AGY_CTX_DISABLE_USAGE: '1' };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const now = Date.now();
  const dir = join(cliDir, 'brain', CONV_A, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const txPath = join(dir, 'transcript_full.jsonl');
  writeFileSync(
    txPath,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Quota payload test' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 2_000).toISOString(),
        model: 'gemini-3-pro',
        input_tokens: 20_000,
        cache_read_tokens: 10_000,
        output_tokens: 200,
      },
    ]
      .map((s) => JSON.stringify(s))
      .join('\n') + '\n',
  );

  // 1. Incoming agy quota array triggers Quota 5h 15% even when local usage cache is disabled
  const payload = parseStdinPayload(
    JSON.stringify({
      session_id: CONV_A,
      transcript_path: txPath,
      quota: [
        { id: 'claude-5h', remaining_percentage: 5, window: '5h' },
        { id: 'gemini-5h', remaining_percentage: 15, window: '5h', reset_time_ms: now + 3_600_000 },
      ],
    }),
  );
  const snap = loadStatuslineSnapshot({ opts: { appDataDirs: [cliDir] }, payload, env, home: root, nowMs: now });
  const out = renderStatusline(snap, { lines: 'auto', width: 100, color: false, nowMs: now });
  assert.ok(out.includes('Quota 5h 15%'), out);
  assert.ok(!out.includes('Quota 5h 5%'), out);

  // Expired incoming quota does not alert
  const expiredPayload = parseStdinPayload(
    JSON.stringify({
      session_id: CONV_A,
      transcript_path: txPath,
      quota: [{ id: 'gemini-5h', remaining_percentage: 10, window: '5h', reset_time_ms: now - 1000 }],
    }),
  );
  const expiredSnap = loadStatuslineSnapshot({ opts: { appDataDirs: [cliDir] }, payload: expiredPayload, env, home: root, nowMs: now });
  const expiredOut = renderStatusline(expiredSnap, { lines: 'auto', width: 100, color: false, nowMs: now });
  assert.ok(!expiredOut.includes('Quota 5h 10%'), expiredOut);

  // 2. Per-entry beacon directory stays bounded to MAX_BEACON_CWDS (16) after 25 distinct panes/cwds
  const boundedBeacon = join(root, 'bounded-beacon.json');
  for (let i = 0; i < 25; i += 1) {
    writeSessionBeacon(
      { conversationId: CONV_A, cwd: `/tmp/bounded-${i}`, terminalKey: `tmux:%${i}`, nowMs: now + i * 1000 },
      { env: { ...env, AGY_CTX_CLI_BEACON: boundedBeacon }, home: root },
    );
  }
  const indexJson = JSON.parse(readFileSync(boundedBeacon, 'utf8'));
  assert.equal(indexJson.latest.conversationId, CONV_A);
  assert.equal(indexJson.byTerminal, undefined);
  assert.equal(indexJson.byCwd, undefined);
  const entries = readdirSync(`${boundedBeacon}.d`);
  assert.ok(entries.filter((n) => n.startsWith('t-')).length <= 16);
  assert.ok(entries.filter((n) => n.startsWith('c-')).length <= 16);
});

test('named Claude and GPT quota buckets warn like the equivalent grouped payload', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sl-3p-'));
  const cliDir = join(root, 'antigravity-cli');
  const env = { ...process.env, AGY_CTX_CLI_BEACON: join(root, 'beacon.json'), AGY_CTX_DISABLE_USAGE: '1' };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const reset = now + 3_600_000;

  const render = (model, quota) => {
    const dir = join(cliDir, 'brain', CONV_A, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const txPath = join(dir, 'transcript_full.jsonl');
    writeFileSync(
      txPath,
      [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Bucket quota test' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 2_000).toISOString(),
          model,
          input_tokens: 20_000,
          output_tokens: 200,
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
    );
    const payload = parseStdinPayload(JSON.stringify({ session_id: CONV_A, transcript_path: txPath, quota }));
    const snap = loadStatuslineSnapshot({ opts: { appDataDirs: [cliDir] }, payload, env, home: root, nowMs: now });
    return renderStatusline(snap, { lines: 'auto', width: 100, color: false, nowMs: now });
  };

  const grouped = {
    groups: {
      gemini: { fiveHour: { remainingFraction: 0.9, resetTimeMs: reset } },
      '3p': { fiveHour: { remainingFraction: 0.1, resetTimeMs: reset } },
    },
  };
  for (const [model, tag] of [
    ['claude-sonnet-4-5', 'claude'],
    ['gpt-5', 'gpt'],
  ]) {
    const groupedOut = render(model, grouped);
    assert.ok(groupedOut.includes('Quota 5h 10%'), `${model} grouped: ${groupedOut}`);

    const arrayOut = render(model, [
      { id: 'gemini-5h', remaining_percentage: 90, window: '5h', reset_time_ms: reset },
      { id: `${tag}-5h`, remaining_percentage: 10, window: '5h', reset_time_ms: reset },
    ]);
    assert.ok(arrayOut.includes('Quota 5h 10%'), `${model} array: ${arrayOut}`);

    const mapOut = render(model, {
      gemini: { remaining_fraction: 0.9, reset_time_ms: reset },
      [tag]: { remaining_fraction: 0.1, reset_time_ms: reset },
    });
    assert.ok(mapOut.includes('Quota 5h 10%'), `${model} map: ${mapOut}`);
  }

  // Gemini still ignores the third-party bucket.
  const geminiOut = render('gemini-3-pro', [
    { id: 'gemini-5h', remaining_percentage: 90, window: '5h', reset_time_ms: reset },
    { id: 'claude-5h', remaining_percentage: 10, window: '5h', reset_time_ms: reset },
  ]);
  assert.ok(!geminiOut.includes('Quota 5h 10%'), geminiOut);

  // Opaque ids / map keys must not hide a recognizable name or label: each
  // model reads its own balance (Gemini 15%, Claude and GPT 10%).
  const opaqueArray = [
    { id: 'bucket-16', name: 'Gemini models', remaining_fraction: 0.15, reset_time_ms: reset },
    { id: 'bucket-17', name: 'Claude and GPT models', remaining_fraction: 0.1, reset_time_ms: reset },
  ];
  const opaqueMap = {
    'bucket-16': { label: 'Gemini', remaining_fraction: 0.15, reset_time_ms: reset },
    'bucket-17': { label: 'OpenAI', remaining_fraction: 0.1, reset_time_ms: reset },
  };
  for (const [kind, quota] of [
    ['array', opaqueArray],
    ['map', opaqueMap],
  ]) {
    for (const [model, want, notWant] of [
      ['claude-sonnet-4-5', 'Quota 5h 10%', 'Quota 5h 15%'],
      ['gpt-5', 'Quota 5h 10%', 'Quota 5h 15%'],
      ['gemini-3-pro', 'Quota 5h 15%', 'Quota 5h 10%'],
    ]) {
      const out = render(model, quota);
      assert.ok(out.includes(want), `${model} opaque ${kind}: ${out}`);
      assert.ok(!out.includes(notWant), `${model} opaque ${kind}: ${out}`);
    }
  }

  // Opaque ids / map keys must not hide a weekly name or label either: the
  // 5h and weekly warnings must match the grouped payload's.
  const alertLine = (out) => out.split('\n').find((l) => l.includes('Quota')) || '';
  const groupedWindows = {
    groups: {
      gemini: {
        fiveHour: { remainingFraction: 0.6, resetTimeMs: reset },
        weekly: { remainingFraction: 0.15, resetTimeMs: reset },
      },
      '3p': {
        fiveHour: { remainingFraction: 0.2, resetTimeMs: reset },
        weekly: { remainingFraction: 0.1, resetTimeMs: reset },
      },
    },
  };
  const windowArray = [
    { id: 'bucket-1', name: 'Gemini 5h', remaining_fraction: 0.6, reset_time_ms: reset },
    { id: 'bucket-2', name: 'Gemini weekly', remaining_fraction: 0.15, reset_time_ms: reset },
    { id: 'bucket-3', name: 'Claude and GPT five-hour', remaining_fraction: 0.2, reset_time_ms: reset },
    { id: 'bucket-4', name: 'Claude and GPT weekly', remaining_fraction: 0.1, reset_time_ms: reset },
  ];
  const windowMap = {
    'bucket-1': { group: 'gemini', label: '5h', remaining_fraction: 0.6, reset_time_ms: reset },
    'bucket-2': { group: 'gemini', label: 'Weekly', remaining_fraction: 0.15, reset_time_ms: reset },
    'bucket-3': { group: '3p', label: '5h', remaining_fraction: 0.2, reset_time_ms: reset },
    'bucket-4': { group: '3p', label: 'Weekly', remaining_fraction: 0.1, reset_time_ms: reset },
  };
  for (const [model, want] of [
    ['claude-sonnet-4-5', 'Quota 5h 20% wk 10%'],
    ['gpt-5', 'Quota 5h 20% wk 10%'],
    ['gemini-3-pro', 'Quota wk 15%'],
  ]) {
    const groupedLine = alertLine(render(model, groupedWindows));
    assert.ok(groupedLine.includes(want), `${model} grouped windows: ${groupedLine}`);
    for (const [kind, quota] of [
      ['array', windowArray],
      ['map', windowMap],
    ]) {
      const line = alertLine(render(model, quota));
      assert.equal(line, groupedLine, `${model} opaque ${kind} windows`);
    }
  }
});

test('normalizeIncomingQuota maps every Claude and GPT bucket tag to the shared 3p group', () => {
  const now = Date.now();
  for (const tag of ['3p', '3p_5h', 'anthropic', 'claude-opus', 'openai', 'gpt-5', 'o3-mini', 'codex']) {
    const q = normalizeIncomingQuota(
      [
        { group: 'gemini', remaining_fraction: 0.8 },
        { group: tag, remaining_fraction: 0.1 },
      ],
      'claude-sonnet-4-5',
      now,
    );
    assert.equal(q?.fiveHour?.remainingFraction, 0.1, tag);
  }
  const gemini = normalizeIncomingQuota(
    [
      { group: 'gemini', remaining_fraction: 0.8 },
      { group: 'gpt', remaining_fraction: 0.1 },
    ],
    'gemini-3-pro',
    now,
  );
  assert.equal(gemini?.fiveHour?.remainingFraction, 0.8);

  for (const tag of ['carbon-5h', 'helium-5h', 'neon-5h', 'hydrogen-5h']) {
    const q = normalizeIncomingQuota(
      [
        { id: tag, remaining_fraction: 0.7 },
        { id: '3p-5h', remaining_fraction: 0.1 },
      ],
      'gemini-helium-high',
      now,
    );
    assert.equal(q?.fiveHour?.remainingFraction, 0.7, tag);
  }
  const orchOpus = normalizeIncomingQuota(
    [
      { id: 'gemini-5h', remaining_fraction: 0.9 },
      { id: '3p-5h', remaining_fraction: 0.2 },
    ],
    'Orchestrator (Claude Opus 5.5)',
    now,
  );
  assert.equal(orchOpus?.fiveHour?.remainingFraction, 0.2);

  // A recognizably tagged Gemini bucket next to an opaque-id third-party bucket
  // with a recognizable name/label: Claude and GPT must still find their 10%.
  for (const thirdParty of [
    { id: 'bucket-17', name: 'Claude and GPT models', remaining_fraction: 0.1 },
    { id: 'bucket-17', label: 'OpenAI', remaining_fraction: 0.1 },
  ]) {
    for (const model of ['claude-sonnet-4-5', 'gpt-5']) {
      const q = normalizeIncomingQuota([{ id: 'gemini-5h', remaining_fraction: 0.9 }, thirdParty], model, now);
      assert.equal(q?.fiveHour?.remainingFraction, 0.1, `${model} ${JSON.stringify(thirdParty)}`);
    }
  }
});

test('normalizeIncomingQuota honors an explicit window, then scans id, label and name', () => {
  const now = Date.now();
  // Explicit window beats a contradicting name.
  const explicit = normalizeIncomingQuota(
    [{ group: '3p', window: '5h', name: 'resets weekly', remaining_fraction: 0.2 }],
    'gpt-5',
    now,
  );
  assert.equal(explicit?.fiveHour?.remainingFraction, 0.2);
  assert.equal(explicit?.weekly, null);
  // Opaque id: the label decides.
  const labelled = normalizeIncomingQuota(
    [
      { id: 'bucket-3', group: '3p', label: '5 hour', remaining_fraction: 0.2 },
      { id: 'bucket-4', group: '3p', label: 'Weekly', remaining_fraction: 0.1 },
    ],
    'claude-sonnet-4-5',
    now,
  );
  assert.equal(labelled?.fiveHour?.remainingFraction, 0.2);
  assert.equal(labelled?.weekly?.remainingFraction, 0.1);
  // Single bucket with an opaque id and a weekly name.
  const single = normalizeIncomingQuota({ id: 'bucket-9', name: 'Weekly', remaining_fraction: 0.1 }, 'gpt-5', now);
  assert.equal(single?.weekly?.remainingFraction, 0.1);
  assert.equal(single?.fiveHour, null);
});

// Renders the statusline executable for one active model and quota payload,
// returning its quota alert row.
function renderQuotaAlertViaCli(t, model, quota) {
  const root = mkdtempSync(join(tmpdir(), 'agy-sl-quota-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cliDir = join(root, 'antigravity-cli');
  const logs = join(cliDir, 'brain', CONV_A, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const transcriptPath = join(logs, 'transcript_full.jsonl');
  writeFileSync(
    transcriptPath,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Quota window test' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(Date.now() - 2_000).toISOString(),
        model,
        input_tokens: 20_000,
        output_tokens: 200,
      },
    ]
      .map((s) => JSON.stringify(s))
      .join('\n') + '\n',
  );
  const proc = spawnSync(
    process.execPath,
    [join(repoDir, 'cli', 'statusline.mjs'), '--no-color', '--width', '100', '-d', cliDir],
    {
      input: JSON.stringify({ conversationId: CONV_A, transcriptPath, quota }),
      encoding: 'utf8',
      env: { ...process.env, AGY_CTX_CLI_BEACON: join(root, 'beacon.json'), AGY_CTX_DISABLE_USAGE: '1' },
    },
  );
  assert.equal(proc.status, 0, proc.stderr);
  return proc.stdout.split('\n').find((l) => l.includes('Quota')) || '';
}

test('quota map keys still name the group and window when entries embed an opaque id', (t) => {
  const reset = Date.now() + 3_600_000;
  const bucket = (id, remaining_fraction) => ({ id, remaining_fraction, reset_time_ms: reset });

  // Five-hour only: Gemini 90% under a plain key, Claude/GPT 10% under a key
  // whose entry embeds an opaque id.
  const grouped5h = {
    groups: {
      gemini: { fiveHour: { remainingFraction: 0.9, resetTimeMs: reset } },
      '3p': { fiveHour: { remainingFraction: 0.1, resetTimeMs: reset } },
    },
  };
  for (const [model, key, want] of [
    ['gpt-5', 'gpt-5h', 'Quota 5h 10%'],
    ['claude-sonnet-4-5', 'claude-5h', 'Quota 5h 10%'],
    ['gemini-3-pro', 'gpt-5h', ''],
  ]) {
    const groupedLine = renderQuotaAlertViaCli(t, model, grouped5h);
    assert.ok(want ? groupedLine.includes(want) : groupedLine === '', `${model} grouped: ${groupedLine}`);
    const map = { gemini: { remaining_fraction: 0.9, reset_time_ms: reset }, [key]: bucket('bucket-17', 0.1) };
    assert.equal(renderQuotaAlertViaCli(t, model, map), groupedLine, `${model} map ${key}`);
  }

  // Distinct five-hour and weekly balances per group, with weekly map keys.
  const groupedWindows = {
    groups: {
      gemini: {
        fiveHour: { remainingFraction: 0.6, resetTimeMs: reset },
        weekly: { remainingFraction: 0.15, resetTimeMs: reset },
      },
      '3p': {
        fiveHour: { remainingFraction: 0.2, resetTimeMs: reset },
        weekly: { remainingFraction: 0.1, resetTimeMs: reset },
      },
    },
  };
  const windowMap = {
    'gemini-5h': bucket('bucket-1', 0.6),
    'gemini-weekly': bucket('bucket-2', 0.15),
    'claude-5h': bucket('bucket-3', 0.2),
    'claude-weekly': bucket('bucket-4', 0.1),
  };
  for (const [model, want] of [
    ['claude-sonnet-4-5', 'Quota 5h 20% wk 10%'],
    ['gpt-5', 'Quota 5h 20% wk 10%'],
    ['gemini-3-pro', 'Quota wk 15%'],
  ]) {
    const groupedLine = renderQuotaAlertViaCli(t, model, groupedWindows);
    assert.ok(groupedLine.includes(want), `${model} grouped windows: ${groupedLine}`);
    assert.equal(renderQuotaAlertViaCli(t, model, windowMap), groupedLine, `${model} map windows`);
  }
});

test('seven-day window aliases count as weekly quota, not five-hour', (t) => {
  const reset = Date.now() + 3_600_000;
  const grouped = {
    groups: {
      '3p': {
        fiveHour: { remainingFraction: 0.6, resetTimeMs: reset },
        weekly: { remainingFraction: 0.1, resetTimeMs: reset },
      },
    },
  };
  const groupedLine = renderQuotaAlertViaCli(t, 'gpt-5', grouped);
  assert.ok(groupedLine.includes('Quota wk 10%'), groupedLine);
  assert.ok(!groupedLine.includes('5h'), groupedLine);

  const fiveHour = { remaining_fraction: 0.6, reset_time_ms: reset };
  const weekly = { remaining_fraction: 0.1, reset_time_ms: reset };
  const viaWindow = (alias) => [
    { group: '3p', window: '5h', ...fiveHour },
    { group: '3p', window: alias, ...weekly },
  ];
  const tokenAliases = ['7d', '7day', '7days', '7-day', '7_days', '7 days', 'wk', 'wkly', 'weekly'];
  for (const alias of [...tokenAliases, 'rolling7days', 'last7d']) {
    // Explicit window field, opaque-id array, map key, and a single bucket.
    for (const [kind, quota] of [
      ['window', viaWindow(alias)],
      ['id', [{ id: '3p_5h', ...fiveHour }, { id: `3p_${alias}`, ...weekly }]],
      ['map', { '3p_5h': fiveHour, [`3p_${alias}`]: { id: 'bucket-9', ...weekly } }],
    ]) {
      assert.equal(renderQuotaAlertViaCli(t, 'gpt-5', quota), groupedLine, `${alias} ${kind}`);
    }
    const single = normalizeIncomingQuota({ window: alias, ...weekly }, 'gpt-5');
    assert.equal(single?.weekly?.remainingFraction, 0.1, `${alias} single`);
    assert.equal(single?.fiveHour, null, `${alias} single`);
  }
  // A window field only names a window, so compact forms the base CLI read as
  // weekly stay weekly there even when glued to other letters.
  for (const alias of ['rolling7days', '7dRolling', 'P7D', 'wkRolling']) {
    assert.equal(renderQuotaAlertViaCli(t, 'gpt-5', viaWindow(alias)), groupedLine, `${alias} window`);
  }

  // Compact weekly aliases glued to a word ('gemini-7dRolling',
  // 'gemini-usage7d', and 'wk' as a camelCase word: 'gemini-wkRolling',
  // 'gemini-quotaWk') stay weekly as array ids and map keys, beside an
  // available five-hour balance, as the grouped payload and base CLI show.
  for (const [model, prefix, group] of [
    ['gemini-3-pro', 'gemini', 'gemini'],
    ['gpt-5', 'gpt', '3p'],
  ]) {
    const groupedCompact = {
      groups: {
        [group]: {
          fiveHour: { remainingFraction: 0.6, resetTimeMs: reset },
          weekly: { remainingFraction: 0.1, resetTimeMs: reset },
        },
      },
    };
    const compactLine = renderQuotaAlertViaCli(t, model, groupedCompact);
    assert.ok(compactLine.includes('Quota wk 10%'), `${model} grouped: ${compactLine}`);
    assert.ok(!compactLine.includes('5h'), `${model} grouped: ${compactLine}`);
    for (const alias of ['7dRolling', 'usage7d', 'wkRolling', 'quotaWk']) {
      const key = `${prefix}-${alias}`;
      for (const [kind, quota] of [
        ['id', [{ id: `${prefix}-5h`, ...fiveHour }, { id: key, ...weekly }]],
        ['map', { [`${prefix}-5h`]: fiveHour, [key]: weekly }],
        ['map with opaque id', { [`${prefix}-5h`]: fiveHour, [key]: { id: 'bucket-9', ...weekly } }],
      ]) {
        assert.equal(renderQuotaAlertViaCli(t, model, quota), compactLine, `${model} ${key} ${kind}`);
      }
    }
  }

  // Weekly tokens inside opaque ids stay unrecognized (five-hour): 7d in a hex
  // run or touching another digit ('17d' is not seven days), and 'wk' that
  // only starts a longer word or sits inside a mixed-case id.
  const opaqueIds = ['bucket-a7d9', '3f7d2a1b', 'fa7dce', '0c7d1e2f-9a4b-4c3d-8e2f-1a2b3c4d5e6f', '17d', '27days'];
  for (const id of [...opaqueIds, 'wkspace-1', 'gemini-wkspace-1', 'xYwkQ2']) {
    const q = normalizeIncomingQuota({ id, remaining_fraction: 0.1 }, 'gpt-5');
    assert.equal(q?.fiveHour?.remainingFraction, 0.1, id);
    assert.equal(q?.weekly, null, id);
  }
});

test('a named Orchestrator bucket warns like the equivalent grouped Gemini payload', (t) => {
  const reset = Date.now() + 3_600_000;
  const grouped = {
    groups: {
      gemini: { fiveHour: { remainingFraction: 0.1, resetTimeMs: reset } },
      '3p': { fiveHour: { remainingFraction: 0.9, resetTimeMs: reset } },
    },
  };
  const bucket = (remaining_fraction, extra = {}) => ({ ...extra, remaining_fraction, reset_time_ms: reset });
  for (const [model, want] of [
    ['Orchestrator', '! Quota 5h 10%'],
    ['claude-sonnet-4-5', ''],
  ]) {
    const groupedLine = renderQuotaAlertViaCli(t, model, grouped);
    assert.equal(groupedLine, want, `${model} grouped`);
    for (const [kind, quota] of [
      ['map', { 'orchestrator-5h': bucket(0.1), '3p': bucket(0.9) }],
      ['map behind opaque id', { 'orchestrator-5h': bucket(0.1, { id: 'bucket-16' }), '3p': bucket(0.9) }],
      ['array name', [bucket(0.1, { id: 'bucket-16', name: 'Orchestrator' }), bucket(0.9, { id: '3p' })]],
    ]) {
      assert.equal(renderQuotaAlertViaCli(t, model, quota), groupedLine, `${model} ${kind}`);
    }
  }
  // Third-party names still win over the Orchestrator prefix.
  const plannedByClaude = normalizeIncomingQuota(
    [bucket(0.9, { group: 'gemini' }), bucket(0.1, { name: 'Orchestrator (Claude Opus)' })],
    'claude-opus-4-5',
  );
  assert.equal(plannedByClaude?.fiveHour?.remainingFraction, 0.1);
});
