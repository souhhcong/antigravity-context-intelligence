// Sample Antigravity sessions for the pane tests, written as the transcript
// files Antigravity leaves under <appData>/brain/<id>/.system_generated/logs/.
// Timestamps are relative to `now`, so cache-warmth states (Warm, Expired)
// hold for the length of a test run.
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SESSIONS = {
  /** One model, file reads, a compaction, recent enough that the cache is warm. */
  refactor: 'aaaaaaaa-1111-4111-8111-000000000001',
  /** Two models in one session (Gemini then Claude). */
  multiModel: 'bbbbbbbb-2222-4222-8222-000000000002',
  /** Started, but no model turn has completed yet. */
  fresh: 'cccccccc-3333-4333-8333-000000000003',
};

export const TITLES = {
  refactor: 'Refactor the payment module into smaller services',
  multiModel: 'Compare two approaches to the cache layer',
  fresh: 'Write release notes',
};

const MIN = 60_000;

/** One parsed planner turn: `ctx` tokens of context, `cached` of them read from cache. */
export function planner(i, atMs, ctx, { cached = Math.round(ctx * 0.9), model = 'gemini-4-hydrogen-high', calls = [], out = 400 } = {}) {
  return {
    step_index: i,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date(atMs).toISOString(),
    model,
    input_tokens: ctx - cached,
    cache_read_tokens: cached,
    output_tokens: out,
    tool_calls: calls,
  };
}

const view = (path) => ({ name: 'view_file', args: { AbsolutePath: path } });
const edit = (path) => ({ name: 'replace_file_content', args: { TargetFile: path, ReplacementContent: 'x' } });
const toolResult = (i, chars) => ({ step_index: i, type: 'GENERIC', status: 'DONE', content: 'x'.repeat(chars) });
const userInput = (i, content) => ({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content });

function refactorSteps(now) {
  const steps = [userInput(0, TITLES.refactor)];
  let i = 1;
  const start = now - 12 * MIN;
  const turn = (minute, ctx, calls = []) => {
    steps.push(planner(i++, start + minute * MIN, ctx, { calls }));
    for (const c of calls) steps.push(toolResult(i++, c.name === 'view_file' ? 40_000 : 20));
  };
  turn(0, 18_000, [view('/repo/payments/service.ts'), view('/repo/payments/gateway.ts')]);
  turn(1, 42_000, [view('/repo/payments/refunds.ts')]);
  turn(2, 61_000, [edit('/repo/payments/service.ts')]);
  turn(3, 63_000, [view('/repo/payments/service.ts')]);
  turn(4, 88_000);
  steps.push({ step_index: i++, type: 'CHECKPOINT', status: 'DONE', created_at: new Date(start + 5 * MIN).toISOString(), output_tokens: 3_000, content: 'summary' });
  turn(6, 21_000, [view('/repo/payments/gateway.ts')]);
  turn(8, 34_000, [edit('/repo/payments/gateway.ts')]);
  turn(11, 39_000);
  return steps;
}

function multiModelSteps(now) {
  const start = now - 40 * MIN;
  return [
    userInput(0, TITLES.multiModel),
    planner(1, start, 15_000),
    planner(2, start + 2 * MIN, 24_000),
    planner(3, start + 4 * MIN, 30_000, { model: 'claude-sonnet-4-5', cached: 0 }),
    planner(4, start + 5 * MIN, 36_000, { model: 'claude-sonnet-4-5' }),
    planner(5, start + 30 * MIN, 41_000, { model: 'claude-sonnet-4-5' }),
  ];
}

function transcriptPath(appData, id) {
  return join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
}

/** Writes `steps` as session `id`'s transcript, last modified at `mtimeMs`. */
export function writeSession(appData, id, steps, mtimeMs = Date.now()) {
  const path = transcriptPath(appData, id);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  const t = new Date(mtimeMs);
  utimesSync(path, t, t);
  return path;
}

/** Appends steps to a session as Antigravity does while the agent works. */
export function appendSteps(appData, id, steps) {
  appendFileSync(transcriptPath(appData, id), steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
}

/** Writes every sample session under <root>/appdata; returns that appData dir. */
export function writeAllSessions(root, now = Date.now()) {
  const appData = join(root, 'appdata');
  mkdirSync(join(appData, 'brain'), { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  writeSession(appData, SESSIONS.multiModel, multiModelSteps(now), now - 10 * MIN);
  writeSession(appData, SESSIONS.fresh, [userInput(0, TITLES.fresh)], now - 5 * MIN);
  // Newest last, so Auto picks the refactor session.
  writeSession(appData, SESSIONS.refactor, refactorSteps(now), now - MIN);
  return appData;
}

export { refactorSteps, multiModelSteps };
