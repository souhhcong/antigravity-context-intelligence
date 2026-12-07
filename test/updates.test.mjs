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
  RENAMED_PLUGIN_NAME,
  checkErrorText,
  checkForUpdate,
  installErrorText,
  compareVersions,
  installKind,
  parseVersion,
  renamedVersion,
  resetUpdateState,
  runUpdate,
} from '../sidecars/context_monitor/updates.mjs';

// A throwaway HOME with this plugin installed where agy puts it:
// <home>/.gemini/config/plugins/context-monitor.
function pluginHome(t, version = '1.3.1') {
  const home = mkdtempSync(join(tmpdir(), 'agy-upd-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plugin = join(home, '.gemini', 'config', 'plugins', 'context-monitor');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ name: 'context-monitor', version }));
  return { home, plugin };
}

const release = (tag) => async (url) => {
  assert.equal(url, LATEST_RELEASE_API);
  return { ok: true, status: 200, json: async () => ({ tag_name: tag, html_url: `${REPO_URL}/releases/tag/${tag}` }) };
};

// agy stand-in: records the call and leaves `version` (or nothing) on disk.
function fakeAgy(plugin, { version, err = null, stderr = '' } = {}) {
  const runs = [];
  const execFileImpl = (bin, args, opts, cb) => {
    runs.push({ bin, args, home: opts.env.HOME });
    if (version) writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ version }));
    cb(err, err ? '' : 'Installed to … (replaced existing installation)\n', stderr);
  };
  return { runs, execFileImpl };
}

test('parseVersion and compareVersions read v-prefixed and pre-release tags', () => {
  assert.deepEqual(parseVersion('v1.4.0'), [1, 4, 0, '']);
  assert.deepEqual(parseVersion('2.0.1-rc.1'), [2, 0, 1, 'rc.1']);
  assert.equal(parseVersion('latest'), null);
  assert.ok(compareVersions('v1.10.0', '1.9.9') > 0);
  assert.ok(compareVersions('1.3.1', 'v1.4.0') < 0);
  assert.equal(compareVersions('v1.3.1', '1.3.1'), 0);
  assert.equal(compareVersions('nope', '1.0.0'), 0);
});

test('installKind checks the path agy installs to: managed copy, symlinked checkout, or elsewhere', (t) => {
  const { home, plugin } = pluginHome(t);
  assert.equal(installKind({ root: plugin, home }), 'managed');

  // The install path is a symlink to a checkout: a dev setup reinstalling would clobber.
  const linkedHome = pluginHome(t);
  const checkout = join(linkedHome.home, 'checkout');
  mkdirSync(checkout);
  rmSync(linkedHome.plugin, { recursive: true });
  symlinkSync(checkout, linkedHome.plugin);
  assert.equal(installKind({ root: checkout, home: linkedHome.home }), 'linked');

  // Running from somewhere agy doesn't own, or nothing installed at all.
  assert.equal(installKind({ root: checkout, home }), 'unmanaged');
  assert.equal(installKind({ root: plugin, home: join(home, 'nowhere') }), 'unmanaged');
});

test('checkForUpdate reports a newer release and asks GitHub at most once per TTL', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  let calls = 0;
  const fetchImpl = async (...a) => {
    calls += 1;
    return release('v1.4.0')(...a);
  };
  const s = await checkForUpdate({ root: plugin, home, fetchImpl, nowMs: 1_000 });
  assert.equal(s.current, '1.3.1');
  assert.equal(s.latest, '1.4.0');
  assert.equal(s.updateAvailable, true);
  assert.equal(s.canUpdate, true);
  assert.equal(s.error, null);
  assert.equal(s.updating, false);
  assert.equal(s.lastUpdate, null);

  await checkForUpdate({ root: plugin, home, fetchImpl, nowMs: 1_000 + CHECK_TTL_MS - 1 });
  await checkForUpdate({ root: plugin, home, fetchImpl, force: true, nowMs: 2_000 });
  assert.equal(calls, 1, 'cached within the TTL, and a force right after a check is throttled');
  await checkForUpdate({ root: plugin, home, fetchImpl, nowMs: 1_000 + CHECK_TTL_MS });
  assert.equal(calls, 2);
});

