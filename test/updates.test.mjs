// Opt-in update check: the version compare, which installs can update
// themselves, the cached GitHub release lookup, the `agy plugin install`
// re-run, and the side pane's toggle, banner and Update button.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootApp, flush } from './helpers/dom.mjs';
import {
  CHECK_TTL_MS,
  LATEST_RELEASE_API,
  REPO_URL,
  checkErrorText,
  checkForUpdate,
  installErrorText,
  compareVersions,
  installKind,
  parseVersion,
  resetUpdateState,
  runUpdate,
} from '../sidecars/context_monitor/updates.mjs';

function pluginDir(t, version = '1.3.1') {
  const root = mkdtempSync(join(tmpdir(), 'agy-upd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plugin = join(root, 'plugins', 'context-monitor');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ name: 'context-monitor', version }));
  return { root, plugin, env: { AGY_CTX_PLUGIN_DIR: plugin } };
}

const release = (tag) => async (url) => {
  assert.equal(url, LATEST_RELEASE_API);
  return { ok: true, status: 200, json: async () => ({ tag_name: tag, html_url: `${REPO_URL}/releases/tag/${tag}` }) };
};

test('parseVersion and compareVersions read v-prefixed and pre-release tags', () => {
  assert.deepEqual(parseVersion('v1.4.0'), [1, 4, 0]);
  assert.deepEqual(parseVersion('2.0.1-rc.1'), [2, 0, 1]);
  assert.equal(parseVersion('latest'), null);
  assert.ok(compareVersions('v1.10.0', '1.9.9') > 0);
  assert.ok(compareVersions('1.3.1', 'v1.4.0') < 0);
  assert.equal(compareVersions('v1.3.1', '1.3.1'), 0);
  assert.equal(compareVersions('nope', '1.0.0'), 0);
});

test('installKind: only the copy agy installed can update itself; a symlinked checkout is left alone', (t) => {
  const { root, plugin, env } = pluginDir(t);
  assert.equal(installKind({ root: plugin, env }), 'managed');

  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
  const link = join(root, 'linked');
  symlinkSync(checkout, link);
  assert.equal(installKind({ root: checkout, env: { AGY_CTX_PLUGIN_DIR: link } }), 'linked');

  assert.equal(installKind({ root: checkout, env }), 'unmanaged');
  assert.equal(installKind({ root: plugin, env: { AGY_CTX_PLUGIN_DIR: join(root, 'missing') } }), 'unmanaged');
});

test('checkForUpdate reports a newer release and asks GitHub at most once per TTL', async (t) => {
  resetUpdateState();
  const { plugin, env } = pluginDir(t);
  let calls = 0;
  const fetchImpl = async (...a) => {
    calls += 1;
    return release('v1.4.0')(...a);
  };
  const s = await checkForUpdate({ root: plugin, env, fetchImpl, nowMs: 1_000 });
  assert.equal(s.current, '1.3.1');
  assert.equal(s.latest, '1.4.0');
  assert.equal(s.updateAvailable, true);
  assert.equal(s.canUpdate, true);
  assert.equal(s.error, null);

  await checkForUpdate({ root: plugin, env, fetchImpl, nowMs: 1_000 + CHECK_TTL_MS - 1 });
  await checkForUpdate({ root: plugin, env, fetchImpl, force: true, nowMs: 2_000 });
  assert.equal(calls, 1, 'cached within the TTL, and a force right after a check is throttled');
  await checkForUpdate({ root: plugin, env, fetchImpl, nowMs: 1_000 + CHECK_TTL_MS });
  assert.equal(calls, 2);
});

test('checkForUpdate: up to date, and errors are reported then backed off', async (t) => {
  resetUpdateState();
  const { plugin, env } = pluginDir(t, '1.4.0');
  const same = await checkForUpdate({ root: plugin, env, fetchImpl: release('v1.4.0'), nowMs: 0 });
  assert.equal(same.updateAvailable, false);

  resetUpdateState();
  let calls = 0;
  const down = async () => {
    calls += 1;
    return { ok: false, status: 503, json: async () => ({}) };
  };
  const failed = await checkForUpdate({ root: plugin, env, fetchImpl: down, nowMs: 0 });
  assert.match(failed.error, /503/);
  assert.equal(failed.updateAvailable, false);
  await checkForUpdate({ root: plugin, env, fetchImpl: down, nowMs: 60_000 });
  assert.equal(calls, 1, 'backs off after an error');
});

test('runUpdate re-runs agy plugin install from the repo and reports the new version', async (t) => {
  resetUpdateState();
  const { plugin, env } = pluginDir(t);
  const runs = [];
  const execFileImpl = (bin, args, opts, cb) => {
    runs.push({ bin, args });
    writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ version: '1.4.0' }));
    cb(null, 'Installed to … (replaced existing installation)\n', '');
  };
  const r = await runUpdate({ root: plugin, env, agyBin: '/bin/agy', execFileImpl });
  assert.deepEqual(runs, [{ bin: '/bin/agy', args: ['plugin', 'install', REPO_URL] }]);
  assert.equal(r.ok, true);
  assert.equal(r.previous, '1.3.1');
  assert.equal(r.current, '1.4.0');
});

