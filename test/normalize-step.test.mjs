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

test('normalizeStep rejects anything but a JSON object', () => {
  for (const v of [null, undefined, 'PLANNER_RESPONSE', 42, true, [], [{ type: 'PLANNER_RESPONSE' }]]) {
    assert.equal(normalizeStep(v), null, JSON.stringify(v));
  }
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
  assert.equal(res.turnCount, 2, 'the JSON array line is not a step');
  assert.deepEqual(
    res.turns.map((t) => t.model),
    ['gemini-4-neon-high', 'gemini-4-neon-high'],
  );
  // Read as given, the object model was a "different model" and the turn a model_switch.
  assert.equal(res.turns[1].cacheEvent, null);
  assert.equal(res.modelName, 'Gemini 4 Neon');
  assert.equal(res.currentContext, 10_500);
});
