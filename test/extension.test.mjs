import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildVsix, installVsix, repoDir } from './helpers/zip.mjs';

// Installs the built .vsix into a folder whose path has spaces and non-ASCII
// characters (like a Windows profile), then activates the real extension.cjs
// against a minimal stand-in for the `vscode` API. Runs on Windows, macOS and
// Linux in CI, so it covers each OS's homedir lookup, path handling and the
// file:// import of the bundled parser.

const ID = 'cccccccc-1111-2222-3333-444444444444';
const require = createRequire(import.meta.url);

function makeVscodeStub(config = {}) {
  const calls = { commands: new Map(), views: new Map(), statusBar: null, executed: [] };
  const disposable = { dispose() {} };
  class MarkdownString {
    constructor() {
      this.value = '';
    }
    appendMarkdown(s) {
      this.value += s;
      return this;
    }
  }
  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    MarkdownString,
    Uri: {
      joinPath: (base, ...parts) => ({ fsPath: join(base.fsPath, ...parts) }),
    },
    window: {
      createStatusBarItem() {
        calls.statusBar = { text: '', tooltip: '', visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
        return calls.statusBar;
      },
      registerWebviewViewProvider(id, provider) {
        calls.views.set(id, provider);
        return disposable;
      },
      showQuickPick: async () => undefined,
    },
    commands: {
      registerCommand(id, fn) {
        calls.commands.set(id, fn);
        return disposable;
      },
      executeCommand: async (id) => {
        calls.executed.push(id);
      },
    },
    workspace: {
      getConfiguration: () => ({ get: (key, fallback) => (key in config ? config[key] : fallback) }),
      onDidChangeConfiguration: () => disposable,
    },
  };
  return { vscode, calls };
}

function makeWebviewView() {
  const posted = [];
  let onMessage = null;
  const view = {
    visible: true,
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-webview://test',
      asWebviewUri: (uri) => pathToFileURL(uri.fsPath).href,
      postMessage: async (msg) => {
        posted.push(msg);
        return true;
      },
      onDidReceiveMessage: (fn) => {
        onMessage = fn;
        return { dispose() {} };
      },
    },
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeVisibility: () => ({ dispose() {} }),
  };
  return { view, posted, send: (msg) => onMessage(msg) };
}

