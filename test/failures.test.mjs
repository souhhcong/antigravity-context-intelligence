import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFailures, findRecurringFailures } from '../sidecars/context_monitor/parser/failures.mjs';
import { clearParserCaches } from '../sidecars/context_monitor/parser/state.mjs';
import { bootApp, flush } from './helpers/dom.mjs';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const DAY = 86_400_000;
const run = (CommandLine) => ({ name: 'run_command', args: { CommandLine } });
const calls = (...tool_calls) => ({ type: 'PLANNER_RESPONSE', tool_calls });
const result = (content, extra = {}) => ({ type: 'GENERIC', status: 'DONE', created_at: new Date(NOW - DAY).toISOString(), content, ...extra });
const exited = (code, output) => result(`Created At: x\nCommand exited with code ${code}.\nCommand output:\n${output}`);
const kinds = (steps) => findFailures(steps).map((f) => (f.name ? `${f.kind}:${f.name}` : f.kind));

const NO_RG = [calls(run('rg -n foo src')), exited(127, 'zsh:1: command not found: rg')];
const LOCKED = exited(128, "fatal: Unable to create '/w/.git/index.lock': Operation not permitted");

test('each known failure is recognized from the text Antigravity records', () => {
  assert.deepEqual(kinds(NO_RG), ['missing-command:rg']);
  assert.deepEqual(kinds([calls(run('fd x')), exited(127, 'bash: line 1: fd: command not found')]), ['missing-command:fd']);
  assert.deepEqual(kinds([calls(run('fd x')), exited(127, 'zsh: command not found: fd')]), ['missing-command:fd']);
  for (const command of ['git add .', 'cd /w && git add .', '/usr/bin/git add .', '(git add .)', 'sudo git -C /w add .', 'bash -c "git add ."', '"git" add .', 'git.exe add .', '"C:\\Program Files\\Git\\cmd\\git.exe" add .']) {
    assert.deepEqual(kinds([calls(run(command)), LOCKED]), ['git-sandbox'], command);
  }
  assert.deepEqual(kinds([calls(run('git push')), exited(128, 'fatal: Could not resolve host: github.com')]), ['git-sandbox']);
  assert.deepEqual(
    kinds([calls(run('uv run python -c \'\nprint(f"{a[\\"b\\"]}")\'')), exited(1, 'SyntaxError: unexpected character after line continuation character')]),
    ['python-quotes'],
  );
  const error = (text) => result(`Encountered error in step execution: ${text}`, { status: 'ERROR' });
  assert.deepEqual(kinds([calls({ name: 'edit_file', args: {} }), error('target content not found in the file; the Target must match')]), ['edit-mismatch']);
  assert.deepEqual(kinds([calls({ name: 'read_file', args: {} }), error('file does not exist')]), ['missing-file']);
});

