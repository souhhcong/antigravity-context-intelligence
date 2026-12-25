import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearParserCaches } from '../sidecars/context_monitor/parser/state.mjs';
import {
  classifyTool,
  describeToolCall,
  findSubagentLinks,
  unquoteArg,
} from '../sidecars/context_monitor/parser/tools.mjs';
import {
  extractModelEffort,
  formatHeaderModelName,
  formatModelName,
  effectiveContextLimit,
  inferAutoCompactLimit,
  inferModelContextLimit,
  parseAutoCompactOverride,
  normalizeModelKey,
} from '../sidecars/context_monitor/parser/models.mjs';
import {
  buildSurvivalSummary,
  estimateTtlProfile,
  predictCacheWarmProbability,
} from '../sidecars/context_monitor/parser/prompt-cache.mjs';
import {
  extractConversationTitle,
  iterateRecentConversations,
  listRecentConversations,
} from '../sidecars/context_monitor/parser/sessions.mjs';
import {
  computeContextGrowth,
  estimateTurnsToTarget,
} from '../sidecars/context_monitor/parser/compaction.mjs';
import { analyzeTranscriptSteps, parseTranscript } from '../sidecars/context_monitor/parser/analyze.mjs';
import { selectLearningCandidates } from '../sidecars/context_monitor/parser/learning.mjs';
import { readContextSnapshot } from '../sidecars/context_monitor/parser/snapshot.mjs';

function sumBreakdown(bd) {
  return (
    bd.files +
    bd.skills +
    bd.terminal +
    bd.web +
    bd.mcpTools +
    bd.systemPrompt +
    bd.summary +
    bd.thinking +
    bd.assistant +
    bd.userMessages
  );
}

test('formatModelName formats common model identifiers cleanly', () => {
  assert.equal(formatModelName('gemini-4-neon-high'), 'Gemini 4 Neon');
  assert.equal(formatModelName('gemini-4-carbon-high'), 'Gemini 4 Carbon');
  assert.equal(formatModelName('gemini-4-helium-high'), 'Gemini 4 Helium');
  assert.equal(formatModelName('gemini-helium-high'), 'Gemini Helium');
  assert.equal(formatModelName('gemini-4-hydrogen-high'), 'Gemini 4 Hydrogen');
  assert.equal(formatModelName('gemini-2.5-pro'), 'Gemini 2.5 Pro');
  assert.equal(formatModelName('claude-opus-5-5-high'), 'Claude Opus 5.5');
  assert.equal(formatModelName('claude-sonnet-5-5-high'), 'Claude Sonnet 5.5');
  assert.equal(formatModelName('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(formatModelName('gpt-4o'), 'GPT 4o');
  assert.equal(formatModelName(''), '');
});

test('formatHeaderModelName handles single-model and orchestrator pairs', () => {
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'gemini-4-hydrogen-high'),
    'Orchestrator (Gemini 4 Neon) · Gemini 4 Hydrogen',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'gemini-helium-high'),
    'Orchestrator (Gemini 4 Neon) · Gemini Helium',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-carbon-high', 'gemini-4-neon-high'),
    'Orchestrator (Gemini 4 Carbon) · Gemini 4 Neon',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-carbon-high', 'gemini-4-helium-high'),
    'Orchestrator (Gemini 4 Carbon) · Gemini 4 Helium',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-carbon-high', 'gemini-4-hydrogen-high'),
    'Orchestrator (Gemini 4 Carbon) · Gemini 4 Hydrogen',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-carbon-high', 'claude-sonnet-5-5-high'),
    'Orchestrator (Gemini 4 Carbon) · Claude Sonnet 5.5',
  );
  assert.equal(
    formatHeaderModelName('claude-opus-5-5-high', 'gemini-4-neon-high'),
    'Orchestrator (Claude Opus 5.5) · Gemini 4 Neon',
  );
  assert.equal(
    formatHeaderModelName('claude-opus-5-5-high', 'gemini-helium-high'),
    'Orchestrator (Claude Opus 5.5) · Gemini Helium',
  );
  assert.equal(
    formatHeaderModelName('claude-opus-5-5-high', 'gemini-4-hydrogen-high'),
    'Orchestrator (Claude Opus 5.5) · Gemini 4 Hydrogen',
  );
  assert.equal(
    formatHeaderModelName('claude-opus-5-5-high', 'claude-sonnet-5-5-high'),
    'Orchestrator (Claude Opus 5.5) · Claude Sonnet 5.5',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'claude-sonnet-4-5'),
    'Orchestrator (Gemini 4 Neon) · Claude Sonnet 4.5',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'gemini-4-neon-high'),
    'Gemini 4 Neon',
  );
});

test('unquoteArg, classifyTool, and describeToolCall handle transcript args and skills', () => {
  assert.equal(unquoteArg('"/tmp/foo/bar.mjs"'), '/tmp/foo/bar.mjs');
  assert.equal(unquoteArg('/tmp/foo/bar.mjs'), '/tmp/foo/bar.mjs');

  assert.equal(classifyTool('read_file', { Path: '/src/app.js' }), 'files');
  assert.equal(
    classifyTool('read_file', { Path: '"/Users/dev/.gemini/antigravity/builtin/skills/plugin/SKILL.md"' }),
    'skills',
  );
  assert.equal(classifyTool('run_command', {}), 'terminal');
  assert.equal(classifyTool('search_web', {}), 'web');
  assert.equal(classifyTool('read_url_content', {}), 'web');
  assert.equal(classifyTool('call_mcp_tool', {}), 'mcpTools');
  assert.equal(classifyTool('read_resource', {}), 'mcpTools');

  const readDesc = describeToolCall({
    name: 'read_file',
    args: { Path: '"/Users/dev/app/parser.mjs"', StartLine: '10', EndLine: '80' },
  });
  assert.equal(readDesc.label, 'parser.mjs:10-80');
  assert.equal(readDesc.detail, '/Users/dev/app/parser.mjs');

  const skillDesc = describeToolCall({
    name: 'read_file',
    args: { Path: '"/Users/dev/.gemini/antigravity/builtin/skills/plugin/SKILL.md"' },
  });
  assert.equal(skillDesc.label, 'plugin/SKILL.md');

  const cmdDesc = describeToolCall({
    name: 'run_command',
    args: { toolSummary: '"Run unit tests"', CommandLine: '"node --test"' },
  });
  assert.equal(cmdDesc.label, 'Run unit tests');
  assert.equal(cmdDesc.detail, 'node --test');
});

test('parseTranscript handles empty input', () => {
  const res = parseTranscript('', 0);
  assert.equal(res.hasData, false);
  assert.equal(res.currentContext, 0);
  assert.equal(res.turnCount, 0);
  assert.deepEqual(res.topHogs, []);
});

test('parseTranscript handles single turn with torn trailing line', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hello world' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T15:04:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 18500,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
      '{"torn_json',
    ].join('\n'),
    512,
  );
  assert.equal(res.hasData, true);
  assert.equal(res.turnCount, 1);
  assert.equal(res.modelName, 'Gemini 4 Neon');
  assert.equal(res.currentContext, 18500);
  assert.equal(res.cache.lastTurnMs, Date.parse('2026-12-03T15:04:10Z'));
  assert.equal(sumBreakdown(res.breakdown), res.currentContext);
});

test('parseTranscript pairs tool calls into 9 categories, ranks topHogs, and preserves sum on compaction', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T15:05:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 500,
        thinking: 'p'.repeat(1400),
        tool_calls: [
          { name: 'read_file', args: { Path: '"/src/huge_file.ts"' } },
          { name: 'read_file', args: { Path: '"/skills/plugin/SKILL.md"' } },
          { name: 'run_command', args: { toolSummary: '"Run test suite"', CommandLine: '"npm test"' } },
          { name: 'search_web', args: { query: '"antigravity sidecar sdk"' } },
          { name: 'call_mcp_tool', args: { ServerName: '"supabase_mcp"', ToolName: '"list_projects"' } },
          { name: 'exit_plan_mode', args: { plan: 'z'.repeat(1000) } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'a'.repeat(32000) }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', content: 's'.repeat(16000) }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'b'.repeat(9600) }),
      JSON.stringify({ step_index: 5, type: 'GENERIC', content: 'w'.repeat(4800) }),
      JSON.stringify({ step_index: 6, type: 'GENERIC', content: 'm'.repeat(3200) }),
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T15:06:00Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 80000,
        cache_read_tokens: 20000,
        output_tokens: 400,
      }),
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T15:07:00Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 5000,
        cache_read_tokens: 20000,
        output_tokens: 100,
      }),
    ].join('\n'),
    45000,
  );

  assert.equal(res.turnCount, 3);
  assert.equal(res.modelName, 'Orchestrator (Gemini 4 Neon) · Gemini 4 Hydrogen');
  assert.equal(res.turns[0].modelName, 'Orchestrator (Gemini 4 Neon)');
  assert.equal(res.turns[1].modelName, 'Gemini 4 Hydrogen');
  assert.equal(res.turns[2].compacted, true);
  assert.equal(res.currentContext, 25000);
  assert.equal(res.cache.peakContext, 100000);
  assert.equal(res.cache.lastTurnMs, Date.parse('2026-12-03T15:07:00Z'));

  assert.ok(res.breakdown.files > res.breakdown.skills);
  assert.ok(res.breakdown.skills > res.breakdown.terminal);
  assert.ok(res.breakdown.terminal > res.breakdown.web);
  assert.ok(res.breakdown.web > res.breakdown.mcpTools);
  assert.equal(sumBreakdown(res.breakdown), 25000);
  for (const v of Object.values(res.breakdown)) {
    assert.ok(v >= 0);
  }

  assert.ok(res.topHogs.length >= 4);
  assert.equal(res.topHogs[0].label, 'huge_file.ts');
  assert.equal(res.topHogs[0].category, 'files');
  assert.equal(res.topHogs[1].label, 'plugin/SKILL.md');
  assert.equal(res.topHogs[1].category, 'skills');
  assert.ok(res.topHogs[0].tokens > res.topHogs[1].tokens);
});

test('parseTranscript does not flag minor cross-model drop as compaction', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 41000,
        cache_read_tokens: 102000,
        output_tokens: 300,
        tool_calls: [{ name: 'exit_plan_mode' }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 112000,
        cache_read_tokens: 18000,
        output_tokens: 200,
      }),
    ].join('\n'),
    1024,
  );

  assert.equal(res.turnCount, 2);
  assert.equal(res.turns[1].compacted, false);
  assert.equal(res.currentContext, 130000);
  assert.equal(sumBreakdown(res.breakdown), 130000);
});

test('inferModelContextLimit returns known model maximum windows', () => {
  assert.equal(inferModelContextLimit('gemini-4-neon-high'), 1_000_000);
  assert.equal(inferModelContextLimit('gemini-4-carbon-high'), 1_000_000);
  assert.equal(inferModelContextLimit('gemini-4-helium-high'), 1_000_000);
  assert.equal(inferModelContextLimit('gemini-helium-high'), 1_000_000);
  assert.equal(inferModelContextLimit('helium'), 1_000_000);
  assert.equal(inferModelContextLimit('carbon'), 1_000_000);
  assert.equal(inferModelContextLimit('gemini-4-hydrogen-high'), 1_000_000);
  assert.equal(inferModelContextLimit('gemini-1.5-pro'), 2_000_000);
  assert.equal(inferModelContextLimit('claude-opus-5-5'), 200_000);
  assert.equal(inferModelContextLimit('claude-opus-5-5-1m'), 1_000_000);
  assert.equal(inferModelContextLimit('claude-sonnet-5-5'), 200_000);
  assert.equal(inferModelContextLimit('claude-sonnet-5-5-1m'), 1_000_000);
  assert.equal(inferModelContextLimit('claude-sonnet-4-5'), 200_000);
  assert.equal(inferModelContextLimit('claude-sonnet-4-5-1m'), 1_000_000);
  assert.equal(inferModelContextLimit('gpt-4o'), 128_000);
  assert.equal(inferModelContextLimit(''), 200_000);
});

test('parseTranscript sets modelContextLimit for single and mixed orchestrator models', () => {
  const geminiOnly = parseTranscript(
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 50000,
      cache_read_tokens: 0,
      output_tokens: 100,
    }),
    100,
  );
  assert.equal(geminiOnly.modelContextLimit, 1_000_000);
  // Antigravity compacts Gemini 4 at 512K, so that is the room in use.
  assert.equal(geminiOnly.autoCompactLimit, 512_000);
  assert.equal(geminiOnly.autoCompactSource, 'default');
  assert.equal(effectiveContextLimit(geminiOnly), 512_000);

  const mixed = parseTranscript(
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 50000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: 'exit_plan_mode' }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 55000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
    ].join('\n'),
    200,
  );
  assert.equal(mixed.modelContextLimit, 200_000);
  // The Claude executor's 200K window is below Gemini's 512K threshold: the window wins.
  assert.equal(mixed.autoCompactLimit, 200_000);
  assert.equal(effectiveContextLimit(mixed), 200_000);
});

