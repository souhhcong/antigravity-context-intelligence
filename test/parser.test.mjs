import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyTool,
  describeToolCall,
  extractConversationTitle,
  formatHeaderModelName,
  formatModelName,
  inferModelContextLimit,
  listRecentConversations,
  parseTranscript,
  unquoteArg,
} from '../sidecars/context_monitor/parser.mjs';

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
  assert.equal(formatModelName('gemini-4-neon-high'), 'Orchestrator');
  assert.equal(formatModelName('gemini-4-hydrogen-high'), 'Gemini 4 Hydrogen');
  assert.equal(formatModelName('gemini-2.5-pro'), 'Gemini 2.5 Pro');
  assert.equal(formatModelName('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(formatModelName('gpt-4o'), 'GPT 4o');
  assert.equal(formatModelName(''), '');
});

test('formatHeaderModelName handles single-model and orchestrator pairs', () => {
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'gemini-4-hydrogen-high'),
    'Orchestrator · Gemini 4 Hydrogen',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'claude-sonnet-4-5'),
    'Orchestrator · Claude Sonnet 4.5',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'gemini-4-neon-high'),
    'Orchestrator',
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
  assert.equal(res.modelName, 'Orchestrator');
  assert.equal(res.currentContext, 18500);
  assert.equal(res.cache.lastTurnAt, '2026-12-03T15:04:10Z');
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
  assert.equal(res.modelName, 'Orchestrator · Gemini 4 Hydrogen');
  assert.equal(res.turns[0].modelName, 'Orchestrator');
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
  assert.equal(inferModelContextLimit('gemini-4-hydrogen-high'), 1_000_000);
  assert.equal(inferModelContextLimit('gemini-1.5-pro'), 2_000_000);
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
  assert.equal(res.turns[1].toolCount, 1);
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
  assert.equal(before.cache.models[0].modelName, 'Orchestrator');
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
  assert.equal(afterOneModel.cache.models[0].modelName, 'Orchestrator');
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