test('runUpdate surfaces agy errors and refuses to clobber a symlinked checkout', async (t) => {
  const { root, plugin, env } = pluginDir(t);
  const fail = (bin, args, opts, cb) => cb(new Error('exit 1'), '', 'Error: could not clone repository\n');
  const r = await runUpdate({ root: plugin, env, agyBin: 'agy', execFileImpl: fail });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Update failed: could not clone repository');

  const link = join(root, 'linked');
  symlinkSync(plugin, link);
  let ran = false;
  const never = () => {
    ran = true;
  };
  const refused = await runUpdate({ root: plugin, env: { AGY_CTX_PLUGIN_DIR: link }, execFileImpl: never });
  assert.equal(ran, false);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /git pull/);
});

test('check and install failures read as one plain sentence', () => {
  assert.equal(checkErrorText(new TypeError('fetch failed')), 'Couldn’t reach GitHub. Check your connection.');
  assert.equal(checkErrorText(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'GitHub didn’t answer in time. Will retry later.');
  assert.equal(checkErrorText({ status: 403, message: 'GitHub returned 403' }), 'GitHub rate limit reached. Will retry later.');
  assert.equal(checkErrorText({ status: 502, message: 'GitHub returned 502' }), 'GitHub is having trouble (502). Will retry later.');
  assert.match(installErrorText(Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })), /^Couldn’t find the agy command\. Run agy plugin install https:/);
  assert.equal(installErrorText({ killed: true, signal: 'SIGTERM' }), 'agy plugin install took too long and was stopped. Try again.');
  assert.equal(installErrorText(new Error('exit 1'), 'Cloning…\nerror: permission denied\n'), 'Update failed: permission denied');
});

// ---------------------------------------------------------------------------
// Side pane

const SNAP = {
  conversationId: 'aaaaaaaa-1111-2222-3333-444444444444',
  hasData: true,
  etag: 'v1',
  model: 'gemini-4-hydrogen-high',
  currentContext: 40_000,
  modelContextLimit: 1_000_000,
  turnCount: 1,
  turns: [{ turn: 1, contextTokens: 40_000, cacheReadTokens: 0, newInputTokens: 40_000, outputTokens: 10 }],
  breakdown: {},
  cache: {},
};

const AVAILABLE = {
  current: '1.3.1',
  latest: '1.4.0',
  updateAvailable: true,
  canUpdate: true,
  installKind: 'managed',
  reason: null,
  error: null,
};

test('update check is on by default; unchecking it hides the banner and stops asking', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  assert.equal(app.$('update-check').checked, true);
  assert.deepEqual(app.updateRequests, [{ path: '/api/update-status', method: 'GET', force: null }]);
  assert.ok(!app.$('update-banner').classList.contains('hidden'));
  assert.ok(!app.$('sec-updates').classList.contains('hidden'));

  const box = app.$('update-check');
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  await flush();
  assert.equal(app.store.get('agy-ctx-update-check'), '0');
  assert.ok(app.$('update-banner').classList.contains('hidden'));
  assert.equal(app.$('update-status').textContent, '');

  const off = await bootApp({ snapshot: SNAP, storage: { 'agy-ctx-update-check': '0' }, updateStatus: AVAILABLE });
  assert.equal(off.$('update-check').checked, false);
  assert.deepEqual(off.updateRequests, []);
  assert.ok(off.$('update-banner').classList.contains('hidden'));
});

