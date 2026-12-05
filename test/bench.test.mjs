import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoDir } from './helpers/zip.mjs';
import {
  extractConversationId,
  formatComparisonMarkdown,
  inspectSkillUsage,
  median,
  parseBenchArgs,
  runBenchmark,
  scoreTranscript,
  summarizeComparison,
} from '../bench/run-bench.mjs';
import { clearParserCaches } from '../sidecars/context_monitor/parser.mjs';

const BENCH_SCRIPT = join(repoDir, 'bench', 'run-bench.mjs');

function makeControlTranscript() {
  return [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Audit context' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-04T10:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 40000,
      cache_read_tokens: 0,
      output_tokens: 400,
      tool_calls: [{ name: 'read_file', args: { Path: '"/src/big.ts"' } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'x'.repeat(24000) }),
    JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-04T10:01:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 60000,
      cache_read_tokens: 30000,
      output_tokens: 300,
      tool_calls: [{ name: 'read_file', args: { Path: '"/src/big.ts"' } }],
    }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'x'.repeat(24000) }),
    JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-04T10:02:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 80000,
      cache_read_tokens: 50000,
      output_tokens: 200,
    }),
  ].join('\n');
}

function makeTreatmentTranscript() {
  return [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Audit context' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-04T10:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 25000,
      cache_read_tokens: 0,
      output_tokens: 250,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/repo/skills/context-intelligence/SKILL.md"' } },
        {
          name: 'run_command',
          args: { CommandLine: '"node ./skills/context-intelligence/scripts/inspect.mjs --conversation 11111111-2222-3333-4444-555555555555"' },
        },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'skill text' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'inspect output' }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-04T10:01:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 5000,
      cache_read_tokens: 24000,
      output_tokens: 200,
    }),
  ].join('\n');
}

test('parseBenchArgs parses score and run flags and protects defaults', () => {
  assert.equal(parseBenchArgs([]).command, 'help');
  assert.equal(parseBenchArgs(['--help']).command, 'help');

  const s = parseBenchArgs(['score', '--control', 'a,b', '--treatment=c', '--json']);
  assert.equal(s.command, 'score');
  assert.deepEqual(s.control, ['a', 'b']);
  assert.deepEqual(s.treatment, ['c']);
  assert.equal(s.json, true);

  const r = parseBenchArgs(['run']);
  assert.equal(r.command, 'run');
  assert.equal(r.suite, 'smoke');
  assert.equal(r.trials, 1);
  assert.equal(r.maxUsd, 1.0);
  assert.equal(r.dryRun, false);

  const r2 = parseBenchArgs(['run', '--suite=full', '--tier', 'c', '--trials', '3', '--max-usd', '0.5', '--dry-run']);
  assert.equal(r2.suite, 'full');
  assert.equal(r2.tier, 'C');
  assert.equal(r2.trials, 3);
  assert.equal(r2.maxUsd, 0.5);
  assert.equal(r2.dryRun, true);

  assert.throws(() => parseBenchArgs(['bogus']), /Unknown subcommand/);
  assert.throws(() => parseBenchArgs(['score', '--control', 'a']), /requires both/);
  assert.throws(() => parseBenchArgs(['run', '--suite', 'all']), /Invalid --suite/);
  assert.throws(() => parseBenchArgs(['run', '--max-usd', '-1']), /Invalid --max-usd/);
});

test('inspectSkillUsage and scoreTranscript measure skill activation, waste, and net cost', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'agy-bench-score-'));
  try {
    const cPath = join(tempDir, 'control.jsonl');
    const tPath = join(tempDir, 'treatment.jsonl');
    writeFileSync(cPath, makeControlTranscript());
    writeFileSync(tPath, makeTreatmentTranscript());

    clearParserCaches();
    const cScore = scoreTranscript(cPath);
    const tScore = scoreTranscript(tPath);

    assert.equal(cScore.activated, false);
    assert.equal(cScore.skillLoadedCount, 0);
    assert.equal(cScore.inspectCalls, 0);
    assert.ok(cScore.duplicateWasteTokens > 0);
    assert.equal(cScore.peakContext, 130000);

    assert.equal(tScore.activated, true);
    assert.equal(tScore.skillLoadedCount, 1);
    assert.equal(tScore.inspectCalls, 1);
    assert.equal(tScore.duplicateWasteTokens, 0);
    assert.equal(tScore.peakContext, 29000);
    assert.ok(tScore.netCostUsd < cScore.netCostUsd);

    const summary = summarizeComparison([cScore], [tScore]);
    assert.equal(summary.activation.controlRate, 0);
    assert.equal(summary.activation.treatmentRate, 1);
    assert.ok(summary.metrics.netCostUsd.delta < 0);

    const md = formatComparisonMarkdown(summary);
    assert.match(md, /\| Net cost \(USD\) \|/);
    assert.match(md, /\| Skill activation rate \|/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(extractConversationId('{"conversationId":"11111111-2222-3333-4444-555555555555"}'), '11111111-2222-3333-4444-555555555555');
  assert.equal(
    inspectSkillUsage([
      { tool_calls: [{ name: 'read_file', args: { Path: '"C:\\\\repo\\\\skills\\\\context-intelligence\\\\SKILL.md"' } }] },
    ]).skillLoadedCount,
    1,
  );
});