test('auto-compact threshold: Gemini 4 defaults to 512K, AGY_CLI_AUTO_COMPACT_OVERRIDE wins', () => {
  assert.deepEqual(inferAutoCompactLimit('gemini-4-neon-high', { env: {} }), { tokens: 512_000, source: 'default' });
  assert.deepEqual(inferAutoCompactLimit('gemini-4-carbon-high', { env: {} }), { tokens: 512_000, source: 'default' });
  assert.deepEqual(inferAutoCompactLimit('gemini-4-helium-high', { env: {} }), { tokens: 512_000, source: 'default' });
  assert.deepEqual(inferAutoCompactLimit('gemini-helium-high', { env: {} }), { tokens: 512_000, source: 'default' });
  assert.deepEqual(inferAutoCompactLimit('helium', { env: {} }), { tokens: 512_000, source: 'default' });
  assert.deepEqual(inferAutoCompactLimit('carbon', { env: {} }), { tokens: 512_000, source: 'default' });
  assert.deepEqual(inferAutoCompactLimit('gemini-4-hydrogen-high', { env: {} }), { tokens: 512_000, source: 'default' });
  assert.equal(inferAutoCompactLimit('claude-opus-5-5', { env: {} }), null);
  assert.equal(inferAutoCompactLimit('claude-sonnet-5-5', { env: {} }), null);
  assert.equal(inferAutoCompactLimit('claude-sonnet-4-5', { env: {} }), null);
  assert.equal(inferAutoCompactLimit('', { env: {} }), null);
  const env = (v) => ({ env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: v } });
  assert.deepEqual(inferAutoCompactLimit('gemini-4-neon-high', env('80%')), { tokens: 800_000, source: 'override' });
  assert.deepEqual(inferAutoCompactLimit('claude-sonnet-4-5', env('150K')), { tokens: 150_000, source: 'override' });
  assert.deepEqual(inferAutoCompactLimit('gemini-4-neon-high', env('nonsense')), { tokens: 512_000, source: 'default' });

  // The same forms the CLI accepts, capped at the model's window.
  assert.equal(parseAutoCompactOverride('700000', 1_000_000), 700_000);
  assert.equal(parseAutoCompactOverride('800K', 1_000_000), 800_000);
  assert.equal(parseAutoCompactOverride('0.5M', 1_000_000), 500_000);
  assert.equal(parseAutoCompactOverride('80%', 1_000_000), 800_000);
  assert.equal(parseAutoCompactOverride('2M', 1_000_000), 1_000_000);
  for (const bad of ['', '  ', 'x', '-5', '0', '12 tokens']) assert.equal(parseAutoCompactOverride(bad, 1_000_000), null, bad);

  assert.equal(effectiveContextLimit({ modelContextLimit: 1_000_000, autoCompactLimit: null }), 1_000_000);
  assert.equal(effectiveContextLimit({}), 200_000, 'the panel default');
});

test('parseTranscript handles CHECKPOINT immediately and reconciles cleanly on next turn', () => {
  const preCompactAndCheckpoint = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T16:00:00Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 18500,
      cache_read_tokens: 0,
      output_tokens: 400,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/skills/plugin/SKILL.md"' } },
        { name: 'search_web', args: { query: '"antigravity"' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 's'.repeat(16000) }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'w'.repeat(8000) }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T16:01:00Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 15000,
      cache_read_tokens: 18500,
      output_tokens: 300,
    }),
    JSON.stringify({ step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/compact' }),
    JSON.stringify({
      step_index: 6,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-12-03T16:01:30Z',
      input_tokens: 40000,
      cache_read_tokens: 0,
      output_tokens: 3800,
      content: 'Summary of conversation so far',
    }),
  ];

  const immediate = parseTranscript(preCompactAndCheckpoint.join('\n'), 30000);
  const expectedSys = immediate.breakdown.systemPrompt;
  assert.equal(immediate.compactedPending, true);
  assert.equal(immediate.cache.compacted, true);
  assert.equal(immediate.breakdown.summary, 3800);
  assert.equal(immediate.currentContext, expectedSys + 3800);
  assert.equal(sumBreakdown(immediate.breakdown), immediate.currentContext);
  assert.equal(immediate.breakdown.skills, 0);
  assert.equal(immediate.breakdown.web, 0);
  assert.equal(immediate.breakdown.assistant, 0);
  assert.equal(immediate.breakdown.terminal, 0);
  assert.equal(immediate.breakdown.mcpTools, 0);
  assert.equal(immediate.topHogs.length, 1);
  assert.equal(immediate.topHogs[0].label, 'Compaction summary');
  assert.equal(immediate.topHogs[0].category, 'summary');
  assert.equal(immediate.topHogs[0].tokens, 3800);
  assert.equal(immediate.turnCount, 2);
  assert.equal(immediate.turns.length, 3);
  assert.equal(immediate.turns[2].isCheckpoint, true);
  assert.equal(immediate.turns[2].compacted, true);
  assert.equal(immediate.turns[2].deltaTokens, immediate.currentContext - 33500);

  const afterNextTurn = parseTranscript(
    [
      ...preCompactAndCheckpoint,
      JSON.stringify({ step_index: 7, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'continue work' }),
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T16:02:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 23000,
        cache_read_tokens: 0,
        output_tokens: 250,
        tool_calls: [{ name: 'read_file', args: { Path: '"/src/index.js"' } }],
      }),
    ].join('\n'),
    32000,
  );

  assert.equal(afterNextTurn.compactedPending, false);
  assert.equal(afterNextTurn.cache.compacted, false);
  assert.equal(afterNextTurn.currentContext, 23000);
  assert.equal(sumBreakdown(afterNextTurn.breakdown), 23000);
  assert.equal(afterNextTurn.breakdown.skills, 0);
  assert.equal(afterNextTurn.breakdown.web, 0);
  assert.equal(afterNextTurn.breakdown.mcpTools, 0);
  assert.equal(afterNextTurn.breakdown.assistant, 0);
  assert.equal(afterNextTurn.breakdown.thinking, 0);
  assert.ok(afterNextTurn.breakdown.userMessages > 0);
  assert.ok(afterNextTurn.breakdown.summary >= 3800);
  assert.equal(afterNextTurn.turnCount, 3);
  assert.equal(afterNextTurn.turns.length, 3);
  assert.equal(afterNextTurn.turns[2].compacted, true);
  assert.equal(afterNextTurn.turns[2].isCheckpoint, undefined);
  assert.equal(afterNextTurn.turns[2].deltaTokens, 23000 - 33500);

  const subsequentTurn = parseTranscript(
    [
      ...preCompactAndCheckpoint,
      JSON.stringify({ step_index: 7, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'continue work' }),
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T16:02:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 23000,
        cache_read_tokens: 0,
        output_tokens: 250,
        tool_calls: [{ name: 'read_file', args: { Path: '"/src/index.js"' } }],
      }),
      JSON.stringify({ step_index: 9, type: 'GENERIC', content: 'f'.repeat(16000) }),
      JSON.stringify({
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T16:03:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 6000,
        cache_read_tokens: 23000,
        output_tokens: 150,
      }),
    ].join('\n'),
    50000,
  );
  assert.equal(subsequentTurn.currentContext, 29000);
  assert.equal(sumBreakdown(subsequentTurn.breakdown), 29000);
  assert.ok(subsequentTurn.breakdown.files > 0);
  assert.equal(subsequentTurn.breakdown.summary, afterNextTurn.breakdown.summary);
});

test('parseTranscript skips SYSTEM_MESSAGE and ERROR_MESSAGE without misaligning tool pairing', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 18500,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: 'read_file', args: { Path: '"/src/main.js"' } }],
      }),
      JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'sys'.repeat(2000) }),
      JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', content: 'err'.repeat(500) }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'code'.repeat(4000) }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 6000,
        cache_read_tokens: 18500,
        output_tokens: 150,
      }),
    ].join('\n'),
    10000,
  );
  assert.equal(sumBreakdown(res.breakdown), 24500);
  assert.ok(res.breakdown.files > 0);
  assert.equal(res.breakdown.mcpTools, 0);
});

test('parseTranscript ignores incomplete CHECKPOINT and preserves preCompactCtx across back-to-back CHECKPOINTs', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 50000,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
      JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', status: 'RUNNING' }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        output_tokens: 3200,
      }),
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        output_tokens: 3500,
      }),
    ].join('\n'),
    2000,
  );
  assert.equal(res.compactedPending, true);
  assert.equal(res.breakdown.summary, 3500);
  assert.equal(res.turns[1].isCheckpoint, true);
  assert.equal(res.turns[1].deltaTokens, res.currentContext - 50000);
});

test('parseTranscript tracks per-model cache.models in planner->executor order and invalidates on CHECKPOINT', () => {
  const preCheckpoint = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'build it' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T18:00:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 10000,
      cache_read_tokens: 50000,
      output_tokens: 300,
      tool_calls: [{ name: 'exit_plan_mode' }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T18:02:00Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 5000,
      cache_read_tokens: 45000,
      output_tokens: 400,
    }),
  ];

  const before = parseTranscript(preCheckpoint.join('\n'), 2000);
  assert.equal(before.cache.models.length, 2);
  assert.equal(before.cache.models[0].modelName, 'Orchestrator (Gemini 4 Neon)');
  assert.equal(before.cache.models[0].cachedPrefix, 50000);
  assert.equal(before.cache.models[0].newInput, 10000);
  assert.equal(before.cache.models[0].lastTurnMs, Date.parse('2026-12-03T18:00:00Z'));
  assert.equal(before.cache.models[0].compacted, false);
  assert.equal(before.cache.models[1].modelName, 'Gemini 4 Hydrogen');
  assert.equal(before.cache.models[1].cachedPrefix, 45000);
  assert.equal(before.cache.models[1].newInput, 5000);
  assert.equal(before.cache.models[1].lastTurnMs, Date.parse('2026-12-03T18:02:00Z'));
  assert.equal(before.cache.models[1].compacted, false);

  const atCheckpoint = parseTranscript(
    [
      ...preCheckpoint,
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-03T18:03:00Z',
        output_tokens: 3500,
      }),
    ].join('\n'),
    3000,
  );
  assert.equal(atCheckpoint.cache.models.length, 2);
  for (const m of atCheckpoint.cache.models) {
    assert.equal(m.cachedPrefix, 0);
    assert.equal(m.newInput, 0);
    assert.equal(m.cacheRate, 0);
    assert.equal(m.compacted, true);
  }

  const afterOneModel = parseTranscript(
    [
      ...preCheckpoint,
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-03T18:03:00Z',
        output_tokens: 3500,
      }),
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'next' }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T18:04:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 22000,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
    ].join('\n'),
    4000,
  );
  assert.equal(afterOneModel.cache.models.length, 2);
  assert.equal(afterOneModel.cache.models[0].modelName, 'Orchestrator (Gemini 4 Neon)');
  assert.equal(afterOneModel.cache.models[0].compacted, false);
  assert.equal(afterOneModel.cache.models[0].newInput, 22000);
  assert.equal(afterOneModel.cache.models[0].lastTurnMs, Date.parse('2026-12-03T18:04:00Z'));
  assert.equal(afterOneModel.cache.models[1].modelName, 'Gemini 4 Hydrogen');
  assert.equal(afterOneModel.cache.models[1].compacted, true);
  assert.equal(afterOneModel.cache.models[1].cachedPrefix, 0);
});

