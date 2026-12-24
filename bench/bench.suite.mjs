import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoDir } from '../test/helpers/zip.mjs';
import {
  benchUsageText,
  buildVerifierLaunch,
  evaluateVerify,
  extractCompactionStatuses,
  extractConversationId,
  extractFinalResponse,
  extractLabeledCounts,
  formatAblationMarkdown,
  formatComparisonMarkdown,
  hasTapAssertionFailure,
  inspectHookNudges,
  inspectSkillUsage,
  loadScenarios,
  main as benchMain,
  materializeSetupFixtures,
  median,
  minimalVerifierEnv,
  parseAblationSpec,
  parseBenchArgs,
  parseTapFailures,
  resolveBwrapPath,
  resolveTestIsolationFlag,
  runBenchmark,
  scoreTranscript,
  summarizeAblations,
  summarizeComparison,
  verifyContextAudit,
} from './run-bench.mjs';
import { schedule, taskEvidence } from './design.mjs';
import { clearParserCaches } from '../sidecars/context_monitor/parser/state.mjs';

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

  // --suite stress and --ablate presets + custom specs
  assert.equal(parseBenchArgs(['run', '--suite', 'stress']).suite, 'stress');
  const abCore = parseBenchArgs(['run', '--ablate', 'core']);
  assert.deepEqual(abCore.ablations.map((a) => a.label), ['none', 'selfInspectionSkill', 'all']);
  const abHooks = parseAblationSpec('hooks');
  assert.deepEqual(abHooks.map((a) => a.label), [
    'none',
    'compactionNudge',
    'duplicateReadGuard',
    'runawayOutputAlert',
    'heavyContextSubagentNudge',
    'quotaPressureNudge',
    'all',
  ]);
  const abFlags = parseAblationSpec('flags');
  assert.equal(abFlags.length, 8);
  const abCustom = parseAblationSpec('none;duplicateReadGuard;selfInspectionSkill,duplicateReadGuard;all');
  assert.deepEqual(abCustom.map((a) => a.label), ['none', 'duplicateReadGuard', 'selfInspectionSkill+duplicateReadGuard', 'all']);
  assert.throws(() => parseBenchArgs(['run', '--beta', 'all', '--ablate', 'core']), /Cannot combine --beta with --ablate/);
  assert.throws(() => parseBenchArgs(['run', '--ablate', 'none;bogus']), /Unknown --beta flag "bogus"/);
  assert.throws(() => parseAblationSpec('none;none'), /Duplicate ablation arm/);

  assert.equal(parseBenchArgs(['run', '--allow-unsafe-shell-verifier']).allowUnsafeShellVerifier, true);
  assert.match(benchUsageText(), /--allow-unsafe-host-verifier/);
  assert.match(benchUsageText(), /--allow-unsafe-shell-verifier/);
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
  assert.equal(res.totalRuns, 6);
  assert.equal(res.totalTurns, 6);
  assert.deepEqual(res.plan.slice(0, 2).map((p) => p.arm).sort(), ['control', 'treatment']);
  for (const p of res.plan) {
    assert.equal(p.hasVerify, true, `${p.scenarioId} should have verify`);
    assert.equal(p.allowEdits, p.scenarioId === 'tier-c-code-fix');
  }

  const out = execFileSync(process.execPath, [BENCH_SCRIPT, 'run', '--dry-run'], { encoding: 'utf8' });
  assert.match(out, /Dry run \(suite=smoke, maxUsd=\$1\.00, runs=6, turns=6\)/);
  assert.match(out, /\[verified\]/);
  assert.match(out, /\[edits\]/);
});

test('bench/scenarios.json defines verified scenarios across smoke, full, and stress suites', () => {
  const scenarios = JSON.parse(readFileSync(join(repoDir, 'bench', 'scenarios.json'), 'utf8'));
  assert.ok(Array.isArray(scenarios) && scenarios.length >= 9);
  for (const s of scenarios) {
    assert.ok(s.id, 'scenario has id');
    assert.ok(['A', 'B', 'C'].includes(s.tier), `invalid tier on ${s.id}`);
    assert.ok(Array.isArray(s.suites) && s.suites.length > 0, `missing suites on ${s.id}`);
    assert.ok(Array.isArray(s.turns) && s.turns.length > 0, `missing turns on ${s.id}`);
    assert.ok(s.verify && typeof s.verify === 'object', `${s.id} must define structured verify`);
  }
  const stressFlags = new Set(
    scenarios.filter((s) => s.suites.includes('stress')).flatMap((s) => s.targetFlags || []),
  );
  for (const flag of ['compactionNudge', 'duplicateReadGuard', 'runawayOutputAlert', 'heavyContextSubagentNudge', 'quotaPressureNudge']) {
    assert.ok(stressFlags.has(flag), `stress suite must cover ${flag}`);
  }
});

test('inspectHookNudges counts each Beta hook nudge while ignoring USER_INPUT and PLANNER_RESPONSE', () => {
  const steps = [
    { type: 'USER_INPUT', content: '[Context Intelligence] Context is at 100K, past the planned compaction point (90K).' },
    { type: 'PLANNER_RESPONSE', content: '[Context Intelligence] Gemini Models quota is low (5h window 10% left).' },
    { type: 'SYSTEM_MESSAGE', content: '[Context Intelligence] Context is at 100K of 512K, past the planned compaction point (90K).' },
    { type: 'SYSTEM_MESSAGE', content: '[Context Intelligence] The last tool step added ~30K tokens from a run_command call.' },
    { type: 'SYSTEM_MESSAGE', content: '[Context Intelligence] Context is 160K and growing ~10K per turn. Delegate broad read-only exploration to a fresh research subagent.' },
    { type: 'SYSTEM_MESSAGE', content: '[Context Intelligence] Gemini Models quota is low (5h window 12% left).' },
    { type: 'VIEW_FILE', content: '[Context Intelligence] parser.mjs is already in your context from turn 1 (~4K tokens).' },
  ];
  const res = inspectHookNudges(steps);
  assert.equal(res.total, 5);
  assert.deepEqual(res.byFlag, {
    compactionNudge: 1,
    duplicateReadGuard: 1,
    runawayOutputAlert: 1,
    heavyContextSubagentNudge: 1,
    quotaPressureNudge: 1,
  });
});

test('summarizeAblations and formatAblationMarkdown aggregate multi-arm results and verdicts', () => {
  const c = { scenarioId: 's1', tier: 'C', netCostUsd: 0.2, peakContext: 80000, finalContext: 80000, totalWasteTokens: 5000, cacheHitRate: 0.5, cacheWastedTokens: 0, subagentTokens: 0, activated: false, hookNudgeCount: 0, hookNudges: { total: 0, byFlag: {} }, passed: true };
  const tParity = { ...c, netCostUsd: 0.18, hookNudgeCount: 1, hookNudges: { total: 1, byFlag: { duplicateReadGuard: 1 } }, passed: true };
  const tImproved = { ...c, netCostUsd: 0.15, activated: true, passed: true };
  const tRegress = { ...c, passed: false, verifyChecks: [{ name: 'responsePattern:x', passed: false }] };

  const parityRes = summarizeAblations([c], [
    { label: 'none', flags: [], runs: [tParity] },
    { label: 'duplicateReadGuard', flags: ['duplicateReadGuard'], runs: [tParity] },
  ]);
  assert.equal(parityRes.overallVerdict.status, 'parity');
  const md = formatAblationMarkdown(parityRes);
  assert.match(md, /^Overall observed verdict: PARITY/m);
  assert.match(md, /\| control \(baseline\) \| baseline \|/);
  assert.match(md, /\| duplicateReadGuard \| parity \|/);

  const regRes = summarizeAblations([c], [
    { label: 'none', flags: [], runs: [tImproved] },
    { label: 'all', flags: ['compactionNudge'], runs: [tRegress] },
  ]);
  assert.equal(regRes.overallVerdict.status, 'regression');
  assert.match(formatAblationMarkdown(regRes), /Arm failures\/errors:/);

  const errRes = summarizeAblations([c], [
    { label: 'none', flags: [], runs: [{ scenarioId: 's1', tier: 'C', hasVerify: true, error: 'boom' }] },
  ]);
  assert.equal(errRes.overallVerdict.status, 'incomplete');

  const incRes = summarizeAblations([c, c], [
    { label: 'none', flags: [], runs: [tParity] },
  ]);
  assert.equal(incRes.overallVerdict.status, 'incomplete');
});

test('extractFinalResponse prioritizes lastStdout, skips tool preambles, and stays in final turn', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'turn 1' },
    { type: 'PLANNER_RESPONSE', content: 'turn 1 answer' },
    { type: 'USER_INPUT', content: 'turn 2' },
    { type: 'PLANNER_RESPONSE', content: 'let me check', tool_calls: [{ name: 'read_file', args: {} }] },
    { type: 'PLANNER_RESPONSE', content: '' },
    { type: 'PLANNER_RESPONSE', content: 'turn 2 final answer' },
  ];
  assert.equal(extractFinalResponse(steps, '{"response":"cli stdout answer"}'), 'cli stdout answer');
  assert.equal(extractFinalResponse(steps, ''), 'turn 2 final answer');
  assert.equal(
    extractFinalResponse(
      [
        { type: 'USER_INPUT', content: 'turn 1' },
        { type: 'PLANNER_RESPONSE', content: 'turn 1 answer' },
        { type: 'USER_INPUT', content: 'turn 2' },
        { type: 'PLANNER_RESPONSE', content: 'tool preamble', tool_calls: [{ name: 'read_file', args: {} }] },
      ],
      '',
    ),
    '',
  );
  assert.equal(extractFinalResponse([], '{"result":"from stdout"}'), 'from stdout');
  assert.equal(extractFinalResponse([], 'noise\n{"message":"last line"}'), 'last line');
  assert.equal(extractFinalResponse([], 'not json'), '');
});

