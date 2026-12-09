import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoDir } from './helpers/zip.mjs';
import {
  buildContextReport,
  evaluateCacheState,
  evaluateCompactionStatus,
  formatReportText,
  parseArgs,
  resolveSnapshot,
} from '../skills/context-intelligence/scripts/inspect.mjs';
import { clearParserCaches } from '../sidecars/context_monitor/parser/state.mjs';
import { parseTranscript } from '../sidecars/context_monitor/parser/analyze.mjs';

const INSPECT_SCRIPT = join(repoDir, 'skills', 'context-intelligence', 'scripts', 'inspect.mjs');

// The CLI is a Beta feature; these runs point it at a config with it turned on.
const betaDir = mkdtempSync(join(tmpdir(), 'agy-inspect-beta-'));
const BETA_ON = join(betaDir, 'beta.json');
writeFileSync(BETA_ON, JSON.stringify({ selfInspectionSkill: true }));
process.env.AGY_CTX_BETA_CONFIG = BETA_ON;
process.on('exit', () => rmSync(betaDir, { recursive: true, force: true }));

function makeTempDir(prefix = 'agy-inspect-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return dir;
}

function sampleTranscriptLines() {
  return [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Inspect context' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T15:05:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 20000,
      cache_read_tokens: 0,
      output_tokens: 500,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/src/app.ts"' } },
        { name: 'run_command', args: { toolSummary: '"Run tests"', CommandLine: '"node --test"' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'a'.repeat(16000) }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'b'.repeat(8000) }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T15:06:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 60000,
      cache_read_tokens: 45000,
      output_tokens: 300,
      tool_calls: [{ name: 'read_file', args: { Path: '"/src/app.ts"' } }],
    }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', content: 'a'.repeat(16000) }),
    JSON.stringify({
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T15:07:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 80000,
      cache_read_tokens: 72000,
      output_tokens: 250,
    }),
  ].join('\n');
}

test('parseArgs parses flags, inline values, and rejects unknown options', () => {
  const opts = parseArgs([
    '-c',
    '51c51cef-5c2a-43bd-83e3-efeafc960c6a',
    '--app-data-dir',
    '/tmp/app1',
    '--section=Hogs',
    '--limit',
    '200k',
    '--turns',
    '5',
    '--json',
    '--no-siblings',
  ]);
  assert.equal(opts.conversation, '51c51cef-5c2a-43bd-83e3-efeafc960c6a');
  assert.deepEqual(opts.appDataDirs, ['/tmp/app1']);
  assert.equal(opts.section, 'hogs');
  assert.equal(opts.limit, 200_000);
  assert.equal(opts.turns, 5);
  assert.equal(opts.json, true);
  assert.equal(opts.noSiblings, true);
  assert.throws(() => parseArgs(['-d=/tmp/app2']), /Unknown argument/);

  const opts2 = parseArgs(['--app-data-dir=/tmp/app2', '--section=hogs', '--limit=1.5m']);
  assert.deepEqual(opts2.appDataDirs, ['/tmp/app2']);
  assert.equal(opts2.section, 'hogs');
  assert.equal(opts2.limit, 1_500_000);

  assert.throws(() => parseArgs(['--section', 'bogus']), /Invalid section/);
  assert.throws(() => parseArgs(['--limit', '0']), /Invalid --limit/);
  assert.throws(() => parseArgs(['--turns', '-1']), /Invalid --turns/);
  assert.throws(() => parseArgs(['--conversation']), /Missing value/);
});