test('checkForUpdate: up to date, and errors are reported then backed off', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t, '1.4.0');
  const same = await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  assert.equal(same.updateAvailable, false);

  resetUpdateState();
  let calls = 0;
  const down = async () => {
    calls += 1;
    return { ok: false, status: 503, json: async () => ({}) };
  };
  const failed = await checkForUpdate({ root: plugin, home, fetchImpl: down, nowMs: 1_000 });
  assert.match(failed.error, /503/);
  assert.equal(failed.updateAvailable, false);
  await checkForUpdate({ root: plugin, home, fetchImpl: down, nowMs: 60_000 });
  assert.equal(calls, 1, 'backs off after an error');
});

test('runUpdate runs agy with the HOME it checked, and succeeds only once a newer version is on disk', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  const agy = fakeAgy(plugin, { version: '1.4.0' });
  const pending = runUpdate({ root: plugin, home, agyBin: '/bin/agy', execFileImpl: agy.execFileImpl, requested: '1.4.0' });
  const r = await pending;
  assert.deepEqual(agy.runs, [{ bin: '/bin/agy', args: ['plugin', 'install', `${REPO_URL}/tree/v1.4.0`], home }]);
  assert.equal(r.ok, true);
  assert.equal(r.previous, '1.3.1');
  assert.equal(r.current, '1.4.0');
  assert.equal(r.expected, '1.4.0');
  assert.deepEqual(r.lastUpdate, { ok: true, error: null, current: '1.4.0' });
  assert.equal(r.updating, false);
});

// A release under the new id: agy installs it in its own folder beside this copy.
function renamedAgy(home, { version, repository = REPO_URL, migrate = true } = {}) {
  const runs = [];
  const dir = join(home, '.gemini', 'config', 'plugins', RENAMED_PLUGIN_NAME);
  const execFileImpl = (bin, args, opts, cb) => {
    runs.push(args.join(' '));
    mkdirSync(join(dir, 'sidecars', 'context_monitor'), { recursive: true });
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: RENAMED_PLUGIN_NAME, version, repository }));
    if (migrate) writeFileSync(join(dir, 'sidecars', 'context_monitor', 'migrate.mjs'), '');
    cb(null, `Installed to ${dir}\n`, '');
  };
  return { runs, execFileImpl, dir };
}
const recordSpawn = () => {
  const spawned = [];
  return { spawned, spawnImpl: (cmd, args, opts) => (spawned.push({ cmd, args, opts }), { unref() {} }) };
};

test('runUpdate follows a release that installs under the new id, and starts its migration', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t, '1.4.2');
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v2.0.0'), nowMs: 1_000 });
  const agy = renamedAgy(home, { version: '2.0.0' });
  const sp = recordSpawn();
  const r = await runUpdate({ root: plugin, home, env: { X: '1' }, agyBin: 'agy', execFileImpl: agy.execFileImpl, spawnImpl: sp.spawnImpl, requested: '2.0.0' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.previous, '1.4.2');
  assert.equal(r.current, '2.0.0');
  assert.equal(r.movedTo, RENAMED_PLUGIN_NAME);
  assert.equal(r.updateAvailable, false, 'the old pane stops offering the release it just installed');
  assert.equal(sp.spawned.length, 1);
  assert.deepEqual(sp.spawned[0].args, [join(agy.dir, 'sidecars', 'context_monitor', 'migrate.mjs'), '--run']);
  assert.equal(sp.spawned[0].opts.detached, true);
  assert.equal(sp.spawned[0].opts.env.HOME, home);
  assert.equal(renamedVersion({ home }), '2.0.0');
  // A restarted old sidecar reads the move from disk: up to date, nothing to offer.
  resetUpdateState();
  const after = await checkForUpdate({ root: plugin, home, fetchImpl: release('v2.0.0'), nowMs: 2_000 });
  assert.equal(after.current, '2.0.0');
  assert.equal(after.updateAvailable, false);
});

test('runUpdate: a renamed install that is not this project, the wrong version, or has no migrate.mjs', async (t) => {
  for (const [label, opts, ok, spawns] of [
    ['someone else\'s plugin under the new id', { version: '2.0.0', repository: 'https://github.com/other/x' }, false, 0],
    ['an older release under the new id', { version: '1.9.0' }, false, 0],
    ['a release without migrate.mjs', { version: '2.0.0', migrate: false }, true, 0],
  ]) {
    resetUpdateState();
    const { home, plugin } = pluginHome(t, '1.4.2');
    await checkForUpdate({ root: plugin, home, fetchImpl: release('v2.0.0'), nowMs: 1_000 });
    const sp = recordSpawn();
    const r = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: renamedAgy(home, opts).execFileImpl, spawnImpl: sp.spawnImpl, requested: '2.0.0' });
    assert.equal(r.ok, ok, `${label}: ${r.error}`);
    assert.equal(sp.spawned.length, spawns, label);
  }
});

