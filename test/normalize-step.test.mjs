import test from 'node:test';
import assert from 'node:assert/strict';
import { clearParserCaches, normalizeStep, parseTranscript, stepFieldDrops } from '../sidecars/context_monitor/parser.mjs';
import { pendingToolOutputs } from '../hooks/context-hooks.mjs';

test('normalizeStep passes a well-formed step through as the same object', () => {
  const step = {
    step_index: 3,
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-neon-high',
    input_tokens: 1200,
    cache_read_tokens: 0,
    output_tokens: 40,
    created_at: null,
    tool_calls: [{ name: 'view_file', args: { AbsolutePath: '/a.mjs' } }],
    something_new: { kept: true },
  };
  assert.equal(normalizeStep(step), step);
});

test('a line that is JSON but not an object becomes an empty step and is counted', () => {
  clearParserCaches();
  const values = [null, 'PLANNER_RESPONSE', 42, true, [], [{ type: 'PLANNER_RESPONSE' }]];
  for (const v of values) {
    assert.deepEqual(normalizeStep(v), {}, JSON.stringify(v));
  }
  assert.deepEqual(stepFieldDrops(), { step: values.length });
  clearParserCaches();
});

test('normalizeStep drops known fields of the wrong type, keeps the rest, and counts each drop', () => {
  clearParserCaches();
  const raw = {
    step_index: '7',
    type: 'PLANNER_RESPONSE',
    model: { id: 'gemini-4-neon-high' },
    input_tokens: '18500',
    cache_read_tokens: Number.NaN,
    output_tokens: 12,
    status: 1,
    tool_calls: [{ name: 'view_file' }, 'view_file', null, { name: 7, args: { a: 1 } }, ['x']],
    extra: 'kept',
  };
  const snapshot = structuredClone(raw);
  const step = normalizeStep(raw);
  assert.deepEqual(step, {
    type: 'PLANNER_RESPONSE',
    output_tokens: 12,
    // Each bad call keeps its slot, so later results still pair with their calls.
    tool_calls: [{ name: 'view_file' }, {}, {}, { args: { a: 1 } }, {}],
    extra: 'kept',
  });
  assert.deepEqual(raw, snapshot, 'the parsed object is not changed');
  assert.deepEqual(stepFieldDrops(), {
    step_index: 1,
    model: 1,
    input_tokens: 1,
    cache_read_tokens: 1,
    status: 1,
    'tool_calls[]': 1,
  });

  assert.deepEqual(normalizeStep({ type: 'PLANNER_RESPONSE', tool_calls: 'view_file' }), { type: 'PLANNER_RESPONSE' });
  assert.equal(stepFieldDrops().tool_calls, 1);
  clearParserCaches();
  assert.deepEqual(stepFieldDrops(), {});
});

test('a bad tool call keeps its slot, so results still pair with their calls by position', () => {
  const child = 'cccccccc-1111-2222-3333-444444444444';
  const lines = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 50,
      tool_calls: [null, { name: 'view_file', args: { AbsolutePath: '/a.mjs' } }, { name: 'invoke_subagent', args: { Role: 'Checker' } }],
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'not a call' },
    { step_index: 3, type: 'VIEW_FILE', status: 'DONE', content: 'x'.repeat(3200) },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{ "conversationId": "${child}" }` },
  ];
  const res = parseTranscript(lines.map((s) => JSON.stringify(s)).join('\n'), 4096);
  assert.deepEqual(
    res.subagentLinks.map((l) => [l.id, l.role]),
    [[child, 'Checker']],
    'the child session is still linked to its invoke_subagent call',
  );
  const steps = lines.map((s) => normalizeStep(s));
  assert.deepEqual(
    pendingToolOutputs(steps).map((o) => o.name),
    ['', 'view_file', 'invoke_subagent'],
    'the file output is attributed to view_file',
  );
});

test('a model that is not a string reads as absent: the turn keeps the session model', () => {
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 50 }),
      JSON.stringify([{ type: 'PLANNER_RESPONSE', input_tokens: 99_000 }]),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', model: { id: 'x' }, input_tokens: 500, cache_read_tokens: 10_000, output_tokens: 50 }),
    ].join('\n'),
    1024,
  );
  assert.equal(res.turnCount, 2, 'the JSON array line is not a turn');
  assert.deepEqual(
    res.turns.map((t) => t.model),
    ['gemini-4-neon-high', 'gemini-4-neon-high'],
  );
  // Read as given, the object model was a "different model" and the turn a model_switch.
  assert.equal(res.turns[1].cacheEvent, null);
  assert.equal(res.modelName, 'Gemini 4 Neon');
  assert.equal(res.currentContext, 10_500);
});

test('a JSON array line keeps its result slot, so later results pair with the right calls', () => {
  const child = 'dddddddd-1111-2222-3333-444444444444';
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 50,
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: '/a.mjs' } }, { name: 'invoke_subagent', args: { Role: 'Checker' } }],
    }),
    JSON.stringify([{ type: 'VIEW_FILE', content: 'the first result, logged as an array' }]),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{ "conversationId": "${child}" }` }),
  ];
  const res = parseTranscript(lines.join('\n'), 4096);
  assert.deepEqual(
    res.subagentLinks.map((l) => l.id),
    [child],
  );
});

test('a turn with no usable model runs its own phase\'s model, not the other phase\'s', () => {
  const turn = (i, model, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: 10_000 + i, cache_read_tokens: 0, output_tokens: 10, ...extra });
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }),
      turn(1, 'gemini-4-neon-high', { tool_calls: [{ name: 'exit_plan_mode' }] }),
      JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'plan approved' }),
      // The executor hands back to the planner...
      turn(3, 'gemini-4-hydrogen-high', { tool_calls: [{ name: 'enter_plan_mode' }] }),
      // ...whose next turn has a model that is not a string.
      turn(4, { id: 'gemini-4-neon-high' }),
    ].join('\n'),
  );
  assert.deepEqual(
    res.turns.map((t) => t.model),
    ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-4-neon-high'],
  );
  // The session's active model follows: the pane picks the cache profile by it.
  assert.equal(res.rawModel, 'gemini-4-neon-high');
});
