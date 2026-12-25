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

const idOf = (i) => `${String(i).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`;
const prompt = (ms, content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(ms).toISOString(), content });
const sentBy = (ms, id) => ({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: new Date(ms).toISOString(), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=x sender=${id} priority=high content=Go\n</SYSTEM_MESSAGE>` });

test('the most expensive sessions are named, with subagents counted under the session that started them', (t) => {
  const appDataDirs = fixture(t, [
    [prompt(at(1), 'Main task'), turn(at(1), 1_000_000), turn(at(0), 1_000_000)],
    [sentBy(at(1), idOf(0)), turn(at(1), 2_000_000)],
    [sentBy(at(1), idOf(1)), turn(at(1), 4_000_000)],
    [prompt(at(1), 'Other task'), turn(at(1), 3_000_000)],
    // Its parent was last active before these days, and the next one's is gone.
    [sentBy(at(0), idOf(6)), turn(at(0), 500_000)],
    [sentBy(at(0), idOf(99)), turn(at(0), 250_000)],
    [prompt(at(30), 'Old task'), turn(at(30), 9_000_000)],
    // Started by a subagent of Old task that was last active before these days too.
    [sentBy(at(0), idOf(8)), turn(at(0), 125_000)],
    [sentBy(at(20), idOf(6)), turn(at(20), 9_000_000)],
  ]);
  const r = readDailySpending({ appDataDirs, nowMs: NOW, pricing });
  const names = (list) => list.map((s) => [s.title || s.id, s.cost]);
  assert.deepEqual(names(r.sessions), [['Main task', 8], ['Other task', 3], ['Old task', 0.625], [idOf(5), 0.25]]);
  assert.deepEqual(names(r.days[12].sessions), [['Main task', 7], ['Other task', 3]]);
  assert.deepEqual(names(r.days[13].sessions), [['Main task', 1], ['Old task', 0.625], [idOf(5), 0.25]]);
  assert.equal(r.sessions[0].id, idOf(0));
});

test('sessions that name each other as sender are still counted once', (t) => {
  const appDataDirs = fixture(t, [[sentBy(at(0), idOf(1)), turn(at(0), 1_000_000)], [sentBy(at(0), idOf(0)), turn(at(0), 1_000_000)]]);
  const { sessions } = readDailySpending({ appDataDirs, nowMs: NOW, pricing });
  assert.equal(sessions.reduce((sum, s) => sum + s.cost, 0), 2);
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
  const day = { date: '2026-06-20', cost: 2, models: [{ name: 'Gemini 4 Hydrogen', cost: 2 }], sessions: [{ id: idOf(1), title: 'Today only', cost: 2 }] };
  const batch = { pending: 3, days: [] };
  const replies = [null, batch, batch, { pending: 0, estimated: false, total: 2, days: [day], sessions: [{ id: idOf(1), title: 'Main task', cost: 2 }] }];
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
  const chart = app.$('spending-days');
  const listed = () => app.$('spending-sessions').children.map((row) => row.children.map((c) => c.textContent).join(' '));
  assert.equal(chart.getAttribute('aria-valuetext'), 'All 1 days');
  assert.deepEqual(listed(), ['Main task $2.00']);

  const press = (key) => chart.dispatchEvent({ type: 'keydown', key, preventDefault() {} });
  press('ArrowRight');
  assert.equal(chart.getAttribute('aria-valuetext'), 'Sat, Jun 20: $2.00, Gemini 4 Hydrogen: $2.00');
  assert.deepEqual(listed(), ['Today only $2.00']);
  press('Escape');
  assert.deepEqual(listed(), ['Main task $2.00']);
  chart.children[0].click();
  assert.equal(app.$('spending-picked').textContent, 'Sat, Jun 20: $2.00');
});

test('the tooltip says whose sessions count: the app in Antigravity, every app in VS Code', async () => {
  const title = async (host) => (await bootWith([], host)).app.$('spending-toggle').getAttribute('title');
  assert.match(await title(), /in this app.*CLI sessions are not included/);
  assert.match(await title('vscode'), /all Antigravity sessions on this computer/);
});