test('runUpdate: a zero-exit agy that leaves the old version is a failure, not "Updated"', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  const noop = fakeAgy(plugin);
  const r = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: noop.execFileImpl, requested: '1.4.0' });
  assert.equal(noop.runs.length, 1);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'agy finished, but the installed version is still v1.3.1. Try again.');
  assert.deepEqual(r.lastUpdate, { ok: false, error: r.error, current: '1.3.1' });

  // A downgrade is not an update either.
  resetUpdateState();
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  const older = fakeAgy(plugin, { version: '1.2.0' });
  assert.equal((await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: older.execFileImpl, requested: '1.4.0' })).ok, false);

  // Nor is a newer release other than the one the pane offered.
  resetUpdateState();
  writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ version: '1.3.1' }));
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  const other = fakeAgy(plugin, { version: '1.3.2' });
  const wrong = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: other.execFileImpl, requested: '1.4.0' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, 'agy installed v1.3.2 instead of v1.4.0. Check for updates, then try again.');
});

test('runUpdate reports while it runs, so a restarting pane can tell "installing" from "didn\'t install"', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  let finish;
  const slow = (bin, args, opts, cb) => {
    finish = () => {
      writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ version: '1.4.0' }));
      cb(null, '', '');
    };
  };
  const pending = runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: slow, requested: '1.4.0' });
  assert.equal(runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: slow, requested: '1.4.0' }), pending, 'a second click joins the install');
  const during = await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 2_000 });
  assert.equal(during.updating, true);
  assert.equal(during.current, '1.3.1');
  finish();
  assert.equal((await pending).ok, true);
  assert.equal((await checkForUpdate({ root: plugin, home, nowMs: 3_000 })).updating, false);
});

test('versions: prereleases sort before their release and never pass for it', async (t) => {
  assert.ok(compareVersions('1.4.0-rc.1', '1.4.0') < 0);
  assert.ok(compareVersions('1.4.0', '1.4.0-rc.1') > 0);
  assert.ok(compareVersions('1.4.0-rc.2', '1.4.0-rc.10') < 0);
  assert.equal(compareVersions('v1.4.0', '1.4.0'), 0);

  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  const rc = fakeAgy(plugin, { version: '1.4.0-rc.1' });
  const r = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: rc.execFileImpl, requested: '1.4.0' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'agy installed v1.4.0-rc.1 instead of v1.4.0. Check for updates, then try again.');
  assert.equal(r.updateAvailable, true, 'the stable release is still offered');
});

test('runUpdate: only a request for the release being installed joins it', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  let finish;
  const slow = (bin, args, opts, cb) => {
    finish = () => {
      writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ version: '1.4.0' }));
      cb(null, '', '');
    };
  };
  const pending = runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: slow, requested: '1.4.0' });
  // The release moves on mid-install.
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.5.0'), nowMs: 1_000 + CHECK_TTL_MS });
  const other = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: slow, requested: '1.5.0' });
  assert.equal(other.ok, false);
  assert.equal(other.error, 'An update to v1.4.0 is already running.');
  assert.equal(runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: slow, requested: '1.4.0' }), pending);
  finish();
  assert.equal((await pending).current, '1.4.0');
});

test('runUpdate refuses without a pending newer release, or when the release changed since the pane looked', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  const agy = fakeAgy(plugin, { version: '1.4.0' });
  const unchecked = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: agy.execFileImpl });
  assert.equal(unchecked.ok, false);
  assert.match(unchecked.error, /No newer release to install/);

  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.3.1'), nowMs: 1_000 });
  assert.match((await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: agy.execFileImpl, requested: '1.3.1' })).error, /No newer release/);

  // The request must name the release: a missing or empty one is refused.
  resetUpdateState();
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  for (const requested of [undefined, '']) {
    const r = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: agy.execFileImpl, requested });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'Say which release to install.');
  }

  resetUpdateState();
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.5.0'), nowMs: 1_000 });
  const moved = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: agy.execFileImpl, requested: '1.4.0' });
  assert.equal(moved.ok, false);
  assert.match(moved.error, /v1\.5\.0\) is now the latest/);
  assert.equal(agy.runs.length, 0, 'agy never ran');
});