test('evaluateCacheState handles fixed, variable, reset, warming, and unknown states', () => {
  const now = 1_700_000_000_000;
  assert.equal(evaluateCacheState({ compacted: true }, 5, now).state, 'reset');
  assert.equal(evaluateCacheState({ cachedPrefix: 0 }, 1, now).state, 'warming');
  assert.equal(evaluateCacheState({ cachedPrefix: 1000, lastTurnMs: 0 }, 3, now).state, 'unknown');

  const fixedBase = { cachedPrefix: 50_000, ttl: { regime: 'fixed', ttlMs: 300_000 } };
  assert.equal(evaluateCacheState({ ...fixedBase, lastTurnMs: now - 60_000 }, 5, now).state, 'warm');
  assert.equal(evaluateCacheState({ ...fixedBase, lastTurnMs: now - 270_000 }, 5, now).state, 'expiring');
  assert.equal(evaluateCacheState({ ...fixedBase, lastTurnMs: now - 320_000 }, 5, now).state, 'cold');
  assert.equal(evaluateCacheState({ ...fixedBase, lastTurnMs: now - 480_000 }, 5, now).label, 'Cold (3m past TTL)');

  const varBase = { cachedPrefix: 50_000, ttl: { regime: 'variable', ttlMs: 300_000, sharpness: 4 } };
  assert.equal(evaluateCacheState({ ...varBase, lastTurnMs: now - 100_000 }, 5, now).state, 'warm');
  assert.equal(evaluateCacheState({ ...varBase, lastTurnMs: now - 300_000 }, 5, now).state, 'expiring');
  assert.equal(evaluateCacheState({ ...varBase, lastTurnMs: now - 600_000 }, 5, now).state, 'cold');
});

test('evaluateCacheState: a single uncached turn is Warming only until its TTL runs out', () => {
  const now = 1_700_000_000_000;
  const first = { cachedPrefix: 0, ttl: { regime: 'fixed', ttlMs: 300_000 } };
  assert.equal(evaluateCacheState({ ...first, lastTurnMs: now - 60_000 }, 1, now).state, 'warming');
  assert.equal(evaluateCacheState({ ...first, lastTurnMs: now - 270_000 }, 1, now).state, 'expiring');
  const cold = evaluateCacheState({ ...first, lastTurnMs: now - 1_200_000 }, 1, now);
  assert.equal(cold.state, 'cold');
  assert.equal(cold.label, 'Cold (15m past TTL)');

  const variable = { cachedPrefix: 0, ttl: { regime: 'variable', ttlMs: 300_000, sharpness: 4 } };
  assert.equal(evaluateCacheState({ ...variable, lastTurnMs: now - 100_000 }, 1, now).state, 'warming');
  assert.equal(evaluateCacheState({ ...variable, lastTurnMs: now - 1_200_000 }, 1, now).state, 'cold');
});

test('evaluateCompactionStatus covers below_band, in_band, good_window, compact_ready, and window_below_floor', () => {
  const now = 1_700_000_000_000;
  const basePlan = { target: 250_000, lo: 200_000, hi: 300_000, floor: 120_000, params: { source: 'learned', weighting: 'token', compactions: 2 } };
  const warmCache = { lastTurnMs: now - 30_000, cachedPrefix: 50_000, ttl: { regime: 'fixed', ttlMs: 300_000 } };
  const coldCache = { lastTurnMs: now - 600_000, cachedPrefix: 50_000, ttl: { regime: 'fixed', ttlMs: 300_000 } };

  assert.equal(
    evaluateCompactionStatus({ currentContext: 100_000, turnCount: 5, compactionPlan: basePlan, cache: warmCache }, 1_000_000, now).status,
    'below_band',
  );
  assert.equal(
    evaluateCompactionStatus({ currentContext: 220_000, turnCount: 5, compactionPlan: basePlan, cache: warmCache }, 1_000_000, now).status,
    'in_band',
  );

  const gwCold = evaluateCompactionStatus(
    { currentContext: 220_000, turnCount: 5, compactionPlan: basePlan, cache: coldCache },
    1_000_000,
    now,
  );
  assert.equal(gwCold.status, 'good_window');
  assert.ok(gwCold.reasons.includes('cache is already cold'));

  const gwWaste = evaluateCompactionStatus(
    { currentContext: 220_000, turnCount: 5, compactionPlan: basePlan, cache: warmCache, deadWeight: { totalTokens: 40_000 } },
    1_000_000,
    now,
  );
  assert.equal(gwWaste.status, 'good_window');
  assert.ok(gwWaste.reasons.some((r) => r.includes('reclaimable')));

  assert.equal(
    evaluateCompactionStatus({ currentContext: 260_000, turnCount: 5, compactionPlan: basePlan, cache: warmCache }, 1_000_000, now).status,
    'compact_ready',
  );

  // Window limit 128K -> 85% cap is 108.8K, which is below floor 120K.
  assert.equal(
    evaluateCompactionStatus({ currentContext: 110_000, turnCount: 5, compactionPlan: basePlan, cache: warmCache }, 128_000, now).status,
    'window_below_floor',
  );
});

