import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatHeaderModelName,
  formatModelName,
  parseTranscript,
} from '../sidecars/context_monitor/parser.mjs';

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

test('parseTranscript handles empty input', () => {
  const res = parseTranscript('', 0);
  assert.equal(res.hasData, false);
  assert.equal(res.currentContext, 0);
  assert.equal(res.turnCount, 0);
});

test('parseTranscript handles single turn with torn trailing line', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hello world' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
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
  assert.equal(
    res.breakdown.toolResults +
      res.breakdown.systemAndTools +
      res.breakdown.modelAndThinking +
      res.breakdown.userMessages,
    res.currentContext,
  );
});

test('parseTranscript preserves exact sum on multi-turn growth and compaction', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 500,
        tool_calls: [{ name: 'exit_plan_mode' }],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'x'.repeat(40000) }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 80000,
        cache_read_tokens: 20000,
        output_tokens: 400,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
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
  assert.equal(
    res.breakdown.toolResults +
      res.breakdown.systemAndTools +
      res.breakdown.modelAndThinking +
      res.breakdown.userMessages,
    25000,
  );
  for (const v of Object.values(res.breakdown)) {
    assert.ok(v >= 0);
  }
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
  assert.equal(
    res.breakdown.toolResults +
      res.breakdown.systemAndTools +
      res.breakdown.modelAndThinking +
      res.breakdown.userMessages,
    130000,
  );
});