test('runUpdate surfaces agy errors and never runs agy over a symlinked checkout', async (t) => {
  resetUpdateState();
  const { home, plugin } = pluginHome(t);
  await checkForUpdate({ root: plugin, home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  const fail = fakeAgy(plugin, { err: new Error('exit 1'), stderr: 'Error: could not clone repository\n' });
  const r = await runUpdate({ root: plugin, home, agyBin: 'agy', execFileImpl: fail.execFileImpl, requested: '1.4.0' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Update failed: could not clone repository');

  resetUpdateState();
  const linkedHome = pluginHome(t);
  const checkout = join(linkedHome.home, 'checkout');
  mkdirSync(checkout);
  writeFileSync(join(checkout, 'plugin.json'), JSON.stringify({ version: '1.3.1' }));
  rmSync(linkedHome.plugin, { recursive: true });
  symlinkSync(checkout, linkedHome.plugin);
  await checkForUpdate({ root: checkout, home: linkedHome.home, fetchImpl: release('v1.4.0'), nowMs: 1_000 });
  const never = fakeAgy(checkout, { version: '1.4.0' });
  const refused = await runUpdate({ root: checkout, home: linkedHome.home, execFileImpl: never.execFileImpl, requested: '1.4.0' });
  assert.equal(never.runs.length, 0);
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
function restartingSidecar(app, statusReplies, { down = 'drop', contextReplies = [], html = null } = {}) {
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
      if (next === 'html') return html;
      if (typeof next === 'number') return { ok: false, status: next, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => structuredClone(next) };
    }
    return realFetch(url, init);
  };
}

// Runs the restart wait's 1s timers one at a time, as the clock would.
async function runRestartWaits(app, max = 80) {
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
  assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Intelligence is restarting.');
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
    assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Intelligence is restarting.');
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
  assert.equal(app.$('update-banner-text').textContent, 'Context Intelligence didn’t come back after updating. Reopen the pane.');
  assert.equal(reloadTimer(app), undefined);
});

test('any non-JSON answer to Update (here a 404 or 401 from the proxy) waits for the restart too', async () => {
  for (const down of [404, 401]) {
    const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
    restartingSidecar(app, [{ ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down });
    app.$('update-btn').dispatchEvent({ type: 'click' });
    await flush();
    assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Intelligence is restarting.', `on ${down}`);
    await runRestartWaits(app);
    assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…', `on ${down}`);
  }
});

test('a 404 while the sidecar is still gone is not mistaken for an older build', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  // update-status 404s twice; /api/context is down for the first and up for the second.
  restartingSidecar(app, [404, 404, 404, 404], { contextReplies: ['down', 'up', 'up', 'up'] });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.timeouts.filter((x) => x.ms === 1_000).length, 4, 'kept waiting after the first 404');
  assert.equal(app.$('update-banner-text').textContent, 'Context Intelligence restarted, but it can’t report its version, so v1.4.0 isn’t confirmed. Reopen the pane to check.');
});

test('a sidecar that comes back without the update check can\'t confirm the update', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, ['down', 404, 404, 404]);
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Context Intelligence restarted, but it can’t report its version, so v1.4.0 isn’t confirmed. Reopen the pane to check.');
  assert.ok(app.$('update-banner').classList.contains('is-failed'));
  assert.ok(app.$('update-btn').hidden, 'no Retry: the restarted build can\'t take one');
  assert.equal(reloadTimer(app), undefined);
});