test('re-checking forces a fresh look, shows the banner, and Update installs then reloads', async () => {
  const app = await bootApp({
    snapshot: SNAP,
    storage: { 'agy-ctx-update-check': '0' },
    updateStatus: AVAILABLE,
    updateResult: { ...AVAILABLE, ok: true, previous: '1.3.1', current: '1.4.0', updateAvailable: false },
  });
  const box = app.$('update-check');
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  await flush();
  assert.equal(app.store.get('agy-ctx-update-check'), '1');
  assert.deepEqual(app.updateRequests, [{ path: '/api/update-status', method: 'GET', force: '1' }]);
  assert.ok(!app.$('update-banner').classList.contains('hidden'));
  assert.match(app.$('update-banner-text').textContent, /v1\.4\.0 is available/);
  assert.match(app.$('update-status').textContent, /v1\.3\.1 installed · v1\.4\.0 available/);
  assert.equal(app.$('update-btn').disabled, false);

  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  assert.deepEqual(app.updateRequests.at(-1), { path: '/api/update', method: 'POST', force: null });
  assert.match(app.$('update-banner-text').textContent, /Updated to v1\.4\.0/);
  const reload = app.timeouts.find((x) => x.ms === 1_200);
  assert.ok(reload, 'schedules a reload');
  reload.fn();
  assert.equal(app.win.location.reloads, 1);
});

test('a saved setting checks on load; dismissing hides the banner until the next release', async () => {
  const app = await bootApp({ snapshot: SNAP, storage: { 'agy-ctx-update-check': '1' }, updateStatus: AVAILABLE });
  assert.deepEqual(app.updateRequests, [{ path: '/api/update-status', method: 'GET', force: null }]);
  assert.ok(!app.$('update-banner').classList.contains('hidden'));
  app.$('update-dismiss').dispatchEvent({ type: 'click' });
  assert.ok(app.$('update-banner').classList.contains('hidden'));
  assert.equal(app.store.get('agy-ctx-update-dismissed'), '1.4.0');

  const again = await bootApp({ snapshot: SNAP, storage: Object.fromEntries(app.store), updateStatus: AVAILABLE });
  assert.ok(again.$('update-banner').classList.contains('hidden'));
  const newer = await bootApp({
    snapshot: SNAP,
    storage: Object.fromEntries(app.store),
    updateStatus: { ...AVAILABLE, latest: '1.5.0' },
  });
  assert.ok(!newer.$('update-banner').classList.contains('hidden'));
});

test('a linked checkout sees the release but its Update button is disabled with the reason', async () => {
  const app = await bootApp({
    snapshot: SNAP,
    storage: { 'agy-ctx-update-check': '1' },
    updateStatus: { ...AVAILABLE, canUpdate: false, installKind: 'linked', reason: 'This plugin is a symlinked checkout. Update it with git pull.' },
  });
  assert.equal(app.$('update-btn').disabled, true);
  assert.match(app.$('update-btn').getAttribute('title'), /git pull/);
  assert.equal(app.hooks.runPluginUpdate && (await app.hooks.runPluginUpdate()), null);
  assert.ok(!app.updateRequests.some((r) => r.path === '/api/update'));
});

test('a failed update says why and offers Retry', async () => {
  const app = await bootApp({
    snapshot: SNAP,
    storage: { 'agy-ctx-update-check': '1' },
    updateStatus: AVAILABLE,
    updateResult: { ...AVAILABLE, ok: false, error: 'agy plugin install failed: Error: could not clone repository' },
  });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  assert.ok(app.$('update-banner').classList.contains('is-failed'));
  assert.match(app.$('update-banner-text').textContent, /could not clone/);
  assert.equal(app.$('update-btn').textContent, 'Retry');
  assert.equal(app.win.location.reloads, 0);
});

// Antigravity restarts the sidecar as soon as agy replaces the plugin, so the
// Update request can lose its connection before it answers.
// `down` is how the restart looks from the pane: 'drop' is a lost connection,
// a number is the status Antigravity's proxy answers while the sidecar is gone.
function restartingSidecar(app, statusReplies, { down = 'drop', contextReplies = [] } = {}) {
  const realFetch = app.win.sidecar.fetch;
  const replies = [...statusReplies];
  const ctx = [...contextReplies];
  const contextDown = () => (ctx.length ? ctx.shift() === 'down' : false);
  const gone = () => {
    if (down === 'drop') throw new TypeError('Failed to fetch');
    return { ok: false, status: down, json: async () => { throw new SyntaxError('Unexpected token <'); } };
  };
  app.win.sidecar.fetch = async (url, init) => {
    const path = String(url);
    if (path === '/api/update') return gone();
    if (path.startsWith('/api/context') && contextDown()) return gone();
    if (path.startsWith('/api/update-status')) {
      const next = replies.length ? replies.shift() : 'down';
      if (next === 'down') return gone();
      if (typeof next === 'number') return { ok: false, status: next, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => structuredClone(next) };
    }
    return realFetch(url, init);
  };
}