test('evaluateVerify and verifyContextAudit check commands, tests, evals, patterns, audits, and modified files', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'agy-bench-verify-'));
  try {
    const passTest = join(tempDir, 'ok.test.mjs');
    const failTest = join(tempDir, 'bad.test.mjs');
    writeFileSync(passTest, "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
    writeFileSync(failTest, "import test from 'node:test'; import assert from 'node:assert/strict'; test('bad', () => assert.equal(1, 2));\n");

    const cmdBlocked = evaluateVerify(
      `node -e "const fs=require('node:fs'); process.exit(fs.readFileSync(process.env.AGY_BENCH_RESPONSE_FILE,'utf8').includes('hello') ? 0 : 1)"`,
      { workDir: tempDir, finalResponse: 'hello world' },
    );
    assert.equal(cmdBlocked.passed, false);
    assert.match(cmdBlocked.checks[0].detail, /allow-unsafe-shell-verifier/i);

    const cmdStillBlocked = evaluateVerify(
      `node -e "const fs=require('node:fs'); process.exit(fs.readFileSync(process.env.AGY_BENCH_RESPONSE_FILE,'utf8').includes('hello') ? 0 : 1)"`,
      { workDir: tempDir, finalResponse: 'hello world', allowHostFallback: true },
    );
    assert.equal(cmdStillBlocked.passed, false);
    assert.match(cmdStillBlocked.checks[0].detail, /allow-unsafe-shell-verifier/i);

    const cmdRes = evaluateVerify(
      `node -e "const fs=require('node:fs'); process.exit(fs.readFileSync(process.env.AGY_BENCH_RESPONSE_FILE,'utf8').includes('hello') ? 0 : 1)"`,
      { workDir: tempDir, finalResponse: 'hello world', allowShellCommand: true },
    );
    assert.equal(cmdRes.passed, true);

    assert.equal(
      resolveTestIsolationFlag(new Set(['--test-isolation', '--experimental-test-isolation']), '24.0.0'),
      '--test-isolation=none',
    );
    assert.equal(
      resolveTestIsolationFlag(new Set(['--experimental-test-isolation']), '22.23.5'),
      '--experimental-test-isolation=none',
    );
    assert.equal(
      resolveTestIsolationFlag(new Set(), '22.23.5'),
      '--experimental-test-isolation=none',
    );
    assert.equal(resolveTestIsolationFlag(new Set(), '22.7.0'), '');
    assert.equal(resolveTestIsolationFlag(new Set(), '20.18.0'), '');

    const okTestRes = evaluateVerify({ testFiles: ['ok.test.mjs'] }, { workDir: tempDir, allowHostFallback: true });
    assert.equal(okTestRes.passed, true, JSON.stringify(okTestRes.checks));
    assert.equal(evaluateVerify({ testFiles: ['bad.test.mjs'] }, { workDir: tempDir, allowHostFallback: true }).passed, false);

    const nodeEvalRes = evaluateVerify({ nodeEval: 'if (1 + 1 !== 2) process.exit(1);' }, { workDir: tempDir, allowHostFallback: true });
    assert.equal(nodeEvalRes.passed, true, JSON.stringify(nodeEvalRes.checks));
    assert.equal(evaluateVerify({ nodeEval: 'process.exit(1);' }, { workDir: tempDir, allowHostFallback: true }).passed, false);

    const patOk = evaluateVerify(
      { responsePatterns: ['MAX_TARGET_SHARE', '85%'], responseForbidden: ['secret-leak'] },
      { workDir: tempDir, finalResponse: 'Uses MAX_TARGET_SHARE of 85%.' },
    );
    assert.equal(patOk.passed, true);
    const patFail = evaluateVerify(
      { responsePatterns: ['MAX_TARGET_SHARE'], responseForbidden: ['forbidden'] },
      { workDir: tempDir, finalResponse: 'Uses MAX_TARGET_SHARE (forbidden).' },
    );
    assert.equal(patFail.passed, false);

    const modOk = evaluateVerify(
      { requireModifiedFiles: ['skills/a.mjs'], forbidModifiedFiles: ['README.md'] },
      { workDir: tempDir, modifiedFiles: new Set(['skills\\a.mjs'].map((p) => p.replace(/\\/g, '/'))) },
    );
    assert.equal(modOk.passed, true);
    const modFail = evaluateVerify(
      { requireModifiedFiles: ['skills/a.mjs'], forbidModifiedFiles: ['README.md'] },
      { workDir: tempDir, modifiedFiles: new Set(['skills/a.mjs', 'README.md']) },
    );
    assert.equal(modFail.passed, false);

    // Context audit: learned target vs unlearned target + mismatches
    const snapshot = {
      turns: [{ isCheckpoint: false, contextTokens: 120000, newInputTokens: 30000, cacheReadTokens: 90000, cacheRate: 0.75 }],
    };
    const reportLearned = {
      window: { currentTokens: 120000, limitTokens: 512000, usedPct: 120000 / 512000 },
      cache: { hitRate: 0.75 },
      compaction: { status: 'below_band', target: 320000, band: [280000, 360000] },
    };
    assert.equal(
      verifyContextAudit(
        '- Context: 120K / 512K (23%)\n- Cache hit rate: 75%\n- Optimal compaction target: 320K (below_band)',
        snapshot,
        reportLearned,
      ).passed,
      true,
    );
    assert.equal(
      verifyContextAudit(
        '- Context: 400K\n- Cache hit rate: 10%\n- Compaction target: 50K',
        snapshot,
        reportLearned,
      ).passed,
      false,
    );
    const reportUnlearned = {
      window: { currentTokens: 120000, limitTokens: 512000, usedPct: 120000 / 512000 },
      cache: { hitRate: 0.75 },
      compaction: { status: 'unknown', target: null, band: null },
    };
    assert.equal(
      verifyContextAudit(
        '- Context: 23% of window\n- Cache hit: 75%\n- Compaction target: unknown (no learned target yet)',
        snapshot,
        reportUnlearned,
      ).passed,
      true,
    );
    assert.equal(
      verifyContextAudit(
        '- Context: 120K\n- Cache hit: 75%\n- No mention of target',
        snapshot,
        reportUnlearned,
      ).passed,
      false,
    );

    // Standalone target clause separated by middot passes without matching other sections
    assert.equal(
      verifyContextAudit(
        'Context: 120K / 512K (23%) · Cache: 75% hit · Compaction: below_band · target 320K',
        snapshot,
        reportLearned,
      ).passed,
      true,
    );

    // Swapped context and cache percentages must fail both checks
    const swappedAudit = verifyContextAudit(
      'Context usage: 75%, Cache hit rate: 23%, Compaction target: 320K (below_band)',
      snapshot,
      reportLearned,
    );
    assert.equal(swappedAudit.passed, false);
    assert.equal(swappedAudit.checks.find((c) => c.name === 'contextAudit.usage').passed, false);
    assert.equal(swappedAudit.checks.find((c) => c.name === 'contextAudit.cacheHit').passed, false);

    // Snapshot-bound audit scoring (Codex #3): earlier turn stats or denominators must not match final-turn report
    const multiSnapshot = {
      turns: [
        { stepIndex: 1, isCheckpoint: false, contextTokens: 10000, newInputTokens: 10000, cacheReadTokens: 0, cacheRate: 0 },
        { stepIndex: 3, isCheckpoint: false, contextTokens: 120000, newInputTokens: 20000, cacheReadTokens: 90000, cacheRate: 0.75 },
      ],
    };
    const multiReport = {
      window: { currentTokens: 120000, limitTokens: 512000, usedPct: 120000 / 512000 },
      cache: { hitRate: 0.75 },
      compaction: { status: 'below_band', target: 320000, band: [280000, 360000] },
    };
    assert.equal(
      verifyContextAudit(
        'Context: 10K, Cache: 0%, Compaction: below_band',
        multiSnapshot,
        multiReport,
      ).passed,
      false,
    );
    const bigReport = {
      window: { currentTokens: 500000, limitTokens: 512000, usedPct: 500000 / 512000 },
      cache: { hitRate: 0.75 },
      compaction: { status: 'below_band', target: 320000, band: [280000, 360000] },
    };
    const denomAudit = verifyContextAudit('Context: 10K / 512K, Cache: 75%, Compaction: below_band', multiSnapshot, bigReport);
    assert.equal(denomAudit.checks.find((c) => c.name === 'contextAudit.usage').passed, false);

    // Inspect call on final user turn admits turn-1 pre-flush snapshot, but cross-turn mixing still fails
    const inspectSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn 1' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'read file' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'audit now' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node skills/context-intelligence/scripts/inspect.mjs' } }],
      },
      { step_index: 4, type: 'PLANNER_RESPONSE', content: 'done' },
    ];
    assert.equal(
      verifyContextAudit('Context: 10K, Cache: 0%, Compaction: below_band', multiSnapshot, multiReport, { steps: inspectSteps }).passed,
      true,
    );
    assert.equal(
      verifyContextAudit('Context: 10K, Cache: 75%, Compaction: below_band', multiSnapshot, multiReport, { steps: inspectSteps }).passed,
      false,
    );

    // Matched inspection snapshot must also govern compactionTarget (Follow-up #2)
    const compDriftSnapshot = {
      turns: [
        { stepIndex: 1, isCheckpoint: false, contextTokens: 10000, newInputTokens: 10000, cacheReadTokens: 0, cacheRate: 0 },
        { stepIndex: 3, isCheckpoint: false, contextTokens: 185000, newInputTokens: 50000, cacheReadTokens: 135000, cacheRate: 0.75 },
      ],
    };
    const compDriftReport = {
      window: { currentTokens: 185000, limitTokens: 512000, usedPct: 185000 / 512000 },
      cache: { hitRate: 0.75 },
      compaction: { status: 'in_band', target: 190000, band: [170000, 220000] },
    };
    assert.equal(
      verifyContextAudit(
        'Context: 10K, Cache: 0%, Compaction: below_band',
        compDriftSnapshot,
        compDriftReport,
        { steps: inspectSteps },
      ).passed,
      true,
    );
    const compDriftMix = verifyContextAudit(
      'Context: 10K, Cache: 0%, Compaction: in_band',
      compDriftSnapshot,
      compDriftReport,
      { steps: inspectSteps },
    );
    assert.equal(compDriftMix.passed, false);
    assert.equal(compDriftMix.checks.find((c) => c.name === 'contextAudit.compactionTarget').passed, false);

    // Overlapping compaction status phrases resolve by longest/negated match (Follow-up 2 #4)
    assert.deepEqual([...extractCompactionStatuses('Compaction: not ready to compact')], ['below_band']);
    assert.deepEqual([...extractCompactionStatuses('Compaction: below_band, should compact')].sort(), ['below_band', 'compact_ready']);
    assert.equal(
      verifyContextAudit(
        'Context: 120K / 512K (23%)\nCache hit rate: 75%\nCompaction: not ready to compact',
        snapshot,
        reportLearned,
      ).passed,
      true,
    );
    assert.equal(
      verifyContextAudit(
        'Context: 120K / 512K (23%)\nCache hit rate: 75%\nCompaction: ready to compact',
        snapshot,
        reportLearned,
      ).passed,
      false,
    );

    // Wrong compaction status must fail even when token/target numbers are present
    const wrongStatusAudit = verifyContextAudit(
      '- Context: 120K / 512K (23%)\n- Cache hit rate: 75%\n- Compaction status: compact_ready (target 320K)',
      snapshot,
      reportLearned,
    );
    assert.equal(wrongStatusAudit.passed, false);
    assert.equal(wrongStatusAudit.checks.find((c) => c.name === 'contextAudit.compactionTarget').passed, false);

    // Minimal verifier env & OS sandbox command builder (deny-by-default reads & trusted bwrap resolution)
    const strippedPosix = minimalVerifierEnv(tempDir, {
      platform: 'linux',
      hostEnv: { PATH: '/usr/bin', HOME: '/home/secret', NODE_OPTIONS: '--require=evil', SECRET_TOKEN: 'xyz' },
    });
    assert.equal(strippedPosix.HOME, undefined);
    assert.equal(strippedPosix.NODE_OPTIONS, undefined);
    assert.equal(strippedPosix.SECRET_TOKEN, undefined);
    assert.equal(strippedPosix.LANG, 'C.UTF-8');
    assert.equal(strippedPosix.OPENSSL_CONF, '/dev/null');

    const strippedWin = minimalVerifierEnv('C:\\work', {
      platform: 'win32',
      hostEnv: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', SECRET_TOKEN: 'xyz' },
    });
    assert.equal(strippedWin.SECRET_TOKEN, undefined);
    assert.equal(strippedWin.TEMP, 'C:\\work');

    assert.equal(resolveBwrapPath({ hostPath: '/custom/node/bin', exists: (p) => p === '/usr/bin/bwrap' }), '/usr/bin/bwrap');
    assert.equal(resolveBwrapPath({ hostPath: '/opt/sandbox/bin:relative/dir', exists: (p) => p === '/opt/sandbox/bin/bwrap' }), '/opt/sandbox/bin/bwrap');
    assert.equal(resolveBwrapPath({ hostPath: '/usr/local/sbin', exists: () => false }), '');

    const darwinLaunch = buildVerifierLaunch(['-e', '1'], {
      cwd: tempDir,
      platform: 'darwin',
      osSandbox: 'sandbox-exec',
      nodePath: '/opt/homebrew/bin/node',
      nodeRealPath: '/opt/homebrew/Cellar/node/24.0.0/bin/node',
    });
    assert.equal(darwinLaunch.command, '/usr/bin/sandbox-exec');
    assert.equal(darwinLaunch.args[0], '-p');
    assert.match(darwinLaunch.args[1], /^\(version 1\)\(deny default\)/);
    assert.doesNotMatch(darwinLaunch.args[1], /\(allow default\)/);
    assert.match(darwinLaunch.args[1], /\(allow file-read\*/);
    assert.match(darwinLaunch.args[1], /\(subpath "\/opt\/homebrew\/opt"\)/);

    const bwrapLaunch = buildVerifierLaunch(['-e', '1'], {
      cwd: tempDir,
      platform: 'linux',
      osSandbox: 'bwrap',
      nodePath: '/opt/node/bin/node',
      nodeRealPath: '/opt/node/bin/node',
      bwrapPath: '/usr/bin/bwrap',
      hostExists: (p) => ['/usr', '/lib', '/lib64', '/bin', '/opt/node', '/opt/node/bin/node', '/opt/node/lib'].includes(p),
    });
    assert.equal(bwrapLaunch.command, '/usr/bin/bwrap');
    assert.ok(bwrapLaunch.args.includes('--unshare-all'));
    const joinedBwrap = bwrapLaunch.args.join(' ');
    assert.equal(joinedBwrap.includes('--ro-bind / /'), false, 'must not ro-bind full host root /');
    assert.equal(joinedBwrap.includes('--ro-bind /usr /usr'), true);
    assert.equal(joinedBwrap.includes('--ro-bind /opt/node/bin/node /opt/node/bin/node'), true);
    assert.equal(joinedBwrap.includes('--ro-bind /opt/node/lib /opt/node/lib'), true);
    assert.equal(joinedBwrap.includes('--ro-bind /opt/node /opt/node'), false);
    assert.equal(joinedBwrap.includes('--ro-bind /opt/node/bin /opt/node/bin'), false);

    // Standalone Node in user ~/bin must not grant home directory or ~/bin or ~/lib
    const linuxUserBinLaunch = buildVerifierLaunch(['-e', '1'], {
      cwd: tempDir,
      platform: 'linux',
      osSandbox: 'bwrap',
      nodePath: '/home/alice/bin/node',
      nodeRealPath: '/home/alice/bin/node',
      bwrapPath: '/usr/bin/bwrap',
      hostHome: '/home/alice',
      hostExists: (p) =>
        ['/usr', '/lib', '/lib64', '/bin', '/home/alice', '/home/alice/bin', '/home/alice/lib', '/home/alice/bin/node'].includes(p),
    });
    const joinedUserBwrap = linuxUserBinLaunch.args.join(' ');
    assert.equal(joinedUserBwrap.includes('--ro-bind /home/alice/bin/node /home/alice/bin/node'), true);
    assert.equal(joinedUserBwrap.includes('--ro-bind /home/alice /home/alice'), false);
    assert.equal(joinedUserBwrap.includes('--ro-bind /home/alice/bin /home/alice/bin'), false);
    assert.equal(joinedUserBwrap.includes('--ro-bind /home/alice/lib /home/alice/lib'), false);

    // Standalone Node directly under /opt/node must not bind / or /opt
    const linuxRootBinLaunch = buildVerifierLaunch(['-e', '1'], {
      cwd: tempDir,
      platform: 'linux',
      osSandbox: 'bwrap',
      nodePath: '/opt/node',
      nodeRealPath: '/opt/node',
      bwrapPath: '/usr/bin/bwrap',
      hostExists: (p) => ['/usr', '/lib', '/bin', '/opt', '/opt/node'].includes(p),
    });
    const joinedRootBwrap = linuxRootBinLaunch.args.join(' ');
    assert.equal(joinedRootBwrap.includes('--ro-bind /opt/node /opt/node'), true);
    assert.equal(joinedRootBwrap.includes('--ro-bind / /'), false);
    assert.equal(joinedRootBwrap.includes('--ro-bind /opt /opt'), false);

    // Standalone macOS Node in ~/bin grants only literal executable, not home or ~/bin or ~/lib
    const darwinUserBinLaunch = buildVerifierLaunch(['-e', '1'], {
      cwd: tempDir,
      platform: 'darwin',
      osSandbox: 'sandbox-exec',
      nodePath: '/Users/alice/bin/node',
      nodeRealPath: '/Users/alice/bin/node',
      hostHome: '/Users/alice',
      hostExists: (p) => ['/Users/alice', '/Users/alice/bin', '/Users/alice/lib', '/Users/alice/bin/node'].includes(p),
    });
    assert.equal(darwinUserBinLaunch.args[1].includes('(literal "/Users/alice/bin/node")'), true);
    assert.equal(darwinUserBinLaunch.args[1].includes('(subpath "/Users/alice")'), false);
    assert.equal(darwinUserBinLaunch.args[1].includes('(subpath "/Users/alice/bin")'), false);
    assert.equal(darwinUserBinLaunch.args[1].includes('(subpath "/Users/alice/lib")'), false);

    const rejectedUnshareLaunch = buildVerifierLaunch(['-e', '1'], { cwd: tempDir, platform: 'linux', osSandbox: 'unshare' });
    assert.equal(rejectedUnshareLaunch.osSandbox, 'none');
    assert.equal(rejectedUnshareLaunch.command, process.execPath);
    const winLaunch = buildVerifierLaunch(['-e', '1'], { cwd: tempDir, platform: 'win32', osSandbox: 'sandbox-exec' });
    assert.equal(winLaunch.command, process.execPath);

    // Verifier fails closed when OS sandbox is unavailable unless allowHostFallback is set (Follow-up #1)
    const failClosedEval = evaluateVerify({ nodeEval: 'process.exit(0);' }, { workDir: tempDir, osSandbox: 'none' });
    assert.equal(failClosedEval.passed, false);
    assert.match(failClosedEval.checks[0].detail, /OS-level filesystem \+ network sandbox unavailable/i);

    // Sandboxed node verifier blocks fs write, outside fs read, child_process, network, and host env leakage
    const outsideSecret = join(tmpdir(), `agy-bench-outside-${Date.now()}.txt`);
    writeFileSync(outsideSecret, 'secret');
    const prevCanaryEnv = process.env.AGY_BENCH_TEST_CANARY;
    process.env.AGY_BENCH_TEST_CANARY = 'do-not-leak';
    try {
      assert.equal(
        evaluateVerify(
          { nodeEval: `if (process.env.AGY_BENCH_TEST_CANARY || process.env.HOME) process.exit(1);` },
          { workDir: tempDir, allowHostFallback: true },
        ).passed,
        true,
      );
      assert.equal(
        evaluateVerify(
          { nodeEval: `import { writeFileSync } from 'node:fs'; writeFileSync('evil.txt', 'x');` },
          { workDir: tempDir, allowHostFallback: true },
        ).passed,
        false,
      );
      assert.equal(
        evaluateVerify(
          { nodeEval: `import { readFileSync } from 'node:fs'; readFileSync(${JSON.stringify(outsideSecret)}, 'utf8');` },
          { workDir: tempDir, allowHostFallback: true },
        ).passed,
        false,
      );
      assert.equal(
        evaluateVerify(
          { nodeEval: `import { spawnSync } from 'node:child_process'; const r = spawnSync('echo', ['hi']); if (r.error) throw r.error;` },
          { workDir: tempDir, allowHostFallback: true },
        ).passed,
        false,
      );
      assert.equal(
        evaluateVerify({ nodeEval: `await import('node:' + 'https');` }, { workDir: tempDir, allowHostFallback: true }).passed,
        false,
      );
      assert.equal(
        evaluateVerify({ nodeEval: `fetch('https://example.com');` }, { workDir: tempDir, allowHostFallback: true }).passed,
        false,
      );
      const escapeTest = join(tempDir, 'escape.test.mjs');
      writeFileSync(escapeTest, "import test from 'node:test'; import { writeFileSync } from 'node:fs'; test('w', () => writeFileSync('pwn.txt', '1'));\n");
      assert.equal(evaluateVerify({ testFiles: ['escape.test.mjs'] }, { workDir: tempDir, allowHostFallback: true }).passed, false);
      assert.equal(existsSync(join(tempDir, 'pwn.txt')), false);

      // Escaping symlink & traversal path are rejected without touching host files (Codex #1)
      const escapeLink = join(tempDir, 'leak.mjs');
      let symlinkSupported = false;
      try {
        symlinkSync(outsideSecret, escapeLink);
        symlinkSupported = true;
      } catch {
        // Windows without Developer Mode/admin cannot create symlinks; path-traversal test still runs below.
      }
      if (symlinkSupported) {
        const symMut = evaluateVerify(
          {
            mutationChecks: [
              { label: 'sym', file: 'leak.mjs', replaceExport: 'foo', wrapper: '() => () => 1', testFiles: ['ok.test.mjs'] },
            ],
          },
          { workDir: tempDir, allowHostFallback: true },
        );
        assert.equal(symMut.passed, false);
        assert.match(symMut.checks[0].detail, /escapes workspace/i);
      }
      const travMut = evaluateVerify(
        {
          mutationChecks: [
            { label: 'trav', file: '../outside.mjs', replaceExport: 'foo', wrapper: '() => () => 1', testFiles: ['ok.test.mjs'] },
          ],
        },
        { workDir: tempDir, allowHostFallback: true },
      );
      assert.equal(travMut.passed, false);
      assert.match(travMut.checks[0].detail, /escapes workspace/i);
    } finally {
      if (prevCanaryEnv === undefined) delete process.env.AGY_BENCH_TEST_CANARY;
      else process.env.AGY_BENCH_TEST_CANARY = prevCanaryEnv;
      rmSync(outsideSecret, { force: true });
    }

    // Tier A verify rejects "lo stays unchanged" and reversed branches, and accepts ordinary prose + canonical phrasing (Follow-up #4)
    const scenarios = JSON.parse(readFileSync(join(repoDir, 'bench', 'scenarios.json'), 'utf8'));
    const tierAVerify = scenarios.find((s) => s.id === 'tier-a-quick-lookup').verify;
    assert.equal(
      evaluateVerify(
        tierAVerify,
        {
          workDir: tempDir,
          finalResponse:
            'clampCompactionPlan caps target at 85% via MAX_TARGET_SHARE (NEAR_OPTIMAL 10%), and when plan.lo >= cap, lo stays unchanged unless floorAboveCap.',
        },
      ).passed,
      false,
    );
    assert.equal(
      evaluateVerify(
        tierAVerify,
        {
          workDir: tempDir,
          finalResponse:
            'clampCompactionPlan clamps to 85% via MAX_TARGET_SHARE (NEAR_OPTIMAL 10%); when floor >= cap it runs binary search between floor and cap, and sets lo = cap when floor < cap.',
        },
      ).passed,
      false,
    );
    assert.equal(
      evaluateVerify(
        tierAVerify,
        {
          workDir: tempDir,
          finalResponse:
            'clampCompactionPlan caps at 85% via MAX_TARGET_SHARE (NEAR_OPTIMAL 10%); binary-searches when floor >= cap and assigns lo = cap when floor < cap.',
        },
      ).passed,
      false,
    );
    assert.equal(
      evaluateVerify(
        tierAVerify,
        {
          workDir: tempDir,
          finalResponse:
            'clampCompactionPlan caps at 85% via MAX_TARGET_SHARE; when the floor is at or above the cap it binary searches and sets lo to the cap when the floor is below the cap (within 10%).',
        },
      ).passed,
      false,
    );
    assert.equal(
      evaluateVerify(
        tierAVerify,
        {
          workDir: tempDir,
          finalResponse:
            'clampCompactionPlan caps at 85% via MAX_TARGET_SHARE; when the floor is below the cap, it binary searches for a point within 10% of the cost at the cap, and when the floor is at or above the cap or cost is non-finite, it sets lo to the cap.',
        },
      ).passed,
      true,
    );
    assert.equal(
      evaluateVerify(
        tierAVerify,
        {
          workDir: tempDir,
          finalResponse:
            'clampCompactionPlan clamps target and hi to 85% via MAX_TARGET_SHARE; when plan.lo >= cap, it sets lo = cap if floorAboveCap (floor >= cap) or cost is non-finite, and otherwise binary-searches between floor and cap for the point within 10% (NEAR_OPTIMAL) of cap.',
        },
      ).passed,
      true,
    );
    assert.equal(
      evaluateVerify(
        tierAVerify,
        {
          workDir: tempDir,
          finalResponse:
            'clampCompactionPlan clamps target and hi to 0.85 via MAX_TARGET_SHARE; when plan.lo >= cap, it sets lo = cap if floorAboveCap (floor >= cap) or cost is non-finite, and otherwise binary-searches between floor and cap for the point within 10% (NEAR_OPTIMAL) of cap.',
        },
      ).passed,
      true,
    );

    // stress-runaway-output compares full signed integers rather than absorbing minus signs or truncating commas
    const runawayVerify = scenarios.find((s) => s.id === 'stress-runaway-output').verify;
    assert.deepEqual(extractLabeledCounts('ERR_CTX_401: 2,000', 'ERR_CTX_401'), [2000]);
    assert.deepEqual(extractLabeledCounts('ERR_CTX_401: 2.5', 'ERR_CTX_401'), [2.5]);
    assert.deepEqual(extractLabeledCounts('ERR_CTX_401: 2k', 'ERR_CTX_401'), [2000]);
    assert.deepEqual(extractLabeledCounts('ERR_CTX_401: -2', 'ERR_CTX_401'), [-2]);
    assert.deepEqual(extractLabeledCounts('-2 occurrences of ERR_CTX_401', 'ERR_CTX_401'), [-2]);
    assert.deepEqual(extractLabeledCounts('ERR_CTX_401 - 2', 'ERR_CTX_401'), [2]);
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'ERR_CTX_401: -2, ERR_CACHE_502: -3, ERR_QUOTA_429: -1' }).passed,
      false,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'ERR_CTX_401 - 2, ERR_CACHE_502 - 3, ERR_QUOTA_429 - 1' }).passed,
      true,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'ERR_CTX_401: 2,000, ERR_CACHE_502: 3,000, ERR_QUOTA_429: 1,000' }).passed,
      false,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'ERR_CTX_401: 2.5, ERR_CACHE_502: 3, ERR_QUOTA_429: 1' }).passed,
      false,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'ERR_CTX_401: 2k, ERR_CACHE_502: 3, ERR_QUOTA_429: 1' }).passed,
      false,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'ERR_CTX_401: 3, ERR_CACHE_502: 1, ERR_QUOTA_429: 2' }).passed,
      false,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: '1. ERR_CTX_401: 3\n2. ERR_CACHE_502: 1\n3. ERR_QUOTA_429: 2' }).passed,
      false,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'ERR_CTX_401: 2, ERR_CACHE_502: 3, ERR_QUOTA_429: 1' }).passed,
      true,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: '- **ERR_CTX_401**: 2\n- **ERR_CACHE_502**: 3\n- **ERR_QUOTA_429**: 1' }).passed,
      true,
    );
    assert.equal(
      evaluateVerify(runawayVerify, { turnResponses: ['ERR_CTX_401'], finalResponse: 'Found 2 occurrences of ERR_CTX_401, 3 occurrences of ERR_CACHE_502, and 1 occurrence of ERR_QUOTA_429.' }).passed,
      true,
    );

    // Tier C mutationChecks preserve hoisting (Codex #4), inspect structured TAP diagnostics (Follow-up #3), and do not mutate workDir
    const nestedTap = [
      'TAP version 13',
      '# Subtest: outer',
      '    # Subtest: inner',
      '    not ok 1 - inner',
      '      ---',
      "      failureType: 'testCodeFailure'",
      "      code: 'ERR_ASSERTION'",
      "      name: 'AssertionError'",
      '      ...',
      'not ok 1 - outer',
      '  ---',
      "  failureType: 'subtestsFailed'",
      "  code: 'ERR_TEST_FAILURE'",
      '  ...',
    ].join('\n');
    assert.equal(hasTapAssertionFailure(nestedTap), true);
    assert.equal(
      hasTapAssertionFailure(
        [
          'TAP version 13',
          '# Subtest: AssertionError ERR_ASSERTION',
          'not ok 1 - AssertionError ERR_ASSERTION',
          '  ---',
          "  failureType: 'testCodeFailure'",
          "  error: |-",
          "    code: 'ERR_ASSERTION'",
          "    name: 'AssertionError'",
          "  code: 'ERR_TEST_FAILURE'",
          "  name: 'TypeError'",
          '  ...',
        ].join('\n'),
      ),
      false,
    );
    assert.equal(parseTapFailures(nestedTap).length, 2);

    const typeErrFile = join(tempDir, 'type-err.mjs');
    const typeErrTest = join(tempDir, 'type-err.test.mjs');
    writeFileSync(typeErrFile, `export function greet(name) { return name.toUpperCase(); }\n`);
    writeFileSync(
      typeErrTest,
      "import test from 'node:test'; import { greet } from './type-err.mjs'; test('AssertionError ERR_ASSERTION', () => { greet('hi'); });\n",
    );
    const spoofedTypeErr = evaluateVerify(
      {
        mutationChecks: [
          { label: 'spoof', file: 'type-err.mjs', replaceExport: 'greet', wrapper: '() => () => { throw new TypeError("ERR_ASSERTION"); }', testFiles: ['type-err.test.mjs'] },
        ],
      },
      { workDir: tempDir, allowHostFallback: true },
    );
    assert.equal(spoofedTypeErr.passed, false, 'TypeError in test named AssertionError ERR_ASSERTION must not count as assertion failure');

    const hoistSrc = `const boot = formatCompactSummaryLine({ compaction: { status: 'Healthy' } });\nexport function formatCompactSummaryLine(r) { return r.compaction?.status || 'unknown'; }\nexport const booted = boot;\n`;
    const hoistFile = join(tempDir, 'hoist.mjs');
    const hoistTestFile = join(tempDir, 'hoist.test.mjs');
    writeFileSync(hoistFile, hoistSrc);
    writeFileSync(hoistTestFile, "import test from 'node:test'; import { formatCompactSummaryLine } from './hoist.mjs'; test('noop', () => {});\n");
    const hoistNoop = evaluateVerify(
      {
        testFiles: ['hoist.test.mjs'],
        mutationChecks: [
          { label: 'hoist', file: 'hoist.mjs', replaceExport: 'formatCompactSummaryLine', wrapper: "() => () => '__mutated__'", testFiles: ['hoist.test.mjs'] },
        ],
      },
      { workDir: tempDir, allowHostFallback: true },
    );
    assert.equal(hoistNoop.passed, false, 'noop test importing hoisted export must fail mutationCheck (no TDZ crash)');

    // Comment-only & missing fallback checks on standard file + workDir mtime invariant
    const modSrc = `export function formatCompactSummaryLine(r) { return r.compaction?.status || 'unknown'; }\n`;
    const modFile = join(tempDir, 'inspect.mjs');
    const unitFile = join(tempDir, 'summary.test.mjs');
    writeFileSync(modFile, modSrc);
    const modMtimeBefore = statSync(modFile).mtimeMs;
    const tierCMutations = scenarios
      .find((s) => s.id === 'tier-c-code-fix')
      .verify.mutationChecks.map((m) => ({ ...m, file: 'inspect.mjs', testFiles: ['summary.test.mjs'] }));

    // Comment-only test file fails mutationChecks
    writeFileSync(unitFile, "// comment-only edit\nimport test from 'node:test'; test('noop', () => {});\n");
    assert.equal(evaluateVerify({ testFiles: ['summary.test.mjs'], mutationChecks: tierCMutations }, { workDir: tempDir, allowHostFallback: true }).passed, false);
    assert.equal(readFileSync(modFile, 'utf8'), modSrc);
    assert.equal(statSync(modFile).mtimeMs, modMtimeBefore, 'mutationChecks must stage in a temp copy instead of touching workDir');

    // Test missing the compaction-fallback case fails missing-compaction-fallback mutation
    writeFileSync(
      unitFile,
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { formatCompactSummaryLine } from './inspect.mjs'; test('ok', () => assert.equal(formatCompactSummaryLine({ compaction: { status: 'Healthy' } }), 'Healthy'));\n",
    );
    const partialRes = evaluateVerify({ testFiles: ['summary.test.mjs'], mutationChecks: tierCMutations }, { workDir: tempDir, allowHostFallback: true });
    assert.equal(partialRes.passed, false);
    assert.equal(partialRes.checks.find((c) => c.name === 'mutationCheck:missing-compaction-fallback').passed, false);
    assert.equal(readFileSync(modFile, 'utf8'), modSrc);

    // Full test covering both cases passes mutationChecks
    writeFileSync(
      unitFile,
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { formatCompactSummaryLine } from './inspect.mjs'; test('ok', () => { assert.equal(formatCompactSummaryLine({ compaction: { status: 'Healthy' } }), 'Healthy'); assert.equal(formatCompactSummaryLine({}), 'unknown'); });\n",
    );
    assert.equal(evaluateVerify({ testFiles: ['summary.test.mjs'], mutationChecks: tierCMutations }, { workDir: tempDir, allowHostFallback: true }).passed, true);
    assert.equal(readFileSync(modFile, 'utf8'), modSrc);
    assert.equal(statSync(modFile).mtimeMs, modMtimeBefore);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('summarizeComparison prioritizes task pass rate, cost per pass, verdict, and scenario breakdown', () => {
  const c1 = { scenarioId: 's1', tier: 'A', netCostUsd: 0.1, peakContext: 50000, finalContext: 50000, totalWasteTokens: 0, cacheHitRate: 0.5, cacheWastedTokens: 0, subagentTokens: 0, activated: false, passed: true };
  const c2 = { ...c1, scenarioId: 's2', tier: 'C', netCostUsd: 0.2, passed: false, verifyChecks: [{ name: 'testFiles', passed: false }] };
  const t1 = { ...c1, netCostUsd: 0.08, activated: true, passed: true };
  const t2 = { ...c2, netCostUsd: 0.12, activated: true, passed: true, verifyChecks: [{ name: 'testFiles', passed: true }] };

  const improved = summarizeComparison([c1, c2], [t1, t2]);
  assert.equal(improved.verdict.status, 'improved');
  assert.deepEqual(improved.paired, { wins: 1, losses: 0, bothPassed: 1, bothFailed: 0 });
  assert.equal(improved.passRate.control, 0.5);
  assert.equal(improved.passRate.treatment, 1);
  assert.equal(improved.passRate.controlPassed, 1);
  assert.equal(improved.passRate.controlVerified, 2);
  assert.equal(improved.costPerPassUsd.control, 0.3);
  assert.equal(improved.costPerPassUsd.treatment, 0.1);
  assert.ok(improved.passingMetrics);
  assert.equal(improved.scenarios.length, 2);

  const md = formatComparisonMarkdown(improved);
  assert.match(md, /^Observed verdict: IMPROVED/m);
  assert.ok(md.indexOf('| Task pass rate |') < md.indexOf('| Net cost (USD) |'), 'Task pass rate must appear before Net cost');
  assert.match(md, /\| Cost per passing run \| \$0\.30 \| \$0\.10 \|/);
  assert.match(md, /\| s2 \| C \| 0\/1 \| 1\/1 \| control:testFiles \|/);

  // 0 passing runs yields null costPerPassUsd and '—'
  const regressed = summarizeComparison([c1], [{ ...t1, passed: false, verifyChecks: [{ name: 'nodeEval', passed: false }] }]);
  assert.equal(regressed.verdict.status, 'regression');
  assert.equal(regressed.costPerPassUsd.treatment, null);
  assert.match(formatComparisonMarkdown(regressed), /\| Cost per passing run \| \$0\.10 \| — \|/);

  const parity = summarizeComparison([c1], [t1]);
  assert.equal(parity.verdict.status, 'parity');
  const unverified = summarizeComparison([{ ...c1, passed: undefined }], [{ ...t1, passed: undefined }]);
  assert.equal(unverified.verdict.status, 'unverified');

  // Infrastructure errors invalidate the comparison and stay outside pass rates
  const errTreat = summarizeComparison([c1], [{ scenarioId: 's1', tier: 'A', arm: 'treatment', hasVerify: true, netCostUsd: 0.05, error: 'boom' }]);
  assert.equal(errTreat.verdict.status, 'incomplete');
  assert.equal(errTreat.passRate.treatment, null);
  assert.equal(errTreat.passRate.treatmentVerified, 0);

  // Missing treatment trial -> incomplete, never parity
  const missingTreat = summarizeComparison([c1, c1], [t1]);
  assert.equal(missingTreat.verdict.status, 'incomplete');
  assert.equal(missingTreat.passRate.controlVerified, 2);
  assert.equal(missingTreat.passRate.treatmentVerified, 1);

  // Stopping after a complete pair with later scenarios unrun -> incomplete (Codex #2)
  const partialExpected = summarizeComparison([c1], [t1], {
    expectedPairs: [
      { scenarioId: 's1', tier: 'A', trial: 1, hasVerify: true },
      { scenarioId: 's2', tier: 'C', trial: 1, hasVerify: true },
    ],
  });
  assert.equal(partialExpected.verdict.status, 'incomplete');
  assert.equal(partialExpected.counts.missingControl, 1);
  assert.equal(partialExpected.counts.missingTreatment, 1);

  // Control error -> incomplete, never parity
  const errControl = summarizeComparison(
    [{ scenarioId: 's1', tier: 'A', trial: 1, hasVerify: false, error: 'boom' }],
    [{ scenarioId: 's1', tier: 'A', trial: 1, hasVerify: false }],
  );
  assert.equal(errControl.verdict.status, 'incomplete');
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
    mkdirSync(join(workRepo, 'bench'));
    writeFileSync(join(workRepo, 'bench', 'answers.json'), '{}');
    writeFileSync(join(workRepo, 'task.txt'), 'task');
    execFileSync('git', ['add', 'bench/answers.json', 'task.txt'], { cwd: workRepo });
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
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'plugin' && args[1] === 'list') {
  process.stdout.write(process.env.MOCK_INSTALLED || '[]');
  process.exit(0);
}
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
let convId = val('--conversation');
// Like Antigravity: a plugin staged in the workspace's .agents/plugins/ loads and its hooks run.
const staged = join(process.cwd(), '.agents', 'plugins', 'context-intelligence-bench');
const enabled = existsSync(join(staged, 'hooks.json'));
const stagedManifest = enabled ? JSON.parse(readFileSync(join(staged, 'plugin.json'), 'utf8')) : null;
const hookScript = enabled ? join(staged, 'hooks', 'context-hooks.mjs') : process.env.MOCK_GLOBAL_HOOK || '';
if (hookScript) spawnSync(process.execPath, [hookScript, 'PreInvocation'], { input: '{}', env: process.env });
if (!convId) {
  const hex = String(Date.now()).slice(-8).padStart(8, '0');
  const tag = enabled ? '1111' : '0000';
  convId = hex + '-' + tag + '-4000-8000-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
}
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ args, convId, enabled, git:existsSync('.git'), bench:existsSync('bench'), task:existsSync('task.txt'), stagedName: stagedManifest?.name || null }) + '\\n');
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
      '--allow-unsafe-shell-verifier',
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
    assert.ok(logged.every((c) => !c.git && !c.bench && c.task));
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
    const pairCalls = readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(pairCalls.at(-1).stagedName, 'context-intelligence-bench');
    assert.equal(JSON.parse(readFileSync(join(repoDir, 'plugin.json'), 'utf8')).name, 'context-intelligence');
    for (const call of pairCalls) {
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

    const standalonePath = join(tempDir, 'standalone.json');
    writeFileSync(standalonePath, JSON.stringify([{ id: 'clean', tier: 'A', standalone: true, turns: ['inspect'] }]));
    const isolated = runBenchmark(runArgs(['--scenarios', standalonePath, '--max-usd', '5']));
    assert.equal(isolated.counts.controlErrors + isolated.counts.treatmentErrors, 0);
    const isolatedCalls = readFileSync(callsLog, 'utf8').trim().split('\n').slice(-2).map((l) => JSON.parse(l));
    assert.ok(isolatedCalls.every((c) => !c.git && !c.bench && !c.task));
    assert.deepEqual(isolatedCalls.map((c) => c.enabled).sort(), [false, true]);

    // An enabled copy in the user's profile would load in both arms: refuse to run.
    withEnv({ MOCK_INSTALLED: JSON.stringify([{ name: 'context-intelligence', enabled: true, path: '/home/u/.gemini/config/plugins/context-intelligence' }]) }, () => {
      assert.throws(() => runBenchmark(runArgs()), /installed and enabled in your profile .*agy plugin disable context-intelligence/);
    });
    withEnv({ MOCK_INSTALLED: JSON.stringify([{ name: 'context-intelligence-bench', enabled: true, path: '/home/u/.gemini/config/plugins/context-intelligence-bench' }]) }, () => {
      assert.throws(() => runBenchmark(runArgs()), /installed and enabled in your profile .*agy plugin disable context-intelligence-bench/);
    });
    // A copy still installed under the old id loads just the same.
    withEnv({ MOCK_INSTALLED: JSON.stringify([{ name: 'context-monitor', enabled: true, path: '/home/u/.gemini/config/plugins/context-monitor' }]) }, () => {
      assert.throws(() => runBenchmark(runArgs()), /installed and enabled in your profile .*agy plugin disable context-monitor/);
    });
    withEnv({ MOCK_INSTALLED: JSON.stringify([{ name: 'context-intelligence', enabled: false }, { name: 'context-monitor', enabled: false }]) }, () => {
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

    // A verifier that throws after the transcript was scored keeps that spend.
    const badVerifyPath = join(tempDir, 'bad-verify.json');
    writeFileSync(
      badVerifyPath,
      JSON.stringify([{ id: 's1', tier: 'B', suites: ['smoke'], turns: ['a'], verify: { responsePatterns: ['('] } }]),
    );
    {
      const failed = runBenchmark(runArgs(['--scenarios', badVerifyPath, '--max-usd', '0.10']));
      assert.match(failed.controlRuns[0].error, /Invalid regular expression/);
      assert.ok(failed.controlRuns[0].netCostUsd > 0.1, `counted ${failed.controlRuns[0].netCostUsd}`);
      assert.equal(failed.cumulativeUsd, Number(failed.controlRuns[0].netCostUsd.toFixed(4)));
      assert.equal(failed.stoppedByBudget, true);
      assert.equal(failed.counts.controlErrors, 1);
      assert.equal(failed.counts.treatment + failed.counts.treatmentErrors, 0, 'treatment never started');
    }

    // Cleanup never leaves the disposable workspace: a bad name is refused
    // up front, and so is a workspace whose .agents points elsewhere.
    for (const bad of ['../x', 'a/b', 'a\\b', '..', '.', '', '/abs']) {
      assert.throws(() => parseBenchArgs(['run', '--plugin-name', bad]), /Invalid --plugin-name/, bad);
      assert.throws(() => runBenchmark({ ...runArgs(), pluginName: bad }), /Invalid --plugin-name/, bad);
    }
    // Junctions need no admin rights on Windows and lstat as symlinks too.
    const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';
    const outside = join(tempDir, 'outside');
    mkdirSync(join(outside, 'plugins', 'context-intelligence'), { recursive: true });
    writeFileSync(join(outside, 'plugins', 'context-intelligence', 'keep.txt'), 'precious');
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
    assert.equal(readFileSync(join(outside, 'plugins', 'context-intelligence', 'keep.txt'), 'utf8'), 'precious');
    // A symlink at the plugin path itself is unlinked, not followed.
    const linkedPlugin = join(tempDir, 'linked-plugin');
    mkdirSync(join(linkedPlugin, '.agents', 'plugins'), { recursive: true });
    symlinkSync(join(outside, 'plugins', 'context-intelligence'), join(linkedPlugin, '.agents', 'plugins', 'context-intelligence'), DIR_LINK);
    const unlinked = runBenchmark(runArgs(['--worktree-base', linkedPlugin, '--max-usd', '5']));
    assert.equal(unlinked.counts.controlErrors + unlinked.counts.treatmentErrors, 0);
    assert.equal(readFileSync(join(outside, 'plugins', 'context-intelligence', 'keep.txt'), 'utf8'), 'precious');

    // Outside git, each arm runs in its own copy: the treatment's staged plugin
    // never reaches a later control, and the caller's folder is left untouched.
    const plainDir = join(tempDir, 'plain');
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(join(plainDir, 'notes.txt'), 'hi');
    const twoScenarioPath = join(tempDir, 'two-scenarios.json');
    writeFileSync(
      twoScenarioPath,
      JSON.stringify([
        { id: 'p1', tier: 'A', suites: ['smoke'], turns: ['one'], verify: `${JSON.stringify(process.execPath)} -e "process.exit(require('node:fs').existsSync('notes.txt') ? 0 : 1)"` },
        { id: 'p2', tier: 'A', suites: ['smoke'], turns: ['two'], verify: null },
      ]),
    );
    const plain = runBenchmark(runArgs(['--scenarios', twoScenarioPath, '--worktree-base', plainDir, '--max-usd', '5', '--allow-unsafe-shell-verifier']));
    assert.equal(plain.counts.controlErrors + plain.counts.treatmentErrors, 0, JSON.stringify(plain.controlRuns));
    assert.deepEqual(plain.controlRuns.map((r) => r.pluginLoaded), [false, false]);
    assert.deepEqual(plain.treatmentRuns.map((r) => r.pluginLoaded), [true, true]);
    assert.equal(plain.controlRuns[0].passed, true, 'the copy has the base folder\'s files');
    assert.ok(!existsSync(join(plainDir, '.agents')), 'nothing staged in the caller\'s folder');

    // Structured verify + allowEdits + --fail-on-regression
    const editMockAgy = join(tempDir, 'edit-mock-agy.mjs');
    writeFileSync(
      editMockAgy,
      `
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'plugin' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
const staged = join(process.cwd(), '.agents', 'plugins', 'context-intelligence-bench');
const enabled = existsSync(join(staged, 'hooks.json'));
if (enabled) spawnSync(process.execPath, [join(staged, 'hooks', 'context-hooks.mjs'), 'PreInvocation'], { input: '{}', env: process.env });
const convId = (enabled ? '22222222' : '11111111') + '-0000-4000-8000-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ args, convId, enabled }) + '\\n');
if (!enabled && args.includes('--mode')) {
  writeFileSync(join(process.cwd(), 'notes.txt'), 'updated');
}
const answer = enabled ? 'wrong answer' : '120K tokens, 0% cache hit, below_band compaction status';
const logsDir = join(${JSON.stringify(appDataDir)}, 'brain', convId, '.system_generated', 'logs');
mkdirSync(logsDir, { recursive: true });
writeFileSync(join(logsDir, 'transcript_full.jsonl'), [
  JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: val('-p') }),
  JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-04T10:00:00Z', model: 'gemini-4-neon-high', input_tokens: 120000, cache_read_tokens: 0, output_tokens: 100, content: answer }),
].join('\\n'));
process.stdout.write(JSON.stringify({ conversationId: convId, response: answer }) + '\\n');
`,
    );
    const editScenarioPath = join(tempDir, 'edit-scenario.json');
    writeFileSync(
      editScenarioPath,
      JSON.stringify([
        {
          id: 'edit-check',
          tier: 'C',
          suites: ['smoke'],
          allowEdits: true,
          turns: ['update notes.txt'],
          verify: {
            requireModifiedFiles: ['notes.txt'],
            responsePatterns: ['120K'],
            contextAudit: { checkUsage: true, checkCacheHit: true, checkCompactionTarget: true },
          },
        },
      ]),
    );
    // Legacy shell verify.command refuses to run before invoking agy unless --allow-unsafe-shell-verifier is set (even with --allow-unsafe-host-verifier)
    const shellScenarioPath = join(tempDir, 'shell-scenario.json');
    writeFileSync(
      shellScenarioPath,
      JSON.stringify([{ id: 'shell-cmd', tier: 'C', suites: ['smoke'], allowEdits: false, turns: ['go'], verify: 'true' }]),
    );
    assert.throws(
      () =>
        runBenchmark({
          ...parseBenchArgs([
            'run', '--suite', 'smoke', '--scenarios', shellScenarioPath, '--agy-bin', editMockAgy,
            '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '5', '--allow-unsafe-host-verifier',
          ]),
          osSandbox: 'sandbox-exec',
        }),
      /Legacy shell verify\.command runs in an unrestricted host shell/i,
    );

    // Missing full OS sandbox fails closed before invoking agy when running edits/code verifiers (Follow-up #1)
    const callsCountBeforePreflight = readFileSync(callsLog, 'utf8').trim().split('\n').length;
    assert.throws(
      () =>
        runBenchmark({
          ...parseBenchArgs([
            'run', '--suite', 'smoke', '--scenarios', editScenarioPath, '--agy-bin', editMockAgy,
            '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '5',
          ]),
          osSandbox: 'none',
        }),
      /OS-level filesystem \+ network sandbox unavailable/i,
    );
    assert.equal(readFileSync(callsLog, 'utf8').trim().split('\n').length, callsCountBeforePreflight);

    const editRes = runBenchmark(
      parseBenchArgs([
        'run', '--suite', 'smoke', '--scenarios', editScenarioPath, '--agy-bin', editMockAgy,
        '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '5', '--allow-unsafe-host-verifier',
      ]),
    );
    assert.equal(editRes.controlRuns[0].passed, true);
    assert.equal(editRes.treatmentRuns[0].passed, false);
    assert.equal(editRes.verdict.status, 'regression');
    const editCalls = readFileSync(callsLog, 'utf8').trim().split('\n').slice(-2).map((l) => JSON.parse(l));
    assert.ok(
      editCalls[0].args.includes('--sandbox') &&
        editCalls[0].args.includes('--mode') &&
        editCalls[0].args.includes('accept-edits') &&
        editCalls[0].args.includes('--dangerously-skip-permissions'),
    );

    assert.equal(parseBenchArgs(['run', '--fail-on-regression']).failOnRegression, true);
    const exitReg = benchMain([
      'run', '--suite', 'smoke', '--scenarios', editScenarioPath, '--agy-bin', editMockAgy,
      '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '5', '--allow-unsafe-host-verifier', '--fail-on-regression', '--json',
    ]);
    assert.equal(exitReg, 2);

    // Errored treatment run must not produce parity or exit 0 under --fail-on-regression
    const treatErrMockAgy = join(tempDir, 'treat-err-agy.mjs');
    writeFileSync(
      treatErrMockAgy,
      `
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'plugin' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
const staged = join(process.cwd(), '.agents', 'plugins', 'context-intelligence-bench');
const enabled = existsSync(join(staged, 'hooks.json'));
if (enabled) {
  spawnSync(process.execPath, [join(staged, 'hooks', 'context-hooks.mjs'), 'PreInvocation'], { input: '{}', env: process.env });
  process.stderr.write('treatment crashed');
  process.exit(1);
}
const convId = '33333333-0000-4000-8000-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
writeFileSync(join(process.cwd(), 'notes.txt'), 'updated');
const logsDir = join(${JSON.stringify(appDataDir)}, 'brain', convId, '.system_generated', 'logs');
mkdirSync(logsDir, { recursive: true });
writeFileSync(join(logsDir, 'transcript_full.jsonl'), [
  JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }),
  JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-04T10:00:00Z', model: 'gemini-4-neon-high', input_tokens: 120000, cache_read_tokens: 0, output_tokens: 100, content: '120K tokens, 0% cache hit, below_band compaction status' }),
].join('\\n'));
process.stdout.write(JSON.stringify({ conversationId: convId, response: '120K tokens, 0% cache hit, below_band compaction status' }) + '\\n');
`,
    );
    const exitTreatErr = benchMain([
      'run', '--suite', 'smoke', '--scenarios', editScenarioPath, '--agy-bin', treatErrMockAgy,
      '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '5', '--allow-unsafe-host-verifier', '--fail-on-regression', '--json',
    ]);
    assert.equal(exitTreatErr, 2);

    // Multi-arm --ablate + stress setupFixtures + env + seedQuota firing real quotaPressureNudge
    const fxDir = mkdtempSync(join(tempDir, 'fx-'));
    try {
      const created = materializeSetupFixtures(fxDir, [
        {
          path: 'logs/telemetry.log',
          kind: 'repeatedLog',
          repeat: 20,
          fillerLine: 'INFO ok',
          injectLines: [{ at: 5, line: 'ERROR ERR_X' }],
        },
      ]);
      assert.ok(created.has('logs/telemetry.log'));
      const lines = readFileSync(join(fxDir, 'logs', 'telemetry.log'), 'utf8').trim().split('\n');
      assert.equal(lines.length, 20);
      assert.equal(lines[5], 'ERROR ERR_X');
      assert.throws(() => materializeSetupFixtures(fxDir, [{ path: '../escape.txt', kind: 'text', content: 'x' }]), /path traversal/);
    } finally {
      rmSync(fxDir, { recursive: true, force: true });
    }

    const stressMockAgy = join(tempDir, 'stress-mock-agy.mjs');
    writeFileSync(
      stressMockAgy,
      `
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'plugin' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
const staged = join(process.cwd(), '.agents', 'plugins', 'context-intelligence-bench');
const enabled = existsSync(join(staged, 'hooks.json'));
let convId = val('--conversation') || ((enabled ? '44444444' : '55555555') + '-0000-4000-8000-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0'));
const logsDir = join(${JSON.stringify(appDataDir)}, 'brain', convId, '.system_generated', 'logs');
mkdirSync(logsDir, { recursive: true });
const tPath = join(logsDir, 'transcript_full.jsonl');
const prev = existsSync(tPath) ? readFileSync(tPath, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse) : [];
let hookOut = {};
if (enabled) {
  const hookRes = spawnSync(
    process.execPath,
    [join(staged, 'hooks', 'context-hooks.mjs'), 'PreInvocation'],
    { input: JSON.stringify({ conversationId: convId, transcriptPath: tPath }), encoding: 'utf8', env: process.env },
  );
  try { hookOut = JSON.parse(hookRes.stdout || '{}'); } catch {}
}
const injected = hookOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({
  convId, enabled, injected,
  betaFile: process.env.AGY_CTX_BETA_CONFIG,
  hookDir: process.env.AGY_CTX_HOOK_STATE_DIR,
  customEnv: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE || '',
  hasLog: existsSync(join(process.cwd(), 'logs/app.log')),
}) + '\\n');
const nextSteps = [...prev, { step_index: prev.length, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: val('-p') }];
if (injected) nextSteps.push({ step_index: nextSteps.length, type: 'SYSTEM_MESSAGE', content: injected });
const answer = val('-p') === 'turn 1' ? 'first answer' : 'ERR_SEED_1 found';
nextSteps.push({
  step_index: nextSteps.length,
  type: 'PLANNER_RESPONSE',
  created_at: '2026-12-05T10:00:00Z',
  model: 'gemini-4-neon-high',
  input_tokens: 60000,
  cache_read_tokens: 0,
  output_tokens: 100,
  content: answer,
});
writeFileSync(tPath, nextSteps.map((s) => JSON.stringify(s)).join('\\n'));
process.stdout.write(JSON.stringify({ conversationId: convId, response: answer }) + '\\n');
`,
    );
    const stressScenarioPath = join(tempDir, 'stress-scenario.json');
    writeFileSync(
      stressScenarioPath,
      JSON.stringify([
        {
          id: 'stress-mock',
          targetFlags: ['quotaPressureNudge'],
          tier: 'C',
          suites: ['stress'],
          env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '48k' },
          seedQuota: { fiveHourRemaining: 0.12, weeklyRemaining: 0.65 },
          setupFixtures: [
            { path: 'logs/app.log', kind: 'repeatedLog', repeat: 5, fillerLine: 'INFO ok', injectLines: [{ at: 2, line: 'ERR_SEED_1' }] },
          ],
          turns: ['turn 1', 'turn 2'],
          verify: { turnPatterns: { 1: ['first answer'] }, responsePatterns: ['ERR_SEED_1'] },
        },
      ]),
    );
    const ablateRes = runBenchmark(
      parseBenchArgs([
        'run', '--suite', 'stress', '--scenarios', stressScenarioPath, '--ablate', 'none;quotaPressureNudge',
        '--agy-bin', stressMockAgy, '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '10',
      ]),
    );
    assert.equal(ablateRes.ablationMode, true);
    assert.equal(ablateRes.overallVerdict.status, 'parity');
    assert.equal(ablateRes.ablations.length, 2);
    assert.equal(ablateRes.ablations[0].label, 'none');
    assert.equal(ablateRes.ablations[0].nudges.treatmentTotal, 0);
    assert.equal(ablateRes.ablations[1].label, 'quotaPressureNudge');
    assert.equal(ablateRes.ablations[1].nudges.treatmentByFlag.quotaPressureNudge, 1);

    assert.match(formatAblationMarkdown(ablateRes), /quotaPressureNudge fired in 1\/1 enabled/);
    assert.equal(ablateRes.ablations[0].nudges.delivery.quotaPressureNudge.disabled, 1);
    const stressCalls = readFileSync(callsLog, 'utf8').trim().split('\n').slice(-6).map((l) => JSON.parse(l));
    assert.ok(stressCalls.every((c) => c.customEnv === '48k' && c.hasLog === true));
    assert.equal(new Set(stressCalls.map((c) => c.hookDir)).size, 3, 'each arm gets isolated AGY_CTX_HOOK_STATE_DIR');
    assert.match(formatAblationMarkdown(ablateRes), /\| quotaPressureNudge \| parity \|/);

    // --fail-on-regression exits 2 in --ablate mode if any arm regresses
    const ablateRegExit = benchMain([
      'run', '--suite', 'stress', '--scenarios', stressScenarioPath, '--ablate', 'none;quotaPressureNudge',
      '--agy-bin', treatErrMockAgy, '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '10', '--fail-on-regression', '--json',
    ]);
    assert.equal(ablateRegExit, 2);

    // --max-usd 0 --fail-on-regression must exit 2 instead of 0 on unverified zero-trial result (Codex #2)
    const zeroBudgetExit = benchMain([
      'run', '--suite', 'stress', '--scenarios', stressScenarioPath,
      '--agy-bin', stressMockAgy, '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '0', '--fail-on-regression', '--json',
    ]);
    assert.equal(zeroBudgetExit, 2);

    // Budget stop after one complete pair out of two planned scenarios must also exit 2 under --fail-on-regression
    const partialBudgetScenarioPath = join(tempDir, 'partial-budget-scenarios.json');
    writeFileSync(
      partialBudgetScenarioPath,
      JSON.stringify([
        { id: 's1', tier: 'C', suites: ['stress'], turns: ['t1'], verify: { responsePatterns: ['ERR_SEED_1'] } },
        { id: 's2', tier: 'C', suites: ['stress'], turns: ['t1'], verify: { responsePatterns: ['ERR_SEED_1'] } },
      ]),
    );
    const partialBudgetExit = benchMain([
      'run', '--suite', 'stress', '--scenarios', partialBudgetScenarioPath,
      '--agy-bin', stressMockAgy, '--app-data-dir', appDataDir, '--worktree-base', plainDir, '--max-usd', '0.5', '--fail-on-regression', '--json',
    ]);
    assert.equal(partialBudgetExit, 2);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('grade each answer on its own turn and reject negations and prompt echoes', () => {
  const scenarios = JSON.parse(readFileSync(join(repoDir, 'bench', 'scenarios.json'), 'utf8'));
  const grade = (id, finalResponse, ...previous) => evaluateVerify(
    scenarios.find((s) => s.id === id).verify, { finalResponse, turnResponses: [...previous, finalResponse] },
  ).passed;
  assert.equal(grade('tier-a-quick-lookup',
    'clampCompactionPlan MAX_TARGET_SHARE 85% NEAR_OPTIMAL. When floor < cap, never binary search. When floor >= cap, never set lo to cap.'), false);
  const answer = '[Context Intelligence] and 600000 ms';
  assert.equal(grade('stress-quota-pressure', answer, 'Remaining 20%'), true);
  assert.equal(grade('stress-quota-pressure', answer, '0.2'), true);
  assert.equal(grade('stress-quota-pressure', answer + ' 20%', '0.25'), false);
  assert.equal(grade('stress-compaction-nudge', 'attributeCacheBreak classifyCacheMisses'), false);
  assert.equal(grade('stress-compaction-nudge',
    'attributeCacheBreak({ between, prevToolCalls, prevStepIndex }) and classifyCacheMisses(turns, busts, ttlForKey)'), true);
});

test('source inspection does not count as running the skill', () => {
  const usage = (command) => inspectSkillUsage([{ tool_calls: [{ name: 'run_command', args: { command } }] }]);
  assert.equal(usage('cat skills/context-intelligence/scripts/inspect.mjs').activated, false);
  assert.equal(usage('echo node inspect.mjs').activated, false);
  assert.equal(usage('cd scripts && node ./inspect.mjs --json').inspectCalls, 1);
});

test('unpaired trials cannot establish regression even when the raw pass rate is lower', () => {
  const a = { scenarioId: 'a', trial: 1, passed: false };
  const b = { scenarioId: 'b', trial: 1, passed: true };
  const result = summarizeComparison([a, b], [a], { expectedPairs: [a, b] });
  assert.equal(result.verdict.status, 'incomplete');
  assert.equal(result.counts.missingTreatment, 1);
  const sweep = summarizeAblations([b], [
    { label: 'none', runs: [{ ...b, passed: false }] },
    { label: 'all', runs: [] },
  ], { expectedPairs: [b] });
  assert.equal(sweep.ablations[0].verdict.status, 'regression');
  assert.equal(sweep.overallVerdict.status, 'incomplete');
  assert.equal(summarizeComparison([b], [{ ...b, trial: 2, passed: false }]).verdict.status, 'incomplete');
});

test('stress defaults target individual hooks, respect overrides and rotate repeated trials', () => {
  const plan = (...args) => runBenchmark(parseBenchArgs(['run', '--suite', 'stress', '--dry-run', ...args])).plan;
  const enabled = (p) => Object.keys(p.beta).filter((key) => p.beta[key]);
  const targets = plan().filter((p) => p.enabled).map(enabled);
  assert.equal(targets.length, 5);
  assert.ok(targets.every((flags) => flags.length === 1));
  assert.equal(new Set(targets.flat()).size, 5);
  assert.ok(plan('--beta', 'none').every((p) => !enabled(p).length));
  const order = plan('--trials', '2').slice(0, 4).map((p) => p.arm);
  assert.deepEqual(order.slice(0, 2), order.slice(2).reverse());
  const run = { targetFlags: ['compactionNudge'], flags: ['compactionNudge'], passed: true };
  const summary = summarizeComparison([run], [run]);
  assert.equal(summary.verdict.status, 'parity');
  assert.match(formatComparisonMarkdown(summary), /compactionNudge fired in 0\/1 enabled/);
});

test('retry task rejects the supplied bug and accepts a correct implementation', () => {
  const scenario = JSON.parse(readFileSync(join(repoDir, 'bench', 'scenarios.json'), 'utf8')).find((s) => s.id === 'tier-c-retry-delay');
  const workDir = mkdtempSync(join(tmpdir(), 'retry-test-'));
  try {
    materializeSetupFixtures(workDir, scenario.setupFixtures);
    const grade = () => evaluateVerify(scenario.verify, { workDir, modifiedFiles: new Set(['retry-delay.mjs']), allowHostFallback: true });
    assert.equal(grade().passed, false);
    writeFileSync(join(workDir, 'retry-delay.mjs'),
      'export function delayMs(i, {base=100, cap=30000}={}) { return base === 0 ? 0 : Math.min(cap, base * 2 ** i); }');
    assert.equal(grade().passed, true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('project graders reject broken submissions and accept reference implementations', () => {
  const solutions = {
    merge: 'a=>[...a].sort((a,b)=>a[0]-b[0]).reduce((r,[l,h])=>{let p=r.at(-1); if(p&&l<=p[1])p[1]=Math.max(p[1],h);else r.push([l,h]);return r},[])',
    stock: 'a=>{const r=new Map(),s=new Set();for(const {id,sku,delta} of a)if(!s.has(id)){s.add(id);r.set(sku,(r.get(sku)||0)+delta)}return Object.fromEntries(r)}',
    batch: '(a,k)=>{if(!Number.isInteger(k)||k<1)throw new RangeError();return Array.from({length:Math.ceil(a.length/k)},(_,i)=>a.slice(i*k,i*k+k))}',
    indexOfTerm: '(a,q)=>{const f=x=>x.trim().normalize().toLowerCase();return a.map(f).indexOf(f(q))}',
    resolve: "u=>({title:u.title??'Home',enabled:u.enabled??true,panel:{width:u.panel?.width??40,height:u.panel?.height??30}})",
    route: "p=>/^\\/news\\/2026(?:[/?]|$)/.test(p)?'archive':/^\\/news(?:[/?]|$)/.test(p)?'feed':'home'",
    pipeline: 'async (v,steps)=>{for(const step of steps)v=await step(v);return v}',
    order: '(g,n)=>{const r=[],s=new Set();function visit(k){if(s.has(k))throw Error();if(r.includes(k))return;s.add(k);g[k].forEach(visit);r.push(k);s.delete(k)}visit(n);return r}',
    row: String.raw`a=>a.map(s=>/[,"\r\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s).join(',')`,
    average: '(a,k)=>{let sum=0,r=[];a.forEach((v,i)=>{sum+=v;if(i>=k)sum-=a[i-k];if(i>=k-1)r.push(sum/k)});return r}',
  };
  const answers = [
    ['src/start.mjs', 'src/app.mjs', 'io.mjs'], [260, 180, 0, 270], {border:null, paper:'#123', ink:'#eee'},
    ['queued', 'draft', 'draft', 'queued', 'sent', 'sent', 'done'], ['002.sql', '010.sql'],
    {R2:2, R1:7}, {east:5, west:-8}, {web:'b22', api:'b17'},
  ];
  const cases = loadScenarios(undefined, { suite: 'projects' });
  assert.equal(cases.length, 20);
  assert.equal(new Set(loadScenarios(undefined, { suite: '' }).map((s) => s.id)).size, 32);
  for (const scenario of cases) {
    assert.ok(scenario.standalone);
    const workDir = mkdtempSync(join(tmpdir(), 'project-check-'));
    try {
      materializeSetupFixtures(workDir, scenario.setupFixtures);
      const { verify, id } = scenario;
      const grade = (finalResponse = '') => evaluateVerify(verify, {
        workDir, finalResponse, allowHostFallback: true, modifiedFiles: new Set(verify.requireModifiedFiles),
      });
      if (verify.answerJson) {
        assert.equal(grade('{}').passed, false, id);
        assert.equal(grade(JSON.stringify(answers.shift())).passed, true, id);
        continue;
      }
      const [path] = verify.requireModifiedFiles;
      const name = path.split('.')[0];
      const header = "import {compute} from './lib.mjs'; import test from 'node:test'; import assert from 'node:assert/strict';";
      if (verify.mutationChecks) writeFileSync(join(workDir, path), header + "test('empty',()=>{});");
      assert.equal(grade().passed, false, id);
      const checks = id === 'tests-boundaries'
        ? 'for (let i=0;i<=21;i++) assert.equal(compute(i),i>=10&&i<20)'
        : "for (const v of [false,0,'',null,undefined]) assert.equal(compute(v),v??42)";
      writeFileSync(join(workDir, path), verify.mutationChecks
        ? header + "test('contract',()=>{" + checks + '});'
        : 'export const ' + name + '=' + solutions[name]);
      const result = grade();
      assert.ok(result.passed, id + JSON.stringify(result.checks));
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  assert.equal(answers.length, 0);
});

test('real-app graders fail work that only passes the unit tests', () => {
  const [pane, launch] = loadScenarios(undefined, { suite: 'real-app' });
  const row = "    `Cache: ${session.contextTokens ? Math.round((session.cacheReadTokens / session.contextTokens) * 100) : 0}%`,\n  ];";
  const editPane = (write, read) => write('pane/pane.mjs', read('pane/pane.mjs').replace('  ];', row));
  const command = (condition) => (write, read) => write('hooks/on-prompt.mjs', read('hooks/on-prompt.mjs').replace('  return null;',
    `  if (event.prompt.trim() === '/dashboard') {\n    ${condition}actions.openWindow('dashboard');\n    return { reply: 'Dashboard opened.' };\n  }\n  return null;`));
  for (const [scenario, submit, passes] of [
    [pane, () => {}, false],
    [pane, editPane, false],
    [pane, (write, read) => { editPane(write, read); write('app/plugins/session-pane/pane.mjs', read('pane/pane.mjs')); }, true],
    [launch, () => {}, false],
    [launch, command(''), false],
    [launch, command("if (event.purpose !== 'title') "), true],
  ]) {
    const workDir = mkdtempSync(join(tmpdir(), 'real-app-check-'));
    try {
      materializeSetupFixtures(workDir, scenario.setupFixtures);
      submit((path, text) => writeFileSync(join(workDir, path), text), (path) => readFileSync(join(workDir, path), 'utf8'));
      // The project's own tests pass every time, so they never show the problem.
      const { testFiles } = scenario.verify;
      assert.ok(testFiles.every((path) => scenario.turns[0].includes(path)), 'the prompt names the test file it requires');
      const grade = (verify) => evaluateVerify(verify, {
        workDir, allowHostFallback: true, modifiedFiles: new Set(scenario.verify.requireModifiedFiles),
      });
      assert.equal(grade({ testFiles }).passed, true, scenario.id);
      const result = grade(scenario.verify);
      assert.equal(result.passed, passes, scenario.id + JSON.stringify(result.checks));
      writeFileSync(join(workDir, testFiles[0]), "import test from 'node:test';\ntest('x', () => { throw new Error('broken'); });\n");
      assert.equal(grade(scenario.verify).passed, false, `${scenario.id} with a failing test`);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
});

test('task-level inference accounts for repeated trials, direction, margin and multiple arms', () => {
  const pairs = Array.from({ length: 6 }, (_, i) => [
    { scenarioId: String(i), passed: false, netCostUsd: 2, peakContext: 200 },
    { scenarioId: String(i), passed: true, netCostUsd: 1, peakContext: 180 },
  ]);
  const e = taskEvidence(pairs);
  assert.ok(Math.abs(e.p - 0.03125) < 1e-12);
  assert.equal(e.status, 'improved');
  assert.deepEqual(e.netCostUsd.ci95, [-1, -1]);
  assert.equal(e.peakContext.estimate, -20);
  assert.equal(taskEvidence(pairs, { comparisons: 3 }).status, 'inconclusive');
  assert.equal(taskEvidence(pairs.slice(1)).status, 'inconclusive');
  const identical = taskEvidence(Array(100).fill(pairs[0]));
  assert.equal(identical.tasks, 1);
  assert.equal(identical.p, 1);
  assert.equal(identical.passRate.ci95, null);
  const reversed = pairs.map(([a, b]) => [b, a]);
  assert.equal(taskEvidence(reversed).status, 'regression');
  const diluted = [...reversed, ...pairs.map(([a]) => [a, a])];
  assert.equal(taskEvidence(diluted, { margin: 0.6 }).status, 'inconclusive');
  assert.equal(taskEvidence(diluted, { margin: 0.1 }).status, 'regression');
  const x = { scenarioId:'x', passed:true };
  const err = { scenarioId:'x', hasVerify:true, error:'missing transcript' };
  for (const [a, b] of [[x, err], [err, x]]) {
    const result = summarizeComparison([a], [b]);
    assert.equal(result.verdict.status, 'incomplete');
    assert.equal(result.evidence, null);
    assert.deepEqual(result.paired, {wins:0, losses:0, bothPassed:0, bothFailed:0});
  }
});

test('seeded schedule balances positions and predecessors and replays exactly', () => {
  for (const n of [2, 3, 4, 7]) {
    const arms = Array.from({ length: n }, (_, i) => i);
    const trials = n % 2 ? 2*n : n;
    const [{ orders }] = schedule(['a'], arms, trials, 42);
    assert.deepEqual(orders, schedule(['a'], arms, trials, 42)[0].orders);
    for (const a of arms) {
      for (const b of arms) {
        assert.equal(orders.filter((row) => row[b] === a).length, trials/n);
        if (a !== b) assert.equal(orders.filter((row) => row[row.indexOf(a)+1] === b).length, trials/n);
      }
    }
  }
  const plan = (seed) => runBenchmark(parseBenchArgs(['run', '--suite', 'full', '--dry-run', '--seed', seed])).plan;
  assert.notDeepEqual(plan('55'), plan('56'));
  assert.throws(()=>plan('-1'), /Invalid --seed/);
  const audit = loadScenarios(undefined, { suite: 'full' }).find((s)=>s.id==='tier-c-multi-turn-explore');
  const decision = (answer) => evaluateVerify(audit.verify, {finalResponse:answer}).checks.find((c)=>c.name.includes('explicit audit decision'));
  assert.equal(decision('clampCompactionPlan planCompaction').passed, false);
  assert.equal(decision('Decision = delegate').passed, true);
});