test('extractConversationTitle and listRecentConversations scan appDataDirs newest-first', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ctx-test-'));
  try {
    const appDir = join(root, 'antigravity');
    const idOld = 'aaaaaaaa-1111-2222-3333-444444444444';
    const idNew = 'bbbbbbbb-1111-2222-3333-444444444444';
    const logsOld = join(appDir, 'brain', idOld, '.system_generated', 'logs');
    const logsNew = join(appDir, 'brain', idNew, '.system_generated', 'logs');
    mkdirSync(logsOld, { recursive: true });
    mkdirSync(logsNew, { recursive: true });
    mkdirSync(join(appDir, 'brain', 'not-a-uuid'), { recursive: true });

    const fileOld = join(logsOld, 'transcript.jsonl');
    const fileNew = join(logsNew, 'transcript_full.jsonl');

    writeFileSync(
      fileOld,
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nOlder prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignored\n</ADDITIONAL_METADATA>',
      }) + '\n',
    );
    writeFileSync(
      fileNew,
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nBuild companion VS Code extension\n</USER_REQUEST>',
      }) + '\n',
    );

    const tOld = new Date('2026-12-03T10:00:00Z');
    const tNew = new Date('2026-12-03T12:00:00Z');
    utimesSync(fileOld, tOld, tOld);
    utimesSync(fileNew, tNew, tNew);

    assert.equal(extractConversationTitle(fileNew), 'Build companion VS Code extension');
    assert.equal(extractConversationTitle(fileOld), 'Older prompt');

    const recent = listRecentConversations({ appDataDirs: [appDir], limit: 10 });
    assert.equal(recent.length, 2);
    assert.equal(recent[0].id, idNew);
    assert.equal(recent[0].title, 'Build companion VS Code extension');
    assert.equal(recent[0].appName, 'antigravity');
    assert.equal(recent[1].id, idOld);
    assert.equal(recent[1].title, 'Older prompt');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('extractConversationTitle reads a first prompt longer than 32KB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ctx-title-'));
  const file = join(dir, 'transcript.jsonl');
  const prompt = (text) => JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  const titleOf = (lines) => {
    writeFileSync(file, lines.join('\n'));
    return extractConversationTitle(file);
  };
  try {
    const long = prompt(`Why does this fail?\n${'é log line\n'.repeat(20_000)}`);
    assert.match(titleOf([long, prompt('second'), '']), /^Why does this fail\? é log line/);
    assert.match(titleOf([long]), /^Why does this fail/, 'no newline after it yet');
    assert.equal(titleOf([long.slice(0, 100_000)]), '', 'still being written');
    // A prompt after an earlier step, cut off by the first read.
    const system = JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'x'.repeat(30_000) });
    assert.match(titleOf([system, long, '']), /^Why does this fail/);
    assert.equal(titleOf([prompt('y'.repeat(5_000_000)), '']), '', 'gives up past 4MB');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractConversationTitle titles from the user request, not the blocks Antigravity appends', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ctx-test-'));
  const titleOf = (content) => {
    const file = join(root, `t-${Math.random().toString(36).slice(2)}.jsonl`);
    writeFileSync(file, JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content }) + '\n');
    return extractConversationTitle(file);
  };
  try {
    // The shape every real first prompt has: a short request leaves room for
    // the settings-change text to fill the rest of the 56-character title.
    const settings =
      '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (Medium). No need to comment on this change if the user doesn\'t ask about it.\n</USER_SETTINGS_CHANGE>';
    const metadata = '<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-08T21:15:01+01:00.\n</ADDITIONAL_METADATA>';
    assert.equal(titleOf(`<USER_REQUEST>\nare pr 38 ready to merge?\n</USER_REQUEST>\n${metadata}\n${settings}`), 'are pr 38 ready to merge?');
    assert.equal(titleOf(`<USER_REQUEST>\nReply with exactly: OK\n</USER_REQUEST>\n${settings}`), 'Reply with exactly: OK');
    // A block Antigravity adds later is ignored without knowing its name.
    assert.equal(titleOf('<USER_REQUEST>\nfix the parser\n</USER_REQUEST>\n<SOME_FUTURE_BLOCK>\nnoise\n</SOME_FUTURE_BLOCK>'), 'fix the parser');
    // Without the wrapper, the known blocks are still stripped.
    assert.equal(titleOf(`plain prompt\n${settings}\n${metadata}`), 'plain prompt');
    // A request that is empty falls through to the next user message.
    const file = join(root, 'empty-first.jsonl');
    writeFileSync(
      file,
      [
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n \n</USER_REQUEST>\n${settings}` },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nsecond prompt\n</USER_REQUEST>' },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n',
    );
    assert.equal(extractConversationTitle(file), 'second prompt');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('normalizeModelKey strips effort suffixes and normalizes casing', () => {
  assert.equal(normalizeModelKey('Gemini-4-Neon-High'), 'gemini-4-neon');
  assert.equal(normalizeModelKey('gemini-4-hydrogen-xhigh'), 'gemini-4-hydrogen');
  assert.equal(normalizeModelKey('claude-sonnet-4-5-medium'), 'claude-sonnet-4-5');
  assert.equal(normalizeModelKey('gpt-4o-MINIMAL'), 'gpt-4o');
  assert.equal(normalizeModelKey(''), '');
  assert.equal(formatModelName('gemini-4-hydrogen-xhigh'), 'Gemini 4 Hydrogen');
});

test('estimateTtlProfile handles prior, fixed TTL convergence, lower-bound expansion, LRU overlap, and recency decay', () => {
  const now = Date.parse('2026-12-04T08:00:00Z');

  // 1. Cold start (< 2 observations) -> prior 5m
  const prior = estimateTtlProfile([{ gapMs: 120_000, warm: true, observedAtMs: now }], { nowMs: now });
  assert.equal(prior.source, 'prior');
  assert.equal(prior.regime, 'fixed');
  assert.equal(prior.ttlMs, 300_000);

  // 2. Fixed ~5m convergence
  const fixed5m = estimateTtlProfile(
    [
      { gapMs: 260_000, warm: true, observedAtMs: now },
      { gapMs: 285_000, warm: true, observedAtMs: now },
      { gapMs: 315_000, warm: false, observedAtMs: now },
      { gapMs: 360_000, warm: false, observedAtMs: now },
    ],
    { nowMs: now },
  );
  assert.equal(fixed5m.source, 'learned');
  assert.equal(fixed5m.regime, 'fixed');
  assert.ok(Math.abs(fixed5m.ttlMs - 300_000) <= 45_000, `expected ~5m, got ${fixed5m.ttlMs}`);

  // 3. Fixed ~15m convergence
  const fixed15m = estimateTtlProfile(
    [
      { gapMs: 780_000, warm: true, observedAtMs: now },
      { gapMs: 840_000, warm: true, observedAtMs: now },
      { gapMs: 870_000, warm: true, observedAtMs: now },
      { gapMs: 930_000, warm: false, observedAtMs: now },
      { gapMs: 990_000, warm: false, observedAtMs: now },
    ],
    { nowMs: now },
  );
  assert.equal(fixed15m.source, 'learned');
  assert.equal(fixed15m.regime, 'fixed');
  assert.ok(Math.abs(fixed15m.ttlMs - 900_000) <= 135_000, `expected ~15m, got ${fixed15m.ttlMs}`);

  // 4. Warm-only observations exceeding 5m -> lower-bound expansion
  const lowerBound = estimateTtlProfile(
    [
      { gapMs: 360_000, warm: true, observedAtMs: now },
      { gapMs: 600_000, warm: true, observedAtMs: now },
    ],
    { nowMs: now },
  );
  assert.equal(lowerBound.source, 'lower-bound');
  assert.equal(lowerBound.regime, 'fixed');
  assert.ok(lowerBound.ttlMs > 600_000, `expected > 600s, got ${lowerBound.ttlMs}`);

  // 5. Overlapping warm & cold gaps (LRU cache) -> variable regime + monotonic survival curve
  const lru = estimateTtlProfile(
    [
      { gapMs: 240_000, warm: false, observedAtMs: now },
      { gapMs: 300_000, warm: true, observedAtMs: now },
      { gapMs: 420_000, warm: false, observedAtMs: now },
      { gapMs: 660_000, warm: true, observedAtMs: now },
      { gapMs: 720_000, warm: false, observedAtMs: now },
    ],
    { nowMs: now },
  );
  assert.equal(lru.source, 'learned');
  assert.equal(lru.regime, 'variable');
  assert.ok(
    predictCacheWarmProbability(60_000, lru) > predictCacheWarmProbability(600_000, lru),
    'survival probability should decrease monotonically with elapsed time',
  );

  // 6. Recency decay: old 5m data (35 days ago) overridden by recent 15m data without false variable regime
  const oldMs = now - 35 * 24 * 60 * 60 * 1000;
  const shifted = estimateTtlProfile(
    [
      { gapMs: 280_000, warm: true, observedAtMs: oldMs },
      { gapMs: 320_000, warm: false, observedAtMs: oldMs },
      { gapMs: 330_000, warm: false, observedAtMs: oldMs },
      { gapMs: 840_000, warm: true, observedAtMs: now },
      { gapMs: 870_000, warm: true, observedAtMs: now },
      { gapMs: 930_000, warm: false, observedAtMs: now },
      { gapMs: 960_000, warm: false, observedAtMs: now },
    ],
    { nowMs: now },
  );
  assert.equal(shifted.source, 'learned');
  assert.equal(shifted.regime, 'fixed');
  assert.ok(shifted.ttlMs >= 720_000, `expected recent 15m data to win, got ${shifted.ttlMs}`);
});

test('parseTranscript computes prefix retention, Cache-Bust Autopsy tags, and filters non-TTL transitions', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-03T10:00:00Z', content: 'start' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:00:05Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: 'read_file', args: { Path: '"/src/big.ts"' } }],
      }),
      // Large new file read drops raw cacheRate to 25%, yet 100% of prior 20K prefix stayed warm -> warm TTL observation
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-12-03T10:02:05Z', content: 'x'.repeat(192000) }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:02:10Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 60000,
        cache_read_tokens: 20000,
        output_tokens: 150,
      }),
      // 18s later, no visible prefix change -> cache_evicted (well below the TTL), should NOT pollute TTL observations
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-03T10:02:25Z', content: 'retry' }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:02:28Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 80000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
      // 8 minutes later -> ttl_expired (past the TTL), adds cold TTL observation
      JSON.stringify({ step_index: 6, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-03T10:10:28Z', content: 'back' }),
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:10:33Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 82000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: 'exit_plan_mode' }],
      }),
      // Model/phase switch -> model_switch, NOT ttl_expired
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:11:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 85000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
      // Compaction checkpoint -> compacted, NOT ttl_expired
      JSON.stringify({ step_index: 9, type: 'CHECKPOINT', status: 'DONE', created_at: '2026-12-03T10:12:00Z', output_tokens: 3000 }),
      JSON.stringify({ step_index: 10, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-03T10:12:05Z', content: 'go' }),
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:12:10Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 12000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
    ].join('\n'),
    5000,
  );

  assert.equal(res.turns[0].cacheEvent, null);
  assert.equal(res.turns[1].cacheEvent, null);
  assert.equal(res.turns[2].cacheEvent, 'cache_evicted');
  assert.equal(res.turns[2].missUnattributed, true);
  assert.equal(res.turns[3].cacheEvent, 'ttl_expired');
  assert.equal(res.turns[3].gapMs, 485_000);
  assert.equal(res.turns[4].cacheEvent, 'model_switch');
  assert.equal(res.turns[5].cacheEvent, 'compacted');

  assert.equal(res.cache.totalCacheRead, 20000);
  assert.equal(res.cache.busts.prefixMutated, 0);
  assert.equal(res.cache.busts.evicted, 1);
  assert.equal(res.cache.busts.ttlExpired, 1);
  assert.equal(res.cache.busts.wastedTokens, 80000 + 80000);

  // Only the 2m5s warm hit and 8m5s cold miss should appear in ttlObservations
  assert.equal(res.ttlObservations.length, 2);
  assert.deepEqual(
    res.ttlObservations.map((o) => ({ gapMs: o.gapMs, warm: o.warm })),
    [
      { gapMs: 125_000, warm: true },
      { gapMs: 485_000, warm: false },
    ],
  );
});

test('parseTranscript clamps prefix retention at 100% when cache_read_tokens exceeds prior turn context', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-03T10:00:00Z', content: 'start' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:00:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10000,
        cache_read_tokens: 0,
        output_tokens: 300,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:00:25Z',
        model: 'gemini-4-neon-high',
        input_tokens: 200,
        cache_read_tokens: 10300,
        output_tokens: 100,
      }),
    ].join('\n') + '\n',
  );

  assert.equal(res.survivalEvents[0].retention, 1);
  assert.equal(res.cache.survival.dots[0].retention, 1);
});

test('readContextSnapshot aggregates learned TTL across sibling sessions while preserving ETag fast-path', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-ttl-cross-'));
  try {
    const appDir = join(root, 'antigravity');
    const id1 = '11111111-1111-2222-3333-444444444444';
    const id2 = '22222222-1111-2222-3333-444444444444';
    const logs1 = join(appDir, 'brain', id1, '.system_generated', 'logs');
    const logs2 = join(appDir, 'brain', id2, '.system_generated', 'logs');
    mkdirSync(logs1, { recursive: true });
    mkdirSync(logs2, { recursive: true });

    const now = Date.now();
    const iso = (offsetMs) => new Date(now + offsetMs).toISOString();

    // Sibling session teaches a ~15m TTL for gemini-4-hydrogen (same effort)
    writeFileSync(
      join(logs1, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', created_at: iso(-4_000_000), model: 'gemini-4-hydrogen-high', input_tokens: 30000, cache_read_tokens: 0, output_tokens: 100 }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-3_160_000), model: 'gemini-4-hydrogen-high', input_tokens: 1000, cache_read_tokens: 30000, output_tokens: 100 }), // 14m warm
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(-2_290_000), model: 'gemini-4-hydrogen-high', input_tokens: 1000, cache_read_tokens: 30000, output_tokens: 100 }), // 14.5m warm
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: iso(-1_330_000), model: 'gemini-4-hydrogen-high', input_tokens: 32000, cache_read_tokens: 0, output_tokens: 100 }), // 16m cold
      ].join('\n') + '\n',
    );

    // Active session has only 1 turn (no local gap samples)
    writeFileSync(
      join(logs2, 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: iso(-60_000),
        model: 'gemini-4-hydrogen-high',
        input_tokens: 25000,
        cache_read_tokens: 0,
        output_tokens: 150,
      }) + '\n',
    );

    const snap = readContextSnapshot(id2, { appDataDirs: [appDir] });
    assert.equal(snap.hasData, true);
    assert.equal(snap.ttlObservations, undefined);
    assert.equal(snap.survivalEvents, undefined);
    assert.equal(snap.compactionCount, undefined);
    assert.equal(snap.cache.ttl.source, 'learned');
    assert.equal(snap.cache.ttl.sampleCount, 3);
    assert.ok(Array.isArray(snap.cache.ttl.points));
    assert.equal(snap.cache.ttl.points.length, 3);
    assert.equal(snap.cache.survival.totalCalls, 3);
    assert.ok(snap.cache.ttl.ttlMs >= 720_000, `expected learned ~15m TTL from sibling session, got ${snap.cache.ttl.ttlMs}`);
    assert.equal(snap.cache.models[0].ttl.source, 'learned');
    assert.equal(snap.cache.models[0].survival.totalCalls, 3);

    // Repeat fetch with matching ETag still returns unchanged fast-path
    const repeat = readContextSnapshot(id2, { etag: snap.etag, appDataDirs: [appDir] });
    assert.equal(repeat.unchanged, true);
    assert.equal(repeat.etag, snap.etag);
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});

test('extractModelEffort and buildSurvivalSummary bin calls, cap dots, and track self-evictions & effort switches', () => {
  assert.equal(extractModelEffort('Gemini-4-Neon-High'), 'high');
  assert.equal(extractModelEffort('gemini-4-hydrogen-xhigh'), 'xhigh');
  assert.equal(extractModelEffort('claude-sonnet-4-5-medium'), 'medium');
  assert.equal(extractModelEffort('gpt-4o'), '');

  const events = [];
  for (let i = 0; i < 25; i++) {
    events.push({
      gapMs: 10_000 + i * 1000,
      idleMs: 1000,
      prevRunMs: 4000,
      warm: true,
      retention: 0.99,
      observedAtMs: 1_000_000 + i * 1000,
    });
  }
  events.push({
    gapMs: 95_000,
    idleMs: 1000,
    prevRunMs: 94_000,
    warm: false,
    retention: 0,
    missedTokens: 50_000,
    selfEviction: true,
    observedAtMs: 2_000_000,
  });
  events.push({
    gapMs: 880_000,
    idleMs: 800_000,
    prevRunMs: 10_000,
    warm: true,
    retention: 0.988,
    observedAtMs: 3_000_000,
  });
  events.push({
    gapMs: 1_000_000,
    idleMs: 950_000,
    prevRunMs: 5_000,
    warm: false,
    retention: 0,
    missedTokens: 60_000,
    observedAtMs: 4_000_000,
  });
  events.push({
    effortSwitch: true,
    fromEffort: 'high',
    toEffort: 'medium',
    gapMs: 62_000,
    idleMs: 45_000,
    prevRunMs: 17_000,
    warm: false,
    retention: 0,
    missedTokens: 104_600,
    observedAtMs: 5_000_000,
  });

  const summary = buildSurvivalSummary(events, { excludedCompactions: 2 });
  assert.equal(summary.totalCalls, 28);
  assert.equal(summary.hits, 26);
  assert.equal(summary.misses, 2);
  assert.equal(summary.bins.length, 8);
  assert.equal(summary.bins[0].id, '0-1m');
  assert.equal(summary.bins[0].total, 25);
  assert.equal(summary.bins[1].id, '1-2m');
  assert.equal(summary.bins[1].misses, 1);
  assert.equal(summary.bins[6].id, '10-15m');
  assert.equal(summary.bins[6].hits, 1);
  assert.equal(summary.bins[7].id, '>15m');
  assert.equal(summary.bins[7].misses, 1);
  assert.equal(summary.longestHit.gapMs, 880_000);
  assert.equal(summary.longestHit.retention, 0.988);
  assert.equal(summary.selfEvictions.count, 1);
  assert.equal(summary.selfEvictions.minRunMs, 94_000);
  assert.equal(summary.selfEvictions.wastedTokens, 50_000);
  assert.equal(summary.effortSwitches.count, 1);
  assert.equal(summary.effortSwitches.missedCount, 1);
  assert.equal(summary.excludedCompactions, 2);
  // 0-1m capped at 18 hits + 1 self-eviction + 1 longestHit + 1 >15m miss = 21
  assert.equal(summary.dots.length, 21);

  const profile = estimateTtlProfile(
    events.filter((e) => !e.effortSwitch && e.gapMs >= 15_000),
    { nowMs: 5_000_000 },
  );
  assert.ok(profile.points.length <= 60);
  assert.ok(profile.points[0].ageDays <= profile.points[profile.points.length - 1].ageDays);
});

test('parseTranscript detects effort switches and self-evictions in survival events', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T07:00:00Z', content: 'go' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T07:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 50000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.js"' } }],
      }),
      // Long 90s run before finishing
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-12-04T07:01:32Z', content: 'file body' }),
      // Next call starts 1s later (idle = 1s <= 5s, prevRun = 90s >= 45s) and misses -> self-eviction
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T07:01:33Z',
        model: 'gemini-4-neon-high',
        input_tokens: 52000,
        cache_read_tokens: 0,
        output_tokens: 150,
      }),
      // Effort switch high -> medium -> excluded from main survival bins & ttlObservations
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T07:02:18Z', content: 'try medium' }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T07:02:20Z',
        model: 'gemini-4-neon-medium',
        input_tokens: 53000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
    ].join('\n'),
    2000,
  );

  assert.equal(res.turns[2].cacheEvent, 'effort_switch');
  assert.equal(res.cache.survival.selfEvictions.count, 1);
  assert.equal(res.cache.survival.effortSwitches.count, 1);
  assert.equal(res.cache.survival.effortSwitches.samples[0].fromEffort, 'high');
  assert.equal(res.cache.survival.effortSwitches.samples[0].toEffort, 'medium');
  assert.equal(res.cache.survival.totalCalls, 1);
  assert.equal(res.ttlObservations.length, 0);
});

test('parseTranscript excludes harness SYSTEM_MESSAGE interrupts, incomplete turns, and non-consecutive handoffs from misses while keeping large-output hits warm', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T07:20:00Z', content: 'execute' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T07:20:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 50000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [{ name: 'exit_plan_mode' }],
      }),
      // Executor starts with huge output (13,700 tokens)
      JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', created_at: '2026-12-04T07:20:10Z', content: 'Plan mode is off' }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T07:20:12Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 60000,
        cache_read_tokens: 0,
        output_tokens: 13700,
      }),
      // Next consecutive Hydrogen turn after huge output: cacheRead == prevCtx -> warm hit
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T07:20:55Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 15000,
        cache_read_tokens: 60000,
        output_tokens: 200,
      }),
      // Harness [plan review due] SYSTEM_MESSAGE drops cache_read_tokens 7s later -> must NOT count as a miss
      JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', created_at: '2026-12-04T07:21:02Z', content: '[plan review due]' }),
      JSON.stringify({
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T07:21:03Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 72000,
        cache_read_tokens: 4000,
        output_tokens: 250,
        tool_calls: [{ name: 'enter_plan_mode' }],
      }),
      // Incomplete / errored 0-token turn -> must NOT count as a miss
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        created_at: '2026-12-04T07:21:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
      }),
      // Non-consecutive Neon return after Hydrogen + SYSTEM_MESSAGE -> must NOT count as a 0m miss on Neon
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T07:21:15Z',
        model: 'gemini-4-neon-high',
        input_tokens: 75000,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
    ].join('\n'),
    5000,
  );

  // Only the consecutive Hydrogen large-output warm hit should appear in survivalEvents
  assert.equal(res.survivalEvents.length, 1);
  assert.equal(res.survivalEvents[0].modelKey, 'gemini-4-hydrogen');
  assert.equal(res.survivalEvents[0].warm, true);
  assert.equal(res.cache.busts.prefixMutated, 0);
  assert.equal(res.cache.busts.ttlExpired, 0);
  assert.equal(res.turns[3].cacheEvent, null);
});

test('parseTranscript measures true PLANNER_RESPONSE gap across slow tool approvals and ignores out-of-order backwards timestamps', () => {
  const res = parseTranscript(
    [
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T15:13:23Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 100000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: 'write_file', args: { Path: '"/src/a.js"' } }],
      }),
      // Tool step created 21s after Turn 0, then blocks waiting 5m20s for approval
      JSON.stringify({ step_index: 1, type: 'GENERIC', created_at: '2026-12-03T15:13:44Z', content: 'written' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T15:19:04Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 110000,
        cache_read_tokens: 0,
        output_tokens: 150,
      }),
      // Out-of-order / backwards timestamp in rewritten log -> must NOT clamp to 0ms miss
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T15:18:50Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 112000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
    ].join('\n'),
    3000,
  );

  assert.equal(res.turns[1].gapMs, 341_000);
  assert.equal(res.turns[2].gapMs, null);
  assert.equal(res.survivalEvents.length, 1);
  assert.equal(res.survivalEvents[0].gapMs, 341_000);
  assert.equal(res.cache.survival.bins[0].total, 0);
  assert.equal(res.cache.survival.bins[5].id, '5-10m');
  assert.equal(res.cache.survival.bins[5].misses, 1);
});

test('parseTranscript attributes a turn\'s growth to its top 1–2 tool calls', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          { name: 'view_file', args: { AbsolutePath: '"/src/big.mjs"' } },
          { name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Run tests"' } },
          { name: 'grep_search', args: { Query: '"x"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'TOOL_RESULT', content: 'a'.repeat(12_800) }),
      JSON.stringify({ step_index: 3, type: 'TOOL_RESULT', content: 'b'.repeat(3_200) }),
      JSON.stringify({ step_index: 4, type: 'TOOL_RESULT', content: 'c'.repeat(640) }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 5600,
        cache_read_tokens: 20000,
        output_tokens: 100,
      }),
    ].join('\n'),
  );
  assert.equal(res.turns[0].topContributors, undefined, 'first turn has no tool calls to blame');
  const top = res.turns[1].topContributors;
  assert.equal(top.length, 2);
  assert.deepEqual(top.map((c) => c.label), ['big.mjs', 'Run tests']);
  assert.deepEqual(top.map((c) => c.category), ['files', 'terminal']);
  assert.ok(top[0].tokens > top[1].tokens);
  // Scaled to the real delta (5.6K), so the two together cannot exceed it.
  assert.ok(top[0].tokens + top[1].tokens <= res.turns[1].deltaTokens);
  assert.ok(top[0].tokens > 3_000);
});

test('computeContextGrowth: per-model median growth since the last compaction, per session turn', () => {
  const t = (contextTokens, extra = {}) => ({ contextTokens, modelName: 'A', ...extra });
  assert.deepEqual(computeContextGrowth([]), { turnsSinceCompact: 0, models: [] });

  // Deltas 2K, 3K, 1K, 4K → median 2.5K; a single spike barely moves it.
  assert.deepEqual(computeContextGrowth([t(10_000), t(12_000), t(15_000), t(16_000), t(20_000)]), {
    turnsSinceCompact: 5,
    models: [{ modelName: 'A', contextTokens: 20_000, perTurn: 2_500, sampleTurns: 4 }],
  });
  assert.equal(computeContextGrowth([t(10_000), t(11_000), t(12_000), t(90_000)]).models[0].perTurn, 1_000);

  // Only the last 8 deltas count.
  const long = [t(1)];
  for (let i = 1; i <= 20; i++) long.push(t(long[i - 1].contextTokens + (i <= 12 ? 10_000 : 1_000)));
  assert.deepEqual(computeContextGrowth(long).models[0], { modelName: 'A', contextTokens: long[20].contextTokens, perTurn: 1_000, sampleTurns: 8 });

  // The first turn after a compaction is the new baseline.
  assert.deepEqual(computeContextGrowth([t(100_000), t(150_000), t(8_000, { compacted: true }), t(9_000), t(11_000)]), {
    turnsSinceCompact: 3,
    models: [{ modelName: 'A', contextTokens: 11_000, perTurn: 1_500, sampleTurns: 2 }],
  });

  // A pending checkpoint resets everything.
  assert.deepEqual(
    computeContextGrowth([t(100_000), t(120_000), { isCheckpoint: true, compacted: true, contextTokens: 9_000, modelName: '' }]),
    { turnsSinceCompact: 0, models: [] },
  );

  // Incomplete (zero-context) turns are skipped; shrinking context gives a negative rate.
  assert.equal(computeContextGrowth([t(30_000), t(0), t(28_000), t(26_000)]).models[0].perTurn, -1_500); // the skipped turn still counts as a session turn
});

test('Orchestrator sessions: growth is per session turn, so the estimate does not flip between planner and executor turns', () => {
  // Orchestrator plans once (+6K) per five Hydrogen executor turns (+2K each).
  const turns = [];
  let orch = 200_000;
  let exec = 40_000;
  for (let i = 0; i < 36; i++) {
    if (i % 6 === 0) turns.push({ modelName: 'Orchestrator', contextTokens: (orch += 6_000) });
    else turns.push({ modelName: 'Gemini 4 Hydrogen', contextTokens: (exec += 2_000) });
  }
  const growth = computeContextGrowth(turns);
  const byName = Object.fromEntries(growth.models.map((m) => [m.modelName, m]));
  assert.equal(byName.Orchestrator.perTurn, 1_000, '6K per 6 session turns');
  assert.equal(byName['Gemini 4 Hydrogen'].perTurn, 2_000, 'one Hydrogen gap spans the Orchestrator turn: median stays 2K');

  // Ending on either model gives the same answer: Orchestrator hits 300K first.
  const endOrch = estimateTurnsToTarget(computeContextGrowth(turns.slice(0, 31)), 300_000);
  const endExec = estimateTurnsToTarget(computeContextGrowth(turns.slice(0, 32)), 300_000);
  assert.equal(endOrch.modelName, 'Orchestrator');
  assert.equal(endExec.modelName, 'Orchestrator');
  assert.equal(endOrch.perTurn, endExec.perTurn);
  assert.ok(Math.abs(endOrch.turns - endExec.turns) <= 1, `${endOrch.turns} vs ${endExec.turns}`);
  assert.equal(endOrch.multiModel, true);
});

test('estimateTurnsToTarget hides noise', () => {
  const g = (models, turnsSinceCompact = 5) => ({ turnsSinceCompact, models });
  const m = (contextTokens, perTurn, sampleTurns = 4, modelName = 'A') => ({ modelName, contextTokens, perTurn, sampleTurns });
  assert.deepEqual(estimateTurnsToTarget(g([m(100_000, 10_000)]), 150_000), { turns: 5, perTurn: 10_000, sampleTurns: 4, modelName: 'A', multiModel: false });
  assert.equal(estimateTurnsToTarget(g([m(100_000, 10_000)], 2), 150_000), null, 'too soon after compact');
  assert.equal(estimateTurnsToTarget(g([m(100_000, 10_000, 1)]), 150_000), null, 'one sample');
  assert.equal(estimateTurnsToTarget(g([m(100_000, 0)]), 150_000), null, 'flat');
  assert.equal(estimateTurnsToTarget(g([m(100_000, 100)]), 150_000), null, '> 200 turns');
  assert.equal(estimateTurnsToTarget(g([m(160_000, 10_000)]), 150_000), null, 'already past');
  assert.equal(estimateTurnsToTarget(g([m(100_000, 10_000), m(160_000, 0, 4, 'B')]), 150_000), null, 'another model already past');
  assert.equal(estimateTurnsToTarget(null, 150_000), null);
  assert.equal(estimateTurnsToTarget(g([m(100_000, 10_000)]), 0), null);
});

function plannerStep(i, model, cached, extra = {}) {
  return JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: 1_000, cache_read_tokens: cached, output_tokens: 50, ...extra });
}

test('hand-offs between models: attribution uses the model\'s own context, and a smaller context is not a compaction', () => {
  const readCall = { tool_calls: [{ name: 'view_file', args: { AbsolutePath: '"/src/big.mjs"' } }] };
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      plannerStep(1, 'gemini-4-neon-high', 99_000), // Orchestrator 100K
      plannerStep(2, 'gemini-4-hydrogen-high', 19_000, readCall), // Hydrogen 20K: big drop, first Hydrogen turn
      JSON.stringify({ step_index: 3, type: 'TOOL_RESULT', content: 'a'.repeat(12_800) }),
      plannerStep(4, 'gemini-4-hydrogen-high', 23_500, readCall), // Hydrogen 24.5K: real +4.5K spike
      JSON.stringify({ step_index: 5, type: 'TOOL_RESULT', content: 'b'.repeat(12_800) }),
      plannerStep(6, 'gemini-4-neon-high', 100_000, readCall), // Orchestrator 101K: raw +76.5K, own +1K
      JSON.stringify({ step_index: 7, type: 'TOOL_RESULT', content: 'd'.repeat(12_800) }),
      plannerStep(7, 'gemini-4-hydrogen-high', 28_000, readCall), // back to Hydrogen 29K: raw -72K, own +4.5K
      JSON.stringify({ step_index: 8, type: 'TOOL_RESULT', content: 'c'.repeat(12_800) }),
      plannerStep(9, 'gemini-4-hydrogen-high', 33_000), // Hydrogen 34K
    ].join('\n'),
  );
  const [t1, t2, t3, t4, t5, t6] = res.turns;
  assert.equal(t2.compacted, false, 'Orchestrator → Hydrogen drop is not a compaction');
  assert.equal(t2.topContributors, undefined, 'no own baseline yet');
  assert.ok(t3.topContributors[0].tokens > 3_000, 'same-model spike attributed');

  // Orchestrator's +76.5K raw jump is mostly Hydrogen's file read, not its own growth.
  assert.ok(t4.deltaTokens > 70_000);
  const t4Blame = (t4.topContributors || []).reduce((a, c) => a + c.tokens, 0);
  assert.ok(t4Blame <= 1_000, `Orchestrator blame capped at its own +1K, got ${t4Blame}`);

  // Hydrogen's real +4.5K is still explained even though the raw delta is negative.
  assert.ok(t5.deltaTokens < 0);
  assert.equal(t5.compacted, false);
  assert.equal(t5.topContributors?.[0]?.label, 'big.mjs');
  assert.ok(t6.topContributors[0].tokens > 3_000);
  assert.equal(res.compactionCount, 0);
  assert.equal(t1.compacted, false);

  // A real shrink of the model's own context on a hand-off is still a compaction.
  const shrink = parseTranscript(
    [plannerStep(1, 'gemini-4-hydrogen-high', 99_000), plannerStep(2, 'gemini-4-neon-high', 49_000), plannerStep(3, 'gemini-4-hydrogen-high', 20_000)].join('\n'),
  );
  assert.equal(shrink.turns[1].compacted, false);
  assert.equal(shrink.turns[2].compacted, true);
});

test('delegation after a planner switch counts only execution turns, priced at the planner that delegated them', () => {
  const user = (i) => JSON.stringify({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const turn = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 0, ...extra });
  const delegate = { tool_calls: [{ name: 'exit_plan_mode' }] };
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

  // Opus plans, the user switches the planner to Neon, Neon delegates one turn to Hydrogen.
  const res = parseTranscript(
    [
      user(0),
      turn(1, 'claude-opus-4-6', 200_000),
      user(2),
      turn(3, 'gemini-4-neon-high', 10_000, delegate),
      turn(4, 'gemini-4-hydrogen-high', 32_000),
      user(5),
      turn(6, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  assert.deepEqual(
    res.turns.map((t) => [t.modelName, t.delegatedBy]),
    [
      ['Claude Opus 4.6', undefined],
      ['Orchestrator (Gemini 4 Neon)', undefined],
      ['Gemini 4 Hydrogen', 2],
      ['Orchestrator (Gemini 4 Neon)', undefined],
    ],
  );
  const d = res.cost.delegation;
  assert.equal(d.executorTurns, 1, 'the earlier Opus planning turn is not execution');
  assert.deepEqual(d.executors, ['Gemini 4 Hydrogen']);
  assert.equal(d.orchestrator, 'Orchestrator (Gemini 4 Neon)');
  // 32K new input: $0.04 on Hydrogen ($1.25/MTok) vs $0.128 on Neon ($4/MTok).
  close(d.executorCost, 0.04);
  close(d.executorAtOrchestratorCost, 0.128);
  close(d.saved, 0.088);

  // Two planners each delegate: each executor turn is compared with its own planner.
  const both = parseTranscript(
    [
      user(0),
      turn(1, 'claude-opus-4-6', 10_000, delegate),
      turn(2, 'gemini-4-hydrogen-high', 100_000),
      user(3),
      turn(4, 'gemini-4-neon-high', 10_000, delegate),
      turn(5, 'gemini-4-hydrogen-high', 100_000),
    ].join('\n'),
  );
  assert.deepEqual(both.turns.map((t) => t.delegatedBy), [undefined, 1, undefined, 3]);
  const d2 = both.cost.delegation;
  assert.equal(d2.executorTurns, 2);
  assert.deepEqual(d2.orchestrators.sort(), ['Claude Opus 4.6', 'Orchestrator (Gemini 4 Neon)']);
  // 100K on Opus ($5) + 100K on Neon ($4) = $0.90, versus 200K on Hydrogen = $0.25.
  close(d2.executorAtOrchestratorCost, 0.9);
  close(d2.saved, 0.65);

  // A model that executed for one planner and later delegates itself: its
  // executor turn is in executorCost, not in the planners' own subtotal.
  const roles = parseTranscript(
    [
      user(0),
      turn(1, 'claude-opus-4-6', 10_000, delegate),
      turn(2, 'gemini-4-hydrogen-high', 100_000),
      user(3),
      turn(4, 'gemini-4-hydrogen-high', 10_000, delegate),
      turn(5, 'gemini-4-neon-high', 100_000),
    ].join('\n'),
  );
  assert.deepEqual(roles.turns.map((t) => t.delegatedBy), [undefined, 1, undefined, 3]);
  const d3 = roles.cost.delegation;
  assert.equal(d3.executorTurns, 2);
  assert.deepEqual(d3.orchestrators.sort(), ['Claude Opus 4.6', 'Orchestrator (Gemini 4 Hydrogen)']);
  // Planning: 10K on Opus ($0.05) + 10K on Hydrogen ($0.0125).
  close(d3.orchestratorCost, 0.0625);
  // Execution: 100K on Hydrogen ($0.125) + 100K on Neon ($0.40).
  close(d3.executorCost, 0.525);
  close(roles.cost.total, d3.orchestratorCost + d3.executorCost);
});

test('delegation treats a case-and-effort variant of the planner id as the planner, not an executor', () => {
  const user = (i) => JSON.stringify({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const turn = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 0, ...extra });
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

  const res = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      turn(2, 'GEMINI-4-NEON-LOW', 32_000),
      turn(3, 'gemini-4-hydrogen-high', 32_000),
    ].join('\n'),
  );
  // Both execution turns are tagged; the variant's label differs from the planner's.
  assert.deepEqual(
    res.turns.map((t) => [t.modelName, t.delegatedBy]),
    [
      ['Orchestrator (Gemini 4 Neon)', undefined],
      ['GEMINI 4 NEON', 1],
      ['Gemini 4 Hydrogen', 1],
    ],
  );
  const d = res.cost.delegation;
  assert.equal(d.executorTurns, 1, 'only the Hydrogen turn ran on a different model');
  assert.deepEqual(d.executors, ['Gemini 4 Hydrogen']);
  // Executor: 32K on Hydrogen = $0.04, or $0.128 on Neon.
  close(d.executorCost, 0.04);
  close(d.executorAtOrchestratorCost, 0.128);
  close(d.saved, 0.088);
  // Planner's own: 10K + 32K on Neon = $0.168.
  close(d.orchestratorCost, 0.168);
  close(res.cost.total, d.orchestratorCost + d.executorCost);
});

test('delegation names one planner and one executor per model id across case and effort variants', () => {
  const user = (i) => JSON.stringify({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const turn = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 0, ...extra });
  const delegate = { tool_calls: [{ name: 'exit_plan_mode' }] };
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

  // Neon delegates to Hydrogen in two phases, the second under another case
  // and effort of both ids, then plans again under its first id.
  const res = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, delegate),
      turn(2, 'gemini-4-hydrogen-high', 32_000),
      user(3),
      turn(4, 'GEMINI-4-NEON-low', 10_000, delegate),
      turn(5, 'Gemini-4-HYDROGEN-low', 32_000),
      user(6),
      turn(7, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  // Each variant gets its own display label.
  assert.deepEqual(
    res.turns.map((t) => [t.modelName, t.delegatedBy]),
    [
      ['Orchestrator (Gemini 4 Neon)', undefined],
      ['Gemini 4 Hydrogen', 1],
      ['GEMINI 4 NEON', undefined],
      ['Gemini 4 HYDROGEN', 3],
      ['Orchestrator (Gemini 4 Neon)', undefined],
    ],
  );
  const d = res.cost.delegation;
  assert.equal(d.executorTurns, 2);
  // One planner and one executor, each named by its latest turn in that role, as the header names them.
  assert.deepEqual(d.orchestrators, ['Orchestrator (Gemini 4 Neon)']);
  assert.equal(d.orchestrator, res.plannerModelName);
  assert.deepEqual(d.executors, ['Gemini 4 HYDROGEN']);
  assert.equal(d.executors[0], res.executorModelName);
  // 64K on Hydrogen = $0.08, or $0.256 on Neon; Neon's own 30K = $0.12.
  close(d.executorCost, 0.08);
  close(d.executorAtOrchestratorCost, 0.256);
  close(d.saved, 0.176);
  close(d.orchestratorCost, 0.12);
  close(res.cost.total, d.orchestratorCost + d.executorCost);
});

test('parseTranscript supports all orchestrator (neon, carbon, opus) and executor (neon, helium, hydrogen, sonnet) pairs', () => {
  const user = (i) => JSON.stringify({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const turn = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 0, ...extra });
  const delegate = { tool_calls: [{ name: 'exit_plan_mode' }] };
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

  const orchestrators = [
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon', limit: 1_000_000, autoCompact: 512_000 },
    { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon', limit: 1_000_000, autoCompact: 512_000 },
    { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5', limit: 200_000, autoCompact: null },
  ];
  const executors = [
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon', limit: 1_000_000, autoCompact: 512_000 },
    { id: 'gemini-helium-high', name: 'Gemini Helium', limit: 1_000_000, autoCompact: 512_000 },
    { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen', limit: 1_000_000, autoCompact: 512_000 },
    { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5', limit: 200_000, autoCompact: null },
  ];

  for (const orch of orchestrators) {
    for (const exec of executors) {
      if (orch.id === exec.id) continue;
      const res = parseTranscript(
        [
          user(0),
          turn(1, orch.id, 100_000, delegate),
          turn(2, exec.id, 100_000),
        ].join('\n'),
      );
      assert.equal(res.plannerModelName, `Orchestrator (${orch.name})`);
      assert.equal(res.executorModelName, exec.name);
      assert.equal(res.modelName, `Orchestrator (${orch.name}) · ${exec.name}`);
      const expectedLimit = Math.min(orch.limit, exec.limit);
      assert.equal(res.modelContextLimit, expectedLimit);
      const expectedAutoCompact =
        orch.autoCompact != null && exec.autoCompact != null
          ? Math.min(orch.autoCompact, exec.autoCompact, expectedLimit)
          : orch.autoCompact ?? exec.autoCompact;
      assert.equal(
        res.autoCompactLimit,
        expectedAutoCompact != null ? Math.min(expectedAutoCompact, expectedLimit) : null,
      );
      assert.equal(res.cost.delegation?.executorTurns, 1);
      assert.deepEqual(res.cost.delegation?.executors, [exec.name]);
    }
  }

  // Helium has identical pricing to Hydrogen, and Carbon -> Neon yields positive delegation savings.
  const carbonHelium = parseTranscript(
    [user(0), turn(1, 'gemini-4-carbon-high', 1_000_000, delegate), turn(2, 'gemini-helium-high', 1_000_000)].join('\n'),
  );
  const carbonHydrogen = parseTranscript(
    [user(0), turn(1, 'gemini-4-carbon-high', 1_000_000, delegate), turn(2, 'gemini-4-hydrogen-high', 1_000_000)].join('\n'),
  );
  close(carbonHelium.cost.total, carbonHydrogen.cost.total);
  close(carbonHelium.cost.delegation.executorCost, carbonHydrogen.cost.delegation.executorCost);
  close(carbonHelium.cost.delegation.saved, carbonHydrogen.cost.delegation.saved);

  const carbonNeon = parseTranscript(
    [user(0), turn(1, 'gemini-4-carbon-high', 1_000_000, delegate), turn(2, 'gemini-4-neon-high', 1_000_000)].join('\n'),
  );
  assert.ok(carbonNeon.cost.delegation.saved > 0, 'Carbon delegating to Neon saves money');
  close(carbonNeon.cost.delegation.saved, 1);
});

test('delegation survives a compaction between exit_plan_mode and the executor turns', () => {
  const user = (i) => JSON.stringify({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const turn = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 0, ...extra });
  const system = (i) => JSON.stringify({ step_index: i, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'plan approved' });
  const checkpoint = (i) =>
    JSON.stringify({ step_index: i, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', output_tokens: 3_000, content: 'summary' });
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

  // As in a real Antigravity session: Neon approves the plan, the context is
  // compacted, then Hydrogen executes with no user input in between.
  const res = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      system(2),
      checkpoint(3),
      turn(4, 'gemini-4-hydrogen-high', 32_000),
      turn(5, 'gemini-4-hydrogen-high', 32_000),
    ].join('\n'),
  );
  assert.deepEqual(
    res.turns.map((t) => [t.modelName, t.delegatedBy]),
    [
      ['Orchestrator (Gemini 4 Neon)', undefined],
      ['Gemini 4 Hydrogen', 1],
      ['Gemini 4 Hydrogen', 1],
    ],
  );
  assert.equal(res.plannerModelName, 'Orchestrator (Gemini 4 Neon)');
  assert.equal(res.executorModelName, 'Gemini 4 Hydrogen');
  const d = res.cost.delegation;
  assert.equal(d.executorTurns, 2);
  // 64K new input: $0.08 on Hydrogen vs $0.256 on Neon.
  close(d.executorCost, 0.08);
  close(d.saved, 0.176);

  // User input after the compaction hands control back to the planner.
  const back = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      turn(2, 'gemini-4-hydrogen-high', 32_000),
      checkpoint(3),
      user(4),
      turn(5, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  assert.deepEqual(back.turns.map((t) => t.delegatedBy), [undefined, 1, undefined]);
  assert.equal(back.cost.delegation.executorTurns, 1);

  // So does enter_plan_mode before the compaction.
  const replan = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      turn(2, 'gemini-4-hydrogen-high', 32_000, { tool_calls: [{ name: 'enter_plan_mode' }] }),
      checkpoint(3),
      turn(4, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  assert.deepEqual(replan.turns.map((t) => t.delegatedBy), [undefined, 1, undefined]);
  assert.equal(replan.cost.delegation.executorTurns, 1);
});

test('user input mid-execution: the executor\'s hand-back turn stays delegated, then the planner takes over', () => {
  const user = (i) => JSON.stringify({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const turn = (i, model, input, tools = []) =>
    JSON.stringify({
      step_index: i,
      type: 'PLANNER_RESPONSE',
      model,
      input_tokens: input,
      cache_read_tokens: 0,
      output_tokens: 0,
      tool_calls: tools.map((name) => ({ name })),
    });
  const system = (i, content) => JSON.stringify({ step_index: i, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: `<SYSTEM_MESSAGE>${content}</SYSTEM_MESSAGE>` });
  const checkpoint = (i) =>
    JSON.stringify({ step_index: i, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', output_tokens: 3_000, content: 'summary' });
  const planOff = (i) => system(i, 'Plan mode is off: this turn runs on the execution model.');
  const reviewDue = (i) =>
    system(
      i,
      '[plan review due] The user sent the message above while you were working. Every user message is handled by the planning model, so call `enter_plan_mode` now, with a status report as its reason.',
    );
  const planOn = (i) => system(i, '[plan review] Plan mode is on: this turn runs on the planning model. the execution model handed back with the report below.');
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

  // As recorded in Antigravity: the user writes while Hydrogen works, the
  // harness asks it to hand back, Hydrogen calls enter_plan_mode, Neon plans.
  const res = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, ['exit_plan_mode']),
      planOff(2),
      turn(3, 'gemini-4-hydrogen-high', 32_000, ['run_command']),
      user(4),
      reviewDue(5),
      turn(6, 'gemini-4-hydrogen-high', 32_000, ['enter_plan_mode']),
      planOn(7),
      turn(8, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  assert.deepEqual(res.turns.map((t) => t.delegatedBy), [undefined, 1, 1, undefined]);
  assert.notEqual(res.turns[2].cacheEvent, 'model_switch', 'the hand-back continues the executor\'s own cache series');
  assert.equal(res.plannerModelName, 'Orchestrator (Gemini 4 Neon)');
  assert.equal(res.executorModelName, 'Gemini 4 Hydrogen');
  const d = res.cost.delegation;
  assert.equal(d.executorTurns, 2);
  // 64K on Hydrogen = $0.08, or $0.256 on Neon.
  close(d.executorCost, 0.08);
  close(d.saved, 0.176);

  // The hand-back turn is the executor's even without the harness notice.
  const noNotice = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, ['exit_plan_mode']),
      turn(2, 'gemini-4-hydrogen-high', 32_000, ['run_command']),
      user(3),
      turn(4, 'gemini-4-hydrogen-high', 32_000, ['enter_plan_mode']),
      turn(5, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  assert.deepEqual(noNotice.turns.map((t) => t.delegatedBy), [undefined, 1, 1, undefined]);
  assert.equal(noNotice.cost.delegation.executorTurns, 2);

  // User input after the executor finished goes straight to the planner.
  const direct = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, ['exit_plan_mode']),
      turn(2, 'gemini-4-hydrogen-high', 32_000),
      user(3),
      turn(4, 'gemini-4-neon-high', 10_000, ['exit_plan_mode']),
      planOff(5),
      turn(6, 'gemini-4-hydrogen-high', 32_000),
    ].join('\n'),
  );
  assert.deepEqual(direct.turns.map((t) => t.delegatedBy), [undefined, 1, undefined, 3]);
  assert.equal(direct.cost.delegation.executorTurns, 2);
  assert.deepEqual(direct.cost.delegation.orchestrators, ['Orchestrator (Gemini 4 Neon)']);

  // A hand-back request that a compaction and another message overtake:
  // the planner takes the next turn.
  const overtaken = parseTranscript(
    [
      user(0),
      turn(1, 'gemini-4-neon-high', 10_000, ['exit_plan_mode']),
      turn(2, 'gemini-4-hydrogen-high', 32_000, ['run_command']),
      user(3),
      reviewDue(4),
      checkpoint(5),
      user(6),
      turn(7, 'gemini-4-neon-high', 10_000),
    ].join('\n'),
  );
  assert.deepEqual(overtaken.turns.map((t) => t.delegatedBy), [undefined, 1, undefined]);
  assert.equal(overtaken.cost.delegation.executorTurns, 1);
});

test('a small same-model drop served from cache is not a compaction and keeps the growth window', () => {
  const user = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' });
  const step = (i, input, cached) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', input_tokens: input, cache_read_tokens: cached, output_tokens: 50 });
  // 100K, 110K, 120K, then a dip to 117K almost entirely from cache, then 130K, 140K.
  const res = parseTranscript(
    [user, step(1, 100_000, 0), step(2, 10_000, 100_000), step(3, 10_000, 110_000), step(4, 1_000, 116_000), step(5, 14_000, 116_000), step(6, 10_000, 130_000)].join('\n'),
  );
  const dip = res.turns[3];
  assert.ok(dip.deltaTokens < 0);
  assert.equal(dip.compacted, false);
  assert.notEqual(dip.cacheEvent, 'compacted');
  assert.equal(dip.compaction, undefined);
  assert.equal(res.compactionCount, 0);
  assert.equal(res.growth.turnsSinceCompact, 6, 'growth history survives the dip');
  assert.equal(res.growth.models[0].sampleTurns, 5);
  assert.equal(res.growth.models[0].perTurn, 10_000);

  // A large drop is a compaction even with the short new prefix cached, and starts a new window.
  const big = parseTranscript([user, step(1, 100_000, 0), step(2, 10_000, 100_000), step(3, 5_000, 20_000), step(4, 5_000, 25_000)].join('\n'));
  assert.equal(big.turns[2].compacted, true);
  assert.equal(big.turns[2].cacheEvent, 'compacted');
  assert.equal(big.growth.turnsSinceCompact, 2);
  assert.deepEqual(big.growth.models[0], { modelName: 'Gemini 4 Hydrogen', contextTokens: 30_000, perTurn: 5_000, sampleTurns: 1 });

});

test('a small dip after the cache expires is a cache miss, not a compaction', () => {
  const user = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi', created_at: '2026-12-06T10:00:00Z' });
  const at = (min) => new Date(Date.parse('2026-12-06T10:00:10Z') + min * 60_000).toISOString();
  const step = (i, min, input, cached) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(min), model: 'gemini-4-hydrogen-high', input_tokens: input, cache_read_tokens: cached, output_tokens: 50 });
  // 70K..130K a minute apart, then after a ten-minute idle gap 128K with nothing cached.
  const lines = [user, step(1, 0, 70_000, 0)];
  for (let k = 1; k < 7; k++) lines.push(step(k + 1, k, 10_000, 60_000 + k * 10_000));
  lines.push(step(8, 16, 128_000, 0));
  const res = parseTranscript(lines.join('\n'));
  const dip = res.turns[7];
  assert.equal(dip.deltaTokens, -2_000);
  assert.equal(dip.compacted, false);
  assert.equal(dip.compaction, undefined);
  assert.ok(['ttl_expired', 'likely_ttl_expired', 'cache_miss', 'cache_evicted'].includes(dip.cacheEvent), dip.cacheEvent);
  assert.equal(res.compactionCount, 0);
  assert.equal(res.growth.turnsSinceCompact, 8, 'growth history survives the dip');
  assert.equal(res.growth.models[0].perTurn, 10_000);
});

test('a failed request with no token counts keeps the last measured context and is not a compaction', () => {
  const user = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi', created_at: '2026-12-06T10:00:00Z' });
  const at = (sec) => new Date(Date.parse('2026-12-06T10:00:00Z') + sec * 1000).toISOString();
  const step = (i, sec, input, cached, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(sec), model: 'gemini-4-hydrogen-high', input_tokens: input, cache_read_tokens: cached, output_tokens: 50, ...extra });
  const failed = (i, sec, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', status: 'ERROR', created_at: at(sec), model: 'gemini-4-neon-high', input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, ...extra });
  const error = (i, sec) => JSON.stringify({ step_index: i, type: 'ERROR_MESSAGE', created_at: at(sec), content: 'model request failed' });

  // 60K, 82K, then a failed request logged with zero token counts.
  const head = [user, step(1, 10, 60_000, 0), step(2, 20, 22_000, 60_000), failed(3, 30), error(4, 31)];
  const res = parseTranscript(head.join('\n'));
  assert.equal(res.currentContext, 82_000, 'Overview keeps the last measured context');
  assert.equal(res.turns.length, 2, 'the failed request is not a turn');
  assert.ok(res.turns.every((t) => !t.compacted && !t.compaction && t.cacheEvent !== 'compacted'));
  assert.equal(res.compactionCount, 0);
  assert.equal(res.rawModel, 'gemini-4-hydrogen-high', 'the failed model does not become the active one');

  // The retry measures against the 82K before the failure: growth, not a rebound from zero.
  const retried = parseTranscript([...head, step(5, 40, 2_000, 82_000)].join('\n'));
  const retry = retried.turns[2];
  assert.equal(retried.turns.length, 3);
  assert.equal(retry.deltaTokens, 2_000);
  assert.equal(retry.compacted, false);
  assert.equal(retry.cacheEvent, null);
  assert.equal(retried.currentContext, 84_000);
  assert.equal(retried.growth.turnsSinceCompact, 3, 'growth history survives the failure');

  // Missing token fields or a request still marked DONE are just as unmeasured.
  for (const variant of [failed(3, 30, { status: 'DONE' }), failed(3, 30, { input_tokens: null, cache_read_tokens: undefined })]) {
    const v = parseTranscript([user, step(1, 10, 60_000, 0), step(2, 20, 22_000, 60_000), variant].join('\n'));
    assert.equal(v.currentContext, 82_000);
    assert.equal(v.turns.length, 2);
    assert.ok(v.turns.every((t) => !t.compacted));
  }

  // A checkpoint is still evidence of a compaction, whatever fails around it.
  const checkpoint = JSON.stringify({ step_index: 5, type: 'CHECKPOINT', status: 'DONE', created_at: at(35), output_tokens: 4_000 });
  const compacted = parseTranscript([...head, checkpoint, failed(6, 38), step(7, 40, 6_000, 0)].join('\n'));
  assert.equal(compacted.turns.length, 3);
  assert.equal(compacted.turns[2].compacted, true);
  assert.equal(compacted.turns[2].compaction.beforeTokens, 82_000);
  assert.equal(compacted.currentContext, 6_000);
});

test('subagent turn numbers skip failed requests', () => {
  const steps = [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 10_000, cache_read_tokens: 0 },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'ERROR', input_tokens: 0, cache_read_tokens: 0 },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 1_000, cache_read_tokens: 10_000, tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Checker"' } }] },
    { step_index: 3, type: 'TOOL_RESULT', content: '{"conversationId":"0123abcd-0000-0000-0000-000000000000"}' },
  ];
  assert.equal(findSubagentLinks(steps)[0].turn, 2);
  assert.equal(analyzeTranscriptSteps(steps).turns.length, 2);
});

test('parseTranscript reports growth alongside turns', () => {
  const lines = [JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' })];
  for (let i = 0; i < 5; i++) lines.push(plannerStep(i + 1, 'gemini-4-hydrogen-high', 10_000 + i * 3_000));
  const res = parseTranscript(lines.join('\n'));
  assert.deepEqual(res.growth, {
    turnsSinceCompact: 5,
    models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 23_000, perTurn: 3_000, sampleTurns: 4 }],
  });
});

// ---- Dead-weight (reclaimable context) -------------------------------------

/**
 * Build a transcript where each planner turn issues `calls` and the next turn's
 * context grows by exactly the parser's own estimate, so the hog scale is 1.
 * A call's `chars` is the size of its tool result.
 */
function deadWeightTranscript(turns, { checkpointAfter = -1, models = [] } = {}) {
  const lines = [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }];
  let ctx = 10_000;
  let idx = 1;
  let prevCalls = [];
  for (let t = 0; t < turns.length; t++) {
    const calls = turns[t];
    if (t > 0 && t - 1 !== checkpointAfter && turns[t].ctxOverride == null) {
      const resultEst = prevCalls.reduce((a, c) => a + Math.ceil((c.chars || 2) / 3.2), 0);
      const callChars = prevCalls.reduce((a, c) => a + JSON.stringify({ name: c.name, args: c.args }).length, 0);
      ctx += resultEst + Math.ceil(callChars / 3.5);
    }
    if (turns[t].ctxOverride != null) ctx = turns[t].ctxOverride;
    lines.push({
      step_index: idx++,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(Date.parse('2026-12-03T15:00:00Z') + t * 20_000).toISOString(),
      model: models[t] || 'claude-sonnet-4-5',
      input_tokens: 1_000,
      cache_read_tokens: ctx - 1_000,
      output_tokens: 0,
      tool_calls: calls.map((c) => ({ name: c.name, args: c.args })),
    });
    for (const c of calls) {
      lines.push({ step_index: idx++, type: 'GENERIC', content: 'x'.repeat(c.chars || 2) });
    }
    if (t === checkpointAfter) {
      lines.push({ step_index: idx++, type: 'CHECKPOINT', status: 'DONE', content: 's'.repeat(4_000) });
      ctx = 12_000;
    }
    prevCalls = calls;
  }
  return parseTranscript(lines.map((l) => JSON.stringify(l)).join('\n'));
}

const read = (path, chars = 32_000, extra = {}) => ({ name: 'view_file', args: { AbsolutePath: path, ...extra }, chars });
const edit = (path, name = 'replace_file_content') => ({ name, args: { TargetFile: path, ReplacementContent: 'y' } });

test('deadWeight counts an earlier full-file read superseded by a later one as duplicate', () => {
  const res = deadWeightTranscript([[read('/src/app.js')], [read('/src/app.js')], []]);
  const dw = res.deadWeight;
  assert.equal(dw.duplicateCount, 1);
  assert.equal(dw.staleCount, 0);
  assert.equal(dw.staleTokens, 0);
  assert.equal(dw.duplicateTokens, 10_000);
  assert.equal(dw.totalTokens, 10_000);
  // Read lands in T2's context; the re-read that supersedes it lands in T3.
  assert.deepEqual(dw.topItems, [
    { label: 'app.js', detail: '/src/app.js', reason: 'duplicate', tokens: 10_000, count: 1, turns: [2], supersededTurn: 3 },
  ]);
});

test('deadWeight only flags a line-range read when a later read fully covers it', () => {
  const covered = deadWeightTranscript([
    [read('/src/a.js', 6_400, { StartLine: 10, EndLine: 20 })],
    [read('/src/a.js', 6_400, { StartLine: '"1"', EndLine: '"50"' })],
    [],
  ]).deadWeight;
  assert.equal(covered.duplicateCount, 1);
  assert.equal(covered.duplicateTokens, 2_000);

  const partial = deadWeightTranscript([
    [read('/src/a.js', 6_400, { StartLine: 1, EndLine: 50 })],
    [read('/src/a.js', 6_400, { StartLine: 10, EndLine: 80 })],
    [],
  ]).deadWeight;
  assert.equal(partial.totalTokens, 0);

  const fullThenRange = deadWeightTranscript([
    [read('/src/a.js')],
    [read('/src/a.js', 6_400, { StartLine: 1, EndLine: 20 })],
    [],
  ]).deadWeight;
  assert.equal(fullThenRange.totalTokens, 0);
});

test('deadWeight marks reads followed by an edit of the same normalized path as stale', () => {
  const res = deadWeightTranscript([
    [read('C:\\Repo\\Src\\parser.mjs')],
    [edit('c:/repo/src/parser.mjs', 'multi_replace_file_content'), read('/other.js', 3_200)],
    [],
  ]);
  const dw = res.deadWeight;
  assert.equal(dw.staleCount, 1);
  assert.equal(dw.staleTokens, 10_000);
  assert.equal(dw.duplicateTokens, 0);
  assert.deepEqual(dw.topItems[0], {
    label: 'parser.mjs',
    detail: 'C:\\Repo\\Src\\parser.mjs',
    reason: 'stale',
    tokens: 10_000,
    count: 1,
    turns: [2],
    supersededTurn: 3,
  });
});

test('deadWeight treats edits in the latest turn as making earlier reads stale', () => {
  const dw = deadWeightTranscript([[read('/src/app.js')], [edit('/src/app.js', 'write_file')]]).deadWeight;
  assert.equal(dw.staleCount, 1);
  assert.equal(dw.staleTokens, 10_000);
  assert.deepEqual(dw.topItems[0].turns, [2]);
  assert.equal(dw.topItems[0].supersededTurn, null, 'edited after the latest turn');
});

test('deadWeight never double-counts a read that is both duplicated and later edited', () => {
  const dw = deadWeightTranscript([
    [read('/src/app.js')],
    [read('/src/app.js')],
    [edit('/src/app.js', 'edit_file')],
    [],
  ]).deadWeight;
  assert.equal(dw.duplicateCount, 1);
  assert.equal(dw.staleCount, 1);
  assert.equal(dw.duplicateTokens, 10_000);
  assert.equal(dw.staleTokens, 10_000);
  assert.equal(dw.totalTokens, 20_000);
  assert.equal(dw.topItems.length, 2);
  const dup = dw.topItems.find((i) => i.reason === 'duplicate');
  const stale = dw.topItems.find((i) => i.reason === 'stale');
  assert.deepEqual([dup.turns, dup.supersededTurn], [[2], 3]);
  assert.deepEqual([stale.turns, stale.supersededTurn], [[3], 4]);
});

test('deadWeight resets after a compaction checkpoint', () => {
  const dw = deadWeightTranscript([[read('/src/app.js')], [read('/src/app.js')], [], []], { checkpointAfter: 2 })
    .deadWeight;
  assert.equal(dw.totalTokens, 0);
  assert.equal(dw.duplicateCount, 0);
  assert.deepEqual(dw.topItems, []);
});

test('deadWeight is capped at the files bucket and preserves live reads proportional share', () => {
  const res = deadWeightTranscript(
    [[read('/src/app.js')], [read('/src/app.js'), read('/src/live.js')], Object.assign([], { ctxOverride: 15_000 })],
    { models: ['claude-sonnet-4-5', 'claude-sonnet-4-5', 'gemini-2.5-pro'] },
  );
  assert.equal(res.turns[2].compacted, false);
  assert.ok(res.breakdown.files < 10_000);
  assert.ok(res.deadWeight.totalTokens > 0);
  assert.ok(res.deadWeight.totalTokens < res.breakdown.files, 'live reads keep their share of files bucket');
  assert.ok(res.deadWeight.topItems.every((i) => i.tokens <= res.breakdown.files));
});

test('deadWeight is empty for a transcript without superseded reads', () => {
  const dw = deadWeightTranscript([[read('/a.js'), read('/b.js')], []]).deadWeight;
  assert.deepEqual(dw, {
    totalTokens: 0,
    staleTokens: 0,
    staleCount: 0,
    duplicateTokens: 0,
    duplicateCount: 0,
    topItems: [],
  });
});

test('listRecentConversations keeps a newer subagent transcript out of Auto selection', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-subsel-'));
  try {
    const appDir = join(root, 'antigravity');
    const parent = 'aaaaaaaa-1111-2222-3333-444444444444';
    const child = 'bbbbbbbb-1111-2222-3333-444444444444';
    const other = 'cccccccc-1111-2222-3333-444444444444';
    const file = (id) => {
      const dir = join(appDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      return join(dir, 'transcript.jsonl');
    };
    const write = (id, steps, at) => {
      const f = file(id);
      writeFileSync(f, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
      utimesSync(f, at, at);
    };
    write(other, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'old' }], new Date('2026-12-03T09:00:00Z'));
    write(
      parent,
      [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'parent' },
        { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 500_000, cache_read_tokens: 0, tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Checker' } }] },
        { step_index: 2, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{ "conversationId": "${child}" }` },
      ],
      new Date('2026-12-03T10:00:00Z'),
    );
    write(child, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'child' }], new Date('2026-12-03T11:00:00Z'));

    assert.deepEqual(listRecentConversations({ appDataDirs: [appDir], limit: 1 }).map((c) => c.id), [parent]);
    assert.deepEqual(listRecentConversations({ appDataDirs: [appDir] }).map((c) => c.id), [parent, other]);
    const all = listRecentConversations({ appDataDirs: [appDir], excludeSubagents: false });
    assert.deepEqual(all.map((c) => [c.id, c.isSubagent]), [[child, true], [parent, false], [other, false]]);

    // A transcript that spawns nothing still lists as a normal session.
    readContextSnapshot(parent, { appDataDirs: [appDir], pricing: {} });
    assert.deepEqual(listRecentConversations({ appDataDirs: [appDir], limit: 1 }).map((c) => c.id), [parent], 'reuses the cached snapshot');
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a parent with more newer subagents than the scan limit still keeps Auto selection', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-manykids-'));
  try {
    const appDir = join(root, 'antigravity');
    const parent = 'aaaaaaaa-1111-2222-3333-444444444444';
    const kids = Array.from({ length: 45 }, (_, i) => `${(0xb0000000 + i).toString(16)}-1111-2222-3333-444444444444`);
    const file = (id) => {
      const dir = join(appDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      return join(dir, 'transcript.jsonl');
    };
    const steps = [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'parent' }];
    for (const id of kids) {
      steps.push({ step_index: steps.length, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 0, tool_calls: [{ name: 'invoke_subagent', args: { Role: 'R' } }] });
      steps.push({ step_index: steps.length, type: 'GENERIC', status: 'DONE', content: `{ "conversationId": "${id}" }` });
    }
    writeFileSync(file(parent), steps.map((x) => JSON.stringify(x)).join('\n') + '\n');
    const t0 = Date.parse('2026-12-03T10:00:00Z');
    utimesSync(file(parent), new Date(t0), new Date(t0));
    // The parent is followed while it spawns them...
    assert.deepEqual(listRecentConversations({ appDataDirs: [appDir], limit: 1 }).map((c) => c.id), [parent]);
    // ...then all 45 children write after it, pushing it past the 40-transcript scan.
    kids.forEach((id, i) => {
      writeFileSync(file(id), JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'child' }) + '\n');
      const at = new Date(t0 + (i + 1) * 1000);
      utimesSync(file(id), at, at);
    });
    assert.deepEqual(listRecentConversations({ appDataDirs: [appDir], limit: 1 }).map((c) => c.id), [parent]);
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a subagent is known by the message that opens its transcript, with no parent in sight', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-opener-'));
  try {
    const appDir = join(root, 'antigravity');
    const parent = 'aaaaaaaa-1111-2222-3333-444444444444'; // its transcript is not on disk
    const child = 'bbbbbbbb-1111-2222-3333-444444444444';
    const quoting = 'cccccccc-1111-2222-3333-444444444444';
    const systemOpened = 'dddddddd-1111-2222-3333-444444444444';
    const plain = 'eeeeeeee-1111-2222-3333-444444444444';
    const header = (sender) => `[Message] timestamp=2026-12-03T10:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=Check it`;
    const systemMessage = (sender) => ({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n${header(sender)}\n</SYSTEM_MESSAGE>`,
    });
    const write = (id, steps, minute) => {
      const dir = join(appDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const f = join(dir, 'transcript.jsonl');
      writeFileSync(f, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
      const at = new Date(Date.parse('2026-12-03T10:00:00Z') + minute * 60_000);
      utimesSync(f, at, at);
    };
    write(plain, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'plain' }], 0);
    write(systemOpened, [systemMessage('system')], 1);
    // A user pasting a subagent's header is still a user starting a session.
    write(quoting, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: header(parent) }], 2);
    write(child, [systemMessage(parent), { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 0 }], 3);

    assert.deepEqual(listRecentConversations({ appDataDirs: [appDir] }).map((c) => c.id), [quoting, systemOpened, plain]);
    assert.deepEqual(
      listRecentConversations({ appDataDirs: [appDir], excludeSubagents: false }).map((c) => [c.id, c.isSubagent]),
      [[child, true], [quoting, false], [systemOpened, false], [plain, false]],
    );
    assert.deepEqual([...iterateRecentConversations({ appDataDirs: [appDir] })].map((c) => c.id), [quoting, systemOpened, plain]);
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});

test('subagent rollups past the cap report how many children the totals cover', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-subcap-'));
  try {
    const appDir = join(root, 'antigravity');
    const parent = 'aaaaaaaa-1111-2222-3333-444444444444';
    const kids = Array.from({ length: 25 }, (_, i) => `${(0xb0000000 + i).toString(16)}-1111-2222-3333-444444444444`);
    const dir = (id) => {
      const d = join(appDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(d, { recursive: true });
      return d;
    };
    const steps = [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }];
    kids.forEach((id, i) => {
      steps.push({ step_index: steps.length, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 0, tool_calls: [{ name: 'invoke_subagent', args: { Role: `R${i}` } }] });
      steps.push({ step_index: steps.length, type: 'GENERIC', status: 'DONE', content: `{ "conversationId": "${id}" }` });
      writeFileSync(
        join(dir(id), 'transcript.jsonl'),
        JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-3.8-flash-high', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
      );
    });
    writeFileSync(join(dir(parent), 'transcript_full.jsonl'), steps.map((s) => JSON.stringify(s)).join('\n') + '\n');

    const sub = readContextSnapshot(parent, { appDataDirs: [appDir], pricing: {} }).subagents;
    assert.equal(sub.count, 25);
    assert.equal(sub.shown, 24);
    assert.equal(sub.truncated, true);
    assert.equal(sub.items.length, 24);
    assert.equal(sub.inputTokens, 240_000, 'totals cover the shown children only');
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an idle session picks up new and grown sibling sessions on a forced refresh or after the scan TTL', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-sibfresh-'));
  try {
    const appDir = join(root, 'antigravity');
    const active = 'aaaaaaaa-0000-0000-0000-000000000001';
    const file = (id) => {
      const dir = join(appDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      return join(dir, 'transcript.jsonl');
    };
    const t0 = Date.parse('2026-12-03T10:00:00Z');
    // Warm cache hits 60s apart on one model: each gap is a TTL observation.
    const session = (turns, from = 0) =>
      Array.from({ length: turns }, (_, i) => ({
        step_index: from + i,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + (from + i) * 60_000).toISOString(),
        model: 'gemini-4-hydrogen-high',
        input_tokens: 1_000,
        cache_read_tokens: 20_000 + (from + i) * 1_000,
        output_tokens: 100,
      }));
    const write = (id, steps, append = false) => {
      const body = steps.map((x) => JSON.stringify(x)).join('\n') + '\n';
      if (append) appendFileSync(file(id), body);
      else writeFileSync(file(id), body);
    };
    write(active, session(3));
    const samples = (snap) => snap.cache.ttl.sampleCount;
    let now = Date.now();

    const first = readContextSnapshot(active, { appDataDirs: [appDir], pricing: {}, nowMs: now });
    assert.equal(samples(first), 2);
    assert.equal(readContextSnapshot(active, { etag: first.etag, appDataDirs: [appDir], pricing: {}, nowMs: now }).unchanged, true);

    // A new sibling session: the idle session's ETag changes and it learns from it.
    const sib = 'bbbbbbbb-0000-0000-0000-000000000002';
    write(sib, session(4));
    const withSib = readContextSnapshot(active, { etag: first.etag, appDataDirs: [appDir], pricing: {}, nowMs: now });
    assert.notEqual(withSib.unchanged, true, 'new sibling changes the ETag');
    assert.equal(samples(withSib), 2 + 3);

    // The sibling grows. Within the scan TTL a normal poll may serve the cached scan...
    write(sib, session(2, 4), true);
    assert.equal(readContextSnapshot(active, { etag: withSib.etag, appDataDirs: [appDir], pricing: {}, nowMs: now }).unchanged, true);
    // ...but a forced refresh re-lists siblings right away.
    const forced = readContextSnapshot(active, { etag: '', appDataDirs: [appDir], pricing: {}, nowMs: now });
    assert.equal(samples(forced), 2 + 5);
    assert.notEqual(forced.etag, withSib.etag);

    // Grows again: picked up by an ordinary poll once the scan TTL has passed.
    write(sib, session(2, 6), true);
    assert.equal(readContextSnapshot(active, { etag: forced.etag, appDataDirs: [appDir], pricing: {}, nowMs: now }).unchanged, true);
    now += 61_000;
    const later = readContextSnapshot(active, { etag: forced.etag, appDataDirs: [appDir], pricing: {}, nowMs: now });
    assert.notEqual(later.unchanged, true, 'post-TTL poll sees the grown sibling');
    assert.equal(samples(later), 2 + 7);
    assert.equal(readContextSnapshot(active, { etag: later.etag, appDataDirs: [appDir], pricing: {}, nowMs: now }).unchanged, true);
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cross-session learning keeps older long sessions when short runs fill the recent window', () => {
  const KB = 1024;
  // Newest first: 6 short one-shot runs, then long sessions that compacted.
  const c = (id, kb) => ({ id, size: kb * KB });
  const list = [c('s1', 2), c('s2', 50), c('L1', 900), c('s3', 1), c('s4', 120), c('s5', 60), c('L2', 700), c('s6', 3), c('L3', 2000), c('s7', 1)];
  const ids = (opts) => selectLearningCandidates(list, { largeBytes: 256 * KB, ...opts }).map((x) => x.id);
  // The 4 most recent of any size, plus older large ones until 4 large are in.
  assert.deepEqual(ids({ limit: 4 }), ['s1', 's2', 'L1', 's3', 'L2', 'L3']);
  // Enough room: everything recent is kept, in order.
  assert.deepEqual(ids({ limit: 20 }), list.map((x) => x.id));
  assert.deepEqual(ids({ limit: 2 }), ['s1', 's2', 'L1', 'L2'], 'stops once 2 large ones are in');
  assert.deepEqual(selectLearningCandidates([]), []);
});
