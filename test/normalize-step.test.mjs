import test from 'node:test';
import assert from 'node:assert/strict';
import { clearParserCaches } from '../sidecars/context_monitor/parser/state.mjs';
import { normalizeStep, stepFieldDrops } from '../sidecars/context_monitor/parser/transcript.mjs';
import { parseTranscript } from '../sidecars/context_monitor/parser/analyze.mjs';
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

test('a line that is not an object keeps the place it had: arrays as empty steps, other values skipped', () => {
  clearParserCaches();
  for (const v of [[], [{ type: 'PLANNER_RESPONSE' }]]) {
    assert.deepEqual(normalizeStep(v), {}, JSON.stringify(v));
  }
  for (const v of [null, 'PLANNER_RESPONSE', 42, true]) {
    assert.equal(normalizeStep(v), null, JSON.stringify(v));
  }
  assert.deepEqual(stepFieldDrops(), { step: 6 });
  clearParserCaches();
});

test('a stray null line changes nothing: a subagent result after it still links the child', () => {
  const child = 'eeeeeeee-1111-2222-3333-444444444444';
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi', created_at: '2026-12-01T10:00:00Z' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 50,
      created_at: '2026-12-01T10:00:01Z',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Checker' } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T10:00:50Z', content: `Created the following subagent:\n{ "conversationId": "${child}" }` }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 500, cache_read_tokens: 10_000, output_tokens: 20, created_at: '2026-12-01T10:00:51Z' }),
  ];
  const withNull = [lines[0], lines[1], 'null', lines[2], lines[3]];
  const res = parseTranscript(withNull.join('\n'), 4096);
  assert.deepEqual(res.subagentLinks.map((l) => l.id), [child]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(res)),
    JSON.parse(JSON.stringify(parseTranscript(lines.join('\n'), 4096))),
    'the same analysis, timing and TTL learning included',
  );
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

test('the first executor turn with no usable model stays unknown, not the planner\'s', () => {
  const turn = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 10, ...extra });
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }),
      turn(1, 'gemini-4-neon-high', 120_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'plan approved' }),
      turn(3, { id: 'gemini-4-hydrogen-high' }, 30_000),
    ].join('\n'),
  );
  assert.equal(res.turns.length, 2);
  assert.notEqual(res.turns[1].model, 'gemini-4-neon-high', 'not billed as the planner');
  assert.ok(!res.turns[1].compacted, 'the smaller executor context is not a compaction');
  assert.equal(res.compactionCount, 0);
  assert.equal(res.rawModel, 'gemini-4-neon-high', 'the last known model stays the active one');
});

test('an executor turn with an unknown model is compared as its own model, not the planner\'s', () => {
  const turn = (i, model, input, cached, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: cached, output_tokens: 10, ...extra });
  const user = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  const approved = (i) => JSON.stringify({ step_index: i, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'plan approved' });

  // The planner returning after an unknown executor is compared with its own
  // last context (20K), not the executor's 120K: no compaction.
  const back = parseTranscript(
    [
      user,
      turn(1, 'gemini-4-neon-high', 20_000, 0, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      approved(2),
      turn(3, { id: 'x' }, 120_000, 0, { tool_calls: [{ name: 'enter_plan_mode' }] }),
      turn(4, 'gemini-4-neon-high', 1_000, 20_000),
    ].join('\n'),
  );
  assert.equal(back.compactionCount, 0);
  assert.deepEqual(back.turns.map((t) => Boolean(t.compacted)), [false, false, false]);

  // Consecutive unknown executor turns: only the hand-off is a model switch.
  const exec = parseTranscript(
    [
      user,
      turn(1, 'gemini-4-neon-high', 20_000, 0, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      approved(2),
      turn(3, { id: 'x' }, 30_000, 0),
      turn(4, { id: 'x' }, 1_000, 30_000),
    ].join('\n'),
  );
  assert.deepEqual(exec.turns.map((t) => t.cacheEvent), [null, 'model_switch', null]);
});

test('unknown planner and executor models keep separate last contexts', () => {
  const turn = (i, model, input, cached, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: cached, output_tokens: 10, ...extra });
  // An unknown planner at 120K, the planner labeled at 90K, then an unknown
  // executor at 70K: the executor has no earlier context of its own, so its
  // first turn is not a 120K → 70K compaction of the planner's unknown model.
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }),
      turn(1, { id: 'x' }, 120_000, 0),
      turn(2, 'gemini-4-neon-high', 1_000, 89_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'plan approved' }),
      turn(4, { id: 'y' }, 70_000, 0),
    ].join('\n'),
  );
  assert.equal(res.turns.length, 3);
  assert.deepEqual(res.turns.map((t) => Boolean(t.compacted)), [false, false, false]);
  assert.equal(res.compactionCount, 0);
});

test('an unknown first planner is not the executor it hands off to', () => {
  const turn = (i, model, input, extra = {}) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 10, ...extra });
  // No model is known before the hand-off: the executor's smaller context is
  // a model switch (as on main), not a compaction of the planner's 120K.
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }),
      turn(1, { id: 'x' }, 120_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
      JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'plan approved' }),
      turn(3, 'gemini-4-hydrogen-high', 30_000),
    ].join('\n'),
  );
  assert.deepEqual(res.turns.map((t) => [Boolean(t.compacted), t.cacheEvent]), [[false, null], [false, 'model_switch']]);
});

test('a turn naming the model its phase ran unnamed still detects a compaction', () => {
  const turn = (i, model, input) =>
    JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', model, input_tokens: input, cache_read_tokens: 0, output_tokens: 10 });
  // No hand-off between them: as on main, the 120K → 60K shrink is compared
  // with the previous context and is a compaction.
  const res = parseTranscript(
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 120_000, cache_read_tokens: 0, output_tokens: 10 }),
      turn(2, 'gemini-4-neon-high', 60_000),
    ].join('\n'),
  );
  assert.deepEqual(res.turns.map((t) => [Boolean(t.compacted), t.cacheEvent]), [[false, null], [true, 'compacted']]);
});