test('output that only mentions an error is not a failure', () => {
  assert.deepEqual(kinds([calls(run('grep -rn "not found" log.txt')), result('Command completed.\nzsh:1: command not found: rg')]), []);
  assert.deepEqual(kinds([calls(run('cat old.log')), exited(0, 'Command exited with code 127.\nzsh:1: command not found: rg')]), []);
  assert.deepEqual(kinds([calls({ name: 'read_file', args: {} }), result('1: throw new Error("file does not exist")')]), []);
  // Git's own failure, not the sandbox's, and the sandbox's text from a command that is not git.
  assert.deepEqual(kinds([calls(run('git merge x')), exited(1, 'CONFLICT (content): Merge conflict in a.js')]), []);
  for (const command of ['curl -o ~/git/app/x https://example.com', 'cd ~/git && curl https://example.com', 'curl https://example.com/git', 'brew install gh']) {
    assert.deepEqual(kinds([calls(run(command)), exited(6, 'Could not resolve host: example.com')]), [], command);
  }
  // A project tool that isn't installed, not a command the agent chose.
  for (const [command, name] of [['npm run lint', 'eslint'], ['npm run eslint', 'eslint'], ['npm run test:node', 'node'], ['cargo build', 'rg'], ['make target', 'rg'], ['./build.sh', 'sh'], ['cat > a.mjs <<E\nimport { jest } from "x"\nE\nnpm test', 'jest'], ['git commit -m "Tidy\n\n- eslint cleanup" && npm run lint', 'eslint'], ['npm i "node>=18"', 'rg']]) {
    assert.deepEqual(kinds([calls(run(command)), exited(127, `sh: ${name}: command not found`)]), [], command);
  }
  for (const command of ['rg', 'cd src && rg -n x', 'ls | xargs -0 rg x', 'LC_ALL=C rg x', 'bash -lc "rg x"', 'for f in a; do rg x $f; done', 'echo $(rg x)', 'timeout 5 rg x', '{ rg x; }', 'if a; then b; elif rg x; then c; fi', 'ls | xargs -n 1 rg', 'rg>out', 'FOO="a b" rg x', 'cd src\n\n  rg x']) {
    assert.deepEqual(kinds([calls(run(command)), exited(127, 'zsh:1: command not found: rg')]), ['missing-command:rg'], command);
  }
  assert.deepEqual(kinds([calls(run('curl https://example.com')), exited(6, 'Could not resolve host: example.com')]), []);
});

test('parallel results pair with their own call, and malformed steps are skipped', () => {
  const steps = [
    calls(run('ls'), run('git commit -m x'), {}),
    result('ok'),
    { type: 'SYSTEM_MESSAGE', content: 'Command exited with code 1' },
    LOCKED,
    exited(1, 'zsh:1: command not found: rg'),
    result(undefined, { status: 'ERROR' }),
    { type: 'PLANNER_RESPONSE' },
    exited(1, 'zsh:1: command not found: rg'),
  ];
  assert.deepEqual(kinds(steps), ['git-sandbox']);
});