async function waitFor(check, what, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('installed extension activates and shows the latest session on this OS', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ext-'));
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DATA: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, USAGE: process.env.AGY_CTX_DISABLE_USAGE };
  const originalLoad = Module._load;
  let ext;
  t.after(() => {
    ext?.deactivate();
    Module._load = originalLoad;
    for (const [k, v] of Object.entries({ HOME: savedEnv.HOME, USERPROFILE: savedEnv.USERPROFILE, ANTIGRAVITY_EXECUTABLE_DATA_DIR: savedEnv.DATA, AGY_CTX_DISABLE_USAGE: savedEnv.USAGE })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.AGY_CTX_DISABLE_USAGE = '1';

  // 1. Install the real package somewhere awkward.
  const { pkg, vsixPath } = buildVsix();
  const installDir = join(root, 'Jöhn Doe', '.vscode', 'extensions', `${pkg.publisher}.${pkg.name}-${pkg.version}`);
  installVsix(vsixPath, installDir);

  // 2. A home directory with one Antigravity session. os.homedir() reads HOME
  //    on macOS/Linux and USERPROFILE on Windows, so set both.
  const home = join(root, 'Jöhn Doe');
  const logs = join(home, '.gemini', 'antigravity', 'brain', ID, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nPort it to Windows\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T15:04:10Z', model: 'gemini-4-neon-high', input_tokens: 230000, cache_read_tokens: 5600, output_tokens: 300 }),
    ].join('\r\n') + '\r\n',
  );
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Isolate from /mnt/<drive>/Users/*/.gemini when running inside WSL.
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(home, '.gemini', 'antigravity', 'sidecar_data', 'test');

  // 3. Load extension.cjs with `vscode` resolved to the stand-in.
  const { vscode, calls } = makeVscodeStub();
  Module._load = function load(request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  ext = require(join(installDir, pkg.main));

  const context = { extensionPath: installDir, extensionUri: { fsPath: installDir }, subscriptions: [] };
  ext.activate(context);

  // Everything package.json contributes is registered.
  for (const cmd of pkg.contributes.commands) {
    assert.ok(calls.commands.has(cmd.command), `command ${cmd.command} registered`);
  }
  for (const view of Object.values(pkg.contributes.views).flat()) {
    assert.ok(calls.views.has(view.id), `view ${view.id} registered`);
  }

  // 4. Status bar picks up the session (230K + 5.6K cached of a 1M window).
  await waitFor(() => calls.statusBar.text.includes('%'), 'status bar update');
  assert.equal(calls.statusBar.text, '$(pulse) 46% · 235.6K/512K');
  assert.equal(calls.statusBar.visible, true);
  assert.match(calls.statusBar.tooltip.value, /Port it to Windows/);

  // 5. The webview gets HTML that points at the installed media files, and
  //    answers a fetch with the session snapshot.
  const { view, posted, send } = makeWebviewView();
  calls.views.get('antigravityContextMonitor.view').resolveWebviewView(view);
  assert.match(view.webview.html, /Content-Security-Policy/);
  const scripts = [...view.webview.html.matchAll(/<script nonce="[^"]+" src="([^"]+)" defer><\/script>/g)].map((m) => m[1]);
  const ui = [...readFileSync(join(repoDir, 'sidecars', 'context_monitor', 'index.html'), 'utf8').matchAll(/src="\/ui\?file=([\w-]+\.js)"/g)].map((m) => `ui/${m[1]}`);
  assert.ok(ui.length > 1);
  assert.deepEqual(scripts, ui.map((f) => pathToFileURL(join(installDir, 'media', f)).href), 'every ui/ script, in order, with the nonce');
  assert.ok(view.webview.html.includes(pathToFileURL(join(installDir, 'media', 'styles.css')).href), 'styles.css URI');

  await send({ type: 'fetchContext', reqId: 1, etag: '' });
  const reply = await waitFor(() => posted.find((m) => m.type === 'fetchContextResult' && m.reqId === 1), 'fetch reply');
  assert.equal(reply.error, undefined);
  assert.equal(reply.data.conversationId, ID);
  assert.equal(reply.data.hasData, true);
  assert.equal(reply.data.currentContext, 235600);

  // A repeat fetch with the returned etag is answered as unchanged.
  await send({ type: 'fetchContext', reqId: 2, etag: reply.data.etag });
  const again = await waitFor(() => posted.find((m) => m.reqId === 2), 'second fetch reply');
  assert.equal(again.data.unchanged, true);

  // Beta settings read and write the same ~/.gemini file the plugin's hooks use.
  await send({ type: 'betaConfig', reqId: 3, method: 'GET', body: null });
  const betaGet = await waitFor(() => posted.find((m) => m.type === 'betaConfigResult' && m.reqId === 3), 'beta get');
  assert.equal(betaGet.error, undefined);
  assert.equal(betaGet.data.compactionNudge, false);
  await send({ type: 'betaConfig', reqId: 4, method: 'POST', body: { compactionNudge: true } });
  const betaSet = await waitFor(() => posted.find((m) => m.type === 'betaConfigResult' && m.reqId === 4), 'beta save');
  assert.equal(betaSet.data.compactionNudge, true);
  const betaFile = JSON.parse(readFileSync(join(home, '.gemini', 'context-monitor-beta.json'), 'utf8'));
  assert.equal(betaFile.compactionNudge, true);

  // The page's bridge routes /api/beta-config to that handler, not to a context fetch.
  const bridge = /<script nonce="[^"]+">([\s\S]*?acquireVsCodeApi[\s\S]*?)<\/script>/.exec(view.webview.html)[1];
  const toHost = [];
  let onPage = null;
  const page = {
    acquireVsCodeApi: () => ({ postMessage: (m) => toHost.push(m), getState: () => ({}), setState() {} }),
    addEventListener: (type, fn) => {
      if (type === 'message') onPage = fn;
    },
    URL,
    setTimeout,
    clearTimeout,
    JSON,
    Promise,
    Map,
    Object,
    String,
  };
  page.window = page;
  vm.runInContext(bridge, vm.createContext(page));
  const pending = page.sidecar.fetch('/api/beta-config', { method: 'POST', body: JSON.stringify({ quotaPressureNudge: true }) });
  const out = toHost.find((m) => m.type === 'betaConfig');
  assert.deepEqual({ ...out, reqId: 0 }, { type: 'betaConfig', reqId: 0, method: 'POST', body: { quotaPressureNudge: true } });
  assert.ok(!toHost.some((m) => m.type === 'fetchContext'));
  onPage({ data: { type: 'betaConfigResult', reqId: out.reqId, data: { quotaPressureNudge: true } } });
  const res = await pending;
  assert.equal(res.ok, true);
  assert.deepEqual(await res.json(), { quotaPressureNudge: true });

  // ...and /api/sessions (the session picker) to its own handler.
  // The list's page size and search go along as `query`.
  const sessionsPending = page.sidecar.fetch('/api/sessions?limit=40&q=notes', { method: 'POST', body: JSON.stringify({ pinned: ID }) });
  const sessionsOut = toHost.find((m) => m.type === 'sessions');
  assert.deepEqual(
    { ...sessionsOut, reqId: 0 },
    { type: 'sessions', reqId: 0, method: 'POST', body: { pinned: ID }, query: { limit: '40', q: 'notes' } },
  );
  assert.ok(!toHost.some((m) => m.type === 'fetchContext'));
  onPage({ data: { type: 'sessionsResult', reqId: sessionsOut.reqId, data: { current: ID, pinned: ID, sessions: [] } } });
  assert.deepEqual(await (await sessionsPending).json(), { current: ID, pinned: ID, sessions: [] });

  // ...and the recurring failures check and the cost chart to theirs.
  for (const path of ['/api/failures', '/api/spending']) {
    const asked = page.sidecar.fetch(path, { method: 'GET' });
    const request = toHost.at(-1);
    assert.deepEqual({ ...request, reqId: 0 }, { type: 'pastSessions', reqId: 0, path });
    await send(request);
    const answer = await waitFor(() => posted.find((m) => m.type === 'pastSessionsResult' && m.reqId === request.reqId), path);
    assert.equal(answer.error, undefined);
    onPage({ data: answer });
    assert.equal((await (await asked).json()).pending, 0);
  }
  const { days } = posted.findLast((m) => m.type === 'pastSessionsResult').data;
  assert.equal(days.length, 14);

  // 6. The open command focuses the view.
  await calls.commands.get('antigravityContextMonitor.open')();
  assert.deepEqual(calls.executed, ['antigravityContextMonitor.view.focus']);
});

test('one poll at pollIntervalMs feeds both the status bar and the webview', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ext-poll-'));
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DATA: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, USAGE: process.env.AGY_CTX_DISABLE_USAGE };
  const originalLoad = Module._load;
  let ext;
  t.after(() => {
    ext?.deactivate();
    Module._load = originalLoad;
    for (const [k, v] of Object.entries({ HOME: savedEnv.HOME, USERPROFILE: savedEnv.USERPROFILE, ANTIGRAVITY_EXECUTABLE_DATA_DIR: savedEnv.DATA, AGY_CTX_DISABLE_USAGE: savedEnv.USAGE })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.AGY_CTX_DISABLE_USAGE = '1';

  const { pkg, vsixPath } = buildVsix();
  const installDir = join(root, 'ext', `${pkg.publisher}.${pkg.name}-${pkg.version}`);
  installVsix(vsixPath, installDir);
  const home = join(root, 'home');
  const logs = join(home, '.gemini', 'antigravity', 'brain', ID, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, 'transcript_full.jsonl');
  const planner = (step, input) =>
    JSON.stringify({ step_index: step, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T15:04:10Z', model: 'gemini-4-neon-high', input_tokens: input, cache_read_tokens: 0, output_tokens: 300 }) + '\n';
  writeFileSync(
    transcript,
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nPoll once\n</USER_REQUEST>' }) + '\n' + planner(1, 100_000),
  );
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Isolate from /mnt/<drive>/Users/*/.gemini when running inside WSL, where the
  // WSL workflow's Windows-side session would otherwise show up in quiet polls.
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(home, '.gemini', 'antigravity', 'sidecar_data', 'test');

  const { vscode, calls } = makeVscodeStub({ pollIntervalMs: 500 });
  Module._load = function load(request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  ext = require(join(installDir, pkg.main));
  ext.activate({ extensionPath: installDir, extensionUri: { fsPath: installDir }, subscriptions: [] });
  await waitFor(() => calls.statusBar.text.includes('100.0K'), 'first status bar update');

  // The bridge exposes the push channel, so the page runs no poll of its own.
  const { view, posted, send } = makeWebviewView();
  calls.views.get('antigravityContextMonitor.view').resolveWebviewView(view);
  assert.match(view.webview.html, /onSnapshot/);

  // The webview's first fetch is answered from the shared poll's snapshot, without re-reading the transcript.
  const parser = await import(pathToFileURL(join(installDir, 'shared', 'parser.mjs')).href);
  const readsBefore = parser.parserCacheStats();
  await send({ type: 'fetchContext', reqId: 1, etag: '' });
  const reply = await waitFor(() => posted.find((m) => m.reqId === 1), 'fetch reply');
  assert.equal(reply.data.currentContext, 100_000);
  const readsAfter = parser.parserCacheStats();
  assert.equal(readsAfter.fullReads + readsAfter.incrementalReads, readsBefore.fullReads + readsBefore.incrementalReads);

  // A new turn reaches both surfaces from the same poll: the status bar and a pushed snapshot.
  appendFileSync(transcript, planner(2, 150_000));
  const pushed = await waitFor(
    () => posted.find((m) => m.type === 'snapshot' && m.data?.currentContext === 150_000),
    'pushed snapshot',
    3000,
  );
  assert.equal(pushed.data.conversationId, ID);
  assert.match(calls.statusBar.text, /150\.0K/);

  // Quiet polls push nothing new.
  const pushes = posted.filter((m) => m.type === 'snapshot').length;
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(posted.filter((m) => m.type === 'snapshot').length, pushes);
});

test('Auto mode stays on the parent session when a subagent transcript is written later', async (t) => {
  const PARENT = 'aaaaaaaa-1111-2222-3333-444444444444';
  const CHILD = 'bbbbbbbb-1111-2222-3333-444444444444';
  const root = mkdtempSync(join(tmpdir(), 'agy-ext-sub-'));
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DATA: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, USAGE: process.env.AGY_CTX_DISABLE_USAGE };
  const originalLoad = Module._load;
  let ext;
  t.after(() => {
    ext?.deactivate();
    Module._load = originalLoad;
    for (const [k, v] of Object.entries({ HOME: savedEnv.HOME, USERPROFILE: savedEnv.USERPROFILE, ANTIGRAVITY_EXECUTABLE_DATA_DIR: savedEnv.DATA, AGY_CTX_DISABLE_USAGE: savedEnv.USAGE })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.AGY_CTX_DISABLE_USAGE = '1';

  const { pkg, vsixPath } = buildVsix();
  const installDir = join(root, 'ext', `${pkg.publisher}.${pkg.name}-${pkg.version}`);
  installVsix(vsixPath, installDir);

  const home = join(root, 'home');
  const logs = (id) => join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs(PARENT), { recursive: true });
  mkdirSync(logs(CHILD), { recursive: true });
  const parentFile = join(logs(PARENT), 'transcript_full.jsonl');
  const childFile = join(logs(CHILD), 'transcript.jsonl');
  writeFileSync(
    parentFile,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nBig parent task\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 600000, cache_read_tokens: 0, output_tokens: 300, tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Checker', TypeName: 'browser' } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{\n  "conversationId": "${CHILD}"\n}` },
    ].map((s) => JSON.stringify(s)).join('\n') + '\n',
  );
  writeFileSync(
    childFile,
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nCheck it\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 30000, cache_read_tokens: 0, output_tokens: 100 },
    ].map((s) => JSON.stringify(s)).join('\n') + '\n',
  );
  // The child wrote last.
  const { utimesSync } = await import('node:fs');
  utimesSync(parentFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Isolate from /mnt/<drive>/Users/*/.gemini on WSL, where a recently
  // written Windows-side session would otherwise beat the backdated parent.
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(home, '.gemini', 'antigravity', 'sidecar_data', 'test');

  const { vscode, calls } = makeVscodeStub();
  let pickItems = null;
  vscode.window.showQuickPick = async (items) => {
    pickItems = items;
    return undefined;
  };
  Module._load = function load(request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  ext = require(join(installDir, pkg.main));
  ext.activate({ extensionPath: installDir, extensionUri: { fsPath: installDir }, subscriptions: [] });

  await waitFor(() => calls.statusBar.text.includes('%'), 'status bar update');
  assert.equal(calls.statusBar.text, '$(warning) 60% · 600.0K/1M', 'Auto follows the parent, not the newer child');
  assert.match(calls.statusBar.tooltip.value, /Big parent task/);

  // The child can still be pinned explicitly from the session picker.
  await calls.commands.get('antigravityContextMonitor.selectSession')();
  const child = pickItems.find((it) => it.id === CHILD);
  assert.ok(child, 'child listed in the picker');
  assert.match(child.description, /^subagent · /);

  // The pane's session picker lists the same sessions and shares the pin with
  // the status bar.
  const { view, posted, send } = makeWebviewView();
  calls.views.get('antigravityContextMonitor.view').resolveWebviewView(view);
  const reply = (reqId) => waitFor(() => posted.find((m) => m.type === 'sessionsResult' && m.reqId === reqId), `sessions reply ${reqId}`);

  await send({ type: 'sessions', reqId: 1, method: 'GET', body: null });
  const list = await reply(1);
  assert.equal(list.error, undefined);
  assert.equal(list.data.current, PARENT, 'Follow tracks the parent');
  assert.equal(list.data.pinned, '');
  assert.deepEqual(
    list.data.sessions.map((s) => [s.id, s.title, s.isSubagent]),
    [
      [CHILD, 'Check it', true],
      [PARENT, 'Big parent task', false],
    ],
  );
  assert.ok(list.data.sessions.every((s) => !('path' in s)), 'no file paths reach the page');
  assert.equal(list.data.hasMore, false);

  // The pane's search and page size reach the list.
  await send({ type: 'sessions', reqId: 11, method: 'GET', body: null, query: { q: 'parent', limit: '20' } });
  assert.deepEqual((await reply(11)).data.sessions.map((s) => s.id), [PARENT]);
  await send({ type: 'sessions', reqId: 12, method: 'GET', body: null, query: { limit: '1' } });
  const firstPage = (await reply(12)).data;
  assert.deepEqual([firstPage.sessions.map((s) => s.id), firstPage.hasMore], [[CHILD], true]);
  const [lastOnFirst] = firstPage.sessions;
  await send({
    type: 'sessions',
    reqId: 13,
    method: 'GET',
    body: null,
    query: { limit: '1', cursor: `${lastOnFirst.mtimeMs}:${lastOnFirst.id}`, since: String(firstPage.asOf) },
  });
  const secondPage = (await reply(13)).data;
  assert.deepEqual([secondPage.sessions.map((s) => s.id), secondPage.hasMore], [[PARENT], false]);
  assert.ok(secondPage.moved.every((s) => s.id === CHILD), 'moved holds only what the first page listed');

  await send({ type: 'sessions', reqId: 2, method: 'POST', body: { pinned: CHILD } });
  assert.equal((await reply(2)).data.pinned, CHILD);
  assert.equal(calls.statusBar.text, '$(pulse) 6% · 30.0K/512K', 'the status bar follows the pin');

  await send({ type: 'sessions', reqId: 3, method: 'POST', body: { pinned: '../../etc' } });
  assert.match((await reply(3)).error, /Invalid session id/);

  await send({ type: 'sessions', reqId: 4, method: 'POST', body: { pinned: '' } });
  assert.equal((await reply(4)).data.pinned, '');
  assert.equal(calls.statusBar.text, '$(warning) 60% · 600.0K/1M', 'reset goes back to Auto');

  // The toolbar pins the session Auto is already on, then goes back to Auto:
  // the tracked session never changes, so the open pane is told to refresh
  // and re-reads the pin.
  const refreshes = () => posted.filter((m) => m.type === 'forceRefresh').length;
  const before = refreshes();
  vscode.window.showQuickPick = async (items) => items.find((it) => it.id === PARENT);
  await calls.commands.get('antigravityContextMonitor.selectSession')();
  assert.equal(refreshes(), before + 1);
  await send({ type: 'sessions', reqId: 5, method: 'GET', body: null });
  assert.equal((await reply(5)).data.pinned, PARENT);

  vscode.window.showQuickPick = async (items) => items.find((it) => it.id === '');
  await calls.commands.get('antigravityContextMonitor.selectSession')();
  assert.equal(refreshes(), before + 2);
  await send({ type: 'sessions', reqId: 6, method: 'GET', body: null });
  assert.equal((await reply(6)).data.pinned, '');
  assert.equal(calls.statusBar.text, '$(warning) 60% · 600.0K/1M');

  // A cancelled pick changes nothing and sends nothing.
  vscode.window.showQuickPick = async () => undefined;
  await calls.commands.get('antigravityContextMonitor.selectSession')();
  assert.equal(refreshes(), before + 2);
});