test('a new sidecar that answers /api/context a moment before its update route is the update', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [404, { ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { contextReplies: ['up'] });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('a long install keeps the pane waiting, with both buttons disabled, past the usual probe count', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  const installing = Array.from({ length: 90 }, () => ({ ...AVAILABLE, updating: true }));
  restartingSidecar(app, [...installing, { ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down: 504 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app, 50);
  assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Intelligence is restarting.');
  assert.ok(app.$('update-settings-btn').disabled, 'Settings Update stays disabled while installing');
  await runRestartWaits(app, 200);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('a failed restart with an empty release cache keeps Retry', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  const fresh = { ...AVAILABLE, latest: null, updateAvailable: false, lastUpdate: null };
  restartingSidecar(app, [fresh, fresh, fresh], { down: 504 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'The update didn’t install. Still on v1.3.1.');
  assert.ok(!app.$('update-btn').hidden);
  assert.equal(app.$('update-btn').textContent, 'Retry');
  assert.ok(!app.$('update-settings-btn').hidden && !app.$('update-settings-btn').disabled);

  // Retry asks the restarted sidecar to look at GitHub first, then installs.
  const asked = [];
  app.win.sidecar.fetch = async (url) => {
    asked.push(String(url));
    if (String(url).startsWith('/api/update-status')) return { ok: true, status: 200, json: async () => structuredClone(AVAILABLE) };
    if (String(url) === '/api/update') return { ok: true, status: 200, json: async () => ({ ...AVAILABLE, ok: true, current: '1.4.0', updateAvailable: false }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  await flush();
  assert.deepEqual(asked, ['/api/update-status?force=1', '/api/update']);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('a GitHub error during the Retry re-check keeps the known release and Retry', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  const fresh = { ...AVAILABLE, latest: null, updateAvailable: false, lastUpdate: null };
  restartingSidecar(app, [fresh, fresh, fresh], { down: 504 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  const asked = [];
  const githubDown = { ...fresh, error: 'GitHub is having trouble (503). Will retry later.' };
  app.win.sidecar.fetch = async (url) => {
    asked.push(String(url));
    return { ok: true, status: 200, json: async () => structuredClone(githubDown) };
  };
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  await flush();
  assert.deepEqual(asked, ['/api/update-status?force=1'], 'never POSTs without a successful re-check');
  assert.equal(app.$('update-banner-text').textContent, 'GitHub is having trouble (503). Will retry later.');
  assert.ok(!app.$('update-banner').classList.contains('hidden'));
  assert.ok(!app.$('update-btn').hidden);
  assert.equal(app.$('update-btn').textContent, 'Retry');
  assert.equal(app.$('update-settings-btn').textContent, 'Update to v1.4.0');
  assert.ok(!app.$('update-settings-btn').hidden && !app.$('update-settings-btn').disabled);
});

test('restart replies that say nothing about the version never end the wait early', async () => {
  // 404s with a healthy /api/context, broken up by a 502; a proxy 401; a
  // non-JSON 200s: none is evidence of an older build or the old version.
  const htmlOk = { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [404, 404, 502, 404, 401, 'html', 'html', 'html', { ...AVAILABLE, current: '1.4.0', updateAvailable: false }], {
    down: 504,
    contextReplies: ['up', 'up', 'up'],
    html: htmlOk,
  });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('after a restart, a downgrade, a different release or an unfinished install is never success', async () => {
  const cases = [
    [{ ...AVAILABLE, current: '1.2.0', updateAvailable: true, lastUpdate: { ok: false, error: 'Update failed: boom', current: '1.2.0' } }, 'Update failed: boom'],
    [{ ...AVAILABLE, current: '1.3.2', updateAvailable: true }, 'v1.3.2 is installed instead of v1.4.0. Check for updates, then try again.'],
  ];
  for (const [reply, text] of cases) {
    const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
    restartingSidecar(app, [reply], { down: 504 });
    app.$('update-btn').dispatchEvent({ type: 'click' });
    await runRestartWaits(app);
    assert.equal(app.$('update-banner-text').textContent, text);
    assert.equal(reloadTimer(app), undefined);
  }
  // The new version on disk while the old sidecar still says "updating": wait.
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [{ ...AVAILABLE, current: '1.4.0', updating: true }, { ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down: 504 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.timeouts.filter((x) => x.ms === 1_000).length, 2, 'waited out the unfinished install');
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('the restart wait asks only for the local install, never GitHub', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  const asked = [];
  restartingSidecar(app, ['down', { ...AVAILABLE, current: '1.4.0', updateAvailable: false }]);
  const f = app.win.sidecar.fetch;
  app.win.sidecar.fetch = (url, init) => (asked.push(String(url)), f(url, init));
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.deepEqual(asked.filter((u) => u.startsWith('/api/update-status')), ['/api/update-status?local=1', '/api/update-status?local=1']);
});

test('a probe whose body stalls times out and the wait goes on', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [{ ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down: 504 });
  const f = app.win.sidecar.fetch;
  let stalled = false;
  app.win.sidecar.fetch = async (url, init) => {
    if (String(url).startsWith('/api/update-status') && !stalled) {
      stalled = true;
      return { ok: true, status: 200, json: () => new Promise(() => {}) };
    }
    return f(url, init);
  };
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  await flush();
  app.timeouts.find((x) => x.ms === 1_000).fn();
  await flush();
  const probeTimer = app.timeouts.find((x) => x.ms === 4_000);
  assert.ok(probeTimer, 'the probe, body included, is bounded');
  probeTimer.fn();
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('a stalled Update request is bounded, then falls back to the restart wait', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [{ ...AVAILABLE, current: '1.4.0', updateAvailable: false }]);
  const f = app.win.sidecar.fetch;
  app.win.sidecar.fetch = (url, init) => (String(url) === '/api/update' ? new Promise(() => {}) : f(url, init));
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  const postTimer = app.timeouts.find((x) => x.ms === 200_000);
  assert.ok(postTimer, 'the POST has a deadline');
  postTimer.fn();
  await flush();
  assert.equal(app.$('update-banner-text').textContent, 'Installing v1.4.0… Context Intelligence is restarting.');
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('when the release moved on, both Update buttons offer the new one', async () => {
  const app = await bootApp({
    snapshot: SNAP,
    updateStatus: AVAILABLE,
    updateResult: { ...AVAILABLE, latest: '1.5.0', ok: false, error: 'A different release (v1.5.0) is now the latest. Check it, then update.' },
  });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(app.$('update-banner-text').textContent, 'A different release (v1.5.0) is now the latest. Check it, then update.');
  assert.equal(app.$('update-btn').textContent, 'Update to v1.5.0');
  assert.equal(app.$('update-settings-btn').textContent, 'Update to v1.5.0');
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  assert.deepEqual(app.updateBodies, [{ expected: '1.4.0' }, { expected: '1.5.0' }]);
});

test('an old-version answer while agy is still installing keeps waiting (504, then installing, then done)', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [{ ...AVAILABLE, updating: true }, { ...AVAILABLE, updating: true }, { ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down: 504 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('one idle old-version answer is not yet a failure: the new version can still land', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [AVAILABLE, { ...AVAILABLE, current: '1.4.0', updateAvailable: false }], { down: 504 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('the old sidecar reporting a failed attempt ends the wait with its reason', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  const lastUpdate = { ok: false, error: 'agy finished, but the installed version is still v1.3.1. Try again.', current: '1.3.1' };
  restartingSidecar(app, [{ ...AVAILABLE, lastUpdate }], { down: 504 });
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await runRestartWaits(app);
  assert.equal(app.$('update-banner-text').textContent, lastUpdate.error);
  assert.equal(app.$('update-btn').textContent, 'Retry');
  assert.equal(app.$('update-btn').hidden, false);
});

test('a stalled probe times out instead of hanging the wait', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  const realFetch = app.win.sidecar.fetch;
  let probes = 0;
  app.win.sidecar.fetch = async (url, init) => {
    const path = String(url);
    if (path === '/api/update') throw new TypeError('Failed to fetch');
    if (path.startsWith('/api/update-status')) {
      probes += 1;
      if (probes === 1) return new Promise(() => {}); // never answers
      return { ok: true, status: 200, json: async () => ({ ...AVAILABLE, current: '1.4.0', updateAvailable: false }) };
    }
    return realFetch(url, init);
  };
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  app.timeouts.find((x) => x.ms === 1_000).fn();
  await flush();
  const timeout = app.timeouts.find((x) => x.ms === 4_000);
  assert.ok(timeout, 'each probe has a 4s timeout');
  timeout.fn();
  await runRestartWaits(app);
  assert.equal(probes, 2);
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('a sidecar that comes back idle on the old version, three times running, says the update did not install', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  restartingSidecar(app, [AVAILABLE, AVAILABLE, AVAILABLE]);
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
  assert.equal(app.timeouts.filter((x) => x.ms === 1_000).length, 60, 'gives up after 60 tries');
  assert.equal(app.$('update-banner-text').textContent, 'Context Intelligence didn’t come back after updating. Reopen the pane.');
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

test('a release check finishing mid-update does not overwrite the progress banner', async () => {
  const app = await bootApp({ snapshot: SNAP, updateStatus: AVAILABLE });
  const realFetch = app.win.sidecar.fetch;
  app.win.sidecar.fetch = async (url, init) => (String(url) === '/api/update' ? new Promise(() => {}) : realFetch(url, init));
  app.$('update-btn').dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(app.$('update-banner-text').textContent, 'Updating to v1.4.0…');
  await app.hooks.checkUpdates(true);
  assert.equal(app.$('update-banner-text').textContent, 'Updating to v1.4.0…');
  assert.equal(app.$('update-btn').disabled, true);
});

test('a check still in flight when the user turns checking off is ignored', async () => {
  const app = await bootApp({ snapshot: SNAP, storage: { 'agy-ctx-update-check': '0' }, updateStatus: AVAILABLE });
  const realFetch = app.win.sidecar.fetch;
  let answer;
  app.win.sidecar.fetch = async (url, init) => {
    if (String(url).startsWith('/api/update-status')) {
      return new Promise((resolve) => {
        answer = () => resolve({ ok: true, status: 200, json: async () => structuredClone(AVAILABLE) });
      });
    }
    return realFetch(url, init);
  };
  const box = app.$('update-check');
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  await flush();
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  answer();
  await flush();
  assert.ok(app.$('update-banner').classList.contains('hidden'));
  assert.equal(app.$('update-status').textContent, '');
  assert.equal(app.$('update-settings-btn').hidden, true);
});

test('after dismissing the banner, Settings still offers the update', async () => {
  const app = await bootApp({
    snapshot: SNAP,
    updateStatus: AVAILABLE,
    updateResult: { ...AVAILABLE, ok: true, previous: '1.3.1', current: '1.4.0', updateAvailable: false },
  });
  const btn = app.$('update-settings-btn');
  assert.equal(btn.hidden, false);
  assert.equal(btn.textContent, 'Update to v1.4.0');
  app.$('update-dismiss').dispatchEvent({ type: 'click' });
  assert.ok(app.$('update-banner').classList.contains('hidden'));
  assert.equal(btn.hidden, false, 'still in Settings');

  btn.dispatchEvent({ type: 'click' });
  await flush();
  assert.deepEqual(app.updateRequests.at(-1), { path: '/api/update', method: 'POST', force: null });
  assert.ok(!app.$('update-banner').classList.contains('hidden'), 'progress shows even after a dismiss');
  assert.equal(app.$('update-banner-text').textContent, 'Updated to v1.4.0. Reloading…');
});

test('a linked install says why in Settings, where the keyboard can reach it', async () => {
  const reason = 'This plugin is a symlinked checkout. Update it with git pull.';
  const app = await bootApp({ snapshot: SNAP, updateStatus: { ...AVAILABLE, canUpdate: false, installKind: 'linked', reason } });
  assert.equal(app.$('update-status').textContent, `v1.3.1 installed · v1.4.0 available. ${reason}`);
  assert.equal(app.$('update-settings-btn').disabled, true);
});

test('with no session data yet, Settings stays reachable from the empty state', async () => {
  const empty = { conversationId: SNAP.conversationId, hasData: false, etag: 'empty' };
  const app = await bootApp({ snapshot: empty, updateStatus: AVAILABLE });
  assert.ok(!app.$('empty-state').classList.contains('hidden'));
  assert.ok(app.$('content').classList.contains('hidden'));
  assert.ok(!app.$('update-banner').classList.contains('hidden'), 'the check still runs');

  app.$('empty-settings').dispatchEvent({ type: 'click' });
  assert.ok(app.$('empty-state').classList.contains('hidden'));
  assert.ok(!app.$('content').classList.contains('hidden'));
  assert.ok(!app.$('tab-settings').classList.contains('hidden'));
  for (const t of ['overview', 'history', 'cache']) assert.ok(app.$(`tabbtn-${t}`).classList.contains('hidden'), `${t} waits for data`);
  const box = app.$('update-check');
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  assert.ok(app.$('update-banner').classList.contains('hidden'), 'the opt-out works without data');

  // Linking straight to Settings works too, and the data tabs come back with data.
  const direct = await bootApp({ snapshot: empty, search: `?conversationId=${SNAP.conversationId}&tab=settings` });
  assert.ok(!direct.$('content').classList.contains('hidden'));
  direct.setSnapshot(SNAP);
  await direct.pollNow();
  assert.ok(!direct.$('tabbtn-overview').classList.contains('hidden'));
});

test('the IDE extension host hides the update check entirely', async () => {
  const app = await bootApp({ snapshot: SNAP, host: 'vscode', storage: { 'agy-ctx-update-check': '1' }, updateStatus: AVAILABLE });
  assert.equal(app.$('sec-updates'), null);
  assert.equal(app.$('update-banner'), null);
  assert.deepEqual(app.updateRequests, []);
});
