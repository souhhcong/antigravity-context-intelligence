import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearParserCaches,
  computeCostSummary,
  computeQuotaSummary,
  loadQuotaOverrides,
  parseAgyUsageOutput,
  quotaGroupForModel,
  readContextSnapshot,
  setCachedAccountUsage,
} from '../sidecars/context_monitor/parser.mjs';

const NOW = Date.parse('2026-12-04T15:17:00Z');
const H5_RESET = '2026-12-04T17:58:16Z';
const WK_RESET = '2026-12-10T15:04:11Z';
const WK_3P_RESET = '2026-12-10T15:53:36Z';

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'Weekly limit',
              window: 'weekly',
              remaining_fraction: 0.3253844082355499,
              reset_time: WK_RESET,
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              description: '5h limit',
              window: '5h',
              remaining_fraction: 0.4897751212120056,
              reset_time: H5_RESET,
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.9668075442314148,
              reset_time: WK_3P_RESET,
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
});

test('parseAgyUsageOutput parses active and unstarted quota buckets', () => {
  const usage = parseAgyUsageOutput(SAMPLE_AGY_USAGE_JSON, NOW);
  assert.ok(usage);
  assert.equal(usage.fetchedAtMs, NOW);

  const g5 = usage.groups.gemini.fiveHour;
  assert.ok(Math.abs(g5.remainingFraction - 0.4897751212120056) < 1e-9);
  assert.ok(Math.abs(g5.usedFraction - (1 - 0.4897751212120056)) < 1e-9);
  assert.equal(g5.resetTimeMs, Date.parse(H5_RESET));
  assert.equal(g5.windowStartMs, Date.parse(H5_RESET) - 5 * 3_600_000);

  const c5 = usage.groups['3p'].fiveHour;
  assert.equal(c5.remainingFraction, 1);
  assert.equal(c5.usedFraction, 0);
  assert.equal(c5.resetTimeMs, null);
  assert.equal(c5.windowStartMs, null);

  assert.equal(parseAgyUsageOutput('not-json'), null);
  assert.equal(parseAgyUsageOutput('{}'), null);
});

test('quotaGroupForModel separates Gemini/Orchestrator from Claude and GPT models', () => {
  assert.equal(quotaGroupForModel('gemini-4-neon-high'), 'gemini');
  assert.equal(quotaGroupForModel('Orchestrator'), 'gemini');
  assert.equal(quotaGroupForModel('claude-opus-5-5'), '3p');
  assert.equal(quotaGroupForModel('gpt-5-codex'), '3p');
});

test('computeQuotaSummary self-calibrates budgets and is invariant to uniform pricing scale', () => {
  const usage = parseAgyUsageOutput(SAMPLE_AGY_USAGE_JSON, NOW);
  const makeTurns = (scale) => [
    // Earlier turns from ~18h ago (inside weekly window, outside 5h window)
    ...Array.from({ length: 20 }, (_, i) => ({
      ms: NOW - 18 * 3_600_000 + i * 600_000,
      model: 'gemini-4-neon-high',
      newInputTokens: 250_000 * scale,
      newIn: 250_000 * scale,
      cacheReadTokens: 2_000_000 * scale,
      cacheRead: 2_000_000 * scale,
      outputTokens: 15_000 * scale,
      out: 15_000 * scale,
    })),
    // Recent turns inside the active 5h window
    ...Array.from({ length: 10 }, (_, i) => ({
      ms: NOW - (9 - i) * 600_000,
      model: 'gemini-4-neon-high',
      newInputTokens: 250_000 * scale,
      newIn: 250_000 * scale,
      cacheReadTokens: 2_000_000 * scale,
      cacheRead: 2_000_000 * scale,
      outputTokens: 15_000 * scale,
      out: 15_000 * scale,
    })),
  ];

  const turnUsages = makeTurns(1);
  const cost = computeCostSummary(turnUsages.slice(-4));
  const { quota, nextCalibration } = computeQuotaSummary({
    cost,
    turnUsages,
    accountUsage: usage,
    nowMs: NOW,
    learningPending: 0,
  });

  assert.equal(quota.group, 'gemini');
  assert.equal(quota.fiveHour.source, 'calibrated');
  assert.equal(quota.weekly.source, 'calibrated');
  assert.ok(quota.fiveHour.budgetUsd > 20);
  assert.ok(quota.weekly.budgetUsd > 20);
  assert.ok(quota.fiveHour.sessionShare > 0 && quota.fiveHour.sessionShare < 1);
  assert.ok(quota.weekly.sessionShare > 0 && quota.weekly.sessionShare < quota.fiveHour.sessionShare);
  assert.ok(nextCalibration?.gemini?.fiveHour?.budgetUsd === quota.fiveHour.budgetUsd);

  // Doubling all token prices must leave sessionShare identical (pricing scale invariance).
  const doubledPrices = { 'gemini-4-neon-high': { input: 8, cachedInput: 0.8, output: 40 } };
  const cost2 = computeCostSummary(turnUsages.slice(0, 4), { overrides: doubledPrices });
  const { quota: quota2 } = computeQuotaSummary({
    cost: cost2,
    turnUsages,
    prices: doubledPrices,
    accountUsage: usage,
    nowMs: NOW,
    learningPending: 0,
  });
  assert.ok(Math.abs(quota2.fiveHour.sessionShare - quota.fiveHour.sessionShare) < 1e-4);
  assert.ok(Math.abs(quota2.weekly.sessionShare - quota.weekly.sessionShare) < 1e-4);
});

