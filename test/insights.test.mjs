import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearParserCaches } from '../sidecars/context_monitor/parser/state.mjs';
import { findSubagentLinks } from '../sidecars/context_monitor/parser/tools.mjs';
import {
  attributeCacheBreak,
  classifyCacheMisses,
  classifyUnattributedMiss,
  describeSystemMessage,
} from '../sidecars/context_monitor/parser/prompt-cache.mjs';
import { COMPACTION_ROI_WINDOW } from '../sidecars/context_monitor/parser/trackers.mjs';
import {
  computeCostSummary,
  loadPricingOverrides,
  normalizePricingOverrides,
  readPricingFile,
  resolveModelPricing,
} from '../sidecars/context_monitor/parser/pricing.mjs';
import { parseTranscript } from '../sidecars/context_monitor/parser/analyze.mjs';
import { loadQuotaOverrides } from '../sidecars/context_monitor/parser/quota.mjs';
import { readContextSnapshot, readDirectTranscriptSnapshot } from '../sidecars/context_monitor/parser/snapshot.mjs';

// Compaction ROI, cache-break attribution, cost and subagent rollups.

const T0 = Date.parse('2026-12-04T10:00:00Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();
const jsonl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

function planner(idx, sec, ctx, extra = {}) {
  return {
    step_index: idx,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: at(sec),
    model: 'gemini-4-hydrogen-high',
    input_tokens: 1_000,
    cache_read_tokens: ctx - 1_000,
    output_tokens: 100,
    ...extra,
  };
}

const view = (path) => ({ name: 'view_file', args: { AbsolutePath: path } });
const editCall = (path) => ({ name: 'replace_file_content', args: { TargetFile: path, ReplacementContent: 'y' } });
const result = (idx, chars = 32_000) => ({ step_index: idx, type: 'GENERIC', status: 'DONE', content: 'x'.repeat(chars) });

/**
 * A session that reads a.js and b.js, compacts with a CHECKPOINT, then:
 * T3 re-reads a.js, T4 reads c.js and a.js again, T5 edits b.js, T6 reads b.js.
 */
function compactionSession({ pendingAtEnd = false } = {}) {
  const lines = [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' }];
  let i = 1;
  const turn = (sec, ctx, calls = []) => {
    lines.push(planner(i++, sec, ctx, { tool_calls: calls }));
    for (let k = 0; k < calls.length; k++) lines.push(result(i++, calls[k].name === 'view_file' ? 32_000 : 10));
  };
  turn(0, 20_000, [view('/repo/a.js'), view('/repo/b.js')]);
  turn(10, 40_100, []);
  lines.push({ step_index: i++, type: 'CHECKPOINT', status: 'DONE', output_tokens: 3_000 });
  if (pendingAtEnd) return parseTranscript(jsonl(lines));
  turn(20, 12_000, [view('/repo/a.js')]);
  // Another spelling of /repo/a.js (on POSIX, /repo\a.js would name another file).
  turn(30, 22_000, [view('/repo/c.js'), view('file:///repo//a.js')]);
  turn(40, 42_000, [editCall('/repo/b.js')]);
  turn(50, 42_100, [view('/repo/b.js')]);
  turn(60, 52_000, []);
  return parseTranscript(jsonl(lines));
}

test('compaction ROI: before → after and files re-read within the window after a CHECKPOINT', () => {
  const res = compactionSession();
  const comp = res.turns[2];
  assert.equal(comp.compacted, true);
  assert.ok(comp.compaction, 'first turn after the checkpoint carries the ROI');
  const c = comp.compaction;
  assert.equal(c.beforeTokens, 40_100);
  assert.equal(c.afterTokens, 12_000);
  // a.js re-read twice (one file, both reads' tokens); c.js is new; b.js was edited first.
  assert.equal(c.reReadFiles, 1);
  assert.deepEqual(c.files, ['a.js']);
  assert.ok(c.reReadTokens >= 15_000 && c.reReadTokens <= 21_000, `re-read tokens ${c.reReadTokens}`);
  assert.equal(c.windowSize, COMPACTION_ROI_WINDOW);
  assert.equal(c.windowTurns, 4);
  // Only the compaction turn carries it.
  assert.equal(res.turns.filter((t) => t.compaction).length, 1);
});

test('compaction ROI: a CHECKPOINT not yet followed by a turn reports before → estimated after', () => {
  const res = compactionSession({ pendingAtEnd: true });
  const last = res.turns[res.turns.length - 1];
  assert.equal(last.isCheckpoint, true);
  assert.equal(last.compaction.pending, true);
  assert.equal(last.compaction.beforeTokens, 40_100);
  assert.equal(last.compaction.afterTokens, last.contextTokens);
});

test('compaction ROI: a same-model context drop counts reads since the last compaction', () => {
  const lines = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
    planner(1, 0, 90_000, { tool_calls: [view('/r/x.py')] }),
    result(2),
    planner(3, 10, 100_000),
    planner(4, 20, 15_000, { tool_calls: [view('/r/x.py')] }),
    result(5),
    planner(6, 30, 25_000),
  ];
  const res = parseTranscript(jsonl(lines));
  const c = res.turns[2].compaction;
  assert.equal(res.turns[2].compacted, true);
  assert.equal(c.beforeTokens, 100_000);
  assert.equal(c.afterTokens, 15_000);
  assert.equal(c.reReadFiles, 1);
  assert.equal(c.windowTurns, 1);
});

test('describeSystemMessage names the harness injections Antigravity sends', () => {
  const wrap = (inner) =>
    `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n${inner}\n</SYSTEM_MESSAGE>`;
  assert.equal(describeSystemMessage(wrap('Reminder: work efficiently. In this turn…')), 'efficiency reminder');
  assert.equal(describeSystemMessage(wrap('Plan mode is off: this turn runs on the execution model.')), 'plan-mode notice');
  assert.equal(
    describeSystemMessage(wrap('[Message] timestamp=2026-12-04T08:18:53Z sender=ed602918-af68-4889-abec-e74e4daa841c/task-545 priority=MESSAGE_PRIORITY_HIGH content=Task id "x"')),
    'background task result',
  );
  assert.equal(
    describeSystemMessage(wrap('[Message] timestamp=2026-12-04T08:18:53Z sender=ed602918-af68-4889-abec-e74e4daa841c priority=MESSAGE_PRIORITY_HIGH content=COMPLETED')),
    'subagent message',
  );
  assert.equal(
    describeSystemMessage(wrap('[Message] timestamp=x sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks are done')),
    'background-task notice',
  );
  assert.equal(describeSystemMessage(wrap('[BROWSER_HOST_FACTS subagent=abc]')), 'browser host facts');
  assert.equal(describeSystemMessage('something else'), 'harness message');
});

test('attributeCacheBreak names the most concrete prefix-breaking event', () => {
  const skill = attributeCacheBreak({ prevToolCalls: [view('/home/u/.gemini/skills/deploy/SKILL.md')] });
  assert.equal(skill.kind, 'skill');
  assert.equal(skill.label, 'Skill loaded: deploy/SKILL.md');

  const tools = attributeCacheBreak({ prevToolCalls: [{ name: 'install_plugin' }, { name: 'call_mcp_tool' }] });
  assert.equal(tools.kind, 'tools');
  assert.match(tools.detail, /install_plugin/);
  assert.doesNotMatch(tools.detail, /call_mcp_tool/);

  const sys = attributeCacheBreak({
    between: [{ type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>' }],
  });
  assert.equal(sys.kind, 'system_message');
  assert.equal(sys.label, 'Harness injection: efficiency reminder');

  const reprompt = attributeCacheBreak({
    between: [{ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 9, content: "<USER_REQUEST>You did not call any tools. You should continue calling tools</USER_REQUEST>" }],
    prevStepIndex: 8,
  });
  assert.equal(reprompt.kind, 'reprompt');

  // A user message numbered before the previous turn: the history was rewound to it.
  const rewind = attributeCacheBreak({
    between: [{ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 79, content: 'try again' }],
    prevStepIndex: 96,
  });
  assert.equal(rewind.kind, 'rewind');
  assert.deepEqual(rewind.others, ['New user message']);

  // Steps logged slightly out of order are not a rewind.
  const reordered = attributeCacheBreak({ between: [{ type: 'GENERIC', step_index: 50 }], prevStepIndex: 53 });
  assert.equal(reordered.kind, 'unknown');
  assert.equal(reordered.label, 'No visible cause');
});

test('prefix_mutated turns carry their cause and busts count causes; harness resets are explained but not busts', () => {
  const lines = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
    planner(1, 0, 50_000, { tool_calls: [view('/u/.gemini/skills/review/SKILL.md')] }),
    result(2, 400),
    // 5s later the whole prefix is re-billed: the skill changed it.
    planner(3, 5, 52_000, { input_tokens: 52_000, cache_read_tokens: 0 }),
    planner(4, 10, 53_000),
    { step_index: 5, type: 'SYSTEM_MESSAGE', created_at: at(14), content: '<SYSTEM_MESSAGE>\nPlan mode is off: run the plan\n</SYSTEM_MESSAGE>' },
    planner(6, 15, 54_000, { input_tokens: 54_000, cache_read_tokens: 0 }),
  ];
  const res = parseTranscript(jsonl(lines));
  assert.equal(res.turns[1].cacheEvent, 'prefix_mutated');
  assert.equal(res.turns[1].cacheBreak.kind, 'skill');
  assert.equal(res.turns[1].cacheBreak.missedTokens, 50_000);
  assert.deepEqual(res.cache.busts.causes, { skill: 1 });
  assert.equal(res.cache.busts.prefixMutated, 1);

  assert.equal(res.turns[3].cacheEvent, null);
  assert.equal(res.turns[3].cacheBreak.kind, 'system_message');
  assert.equal(res.turns[3].cacheBreak.label, 'Harness injection: plan-mode notice');
  assert.equal(res.turns[2].cacheBreak, undefined);
});

test('a cache miss without timestamps is an unknown miss, never a TTL expiry', () => {
  const noTs = (idx, ctx, extra = {}) => {
    const { created_at, ...rest } = planner(idx, 0, ctx, extra);
    return rest;
  };
  const res = parseTranscript(jsonl([noTs(0, 50_000), noTs(1, 52_000, { input_tokens: 52_000, cache_read_tokens: 0 })]));
  assert.equal(res.turns[1].gapMs, null);
  assert.equal(res.turns[1].cacheEvent, 'cache_miss');
  assert.equal(res.cache.busts.unknown, 1);
  assert.equal(res.cache.busts.ttlExpired, 0);
  assert.equal(res.cache.busts.wastedTokens, 50_000);
});

test('a visible prefix mutation after more than 30s is a mutation, not a TTL expiry', () => {
  const res = parseTranscript(
    jsonl([
      planner(0, 0, 50_000, { tool_calls: [view('/u/.gemini/skills/review/SKILL.md')] }),
      result(1, 400),
      planner(2, 90, 52_000, { input_tokens: 52_000, cache_read_tokens: 0 }),
    ]),
  );
  assert.equal(res.turns[1].cacheEvent, 'prefix_mutated');
  assert.equal(res.turns[1].cacheBreak.kind, 'skill');
  assert.equal(res.cache.busts.prefixMutated, 1);
  assert.equal(res.cache.busts.ttlExpired, 0);
  assert.deepEqual(res.cache.busts.causes, { skill: 1 });
});

test('a 60s miss in a session whose 90s gaps hit the cache is an eviction, not a TTL expiry', () => {
  const res = parseTranscript(
    jsonl([
      planner(0, 0, 50_000),
      planner(1, 90, 52_000),
      planner(2, 180, 54_000),
      planner(3, 240, 56_000, { input_tokens: 56_000, cache_read_tokens: 0 }),
    ]),
  );
  assert.equal(res.turns[3].gapMs, 60_000);
  assert.equal(res.turns[3].cacheEvent, 'cache_evicted');
  assert.equal(res.turns[3].cacheBreak, undefined, 'no cause to explain on an unattributed miss');
  assert.equal(res.cache.busts.evicted, 1);
  assert.equal(res.cache.busts.ttlExpired, 0);
  assert.ok(res.cost.lost > 0, 'the re-prefill still costs money');
});

test('a cache drop on a shrunken context counts only the tokens the new request re-sent', () => {
  // 100K cached, then a cold 71K request (no compaction) right after a 60s run.
  const res = parseTranscript(
    jsonl([
      planner(0, 0, 100_000),
      { step_index: 1, type: 'GENERIC', status: 'DONE', created_at: at(60), content: 'x' },
      planner(2, 62, 71_000, { input_tokens: 71_000, cache_read_tokens: 0 }),
    ]),
  );
  assert.equal(res.turns[1].compacted, false);
  assert.equal(res.turns[1].cacheEvent, 'cache_evicted');
  assert.equal(res.turns[1].missedCacheTokens, 71_000);
  assert.equal(res.cache.busts.wastedTokens, 71_000);
  assert.equal(res.cache.survival.selfEvictions.wastedTokens, 71_000);
  const { input, cachedInput } = res.cost.models[0].pricing;
  assert.ok(Math.abs(res.cost.lost - (71_000 * (input - cachedInput)) / 1e6) < 1e-12);

  // A partly cached shrink only re-bills the uncached rest of what was re-sent.
  const partial = parseTranscript(
    jsonl([planner(0, 0, 100_000), planner(1, 5, 80_000, { input_tokens: 65_000, cache_read_tokens: 15_000 })]),
  );
  assert.equal(partial.turns[1].compacted, false);
  assert.equal(partial.turns[1].missedCacheTokens, 65_000);
  assert.equal(partial.cache.busts.wastedTokens, 65_000);
});

test('a visible prefix mutation is kept out of TTL learning and the survival curve', () => {
  const steps = [
    planner(0, 0, 50_000),
    planner(1, 60, 52_000, { tool_calls: [view('/u/.gemini/skills/review/SKILL.md')] }),
    result(2, 400),
    planner(3, 150, 54_000, { input_tokens: 54_000, cache_read_tokens: 0 }),
  ];
  const res = parseTranscript(jsonl(steps));
  assert.equal(res.turns[2].cacheEvent, 'prefix_mutated');
  // Only the warm 60s gap is a TTL sample; the 90s skill-load miss is not a cold one.
  assert.equal(res.cache.ttl.sampleCount, 1);
  assert.equal(res.cache.ttl.coldCount, 0);
  assert.equal(res.cache.survival.misses, 0);
  assert.equal(res.cache.survival.hits, 1);
});

test('unattributed misses are classified against the effective TTL, including a manual override', () => {
  assert.equal(classifyUnattributedMiss(null, 300_000), 'cache_miss');
  assert.equal(classifyUnattributedMiss(400_000, 300_000), 'ttl_expired');
  assert.equal(classifyUnattributedMiss(250_000, 300_000), 'likely_ttl_expired');
  assert.equal(classifyUnattributedMiss(60_000, 300_000), 'cache_evicted');

  const turns = [
    { turn: 1, model: 'gemini-4-hydrogen-high', cacheEvent: null },
    { turn: 2, model: 'gemini-4-hydrogen-high', cacheEvent: 'cache_evicted', missUnattributed: true, gapMs: 90_000 },
    { turn: 3, model: 'gemini-4-hydrogen-high', cacheEvent: 'prefix_mutated', gapMs: 90_000 },
  ];
  const learned = classifyCacheMisses(turns, { prefixMutated: 1, wastedTokens: 9 }, () => ({ ttlMs: 300_000 }));
  assert.equal(learned.turns[1].cacheEvent, 'cache_evicted');
  assert.equal(learned.turns[1].missTtlMs, 300_000);
  assert.equal(learned.turns[1].missTtlSource, 'learned');
  const prior = classifyCacheMisses(turns, {}, () => ({ ttlMs: 300_000, source: 'prior' }));
  assert.equal(prior.turns[1].missTtlSource, 'prior', 'an unlearned default is not called learned');
  // With a 1m manual TTL, the same 90s miss is past the TTL.
  const manual = classifyCacheMisses(turns, { prefixMutated: 1, wastedTokens: 9 }, () => 60_000);
  assert.equal(manual.turns[1].cacheEvent, 'ttl_expired');
  assert.equal(manual.turns[1].missTtlSource, 'manual');
  assert.equal(manual.turns[2], turns[2], 'mutations are left alone');
  assert.deepEqual(manual.busts, { prefixMutated: 1, wastedTokens: 9, ttlExpired: 1, likelyTtlExpired: 0, evicted: 0, unknown: 0 });
  assert.equal(turns[1].cacheEvent, 'cache_evicted', 'input not mutated');
});

test('resolveModelPricing: list prices for Claude, estimates for internal models, overrides win', () => {
  assert.deepEqual(resolveModelPricing('claude-opus-5-5-high'), { input: 4, cachedInput: 0.2, output: 20, source: 'default', estimated: false });
  assert.deepEqual(resolveModelPricing('claude-sonnet-5-5'), { input: 2, cachedInput: 0.1, output: 10, source: 'default', estimated: false });
  assert.equal(resolveModelPricing('claude-sonnet-5-medium').cachedInput, 0.2);
  assert.equal(resolveModelPricing('claude-fable-5-2').input, 8);
  assert.equal(resolveModelPricing('gemini-4-neon-high').estimated, true);
  assert.equal(resolveModelPricing('gemini-4-hydrogen-high').input, 1.25);
  for (const id of ['gemini-4-helium-high', 'gemini-helium-high', 'gemini-helium', 'helium']) {
    assert.deepEqual(
      resolveModelPricing(id),
      resolveModelPricing('gemini-4-hydrogen-high'),
      `${id} has the same pricing as hydrogen`,
    );
  }
  for (const id of ['gemini-4-carbon-high', 'gemini-carbon-high', 'carbon']) {
    assert.deepEqual(
      resolveModelPricing(id),
      { input: 5, cachedInput: 0.5, output: 25, source: 'default', estimated: true },
      `${id} resolves to Carbon pricing`,
    );
  }
  assert.deepEqual(resolveModelPricing('opus-high'), { input: 5, cachedInput: 0.5, output: 25, source: 'default', estimated: true });
  assert.deepEqual(resolveModelPricing('sonnet-high'), { input: 3, cachedInput: 0.3, output: 15, source: 'default', estimated: true });
  assert.equal(resolveModelPricing('mystery-model').estimated, true);

  const overrides = normalizePricingOverrides({
    hydrogen: { input: 1, output: 4 },
    helium: { input: 1, output: 4 },
    carbon: { input: 8, output: 40 },
    'gemini-4-hydrogen': { input: 0.5, cachedInput: 0.05, output: 2 },
    bad: { input: 'x', output: 1 },
    neg: { input: -1, output: 1 },
  });
  assert.deepEqual(Object.keys(overrides).sort(), ['carbon', 'gemini-4-hydrogen', 'helium', 'hydrogen']);
  assert.equal(overrides.hydrogen.cachedInput, 0.1, 'cached defaults to 10% of input');
  assert.deepEqual(resolveModelPricing('gemini-helium-high', overrides), {
    input: 1,
    cachedInput: 0.1,
    output: 4,
    source: 'override',
    estimated: false,
  });
  assert.deepEqual(resolveModelPricing('gemini-4-carbon-high', overrides), {
    input: 8,
    cachedInput: 0.8,
    output: 40,
    source: 'override',
    estimated: false,
  });
  // The longest matching key wins.
  assert.deepEqual(resolveModelPricing('gemini-4-hydrogen-high', overrides), {
    input: 0.5,
    cachedInput: 0.05,
    output: 2,
    source: 'override',
    estimated: false,
  });
});

test('computeCostSummary prices turns, cache savings, drops and the Orchestrator hand-off', () => {
  const t = (turn, model, modelName, newInputTokens, cacheReadTokens, outputTokens, extra = {}) => ({
    turn,
    model,
    modelName,
    newInputTokens,
    cacheReadTokens,
    outputTokens,
    ...extra,
  });
  const turns = [
    t(1, 'gemini-4-neon-high', 'Orchestrator', 1_000_000, 0, 100_000),
    t(2, 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 1_000_000, 2_000_000, 0, { delegatedBy: 1 }),
    t(3, 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 1_000_000, 0, 0, { delegatedBy: 1, cacheEvent: 'ttl_expired', missedCacheTokens: 1_000_000 }),
    { turn: 4, isCheckpoint: true, model: '', newInputTokens: 9e9 },
  ];
  const overrides = normalizePricingOverrides({
    neon: { input: 4, cachedInput: 0.4, output: 20 },
    hydrogen: { input: 1, cachedInput: 0.1, output: 10 },
    opus: { input: 5, cachedInput: 0.5, output: 25 },
  });
  const c = computeCostSummary(turns, { overrides });
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
  // Orchestrator 1M×4 + 0.1M×20 = 6; Hydrogen 2M×1 + 2M×0.1 = 2.2
  close(c.total, 8.2);
  close(c.models.find((m) => m.modelName === 'Orchestrator').cost, 6);
  close(c.saved, 2 * 0.9);
  close(c.lost, 0.9);
  assert.equal(c.estimated, false);
  assert.equal(c.delegation.orchestrator, 'Orchestrator');
  assert.deepEqual(c.delegation.orchestrators, ['Orchestrator']);
  close(c.delegation.orchestratorCost, 6);
  assert.deepEqual(c.delegation.executors, ['Gemini 4 Hydrogen']);
  assert.equal(c.delegation.executorTurns, 2);
  close(c.delegation.executorCost, 2.2);
  // Same tokens on Orchestrator: 2M×4 + 2M×0.4 = 8.8
  close(c.delegation.executorAtOrchestratorCost, 8.8);
  close(c.delegation.saved, 6.6);

  const single = computeCostSummary([turns[1]]);
  assert.equal(single.delegation, null, 'no delegating planner turn in view');
  assert.equal(single.estimated, true);

  // A manual model switch is not delegation: only turns tagged delegatedBy count.
  const switched = [
    t(1, 'gemini-4-neon-high', 'Gemini 4 Neon', 1_000_000, 0, 0),
    t(2, 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 1_000_000, 0, 0),
  ];
  assert.equal(computeCostSummary(switched).delegation, null);
  // Execution on the planner's own model saves nothing and is not delegation.
  const sameModel = [t(1, 'gemini-4-neon-high', 'Gemini 4 Neon', 1_000_000, 0, 0), t(2, 'gemini-4-neon-low', 'Gemini 4 Neon', 1_000_000, 0, 0, { delegatedBy: 1 })];
  assert.equal(computeCostSummary(sameModel, { overrides }).delegation, null);

  // After a planner switch, earlier planning turns are not execution, and each
  // executor turn is compared with the planner that delegated it.
  const afterSwitch = [
    t(1, 'claude-opus-4-6', 'Claude Opus 4.6', 1_000_000, 0, 0),
    t(2, 'gemini-4-neon-high', 'Orchestrator (Gemini 4 Neon)', 1_000_000, 0, 0),
    t(3, 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 1_000_000, 0, 0, { delegatedBy: 2 }),
  ];
  const s = computeCostSummary(afterSwitch, { overrides });
  assert.equal(s.delegation.executorTurns, 1);
  assert.deepEqual(s.delegation.executors, ['Gemini 4 Hydrogen']);
  assert.deepEqual(s.delegation.orchestrators, ['Orchestrator (Gemini 4 Neon)']);
  close(s.delegation.orchestratorCost, 4);
  close(s.delegation.executorAtOrchestratorCost, 4);
  close(s.delegation.saved, 3);

  const twoPlanners = computeCostSummary(
    [
      t(1, 'claude-opus-4-6', 'Claude Opus 4.6', 1_000_000, 0, 0),
      t(2, 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 1_000_000, 0, 0, { delegatedBy: 1 }),
      t(3, 'gemini-4-neon-high', 'Orchestrator (Gemini 4 Neon)', 1_000_000, 0, 0),
      t(4, 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 1_000_000, 0, 0, { delegatedBy: 3 }),
    ],
    { overrides },
  );
  assert.equal(twoPlanners.delegation.executorTurns, 2);
  assert.equal(twoPlanners.delegation.orchestrator, 'Orchestrator (Gemini 4 Neon)', 'the latest delegating planner');
  assert.deepEqual(twoPlanners.delegation.orchestrators, ['Claude Opus 4.6', 'Orchestrator (Gemini 4 Neon)']);
  close(twoPlanners.delegation.orchestratorCost, 9);
  // Hydrogen 1M at Opus (5) + 1M at Neon (4) = 9, versus 2 on Hydrogen.
  close(twoPlanners.delegation.executorAtOrchestratorCost, 9);
  close(twoPlanners.delegation.saved, 7);

  // Hydrogen executes for Opus, then plans and delegates to Neon: the
  // planners' own subtotal leaves out Hydrogen's executor turn.
  const roleChange = computeCostSummary(
    [
      t(1, 'claude-opus-4-6', 'Claude Opus 4.6', 1_000_000, 0, 0),
      t(2, 'gemini-4-hydrogen-high', 'Orchestrator (Gemini 4 Hydrogen)', 1_000_000, 0, 0, { delegatedBy: 1 }),
      t(3, 'gemini-4-hydrogen-high', 'Orchestrator (Gemini 4 Hydrogen)', 1_000_000, 0, 0),
      t(4, 'gemini-4-neon-high', 'Gemini 4 Neon', 1_000_000, 0, 0, { delegatedBy: 3 }),
    ],
    { overrides },
  );
  const rd = roleChange.delegation;
  assert.equal(rd.executorTurns, 2);
  assert.deepEqual(rd.orchestrators.sort(), ['Claude Opus 4.6', 'Orchestrator (Gemini 4 Hydrogen)']);
  // Opus 1M×5 + Hydrogen's planning 1M×1 = 6; Hydrogen's executor turn (1) is not the planners' own.
  close(rd.orchestratorCost, 6);
  close(rd.executorCost, 5);
  close(roleChange.total, rd.orchestratorCost + rd.executorCost);

  // A case-and-effort variant of the planner's id is the planner itself, even
  // though its display label differs; only the Hydrogen turn is delegation.
  const variant = computeCostSummary(
    [
      t(1, 'gemini-4-neon-high', 'Orchestrator (Gemini 4 Neon)', 1_000_000, 0, 0),
      t(2, 'GEMINI-4-NEON-LOW', 'GEMINI 4 NEON', 1_000_000, 0, 0, { delegatedBy: 1 }),
      t(3, 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 1_000_000, 0, 0, { delegatedBy: 1 }),
    ],
    { overrides },
  );
  const vd = variant.delegation;
  assert.equal(vd.executorTurns, 1);
  assert.deepEqual(vd.executors, ['Gemini 4 Hydrogen']);
  assert.deepEqual(vd.orchestrators, ['Orchestrator (Gemini 4 Neon)']);
  close(vd.executorCost, 1);
  close(vd.executorAtOrchestratorCost, 4);
  close(vd.saved, 3);
  // Both Neon turns (1M×4 each) are the planner's own spend.
  close(vd.orchestratorCost, 8);
  close(variant.total, vd.orchestratorCost + vd.executorCost);
});

test('loadPricingOverrides reads the pricing file named by AGY_CTX_PRICING_FILE', () => {
  clearParserCaches();
  const dir = mkdtempSync(join(tmpdir(), 'agy-pricing-'));
  try {
    const file = join(dir, 'p.json');
    writeFileSync(file, JSON.stringify({ hydrogen: { input: 3, output: 9 } }));
    assert.deepEqual(loadPricingOverrides({ env: { AGY_CTX_PRICING_FILE: file } }), { hydrogen: { input: 3, cachedInput: 0.30000000000000004, output: 9 } });
    assert.deepEqual(loadPricingOverrides({ env: { AGY_CTX_PRICING_FILE: join(dir, 'missing.json') } }), {});
    writeFileSync(file, '{ not json');
    assert.deepEqual(loadPricingOverrides({ env: { AGY_CTX_PRICING_FILE: file } }), {});
  } finally {
    clearParserCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

const PARENT = 'aaaaaaaa-1111-2222-3333-444444444444';
const CHILD = 'bbbbbbbb-1111-2222-3333-444444444444';
const GONE = 'cccccccc-1111-2222-3333-444444444444';

function spawnResult(idx, id) {
  return {
    step_index: idx,
    type: 'GENERIC',
    status: 'DONE',
    content: `Created the following subagent:\n{\n  "conversationId":  "${id}",\n  "logAbsoluteUri": "file:///x/brain/${id}/.system_generated/logs/transcript.jsonl"\n}\nThe subagent will send you a message`,
  };
}

test('findSubagentLinks pairs invoke_subagent calls with the child conversation they created', () => {
  const steps = [
    planner(1, 0, 10_000, {
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'ls' } },
        { name: 'invoke_subagent', args: { Role: 'Previewer', TypeName: 'browser', Model: 'flash', Prompt: 'open it' } },
      ],
    }),
    { step_index: 2, type: 'GENERIC', content: `"conversationId": "${GONE}" from a command, not a spawn` },
    spawnResult(3, CHILD),
    { step_index: 4, type: 'SYSTEM_MESSAGE', content: 'x' },
    planner(5, 10, 11_000),
  ];
  assert.deepEqual(findSubagentLinks(steps), [
    { id: CHILD, role: 'Previewer', type: 'browser', model: 'flash', turn: 1, createdAt: null },
  ]);
});

test('a hand-edited price file is used where possible, and says what could not be', () => {
  clearParserCaches();
  const dir = mkdtempSync(join(tmpdir(), 'agy-pricing-'));
  const file = join(dir, 'p.json');
  const env = { AGY_CTX_PRICING_FILE: file };
  const read = (text) => {
    writeFileSync(file, text);
    clearParserCaches();
    const { overrides, problem } = readPricingFile({ env });
    return { input: resolveModelPricing('gemini-4-hydrogen-high', overrides).input, problem };
  };
  try {
    const price = '{ "input": 7, "output": 9 }';
    for (const name of ['gemini-4-hydrogen', 'gemini-4-hydrogen-high', 'Gemini 4 Hydrogen', 'gemini_4_hydrogen', 'Hydrogen']) {
      assert.deepEqual(read(`{ "${name}": ${price} }`), { input: 7, problem: '' }, name);
    }
    assert.deepEqual(read(`\ufeff{ "hydrogen": ${price}, "quota": { "weekly": 50 }, "note": "mine", "version": 1, "_comment": ["a"] }`), { input: 7, problem: '' });
    assert.deepEqual(loadQuotaOverrides({ env }), { '*': { weekly: 50 } });
    assert.deepEqual(read(''), { input: 1.25, problem: '' });
    assert.equal(resolveModelPricing('claude-opus-5-5', normalizePricingOverrides({ 'Claude Opus 5.5': { input: 7, output: 9 } })).input, 7);
    // A name ending in an effort word is not cut down to the model it extends.
    const overlap = normalizePricingOverrides({ 'gpt-5.1-codex': { input: 1, output: 1 }, 'gpt-5.1-codex-max-high': { input: 7, output: 9 } });
    assert.equal(resolveModelPricing('gpt-5.1-codex-high', overlap).input, 1);
    assert.equal(resolveModelPricing('gpt-5.1-codex-max-high', overlap).input, 7);
    for (const text of [`{ "hydrogen": ${price}, }`, `{ // mine\n"hydrogen": ${price} }`]) {
      assert.equal(read(text).input, 1.25);
      assert.match(read(text).problem, /not valid JSON/);
    }
    assert.match(read('[]').problem, /must be a JSON object/);
    // One bad price does not cost the others.
    const mixed = read(`{ "hydrogen": ${price}, "opus": { "input": 5 }, "neon": { "input": "$4", "output": "" } }`);
    assert.equal(mixed.input, 7);
    assert.match(mixed.problem, /no usable price for "opus" and 1 more/);
    assert.deepEqual(readPricingFile({ env: { AGY_CTX_PRICING_FILE: join(dir, 'missing.json') } }).problem, '');
  } finally {
    clearParserCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a problem in the price file reaches the snapshot, and leaves once it is fixed', () => {
  clearParserCaches();
  const dir = mkdtempSync(join(tmpdir(), 'agy-pricing-'));
  const id = 'aaaaaaaa-1111-4222-8333-444444444444';
  const logs = join(dir, 'app', 'brain', id, '.system_generated', 'logs');
  const file = join(dir, 'p.json');
  const before = process.env.AGY_CTX_PRICING_FILE;
  process.env.AGY_CTX_PRICING_FILE = file;
  try {
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), jsonl([planner(1, 0, 20_000)]));
    writeFileSync(file, '{ oops');
    const opts = { appDataDirs: [join(dir, 'app')], accountUsage: null };
    const bad = readContextSnapshot(id, opts);
    assert.match(bad.cost.pricingProblem, /not valid JSON/);
    assert.match(readDirectTranscriptSnapshot(join(logs, 'transcript.jsonl'), opts).cost.pricingProblem, /not valid JSON/);
    writeFileSync(file, '{}');
    const good = readContextSnapshot(id, { ...opts, etag: bad.etag });
    assert.equal(good.unchanged, undefined);
    assert.equal('pricingProblem' in good.cost, false);
  } finally {
    if (before === undefined) delete process.env.AGY_CTX_PRICING_FILE;
    else process.env.AGY_CTX_PRICING_FILE = before;
    clearParserCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readContextSnapshot rolls up linked subagent transcripts and refreshes when a child grows', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-subagents-'));
  try {
    const appDir = join(root, 'antigravity');
    const logs = (id) => join(appDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs(PARENT), { recursive: true });
    mkdirSync(logs(CHILD), { recursive: true });
    writeFileSync(
      join(logs(PARENT), 'transcript_full.jsonl'),
      jsonl([
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
        planner(1, 0, 20_000, {
          tool_calls: [
            { name: 'invoke_subagent', args: { Role: 'Checker', TypeName: 'browser' } },
            { name: 'invoke_subagent', args: { Role: 'Lost', TypeName: 'research' } },
          ],
        }),
        spawnResult(2, CHILD),
        spawnResult(3, GONE),
        planner(4, 5, 21_000),
      ]),
    );
    const childFile = join(logs(CHILD), 'transcript.jsonl');
    writeFileSync(
      childFile,
      jsonl([
        planner(0, 1, 10_000, { model: 'gemini-3.8-flash-high', input_tokens: 10_000, cache_read_tokens: 0 }),
        planner(1, 2, 12_000, { model: 'gemini-3.8-flash-high', input_tokens: 2_000, cache_read_tokens: 10_000 }),
      ]),
    );

    const snap = readContextSnapshot(PARENT, { appDataDirs: [appDir], pricing: {} });
    assert.equal(snap.subagentLinks, undefined, 'links stay internal');
    const sub = snap.subagents;
    assert.equal(sub.count, 2);
    assert.equal(sub.found, 1);
    assert.equal(sub.turns, 2);
    assert.equal(sub.inputTokens, 22_000);
    assert.equal(sub.cachedTokens, 10_000);
    assert.equal(sub.outputTokens, 200);
    assert.equal(sub.totalTokens, 22_200);
    assert.ok(Math.abs(sub.cacheRate - 10 / 22) < 1e-9);
    assert.ok(sub.cost > 0);
    assert.deepEqual(
      sub.items.map((it) => [it.role, it.type, it.found, it.modelName, it.turns, it.turn]),
      [
        ['Checker', 'browser', true, 'Gemini 3.8 Flash', 2, 1],
        ['Lost', 'research', false, '', 0, 1],
      ],
    );
    // The parent's own context is untouched by its children.
    assert.equal(snap.currentContext, 21_000);

    const same = readContextSnapshot(PARENT, { etag: snap.etag, appDataDirs: [appDir], pricing: {} });
    assert.equal(same.unchanged, true);

    appendFileSync(childFile, JSON.stringify(planner(2, 3, 13_000, { model: 'gemini-3.8-flash-high' })) + '\n');
    const grown = readContextSnapshot(PARENT, { etag: snap.etag, appDataDirs: [appDir], pricing: {} });
    assert.notEqual(grown.unchanged, true, 'a child that grew refreshes the parent');
    assert.equal(grown.subagents.turns, 3);
    assert.deepEqual([grown.subagents.items[0].heavyStart, grown.subagents.items[0].longRun, grown.subagents.heavy], [false, false, 0]);

    // A child that starts on an inherited, already-large context is flagged.
    writeFileSync(childFile, jsonl([planner(0, 1, 160_000, { model: 'gemini-3.8-flash-high' })]));
    const heavy = readContextSnapshot(PARENT, { appDataDirs: [appDir], pricing: {} }).subagents;
    assert.equal(heavy.items[0].startContext, 160_000);
    assert.equal(heavy.items[0].heavyStart, true);
    assert.equal(heavy.heavy, 1);
    writeFileSync(childFile, jsonl([planner(0, 1, 10_000, { model: 'gemini-3.8-flash-high' }), planner(1, 2, 12_000, { model: 'gemini-3.8-flash-high' }), planner(2, 3, 13_000, { model: 'gemini-3.8-flash-high' })]));

    // Pricing is part of the ETag and the cost.
    const priced = readContextSnapshot(PARENT, { etag: grown.etag, appDataDirs: [appDir], pricing: { hydrogen: { input: 100, output: 100 } } });
    assert.notEqual(priced.unchanged, true);
    assert.ok(priced.cost.total > grown.cost.total);
    assert.equal(priced.cost.models[0].pricing.source, 'override');
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});

test('sessions without subagents report none', () => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-nosub-'));
  try {
    const appDir = join(root, 'antigravity');
    const dir = join(appDir, 'brain', PARENT, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript_full.jsonl'), jsonl([planner(0, 0, 10_000)]));
    const snap = readContextSnapshot(PARENT, { appDataDirs: [appDir], pricing: {} });
    assert.equal(snap.subagents, null);
    assert.equal(readContextSnapshot(PARENT, { etag: snap.etag, appDataDirs: [appDir], pricing: {} }).unchanged, true);
  } finally {
    clearParserCaches();
    rmSync(root, { recursive: true, force: true });
  }
});