test('buildContextReport and formatReportText produce compact summary and targeted sections', () => {
  const snap = parseTranscript(sampleTranscriptLines(), 4096);
  const report = buildContextReport(snap, { conversationId: '51c51cef-5c2a-43bd-83e3-efeafc960c6a', section: 'summary' });
  assert.equal(report.turns, undefined);
  assert.equal(report.session.turnCount, 3);
  assert.ok(report.waste.duplicateCount >= 1);

  const summaryText = formatReportText(report, { section: 'summary' });
  assert.ok(summaryText.length > 50 && summaryText.length < 1600, `summary too long: ${summaryText.length}`);
  assert.match(summaryText, /Context \[51c51cef\]:/);
  assert.match(summaryText, /Waste:/);
  assert.match(summaryText, /Cache:/);

  const hogsText = formatReportText(report, { section: 'hogs' });
  assert.match(hogsText, /^Top context hogs:/);

  const withTurns = buildContextReport(snap, { section: 'all', recentTurns: 2 });
  assert.equal(withTurns.turns.length, 2);
});

test('CLI --help, --transcript, --conversation, sandbox fallback, and error exit codes', () => {
  const helpOut = execFileSync(process.execPath, [INSPECT_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage: inspect\.mjs/);

  const tempDir = makeTempDir();
  try {
    const file = join(tempDir, 'transcript.jsonl');
    writeFileSync(file, sampleTranscriptLines());

    const textOut = execFileSync(process.execPath, [INSPECT_SCRIPT, '--transcript', file], { encoding: 'utf8' });
    assert.match(textOut, /152K \/ 512K \(30%, Antigravity auto-compacts here\)/);
    assert.ok(textOut.length < 1600);

    const jsonDefault = JSON.parse(
      execFileSync(process.execPath, [INSPECT_SCRIPT, '--transcript', file, '--json'], { encoding: 'utf8' }),
    );
    assert.equal(jsonDefault.turns, undefined);
    assert.equal(jsonDefault.window.currentTokens, 152000);

    const jsonTurns = JSON.parse(
      execFileSync(process.execPath, [INSPECT_SCRIPT, '--transcript', file, '--json', '--turns', '2'], { encoding: 'utf8' }),
    );
    assert.equal(jsonTurns.turns.length, 2);

    // Explicit --conversation + --app-data-dir
    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const appDataDir = join(tempDir, 'appData');
    const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), sampleTranscriptLines());

    clearParserCaches();
    const convJson = JSON.parse(
      execFileSync(
        process.execPath,
        [INSPECT_SCRIPT, '--conversation', convId, '--app-data-dir', appDataDir, '--json'],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(convJson.session.conversationId, convId);
    assert.equal(convJson.window.currentTokens, 152000);

    // Sandbox-style fallback via HOME/.gemini/antigravity/brain/<id>/... without --app-data-dir
    const fakeHome = join(tempDir, 'home');
    const homeLogs = join(fakeHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    mkdirSync(homeLogs, { recursive: true });
    writeFileSync(join(homeLogs, 'transcript_full.jsonl'), sampleTranscriptLines());

    const fallbackOut = execFileSync(process.execPath, [INSPECT_SCRIPT, '--conversation', convId, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ANTIGRAVITY_EXECUTABLE_DATA_DIR: '' },
    });
    assert.equal(JSON.parse(fallbackOut).window.currentTokens, 152000);

    // Missing conversation exits non-zero with clear stderr
    const bad = spawnSync(
      process.execPath,
      [INSPECT_SCRIPT, '--conversation', '11111111-2222-3333-4444-555555555555', '--app-data-dir', appDataDir],
      { encoding: 'utf8' },
    );
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Transcript not found/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('the active transcript stays found when its brain folder is readable but not listable', (t) => {
  const root = makeTempDir();
  t.after(() => {
    try {
      chmodSync(join(root, 'active', 'brain'), 0o755);
    } catch {
      // Already gone.
    }
    rmSync(root, { recursive: true, force: true });
  });
  const convId = 'abababab-1111-2222-3333-444444444444';
  const write = (app, id) => {
    const logs = join(root, app, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript_full.jsonl'), sampleTranscriptLines());
  };
  write('active', convId);
  write('other', 'cdcdcdcd-1111-2222-3333-444444444444');
  // Traversable, not listable: like a sandbox that grants the one session's path.
  chmodSync(join(root, 'active', 'brain'), 0o311);
  let listable = true;
  try {
    readdirSync(join(root, 'active', 'brain'));
  } catch {
    listable = false;
  }
  if (listable) return t.skip('this platform or user can list the folder anyway');

  clearParserCaches();
  const res = resolveSnapshot(
    { conversation: convId, appDataDirs: [join(root, 'active'), join(root, 'other')] },
    { env: {}, home: join(root, 'home') },
  );
  assert.equal(res.snapshot.hasData, true);
  assert.equal(res.snapshot.currentContext, 152000);
  assert.equal(res.appDataDir, join(root, 'active'));
});

test('the CLI falls back to the model window when context ran well past the auto-compact point', () => {
  const snap = { hasData: true, modelContextLimit: 1_000_000, autoCompactLimit: 512_000, currentContext: 600_000, turnCount: 3, cache: {} };
  const report = buildContextReport(snap, { nowMs: Date.now() });
  assert.equal(report.window.limitTokens, 1_000_000);
  assert.equal(report.window.usedPct, 0.6);
  assert.equal(report.window.freeTokens, 400_000);
  assert.doesNotMatch(formatReportText(report), /auto-compacts here/);
});

// A temporary app data dir that session discovery is limited to, as Antigravity
// does for its sidecar. Otherwise "latest" is whichever session on this machine
// is newest; under WSL that includes the Windows profile, whatever HOME says.
function autoSelectFixture(t) {
  const root = makeTempDir();
  t.after(() => {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  });
  const appDataDir = join(root, 'antigravity');
  const home = join(root, 'home');
  const dataDir = join(appDataDir, 'sidecar_data', 'context_monitor');
  const write = (id, text, at, dir = appDataDir) => {
    const logs = join(dir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, 'transcript_full.jsonl');
    writeFileSync(file, text);
    utimesSync(file, at, at);
    return file;
  };
  // `dirs`: the --app-data-dir flags, in order (`appDataDir` by default).
  const inspect = (args, { dirs = [appDataDir] } = {}) =>
    spawnSync(process.execPath, [INSPECT_SCRIPT, ...dirs.flatMap((d) => ['--app-data-dir', d]), ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir },
    });
  clearParserCaches();
  return { root, appDataDir, home, write, inspect, env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir } };
}

test('without --conversation the CLI reports the most recent non-subagent session', (t) => {
  const { appDataDir, home, write, inspect, env } = autoSelectFixture(t);
  const older = 'aaaaaaaa-1111-2222-3333-444444444444';
  const latest = 'bbbbbbbb-1111-2222-3333-444444444444';
  const child = 'cccccccc-1111-2222-3333-444444444444';
  const spawnedChild = [
    { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Checker"' } }] },
    { step_index: 8, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{ "conversationId": "${child}" }` },
  ]
    .map((s) => JSON.stringify(s))
    .join('\n');
  write(older, sampleTranscriptLines(), new Date('2026-12-03T09:00:00Z'));
  write(latest, `${sampleTranscriptLines()}\n${spawnedChild}`, new Date('2026-12-03T10:00:00Z'));
  // A subagent written after its parent must not take over the Auto pick.
  write(child, sampleTranscriptLines(), new Date('2026-12-03T11:00:00Z'));

  const res = resolveSnapshot({}, { env, home });
  assert.equal(res.source, 'latest');
  assert.equal(res.conversationId, latest);
  assert.equal(res.snapshot.hasData, true);
  assert.equal(res.appDataDir, appDataDir);

  const json = inspect(['--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).session.conversationId, latest);
  assert.equal(JSON.parse(json.stdout).window.currentTokens, 152000);
  assert.match(inspect([]).stdout, /\[bbbbbbbb\]/);
});

test('without --conversation a newer session with no model turns yet is passed over', (t) => {
  const { write, inspect } = autoSelectFixture(t);
  const withTurns = 'aaaaaaaa-1111-2222-3333-444444444444';
  const promptOnly = 'bbbbbbbb-1111-2222-3333-444444444444';
  const prompt = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Just asked' });
  write(promptOnly, prompt, new Date('2026-12-03T10:00:00Z'));

  // With only the prompt-only session there is nothing to report yet.
  const none = inspect(['--json']);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No recent conversation has recorded model turns yet\. Pass --conversation/);

  write(withTurns, sampleTranscriptLines(), new Date('2026-12-03T09:00:00Z'));
  const auto = inspect(['--json']);
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(JSON.parse(auto.stdout).session.conversationId, withTurns);
  assert.equal(JSON.parse(auto.stdout).window.currentTokens, 152000);

  // An explicit ID still means that session, turns or not.
  const explicit = inspect(['--conversation', promptOnly, '--json']);
  assert.equal(explicit.status, 1);
  assert.match(explicit.stderr, /Transcript for conversation bbbbbbbb-1111-2222-3333-444444444444 has no recorded model turns yet\./);
});

test('without --conversation the CLI looks past more newer turnless sessions than one listing holds', (t) => {
  const { write, inspect } = autoSelectFixture(t);
  const withTurns = 'aaaaaaaa-1111-2222-3333-444444444444';
  const prompt = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Just asked' });
  write(withTurns, sampleTranscriptLines(), new Date('2026-12-03T09:00:00Z'));
  // 20 newer sessions still waiting for a model turn: a full 20-entry listing.
  for (let i = 0; i < 20; i++) {
    write(`${(0xb0000000 + i).toString(16)}-1111-2222-3333-444444444444`, prompt, new Date(Date.parse('2026-12-03T10:00:00Z') + i * 1000));
  }

  const auto = inspect(['--json']);
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(JSON.parse(auto.stdout).session.conversationId, withTurns);
});

test('without --conversation an unreadable newer transcript is passed over, but named explicitly its error shows', (t) => {
  const { write, inspect, appDataDir } = autoSelectFixture(t);
  const readable = 'aaaaaaaa-1111-2222-3333-444444444444';
  const locked = 'bbbbbbbb-1111-2222-3333-444444444444';
  write(readable, sampleTranscriptLines(), new Date('2026-12-03T09:00:00Z'));
  const lockedFile = write(locked, sampleTranscriptLines(), new Date('2026-12-03T10:00:00Z'));
  chmodSync(lockedFile, 0o000);
  let readableAnyway = true;
  try {
    readFileSync(lockedFile);
  } catch {
    readableAnyway = false;
  }
  if (readableAnyway) return t.skip('this platform or user can read the file anyway');

  const auto = inspect(['--json']);
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(JSON.parse(auto.stdout).session.conversationId, readable);

  const explicit = inspect(['--conversation', locked, '--json']);
  assert.equal(explicit.status, 1);
  assert.match(explicit.stderr, /EACCES|EPERM|permission denied/i);

  // With nothing else left, the error says which transcript could not be read.
  rmSync(join(appDataDir, 'brain', readable), { recursive: true, force: true });
  const none = inspect(['--json']);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No recent conversation has recorded model turns yet \(1 could not be read, first bbbbbbbb-1111-2222-3333-444444444444: E(ACCES|PERM)/);
});

test('a fresh CLI process passes over subagents whose parent is behind 40 newer children', (t) => {
  const { write, inspect } = autoSelectFixture(t);
  const parent = 'aaaaaaaa-1111-2222-3333-444444444444';
  // Enough newer children to push the parent out of the 40 newest
  // transcripts that are scanned for invoke_subagent results.
  const kids = Array.from({ length: 40 }, (_, i) => `${(0xb0000000 + i).toString(16)}-1111-2222-3333-444444444444`);
  const spawned = kids
    .flatMap((id, i) => [
      { step_index: 7 + 2 * i, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { Role: `"Checker ${i}"` } }] },
      { step_index: 8 + 2 * i, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{ "conversationId": "${id}" }` },
    ])
    .map((s) => JSON.stringify(s))
    .join('\n');
  const t0 = Date.parse('2026-12-03T10:00:00Z');
  write(parent, `${sampleTranscriptLines()}\n${spawned}`, new Date(t0));
  // Antigravity opens a subagent's transcript with the message its parent sent it.
  const opening = (i) =>
    JSON.stringify({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n' +
        `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T10:00:00Z sender=${parent} priority=MESSAGE_PRIORITY_HIGH content=Check part ${i}\n</SYSTEM_MESSAGE>`,
    });
  const childTurns = sampleTranscriptLines().split('\n').slice(1).join('\n');
  kids.forEach((id, i) => write(id, `${opening(i)}\n${childTurns}`, new Date(t0 + (i + 1) * 1000)));

  const auto = inspect(['--json']);
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(JSON.parse(auto.stdout).session.conversationId, parent);

  // A subagent can still be inspected by its own ID.
  const child = inspect(['--conversation', kids.at(-1), '--json']);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).session.conversationId, kids.at(-1));
});

test('without --conversation the newest copy of a conversation is reported, whichever app data folder holds it', (t) => {
  const { root, appDataDir, write, inspect } = autoSelectFixture(t);
  const otherDir = join(root, 'antigravity-cli');
  const shared = 'aaaaaaaa-1111-2222-3333-444444444444';
  const unrelated = 'cccccccc-1111-2222-3333-444444444444';
  const prompt = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Just asked' });
  write(unrelated, sampleTranscriptLines(), new Date('2026-12-03T09:00:00Z'));
  // The first folder searched holds a copy with no model turns yet...
  write(shared, prompt, new Date('2026-12-03T09:30:00Z'));
  // ...and the second holds the newest copy, which has them.
  write(shared, sampleTranscriptLines(), new Date('2026-12-03T10:00:00Z'), otherDir);

  const auto = inspect(['--json'], { dirs: [appDataDir, otherDir] });
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(JSON.parse(auto.stdout).session.conversationId, shared);
  assert.equal(JSON.parse(auto.stdout).window.currentTokens, 152000);

  // An explicit ID still means the first folder that holds it, as before.
  const firstFolder = inspect(['--conversation', shared, '--json'], { dirs: [appDataDir, otherDir] });
  assert.equal(firstFolder.status, 1);
  assert.match(firstFolder.stderr, /has no recorded model turns yet/);
  const otherFirst = inspect(['--conversation', shared, '--json'], { dirs: [otherDir, appDataDir] });
  assert.equal(otherFirst.status, 0, otherFirst.stderr);
  assert.equal(JSON.parse(otherFirst.stdout).window.currentTokens, 152000);
});