test('computeQuotaSummary skips noisy calibration, persists across resets, and respects overrides', () => {
  const usageSmall = {
    fetchedAtMs: NOW,
    groups: {
      gemini: {
        name: 'Gemini Models',
        fiveHour: { remainingFraction: 0.99, usedFraction: 0.01, resetTimeMs: Date.parse(H5_RESET), windowStartMs: Date.parse(H5_RESET) - 5 * 3_600_000 },
        weekly: { remainingFraction: 0.995, usedFraction: 0.005, resetTimeMs: Date.parse(WK_RESET), windowStartMs: Date.parse(WK_RESET) - 7 * 86_400_000 },
      },
    },
  };
  const turns = Array.from({ length: 5 }, (_, i) => ({
    ms: NOW - (4 - i) * 600_000,
    model: 'gemini-4-neon-high',
    newInputTokens: 100_000,
    newIn: 100_000,
    cacheReadTokens: 1_000_000,
    cacheRead: 1_000_000,
    outputTokens: 10_000,
    out: 10_000,
  }));
  const cost = computeCostSummary(turns);

  // Low usedFraction (< 0.02) must not overwrite calibration; cached calibration still applies.
  const cachedCal = { gemini: { fiveHour: { budgetUsd: 40, pricingSig: '', updatedAtMs: NOW - 1000 } } };
  const noisy = computeQuotaSummary({ cost, turnUsages: turns, accountUsage: usageSmall, calibration: cachedCal, nowMs: NOW });
  assert.equal(noisy.nextCalibration, null);
  assert.equal(noisy.quota.fiveHour.source, 'cached');
  assert.equal(noisy.quota.fiveHour.budgetUsd, 40);
  assert.equal(noisy.quota.weekly.source, 'uncalibrated');

  // Pricing change invalidates cached calibration.
  const newPrices = { 'gemini-4-neon-high': { input: 2, cachedInput: 0.2, output: 10 } };
  const invalidated = computeQuotaSummary({ cost, turnUsages: turns, prices: newPrices, accountUsage: usageSmall, calibration: cachedCal, nowMs: NOW });
  assert.equal(invalidated.quota.fiveHour.source, 'uncalibrated');
  assert.equal(invalidated.quota.fiveHour.budgetUsd, null);

  // Manual override wins over both cached and live calibration.
  const overridden = computeQuotaSummary({
    cost,
    turnUsages: turns,
    accountUsage: parseAgyUsageOutput(SAMPLE_AGY_USAGE_JSON, NOW),
    quotaOverrides: { gemini: { fiveHour: 50, weekly: 200 } },
    nowMs: NOW,
  });
  assert.equal(overridden.quota.fiveHour.source, 'override');
  assert.equal(overridden.quota.fiveHour.budgetUsd, 50);
  assert.equal(overridden.quota.weekly.source, 'override');
  assert.equal(overridden.quota.weekly.budgetUsd, 200);
});

test('readContextSnapshot attaches cost.quota, writes isolated calibration, and moves etag on usage arrival', (t) => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-quota-'));
  const savedDisable = process.env.AGY_CTX_DISABLE_USAGE;
  process.env.AGY_CTX_DISABLE_USAGE = '1';
  t.after(() => {
    clearParserCaches();
    if (savedDisable === undefined) delete process.env.AGY_CTX_DISABLE_USAGE;
    else process.env.AGY_CTX_DISABLE_USAGE = savedDisable;
    rmSync(root, { recursive: true, force: true });
  });

  const appDir = join(root, 'antigravity');
  const id = '11111111-2222-3333-4444-555555555555';
  const logs = join(appDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const lines = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nQuota test\n</USER_REQUEST>' },
  ];
  for (let i = 1; i <= 6; i++) {
    lines.push({
      step_index: i,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(NOW - (7 - i) * 600_000).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 400_000,
      cache_read_tokens: 1_500_000,
      output_tokens: 20_000,
    });
  }
  writeFileSync(join(logs, 'transcript_full.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const pricingFile = join(root, 'pricing.json');
  writeFileSync(pricingFile, JSON.stringify({ quota: { gemini: { fiveHour: 40, weekly: 160 } } }));
  const quotaOverrides = loadQuotaOverrides({ env: { AGY_CTX_PRICING_FILE: pricingFile } });
  assert.deepEqual(quotaOverrides, { gemini: { fiveHour: 40, weekly: 160 } });

  const s1 = readContextSnapshot(id, { appDataDirs: [appDir], nowMs: NOW, quotaOverrides: {} });
  assert.equal(s1.cost.quota, undefined);

  // When usage arrives in the cache, etag changes and cost.quota populates and persists calibration.
  setCachedAccountUsage(parseAgyUsageOutput(SAMPLE_AGY_USAGE_JSON, NOW));
  const s2 = readContextSnapshot(id, { etag: s1.etag, appDataDirs: [appDir], nowMs: NOW, quotaOverrides: {} });
  assert.notEqual(s2.unchanged, true);
  assert.notEqual(s2.etag, s1.etag);
  assert.equal(s2.cost.quota.group, 'gemini');
  assert.equal(s2.cost.quota.fiveHour.source, 'calibrated');
  assert.ok(s2.cost.quota.fiveHour.sessionShare > 0);
  const calFile = join(appDir, 'sidecar_data', 'context_monitor', 'quota-calibration.json');
  assert.equal(existsSync(calFile), true);
  assert.ok(JSON.parse(readFileSync(calFile, 'utf-8')).gemini.fiveHour.budgetUsd > 5);
});
