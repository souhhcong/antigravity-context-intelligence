import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearParserCaches, readContextSnapshot, readDailySpending } from '../sidecars/context_monitor/parser.mjs';

const NOW = new Date(2026, 5, 20, 12).getTime();
const at = (back, hour = 10) => new Date(2026, 5, 20 - back, hour).getTime();
const pricing = { 'gemini-4-hydrogen': { input: 1, cachedInput: 0.1, output: 10 } };

function turn(ms, input, output = 0) {
  return { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: new Date(ms).toISOString(), model: 'gemini-4-hydrogen', input_tokens: input, output_tokens: output, cache_read_tokens: 0, content: 'ok' };
}

function fixture(t, sessions) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-spend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  clearParserCaches();
  sessions.forEach((steps, i) => {
    const logs = join(dir, 'brain', `${String(i).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, 'transcript_full.jsonl');
    writeFileSync(file, steps.map((s, n) => JSON.stringify({ step_index: n, ...s })).join('\n') + '\n');
    const last = Date.parse(steps.at(-1).created_at) / 1000;
    utimesSync(file, last, last);
  });
  return [dir];
}

test('each turn is priced on the local day it ran, across sessions', (t) => {
  const appDataDirs = fixture(t, [
    [turn(at(1, 23), 1_000_000), turn(at(0, 1), 2_000_000)],
    [turn(at(0), 1_000_000, 100_000)],
    [turn(at(20), 5_000_000)],
  ]);
  const r = readDailySpending({ appDataDirs, nowMs: NOW, pricing });
  assert.equal(r.pending, 0);
  assert.equal(r.days.length, 14);
  assert.deepEqual([r.days[0].date, r.days[13].date], ['2026-06-07', '2026-06-20']);
  assert.deepEqual(r.days.slice(12).map((d) => [d.cost, d.sessions]), [[1, 1], [4, 2]]);
  assert.equal(r.total, 5, 'the session from 20 days ago is left out');
  assert.equal(r.days[13].models.length, 1);
});

test('the total matches what each session shows as its own cost', (t) => {
  const appDataDirs = fixture(t, [[turn(at(3), 120_000, 900), turn(at(2), 150_000, 400)], [turn(at(2), 40_000, 7_000)]]);
  const own = [0, 1].map((i) => readContextSnapshot(`${String(i).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`, { appDataDirs, pricing }).cost.total);
  assert.ok(Math.abs(readDailySpending({ appDataDirs, nowMs: NOW, pricing }).total - own[0] - own[1]) < 1e-9);
});

test('a small budget reads a session per call until none are pending', (t) => {
  const appDataDirs = fixture(t, [[turn(at(0), 1_000_000)], [turn(at(1), 1_000_000)], [turn(at(2), 1_000_000)]]);
  const pending = [1, 2, 3, 4].map(() => readDailySpending({ appDataDirs, nowMs: NOW, pricing, budgetMs: 0 }).pending);
  assert.deepEqual(pending, [2, 1, 0, 0]);
});

test('new prices apply to sessions already read', (t) => {
  const appDataDirs = fixture(t, [[turn(at(0), 1_000_000)]]);
  assert.equal(readDailySpending({ appDataDirs, nowMs: NOW, pricing }).total, 1);
  const dearer = { 'gemini-4-hydrogen': { input: 3, output: 10 } };
  assert.equal(readDailySpending({ appDataDirs, nowMs: NOW, pricing: dearer }).total, 3);
});