/** An app data dir holding `sessions` ({ name: steps }), all last written a day before NOW. */
function history(t, sessions) {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-failures-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = Object.values(sessions).map((steps, i) => {
    const logs = join(root, 'brain', `${String(i).padStart(8, '0')}-1111-2222-3333-444444444444`, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const path = join(logs, 'transcript_full.jsonl');
    writeFileSync(path, steps.map((s) => `${JSON.stringify(s)}\n`).join(''));
    utimesSync(path, (NOW - DAY) / 1000, (NOW - DAY) / 1000);
    return path;
  });
  return { appDataDirs: [root], paths };
}

test('only failures repeated across sessions within the window are listed, most frequent first', (t) => {
  const old = { ...LOCKED, created_at: new Date(NOW - 40 * DAY).toISOString() };
  const git = [calls(run('git add .')), LOCKED];
  const missing = [calls({ name: 'read_file', args: {} }), result('file does not exist', { status: 'ERROR' })];
  const { appDataDirs } = history(t, {
    a: [...NO_RG, ...NO_RG, ...git, ...missing, ...missing, ...missing],
    b: [...NO_RG, ...NO_RG, ...git, ...git, calls(run('git add .')), old],
  });
  const { failures, ...rest } = findRecurringFailures({ appDataDirs, nowMs: NOW });
  assert.deepEqual(rest, { days: 30, sessions: 2, pending: 0 });
  // Three missing files in one session are not recurring; the 40-day-old git failure is not counted.
  assert.deepEqual(failures.map((f) => [f.title, f.count, f.sessions, f.lastMs]), [
    ['rg is not installed', 4, 2, NOW - DAY],
    ['Git blocked by the sandbox', 3, 2, NOW - DAY],
  ]);
  assert.match(failures[0].rule, /^`rg` is not installed/);
  assert.ok(!JSON.stringify(failures).includes('{name}'));
});

test('a budget spreads the reading over calls, and a session that grew is read again', (t) => {
  const { appDataDirs, paths } = history(t, { a: NO_RG, b: NO_RG, c: NO_RG });
  const ask = () => findRecurringFailures({ appDataDirs, nowMs: NOW, budgetMs: 0 });
  assert.deepEqual([ask().pending, ask().pending, ask().pending], [2, 1, 0]);
  assert.equal(ask().failures[0].count, 3);
  appendFileSync(paths[0], NO_RG.map((s) => `${JSON.stringify(s)}\n`).join(''));
  assert.equal(ask().failures[0].count, 4);
});

const FOUND = {
  days: 30, sessions: 9, pending: 0,
  failures: [{ id: 'missing-command:rg', title: 'rg is not installed', detail: 'Install rg.', rule: 'Do not call `rg`.', count: 13, sessions: 12, lastMs: NOW }],
};

/** Boots the pane on a host whose /api/failures gives `replies` in turn (the last one repeats). */
async function bootWith(replies, { storage } = {}) {
  let asked = 0;
  const copied = [];
  const fetch = async (url) => {
    if (url !== '/api/failures') return { ok: false, status: 404, json: async () => ({}) };
    const reply = replies[Math.min(asked, replies.length - 1)];
    asked += 1;
    return { ok: Boolean(reply), status: reply ? 200 : 500, json: async () => structuredClone(reply) };
  };
  const app = await bootApp({ storage, extraWindow: { sidecar: { fetch }, navigator: { clipboard: { writeText: async (s) => copied.push(s) } } } });
  const turn = async (on) => {
    app.$('failure-check').checked = on;
    app.$('failure-check').dispatchEvent({ type: 'change' });
    await flush();
  };
  return { app, copied, turn, asked: () => asked };
}

test('Settings reads past sessions only once turned on, follows the batches, and copies a rule', async () => {
  const { app, copied, turn, asked } = await bootWith([{ ...FOUND, pending: 4, failures: [] }, FOUND]);
  app.$('tabbtn-settings').click();
  await flush();
  assert.equal(asked(), 0, 'off by default');

  await turn(true);
  assert.equal(app.store.get('agy-ctx-failure-check'), '1');
  assert.equal(app.$('failure-status').textContent, 'Checking 9 sessions…');
  app.timeouts.findLast((x) => x.ms === 100).fn();
  await flush();
  assert.equal(app.$('failure-status').textContent, '');
  const row = app.$('failure-list').children[0].children[0];
  assert.equal(row.children[0].textContent, 'rg is not installed');
  assert.match(row.children[1].textContent, /^13× · last /);
  row.click();
  await flush();
  assert.deepEqual(copied, ['- Do not call `rg`.\n']);
  assert.equal(row.children[1].textContent, 'Rule copied');

  await turn(false);
  assert.equal(app.$('failure-list').children.length, 0);
  assert.equal(asked(), 2);
});

test('Settings says when nothing recurs or the check fails', async () => {
  const storage = { 'agy-ctx-failure-check': '1' };
  const open = async (replies, opts) => {
    const booted = await bootWith(replies, opts);
    booted.app.$('tabbtn-settings').click();
    await flush();
    return booted;
  };
  assert.equal((await open([{ ...FOUND, failures: [] }], { storage })).app.$('failure-status').textContent, 'Nothing recurring in the last 30 days.');
  assert.equal((await open([null], { storage })).app.$('failure-status').textContent, 'Couldn’t check past sessions.');
});

test('a long script is checked for a missing command without a pause', () => {
  for (const part of ['\n', ' ', 'a=b\n', 'a=b ', ';a=', '-x ', ';-', ';timeout ', 'timeout  -x ', 'timeout  a=b ', 'timeout 5 ', 'env\t \t', '"']) {
    const command = part.repeat(Math.ceil(65_536 / part.length));
    const start = performance.now();
    assert.deepEqual(kinds([calls(run(command)), exited(127, 'zsh:1: command not found: rg')]), []);
    const ms = performance.now() - start;
    assert.ok(ms < 1000, `${JSON.stringify(part)} took ${Math.round(ms)} ms`);
  }
});