// Runs the restart wait's 1s timers one at a time, as the clock would.
async function runRestartWaits(app, max = 40) {
  const done = new Set();
  for (let i = 0; i < max; i += 1) {
    await flush();
    const t = app.timeouts.find((x) => x.ms === 1_000 && !done.has(x));
    if (!t) break;
    done.add(t);
    t.fn();
  }
  await flush();
}

const reloadTimer = (app) => app.timeouts.find((x) => x.ms === 1_200);

test('a dropped connection mid-update waits for the restart, then reloads on the new version', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, ['down', 'down', { ...AVAILABLE, current: '1.4.0', updateAvailable: false }]);
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Monitor is restarting.');
  assert.ok(app.$('update-btn').hidden, 'no button while restarting');
  assert.ok(!app.$('update-banner').classList.contains('is-failed'));

  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
  reloadTimer(app).fn();
  assert.equal(app.win.location.reloads, 1);
});

for (const status of [502, 503, 504]) {
  test(`Antigravity's proxy answering ${status} mid-update reads as restarting, not failed`, async () => {
    const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
    restartingSidecar(app, ['down', 'down', { ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down: status });
    app.$('update-btn').dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Monitor is restarting.');
    assert.ok(!app.$('update-banner').classList.contains('is-failed'), 'never shows a failure while restarting');
    await runRestartWaits(app);
    assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
    assert.ok(reloadTimer(app));
  });
}

test('a proxy that keeps answering 502 is still down, not a new install: no early reload', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [], { down: 502 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Context Monitor didn’t come back after updating. Reopen the pane.');
  assert.equal(reloadTimer(app), undefined);
});

test('any non-JSON answer to Update (here a 404 or 401 from the proxy) waits for the restart too', async () => {
  for (const down of [404, 401]) {
    const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
    restartingSidecar(app, [{ ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down });
    app.$('update-btn').dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Monitor is restarting.', `on ${down}`);
    await runRestartWaits(app);
    assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…', `on ${down}`);
  }
});

test('a 404 while the sidecar is still gone is not mistaken for an older build', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  // update-status 404s twice; /api/context is down for the first and up for the second.
  restartingSidecar(app, [404, 404], { contextReplies: ['down', 'up'] });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.timeouts.filter((x) => x.ms === 1_000).length, 2, 'kept waiting after the first 404');
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('a sidecar that comes back without the update check is the new install: reload', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, ['down', 404]);
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
  assert.ok(reloadTimer(app));
});

test('a sidecar that comes back on the old version says the update did not install', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [AVAILABLE]);
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.ok(app.$('update-banner').classList.contains('is-failed'));
  assert.equal(app.$('update-banner-text').textContent, 'The update didn’t install. Still on v1.3.1.');
  assert.equal(app.$('update-btn').textContent, 'Retry');
  assert.equal(reloadTimer(app), undefined);
});

test('a sidecar that never comes back says to reopen the pane, and offers no Retry', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, []);
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.timeouts.filter((x) => x.ms === 1_000).length, 30, 'gives up after 30 tries');
  assert.equal(app.$('update-banner-text').textContent, 'Context Monitor didn’t come back after updating. Reopen the pane.');
  assert.ok(app.$('update-btn').hidden);
  assert.equal(reloadTimer(app), undefined);
});

test('an update check that can’t reach the sidecar says so, not "Failed to fetch" or a status code', async () => {
  for (const down of ['drop', 502]) {
    const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
    restartingSidecar(app, [], { down });
    await app.hooks.checkUpdates(true);
    assert.equal(app.$('update-status').textContent, 'Couldn’t reach the Context sidecar. Reopen the pane, then retry.');
  }
});

test('the IDE extension host hides the update check entirely', async () => {
  const app = await bootApp({ snapshot: SNAP, host: 'vscode', storage: { 'agy-ctx-update-check': '1' }, updateStatus: AVAILABLE });
  assert.equal(app.$('sec-updates'), null);
  assert.equal(app.$('update-banner'), null);
  assert.deepEqual(app.updateRequests, []);
});
