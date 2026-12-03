import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTool,
  describeToolCall,
  formatHeaderModelName,
  formatModelName,
  inferModelContextLimit,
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
    bd.thinking +
    bd.assistant +
    bd.userMessages
  );
}

test('formatModelName formats common model identifiers cleanly', () => {
  assert.equal(formatModelName('gemini-4-neon-high'), 'Gemini 4 Neon');
  assert.equal(formatModelName('gemini-4-hydrogen-high'), 'Gemini 4 Hydrogen');
  assert.equal(formatModelName('gemini-2.5-pro'), 'Gemini 2.5 Pro');
  assert.equal(formatModelName('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(formatModelName('gpt-4o'), 'GPT 4o');
  assert.equal(formatModelName(''), '');
});

test('formatHeaderModelName handles single-model and orchestrator pairs', () => {
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'gemini-4-hydrogen-high'),
    'Gemini 4 Neon · Hydrogen',
  );
  assert.equal(
    formatHeaderModelName('gemini-4-neon-high', 'claude-sonnet-4-5'),
    'Gemini 4 Neon · Claude Sonnet 4.5',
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
  assert.equal(res.modelName, 'Gemini 4 Neon · Hydrogen');
  assert.equal(res.turns[0].modelName, 'Gemini 4 Neon');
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
