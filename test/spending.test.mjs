import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootApp, flush } from './helpers/dom.mjs';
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
  assert.deepEqual(r.days.slice(12).map((d) => d.cost), [1, 4]);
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

test('a transcript that cannot be read is tried again on the next call', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const appDataDirs = fixture(t, [[turn(at(0), 1_000_000)], [turn(at(1), 1_000_000)], [turn(at(2), 1_000_000)]]);
  const file = join(appDataDirs[0], 'brain', '00000000-aaaa-bbbb-cccc-dddddddddddd', '.system_generated', 'logs', 'transcript_full.jsonl');
  chmodSync(file, 0o000);
  // It does not use up the one read a call always makes.
  const pending = [1, 2].map(() => readDailySpending({ appDataDirs, nowMs: NOW, pricing, budgetMs: 0 }).pending);
  assert.deepEqual(pending, [1, 0]);
  assert.equal(readDailySpending({ appDataDirs, nowMs: NOW, pricing }).total, 2);
  chmodSync(file, 0o644);
  assert.equal(readDailySpending({ appDataDirs, nowMs: NOW, pricing }).total, 3);
});

test('new prices apply to sessions already read', (t) => {
  const appDataDirs = fixture(t, [[turn(at(0), 1_000_000)]]);
  assert.equal(readDailySpending({ appDataDirs, nowMs: NOW, pricing }).total, 1);
  const dearer = { 'gemini-4-hydrogen': { input: 3, output: 10 } };
  assert.equal(readDailySpending({ appDataDirs, nowMs: NOW, pricing: dearer }).total, 3);
});

/** Boots the pane on History with /api/spending answering from `replies`, one per request (null fails). */
async function bootWith(replies, host) {
  const fetch = async (url) => {
    const reply = url === '/api/spending' ? replies.shift() : null;
    return { ok: Boolean(reply), status: reply ? 200 : 500, json: async () => reply };
  };
  const app = await bootApp({ extraWindow: { sidecar: { fetch, host } } });
  const click = async (id) => {
    app.$(id).click();
    await flush();
  };
  await click('tabbtn-history');
  const next = async () => {
    app.timeouts.findLast((x) => x.ms === 50).fn();
    await flush();
  };
  return { app, click, next, status: () => app.$('spending-status').textContent };
}

test('the pane reads batches once opened, and stops when the tab is left', async () => {
  const day = { date: '2026-06-20', cost: 2, models: [{ name: 'Gemini 4 Hydrogen', cost: 2 }] };
  const batch = { pending: 3, days: [] };
  const replies = [null, batch, batch, { pending: 0, estimated: false, total: 2, days: [day] }];
  const { app, click, next, status } = await bootWith(replies);
  assert.equal(replies.length, 4, 'nothing is read while closed');
  await click('spending-toggle');
  assert.equal(status(), 'Couldn’t read past sessions.');

  await click('tabbtn-history');
  assert.equal(status(), 'Reading past sessions…', 'the old error goes while reading again');
  await click('tabbtn-overview');
  await next();
  assert.equal(replies.length, 1);
  const waiting = app.timeouts.filter((x) => x.ms === 50).length;
  await click('tabbtn-overview');
  assert.equal(app.timeouts.filter((x) => x.ms === 50).length, waiting, 'no further batch is asked for');

  await click('tabbtn-history');
  assert.equal(app.$('spending-meta').textContent, '$2.00 · 1d');
  assert.equal(status(), '');
  assert.equal(app.$('spending-days').children[0].children[0].getAttribute('aria-label'), 'Sat, Jun 20: $2.00, Gemini 4 Hydrogen: $2.00');
});

test('the tooltip says whose sessions count: the app in Antigravity, every app in VS Code', async () => {
  const title = async (host) => (await bootWith([], host)).app.$('spending-toggle').getAttribute('title');
  assert.match(await title(), /in this app.*CLI sessions are not included/);
  assert.match(await title('vscode'), /all Antigravity sessions on this computer/);
});