test('runBenchmark supports --dry-run with zero agy invocations', () => {
  const opts = parseBenchArgs(['run', '--suite', 'smoke', '--dry-run']);
  const res = runBenchmark(opts);
  assert.equal(res.dryRun, true);
  assert.equal(res.totalRuns, 4);
  assert.equal(res.totalTurns, 4);
  assert.equal(res.plan[0].arm, 'control');
  assert.equal(res.plan[1].arm, 'treatment');

  const out = execFileSync(process.execPath, [BENCH_SCRIPT, 'run', '--dry-run'], { encoding: 'utf8' });
  assert.match(out, /Dry run \(suite=smoke, maxUsd=\$1\.00, runs=4, turns=4\)/);
});

test('runBenchmark drives mock agy with control/treatment settings, multi-turn resume, and --max-usd cap', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'agy-bench-e2e-'));
  try {
    const appDataDir = join(tempDir, 'appData');
    const callsLog = join(tempDir, 'calls.jsonl');
    const mockAgy = join(tempDir, 'mock-agy.mjs');
    const scenariosPath = join(tempDir, 'scenarios.json');
    const workRepo = join(tempDir, 'repo');
    mkdirSync(workRepo, { recursive: true });
    execFileSync('git', ['init'], { cwd: workRepo, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: workRepo,
      stdio: 'pipe',
    });

    writeFileSync(
      scenariosPath,
      JSON.stringify([
        {
          id: 's1',
          tier: 'B',
          suites: ['smoke'],
          turns: ['turn 1', 'turn 2'],
          verify: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`, // not bare `node`: WSL CI keeps it off PATH
        },
        {
          id: 's2',
          tier: 'A',
          suites: ['smoke'],
          turns: ['turn 1'],
          verify: null,
        },
      ]),
    );

    const mockScript = `
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'plugin' && args[1] === 'list') {
  process.stdout.write(process.env.MOCK_INSTALLED || '[]');
  process.exit(0);
}
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
let convId = val('--conversation');
// Like Antigravity: a plugin staged in the workspace's .agents/plugins/ loads and its hooks run.
const staged = join(process.cwd(), '.agents', 'plugins', 'context-monitor');
const enabled = existsSync(join(staged, 'hooks.json'));
const hookScript = enabled ? join(staged, 'hooks', 'context-hooks.mjs') : process.env.MOCK_GLOBAL_HOOK || '';
if (hookScript) spawnSync(process.execPath, [hookScript, 'PreInvocation'], { input: '{}', env: process.env });
if (!convId) {
  const hex = String(Date.now()).slice(-8).padStart(8, '0');
  const tag = enabled ? '1111' : '0000';
  convId = hex + '-' + tag + '-4000-8000-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
}
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ args, convId, enabled }) + '\\n');
const logsDir = join(${JSON.stringify(appDataDir)}, 'brain', convId, '.system_generated', 'logs');
mkdirSync(logsDir, { recursive: true });
const lines = [
  JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: val('-p') }),
  JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-04T10:00:00Z',
    model: 'gemini-4-neon-high',
    input_tokens: enabled ? 20000 : 120000,
    cache_read_tokens: 0,
    output_tokens: 500,
    tool_calls: enabled ? [{ name: 'read_file', args: { Path: '"/skills/context-intelligence/SKILL.md"' } }] : []
  })
];
writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\\n'));
process.stdout.write(JSON.stringify({ conversationId: convId }) + '\\n');
if (process.env.MOCK_FAIL_FIRST && !val('--conversation')) {
  process.stderr.write('stream reset');
  process.exit(1);
}
if (process.env.MOCK_FAIL_RESUME && val('--conversation')) {
  process.stderr.write('model overloaded');
  process.exit(1);
}
`;
    writeFileSync(mockAgy, mockScript);

    // Budget cap 0.25 lets s1 control run (~$0.16), s1 treatment run (~$0.03 -> total ~$0.19 < 0.25),
    // or with cap 0.10 stops right after s1 control (~$0.16 >= 0.10)!
    const opts = parseBenchArgs([
      'run',
      '--suite',
      'smoke',
      '--scenarios',
      scenariosPath,
      '--agy-bin',
      mockAgy,
      '--app-data-dir',
      appDataDir,
      '--worktree-base',
      workRepo,
      '--max-usd',
      '0.10',
    ]);
    const res = runBenchmark(opts);
    assert.equal(res.stoppedByBudget, true);
    assert.equal(res.counts.control, 1);
    assert.equal(res.counts.treatment, 0);
    assert.equal(res.controlRuns[0].passed, true);

    const logged = readFileSync(callsLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(logged.length, 2); // 2 turns for s1 control
    assert.equal(logged[0].enabled, false);
    assert.ok(!logged[0].args.includes('--conversation'));
    assert.ok(logged[1].args.includes('--conversation'));
    assert.equal(logged[1].convId, logged[0].convId);

    // Also verify a full A/B pair completes when within budget.
    const singleScenarioPath = join(tempDir, 'single.json');
    writeFileSync(
      singleScenarioPath,
      JSON.stringify([{ id: 's1', tier: 'B', suites: ['smoke'], turns: ['turn 1'], verify: null }]),
    );
    const fullPair = runBenchmark(
      parseBenchArgs([
        'run',
        '--suite',
        'smoke',
        '--scenarios',
        singleScenarioPath,
        '--agy-bin',
        mockAgy,
        '--app-data-dir',
        appDataDir,
        '--worktree-base',
        workRepo,
        '--max-usd',
        '1.00',
      ]),
    );
    assert.equal(fullPair.stoppedByBudget, false);
    assert.equal(fullPair.counts.control, 1);
    assert.equal(fullPair.counts.treatment, 1);
    assert.equal(fullPair.controlRuns[0].activated, false);
    assert.equal(fullPair.treatmentRuns[0].activated, true);
    // The treatment ran the checkout staged in its workspace; the control ran without it.
    assert.equal(fullPair.controlRuns[0].pluginLoaded, false);
    assert.equal(fullPair.treatmentRuns[0].pluginLoaded, true);
    for (const call of readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))) {
      assert.ok(!call.args.includes('--settings'), 'no undocumented settings keys');
    }

    const runArgs = (extra = []) =>
      parseBenchArgs([
        'run', '--suite', 'smoke', '--scenarios', singleScenarioPath, '--agy-bin', mockAgy,
        '--app-data-dir', appDataDir, '--worktree-base', workRepo, ...extra,
      ]);
    const withEnv = (vars, fn) => {
      const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
      Object.assign(process.env, vars);
      try {
        return fn();
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    };

    // An enabled copy in the user's profile would load in both arms: refuse to run.
    withEnv({ MOCK_INSTALLED: JSON.stringify([{ name: 'context-monitor', enabled: true, path: '/home/u/.gemini/config/plugins/context-monitor' }]) }, () => {
      assert.throws(() => runBenchmark(runArgs()), /installed and enabled in your profile .*agy plugin disable context-monitor/);
    });
    withEnv({ MOCK_INSTALLED: JSON.stringify([{ name: 'context-monitor', enabled: false }]) }, () => {
      assert.equal(runBenchmark(runArgs()).counts.treatment, 1);
    });

    // A plugin that loads in the control arm anyway is reported, not scored.
    withEnv({ MOCK_GLOBAL_HOOK: join(repoDir, 'hooks', 'context-hooks.mjs') }, () => {
      const leaked = runBenchmark(runArgs());
      assert.equal(leaked.counts.controlErrors, 1);
      assert.match(leaked.controlRuns[0].error, /loaded in the control arm/);
    });

    // A later turn that fails still spent the earlier turns' quota.
    const twoTurnPath = join(tempDir, 'two.json');
    writeFileSync(twoTurnPath, JSON.stringify([{ id: 's1', tier: 'B', suites: ['smoke'], turns: ['a', 'b'], verify: null }]));
    withEnv({ MOCK_FAIL_RESUME: '1' }, () => {
      const failed = runBenchmark(runArgs(['--scenarios', twoTurnPath, '--max-usd', '0.10']));
      assert.match(failed.controlRuns[0].error, /model overloaded/);
      assert.ok(failed.controlRuns[0].netCostUsd > 0.1, `counted ${failed.controlRuns[0].netCostUsd}`);
      assert.ok(failed.cumulativeUsd > 0.1);
      assert.equal(failed.stoppedByBudget, true);
      assert.equal(failed.counts.treatment + failed.counts.treatmentErrors, 0, 'treatment never started');
    });

    // So does a first turn that fails after the model ran and the CLI printed its ID.
    withEnv({ MOCK_FAIL_FIRST: '1' }, () => {
      const failed = runBenchmark(runArgs(['--max-usd', '0.01']));
      assert.match(failed.controlRuns[0].error, /stream reset/);
      assert.ok(failed.controlRuns[0].netCostUsd > 0.01, `counted ${failed.controlRuns[0].netCostUsd}`);
      assert.equal(failed.stoppedByBudget, true);
      assert.equal(failed.counts.treatment + failed.counts.treatmentErrors, 0, 'treatment never started');
    });

    // Cleanup never leaves the disposable workspace: a bad name is refused
    // up front, and so is a workspace whose .agents points elsewhere.
    for (const bad of ['../x', 'a/b', 'a\\b', '..', '.', '', '/abs']) {
      assert.throws(() => parseBenchArgs(['run', '--plugin-name', bad]), /Invalid --plugin-name/, bad);
      assert.throws(() => runBenchmark({ ...runArgs(), pluginName: bad }), /Invalid --plugin-name/, bad);
    }
    // Junctions need no admin rights on Windows and lstat as symlinks too.
    const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';
    const outside = join(tempDir, 'outside');
    mkdirSync(join(outside, 'plugins', 'context-monitor'), { recursive: true });
    writeFileSync(join(outside, 'plugins', 'context-monitor', 'keep.txt'), 'precious');
    const linkedBase = join(tempDir, 'linked');
    mkdirSync(linkedBase, { recursive: true });
    symlinkSync(outside, join(linkedBase, '.agents'), DIR_LINK);
    // Refused in the caller's workspace before anything is copied: a copy can
    // turn the link into a plain folder (Windows junctions do).
    const callsBefore = readFileSync(callsLog, 'utf8');
    assert.throws(
      () => runBenchmark(runArgs(['--worktree-base', linkedBase])),
      (err) => err.message.includes(`Refusing to stage plugins under ${join(realpathSync(linkedBase), '.agents')}:`),
    );
    assert.equal(readFileSync(callsLog, 'utf8'), callsBefore, 'agy never ran');
    assert.equal(readFileSync(join(outside, 'plugins', 'context-monitor', 'keep.txt'), 'utf8'), 'precious');
    // A symlink at the plugin path itself is unlinked, not followed.
    const linkedPlugin = join(tempDir, 'linked-plugin');
    mkdirSync(join(linkedPlugin, '.agents', 'plugins'), { recursive: true });
    symlinkSync(join(outside, 'plugins', 'context-monitor'), join(linkedPlugin, '.agents', 'plugins', 'context-monitor'), DIR_LINK);
    const unlinked = runBenchmark(runArgs(['--worktree-base', linkedPlugin, '--max-usd', '5']));
    assert.equal(unlinked.counts.controlErrors + unlinked.counts.treatmentErrors, 0);
    assert.equal(readFileSync(join(outside, 'plugins', 'context-monitor', 'keep.txt'), 'utf8'), 'precious');

    // Outside git, each arm runs in its own copy: the treatment's staged plugin
    // never reaches a later control, and the caller's folder is left untouched.
    const plainDir = join(tempDir, 'plain');
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(join(plainDir, 'notes.txt'), 'hi');
    const twoScenarioPath = join(tempDir, 'two-scenarios.json');
    writeFileSync(
      twoScenarioPath,
      JSON.stringify([
        { id: 'p1', tier: 'A', suites: ['smoke'], turns: ['one'], verify: `${JSON.stringify(process.execPath)} -e "process.exit(require('fs').existsSync('notes.txt') ? 0 : 1)"` },
        { id: 'p2', tier: 'A', suites: ['smoke'], turns: ['two'], verify: null },
      ]),
    );
    const plain = runBenchmark(runArgs(['--scenarios', twoScenarioPath, '--worktree-base', plainDir, '--max-usd', '5']));
    assert.equal(plain.counts.controlErrors + plain.counts.treatmentErrors, 0, JSON.stringify(plain.controlRuns));
    assert.deepEqual(plain.controlRuns.map((r) => r.pluginLoaded), [false, false]);
    assert.deepEqual(plain.treatmentRuns.map((r) => r.pluginLoaded), [true, true]);
    assert.equal(plain.controlRuns[0].passed, true, 'the copy has the base folder\'s files');
    assert.ok(!existsSync(join(plainDir, '.agents')), 'nothing staged in the caller\'s folder');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
