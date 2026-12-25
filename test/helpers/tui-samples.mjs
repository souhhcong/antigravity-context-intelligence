// Fixed sample data for the TUI golden-frame and pseudo-terminal tests.
// Everything here is deterministic: times are offsets from FIXED_NOW_MS, so a
// frame rendered with `{ nowMs: FIXED_NOW_MS }` is the same on every run.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSurvivalSummary } from '../../sidecars/context_monitor/parser/prompt-cache.mjs';

/** 2026-01-15T12:00:00Z */
export const FIXED_NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);

export const SAMPLE_CONV_A = 'aaaaaaaa-1111-2222-3333-444444444444';
export const SAMPLE_CONV_B = 'bbbbbbbb-1111-2222-3333-444444444444';
export const SAMPLE_CONV_C = 'cccccccc-1111-2222-3333-444444444444';

/** A session with every Overview, History and Cache section populated. */
export function sampleSnapshot(now = FIXED_NOW_MS) {
  const survival = buildSurvivalSummary([
    { gapMs: 30_000, warm: true, retention: 0.95, observedAtMs: now - 120_000 },
    { gapMs: 90_000, warm: true, retention: 0.92, observedAtMs: now - 90_000 },
    { gapMs: 320_000, warm: false, retention: 0, selfEviction: true, prevRunMs: 180_000, missedTokens: 40_000, observedAtMs: now - 30_000 },
    { gapMs: 15_000, warm: false, effortSwitch: true, fromEffort: 'high', toEffort: 'low', missedTokens: 20_000, observedAtMs: now - 10_000 },
  ]);
  return {
    conversationId: SAMPLE_CONV_A,
    hasData: true,
    modelName: 'Orchestrator · Hydrogen',
    plannerModelName: 'Orchestrator',
    executorModelName: 'Gemini 4 Hydrogen',
    modelContextLimit: 1_000_000,
    autoCompactLimit: 512_000,
    currentContext: 260_000,
    compactedPending: false,
    turnCount: 4,
    breakdown: {
      files: 110_000,
      thinking: 60_000,
      assistant: 40_000,
      terminal: 25_000,
      systemPrompt: 15_000,
      userMessages: 10_000,
    },
    cache: {
      cacheRate: 0.84,
      cachedPrefix: 210_000,
      newInput: 50_000,
      lastOutput: 900,
      totalOutput: 12_400,
      lastTurnMs: now - 45_000,
      compacted: false,
      ttl: { ttlMs: 300_000, source: 'learned', regime: 'fixed', sampleCount: 6 },
      survival,
      busts: {
        ttlExpired: 1,
        likelyTtlExpired: 0,
        evicted: 0,
        unknown: 0,
        prefixMutated: 1,
        wastedTokens: 55_000,
        causes: { 'SKILL.md loaded': 1 },
      },
      models: [
        { modelName: 'Orchestrator', survival, ttl: { ttlMs: 300_000, source: 'learned', regime: 'fixed', sampleCount: 4 } },
        { modelName: 'Gemini 4 Hydrogen', survival, ttl: { ttlMs: 300_000, source: 'prior', regime: 'fixed', sampleCount: 2 } },
      ],
    },
    compactionPlan: { target: 280_000, lo: 220_000, hi: 340_000, floor: 100_000, capped: false, floorAboveCap: false },
    growth: { turnsSinceCompact: 4, models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 260_000, perTurn: 12_000, sampleTurns: 4 }] },
    deadWeight: {
      totalTokens: 32_000,
      staleCount: 2,
      duplicateCount: 1,
      topItems: [{ label: 'src/auth.ts', reason: 'stale', tokens: 20_000 }],
    },
    topHogs: [
      { label: 'src/auth.ts', category: 'files', tokens: 45_000 },
      { label: 'npm test', category: 'terminal', tokens: 25_000 },
    ],
    cost: {
      total: 2.34,
      saved: 4.12,
      estimated: false,
      delegation: { saved: 0.85 },
      quota: { groupName: 'Pro', fiveHour: { remainingFraction: 0.72 }, weekly: { remainingFraction: 0.88 } },
    },
    subagents: {
      count: 2,
      heavy: 1,
      totalTokens: 80_000,
      cacheRate: 0.65,
      cost: 0.42,
      costEstimated: false,
      items: [{ id: SAMPLE_CONV_B, role: 'Codebase Researcher', turns: 8, peakContext: 160_000, heavyStart: true, longRun: false }],
    },
    turns: [
      { turn: 1, modelName: 'Orchestrator', contextTokens: 40_000, cacheReadTokens: 0, newInputTokens: 40_000, outputTokens: 500, cacheRate: 0, deltaTokens: 40_000, cacheEvent: null, compacted: false },
      { turn: 2, modelName: 'Gemini 4 Hydrogen', contextTokens: 120_000, cacheReadTokens: 90_000, newInputTokens: 30_000, outputTokens: 800, cacheRate: 0.75, deltaTokens: 80_000, cacheEvent: 'prefix_mutated', cacheBreak: { label: 'SKILL.md loaded' }, missedCacheTokens: 30_000, compacted: false },
      { turn: 3, modelName: 'Gemini 4 Hydrogen', contextTokens: 200_000, cacheReadTokens: 170_000, newInputTokens: 30_000, outputTokens: 600, cacheRate: 0.85, deltaTokens: 80_000, cacheEvent: null, compacted: true, compactionRoi: { before: 412_000, after: 18_000, dropPct: 96, rereadCount: 3, rereadTokens: 19_000 } },
      { turn: 4, modelName: 'Orchestrator', contextTokens: 260_000, cacheReadTokens: 210_000, newInputTokens: 50_000, outputTokens: 900, cacheRate: 0.81, deltaTokens: 60_000, cacheEvent: null, compacted: false },
    ],
  };
}

/** The session picker's list, newest first. */
export function sampleSessions(now = FIXED_NOW_MS) {
  return [
    { id: SAMPLE_CONV_A, title: 'Refactor CLI telemetry', appName: 'antigravity-cli', appLabel: 'CLI', mtimeMs: now - 45_000, size: 182_000, isSubagent: false },
    { id: SAMPLE_CONV_B, title: 'Codebase Researcher', appName: 'antigravity-cli', appLabel: 'CLI', mtimeMs: now - 5 * 60_000, size: 64_000, isSubagent: true },
    { id: SAMPLE_CONV_C, title: 'Fix flaky upload test', appName: 'antigravity', appLabel: 'App', mtimeMs: now - 3 * 3_600_000, size: 1_250_000, isSubagent: false },
  ];
}

// ---- On-disk sessions for tests that run the real TUI ----------------------

/**
 * One model turn as a transcript line.
 * @param {number} step
 * @param {number} createdAtMs
 * @param {{ input?: number, cached?: number, output?: number, model?: string }} [tokens]
 */
export function plannerStep(step, createdAtMs, { input = 20_000, cached = 10_000, output = 300, model = 'gemini-4-hydrogen-high' } = {}) {
  return {
    step_index: step,
    type: 'PLANNER_RESPONSE',
    created_at: new Date(createdAtMs).toISOString(),
    model,
    input_tokens: input,
    cache_read_tokens: cached,
    output_tokens: output,
  };
}

/**
 * A throwaway HOME holding one Antigravity CLI data dir, laid out the way the
 * sidecar tests lay it out: `<home>/.gemini/antigravity-cli/{brain,sidecar_data}`.
 * `env` points the TUI at it and nothing else (no account-usage calls, no real
 * ~/.gemini config).
 * @param {string} [prefix]
 */
export function makeSampleHome(prefix = 'agy-tui-home-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  const appData = join(home, '.gemini', 'antigravity-cli');
  const sidecarData = join(appData, 'sidecar_data', 'context_monitor');
  mkdirSync(sidecarData, { recursive: true });
  mkdirSync(join(appData, 'brain'), { recursive: true });
  /** @type {Record<string, string>} */
  const env = {
    HOME: home,
    USERPROFILE: home,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: sidecarData,
    AGY_CTX_DISABLE_USAGE: '1',
  };
  return {
    home,
    appData,
    env,
    cliConfigFile: join(home, '.gemini', 'context-monitor-cli.json'),
    betaConfigFile: join(home, '.gemini', 'context-monitor-beta.json'),
    /** @param {string} id */
    transcriptPath(id) {
      return join(appData, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
    },
    /**
     * @param {string} id
     * @param {string} title
     * @param {object[]} steps
     */
    writeSession(id, title, steps) {
      const file = this.transcriptPath(id);
      mkdirSync(join(file, '..'), { recursive: true });
      const lines = [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: title }, ...steps];
      writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      return file;
    },
    /**
     * @param {string} id
     * @param {object[]} steps
     */
    appendSteps(id, steps) {
      appendFileSync(this.transcriptPath(id), steps.map((l) => JSON.stringify(l)).join('\n') + '\n');
    },
    cleanup() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Fourteen days of spending, most of it on two of them. */
export function sampleSpending() {
  const costs = [3, 0, 12, 0, 0, 0.004, 24, 6, 0, 0, 18, 0, 40, 2];
  const sessions = [
    { id: SAMPLE_CONV_C, title: 'Fix flaky upload test', cost: 30 },
    { id: 'dddddddd-1111-2222-3333-444444444444', title: '', cost: 10 },
  ];
  return {
    pending: 0,
    estimated: true,
    total: costs.reduce((a, b) => a + b, 0),
    sessions: [{ id: 'eeeeeeee-1111-2222-3333-444444444444', title: 'Port the renderer', cost: 60 }, ...sessions],
    days: costs.map((cost, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, cost, models: [], sessions: i === 12 ? sessions : [] })),
  };
}
