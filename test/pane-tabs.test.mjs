// The Antigravity app saves each session's Context tab under the plugin's
// sidecar id. Tabs saved before the rename name the old id, so going back to
// those sessions showed "UI view does not exist" (issue #62). These tests cover
// repointing them, and only ever while the app is closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEGACY_PLUGIN_NAME } from '../sidecars/context_monitor/migrate.mjs';
import {
  LEGACY_SIDECAR_ID,
  SIDECAR_ID,
  appDataDir,
  isAppRunning,
  ownsCurrentId,
  recoverJournal,
  repairPaneTabs,
  repairStoredTabs,
  startPaneTabRepair,
  waitThenRepair,
} from '../sidecars/context_monitor/pane-tabs.mjs';
import { PLUGIN_NAME } from '../sidecars/context_monitor/updates.mjs';
import { repoDir } from './helpers/zip.mjs';

const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';
const PLATFORM = 'linux';
const HOST = 'test-host';

const sidecarTab = (sidecarId, port = 56795) => ({
  id: `sidecar__${sidecarId}__/`,
  content: {
    type: 'sidecarView',
    sidecarView: { sidecarId, path: '/', url: `plugin://${sidecarId.replace('/', '--')}-${port}/?token=t`, title: 'Context' },
  },
});
const fileTab = { id: 'file__file:///a.md', content: { type: 'fileView', fileView: { fileUri: 'file:///a.md' } } };

/** app_storage.json as the app writes it: string values, the pane state JSON-encoded inside. */
function storage() {
  const panes = {
    version: 1,
    conversationPanes: {
      old: { tabs: [sidecarTab(LEGACY_SIDECAR_ID)], activeTabId: `sidecar__${LEGACY_SIDECAR_ID}__/` },
      mixed: { tabs: [fileTab, sidecarTab(LEGACY_SIDECAR_ID)], activeTabId: fileTab.id },
      both: { tabs: [sidecarTab(LEGACY_SIDECAR_ID), fileTab, sidecarTab(SIDECAR_ID)], activeTabId: `sidecar__${LEGACY_SIDECAR_ID}__/` },
      current: { tabs: [sidecarTab(SIDECAR_ID)], activeTabId: `sidecar__${SIDECAR_ID}__/` },
    },
  };
  return {
    hubSurfaceBackgroundColor: '#070708',
    'aux-pane-v2-session': JSON.stringify(panes),
    // Mentions the id as text only (a browsed URL), with no tabs to repair.
    'jetski.browser.history.persist:x': JSON.stringify([{ url: `https://example.test/${LEGACY_SIDECAR_ID}` }]),
  };
}

const panesOf = (items) => JSON.parse(items['aux-pane-v2-session']).conversationPanes;

test('repairStoredTabs points old-id Context tabs at the current id', () => {
  const items = storage();
  const snapshot = JSON.stringify(items);
  const { items: fixed, changed } = repairStoredTabs(items);
  assert.equal(changed, 3);
  assert.equal(JSON.stringify(items), snapshot, 'the input is left as it was');

  const panes = panesOf(fixed);
  assert.deepEqual(panes.old.tabs.map((t) => t.id), [`sidecar__${SIDECAR_ID}__/`]);
  assert.equal(panes.old.tabs[0].content.sidecarView.sidecarId, SIDECAR_ID);
  assert.equal(panes.old.activeTabId, `sidecar__${SIDECAR_ID}__/`, 'the active tab follows its new id');
  assert.deepEqual(panes.mixed.tabs.map((t) => t.id), [fileTab.id, `sidecar__${SIDECAR_ID}__/`]);
  assert.equal(panes.mixed.activeTabId, fileTab.id, 'another active tab stays active');
  // Reopening Plugins → Context had added the current tab beside the stale one: keep one.
  assert.deepEqual(panes.both.tabs.map((t) => t.id), [fileTab.id, `sidecar__${SIDECAR_ID}__/`]);
  assert.equal(panes.both.activeTabId, `sidecar__${SIDECAR_ID}__/`);
  assert.deepEqual(panes.current, panesOf(items).current);

  assert.equal(fixed.hubSurfaceBackgroundColor, items.hubSurfaceBackgroundColor);
  assert.equal(fixed['jetski.browser.history.persist:x'], items['jetski.browser.history.persist:x']);
  assert.doesNotMatch(fixed['aux-pane-v2-session'], new RegExp(LEGACY_SIDECAR_ID));
  assert.equal(repairStoredTabs(fixed).changed, 0, 'a second pass finds nothing');
});

test('the old id is the pre-rename plugin id with this sidecar folder', () => {
  assert.equal(LEGACY_SIDECAR_ID, `${LEGACY_PLUGIN_NAME}/context_monitor`);
  assert.equal(SIDECAR_ID, `${PLUGIN_NAME}/context_monitor`);
  assert.ok(existsSync(join(repoDir, 'sidecars', 'context_monitor', 'sidecar.json')));
});

test('appDataDir is the Electron user-data folder of the Antigravity app', () => {
  const home = '/h';
  assert.equal(appDataDir({ home, platform: 'darwin', env: {} }), join(home, 'Library', 'Application Support', 'Antigravity'));
  assert.equal(appDataDir({ home, platform: 'linux', env: {} }), join(home, '.config', 'Antigravity'));
  assert.equal(appDataDir({ home, platform: 'linux', env: { XDG_CONFIG_HOME: '/x' } }), join('/x', 'Antigravity'));
  assert.equal(appDataDir({ home, platform: 'win32', env: { APPDATA: '/r' } }), join('/r', 'Antigravity'));
});

/** A throwaway HOME with app_storage.json and this copy installed under the current id. */
function setup(t, { items = storage(), installAs = PLUGIN_NAME, platform = PLATFORM } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agy-pane-tabs-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {};
  const dir = appDataDir({ home, platform, env });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'app_storage.json');
  writeFileSync(file, JSON.stringify(items, null, 2));
  const root = join(home, 'checkout');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({ name: PLUGIN_NAME }));
  const plugins = join(home, '.gemini', 'config', 'plugins');
  mkdirSync(plugins, { recursive: true });
  // Like a developer's link: the folder keeps the old name, plugin.json has the new one.
  if (installAs) symlinkSync(root, join(plugins, installAs), DIR_LINK);
  return { home, env, dir, file, root, plugins };
}

/** Points Electron's SingletonLock at `<host>-<pid>`, as the running app does. */
function lockApp(dir, pid, host = HOST) {
  symlinkSync(`${host}-${pid}`, join(dir, 'SingletonLock'));
}
const unlockApp = (dir) => rmSync(join(dir, 'SingletonLock'), { force: true });

const noSymlinks = process.platform === 'win32' && { skip: 'file symlinks need extra rights on Windows' };

test('isAppRunning reads the SingletonLock, and counts anything unclear as running', noSymlinks, (t) => {
  const { dir } = setup(t);
  const alive = new Set([42]);
  const isAlive = (pid) => alive.has(pid);
  const running = () => isAppRunning({ dir, platform: PLATFORM, isAlive, host: HOST });
  assert.equal(running(), false, 'no lock: closed');
  lockApp(dir, 42);
  assert.equal(running(), true);
  alive.delete(42);
  assert.equal(running(), false, 'a lock left by a crashed app');
  unlockApp(dir);
  lockApp(dir, 42, 'another-machine');
  assert.equal(running(), true, 'an app on another machine sharing this home');
  unlockApp(dir);
  writeFileSync(join(dir, 'lockfile'), '');
  assert.equal(isAppRunning({ dir, platform: 'win32', isAlive, host: HOST }), true, 'Windows: the lockfile');
  rmSync(join(dir, 'lockfile'));
  assert.equal(isAppRunning({ dir, platform: 'win32', isAlive, host: HOST }), false);
});

test('repairPaneTabs rewrites the file only while the app is closed', noSymlinks, (t) => {
  const { home, env, dir, file } = setup(t);
  const opts = { home, env, platform: PLATFORM, host: HOST, isAlive: () => true };
  const before = readFileSync(file, 'utf8');
  lockApp(dir, 42);
  assert.deepEqual(repairPaneTabs(opts), { status: 'app-running' });
  assert.equal(readFileSync(file, 'utf8'), before);

  unlockApp(dir);
  assert.deepEqual(repairPaneTabs(opts), { status: 'repaired', changed: 3 });
  const after = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(after), repairStoredTabs(storage()).items);
  assert.match(after, /^\{\n {2}"/, 'kept in the app\'s own 2-space format');
  assert.deepEqual(repairPaneTabs(opts), { status: 'none' });
  lockApp(dir, 42);
  assert.deepEqual(repairPaneTabs(opts), { status: 'none' }, 'the id left as plain text elsewhere is nothing to wait for');
});

test('ownsCurrentId: only the copy agy runs under the current id, and only once no plugin keeps the old id', noSymlinks, (t) => {
  const s = setup(t, { installAs: LEGACY_PLUGIN_NAME });
  assert.equal(ownsCurrentId(s), true, 'a symlinked checkout under the old folder name');
  assert.equal(ownsCurrentId({ ...s, root: repoDir }), false, 'another copy');
  const old = join(s.home, 'old-copy');
  mkdirSync(old);
  writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME }));
  symlinkSync(old, join(s.plugins, 'context-monitor-old'), DIR_LINK);
  assert.equal(ownsCurrentId(s), false, 'the old id is still installed, so its tabs still work');
  assert.equal(ownsCurrentId(setup(t, { installAs: null })), false, 'not installed');
});

/** Writes agy's ~/.gemini/config/config.json `plugins` section, as `agy plugin enable/disable` do. */
const setPlugins = (home, plugins) => writeFileSync(join(home, '.gemini', 'config', 'config.json'), JSON.stringify({ plugins, sidecars: {} }, null, 2));

test('ownsCurrentId follows agy\'s enabled state: a disabled old copy no longer keeps its saved tabs', noSymlinks, (t) => {
  const s = setup(t);
  // The migration's waiting state: `agy plugin disable context-monitor` ran, the folder stays.
  const old = join(s.plugins, LEGACY_PLUGIN_NAME);
  mkdirSync(old);
  writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME }));
  assert.equal(ownsCurrentId(s), false, 'enabled by default (no config entry)');
  setPlugins(s.home, { [LEGACY_PLUGIN_NAME]: { enabled: true } });
  assert.equal(ownsCurrentId(s), false, 'enabled');
  setPlugins(s.home, { [LEGACY_PLUGIN_NAME]: { enabled: false } });
  assert.equal(ownsCurrentId(s), true, 'disabled: nothing registers the old id');
  // agy keys the state by folder name, not by the id in plugin.json.
  setPlugins(s.home, { [PLUGIN_NAME]: { enabled: false } });
  assert.equal(ownsCurrentId(s), false, 'another entry disabled, the old copy still enabled');
  writeFileSync(join(s.home, '.gemini', 'config', 'config.json'), '{ not json');
  assert.equal(ownsCurrentId(s), false, 'an unreadable config counts as enabled');

  // End to end: the disabled old copy no longer blocks the repair.
  setPlugins(s.home, { [LEGACY_PLUGIN_NAME]: { enabled: false } });
  const opts = { root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, spawnImpl: () => assert.fail('no waiter') };
  assert.equal(startPaneTabRepair(opts), 'repaired');
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), repairStoredTabs(storage()).items);
});

test('startPaneTabRepair leaves the tabs of an enabled old copy alone', noSymlinks, (t) => {
  const s = setup(t);
  const before = readFileSync(s.file, 'utf8');
  const old = join(s.plugins, LEGACY_PLUGIN_NAME);
  mkdirSync(old);
  writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME }));
  setPlugins(s.home, { [LEGACY_PLUGIN_NAME]: { enabled: true } });
  const opts = { root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, spawnImpl: () => assert.fail('no waiter') };
  assert.equal(startPaneTabRepair(opts), 'skipped');
  assert.equal(readFileSync(s.file, 'utf8'), before);
});

test('startPaneTabRepair repairs at once when the app is closed, else starts one waiter', noSymlinks, (t) => {
  const s = setup(t);
  const spawned = [];
  const alive = new Set([42]);
  const spawnImpl = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    alive.add(4242);
    return { pid: 4242, on() {}, unref() {} };
  };
  const opts = { root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: (pid) => alive.has(pid), spawnImpl };

  assert.equal(startPaneTabRepair({ ...opts, env: { AGY_CTX_NO_MIGRATE: '1' } }), 'skipped');
  assert.equal(startPaneTabRepair({ ...opts, root: repoDir }), 'skipped');

  lockApp(s.dir, 42);
  assert.equal(startPaneTabRepair(opts), 'waiting');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, process.execPath);
  assert.match(spawned[0].args[0], /pane-tabs\.mjs$/);
  assert.equal(spawned[0].args[1], '--wait');
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(startPaneTabRepair(opts), 'waiting', 'a live waiter is reused');
  assert.equal(spawned.length, 1);

  alive.delete(4242);
  alive.delete(42);
  assert.equal(startPaneTabRepair(opts), 'repaired', 'the app quit: repaired in place');
  assert.equal(spawned.length, 1);
  assert.equal(startPaneTabRepair(opts), 'none');
});

test('waitThenRepair polls until the app process exits, then repairs', noSymlinks, async (t) => {
  const s = setup(t);
  const alive = new Set([42]);
  lockApp(s.dir, 42);
  let polls = 0;
  const sleep = async () => {
    polls++;
    // Electron removes its lock while the process is still saving: keep waiting for the pid.
    if (polls === 2) unlockApp(s.dir);
    if (polls === 4) alive.delete(42);
  };
  const result = await waitThenRepair({ root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: (pid) => alive.has(pid), sleep });
  assert.deepEqual(result, { status: 'repaired', changed: 3 });
  assert.equal(polls, 4);
});

test('a quit and relaunch between two polls is waited out, never written under the new instance', noSymlinks, async (t) => {
  const s = setup(t);
  const before = readFileSync(s.file, 'utf8');
  const alive = new Set([42]);
  lockApp(s.dir, 42);
  let polls = 0;
  const sleep = async () => {
    polls++;
    if (polls === 1) {
      // The app quits and a replacement starts before the next poll.
      alive.delete(42);
      unlockApp(s.dir);
      lockApp(s.dir, 43);
      alive.add(43);
    } else if (polls === 3) {
      // It already read the old tabs into memory, so nothing was written under it.
      assert.equal(readFileSync(s.file, 'utf8'), before);
      alive.delete(43);
    }
  };
  const result = await waitThenRepair({ root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: (pid) => alive.has(pid), sleep });
  assert.deepEqual(result, { status: 'repaired', changed: 3 });
  assert.equal(polls, 3);
});

test('a waiter re-checks the installed plugins before it writes: a restored old copy keeps its saved tab', noSymlinks, async (t) => {
  const s = setup(t);
  const before = readFileSync(s.file, 'utf8');
  const alive = new Set([42]);
  lockApp(s.dir, 42);
  let polls = 0;
  const sleep = async () => {
    if (++polls === 1) {
      // While the waiter is pending, the current copy is removed and the old one comes back.
      rmSync(join(s.plugins, PLUGIN_NAME), { recursive: true, force: true });
      const old = join(s.home, 'old-copy');
      mkdirSync(old);
      writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME }));
      symlinkSync(old, join(s.plugins, LEGACY_PLUGIN_NAME), DIR_LINK);
      alive.delete(42);
    }
  };
  const result = await waitThenRepair({ root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: (pid) => alive.has(pid), sleep });
  assert.deepEqual(result, { status: 'skipped' });
  assert.equal(readFileSync(s.file, 'utf8'), before, 'the old-id tab still names the installed old copy');
});

test('a final save the app makes while quitting is kept', noSymlinks, (t) => {
  const s = setup(t);
  lockApp(s.dir, 42);
  const finalSave = (key) => {
    const items = JSON.parse(readFileSync(s.file, 'utf8'));
    writeFileSync(s.file, JSON.stringify({ ...items, [key]: 'saved on quit' }, null, 2));
  };
  // The app saves and exits right as the repair checks on it.
  let checks = 0;
  const isAlive = () => {
    if (++checks === 1) finalSave('zoomLevel');
    return false;
  };
  assert.equal(repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive }).status, 'repaired');
  const after = JSON.parse(readFileSync(s.file, 'utf8'));
  assert.equal(after.zoomLevel, 'saved on quit');
  assert.deepEqual(after, { ...repairStoredTabs(storage()).items, zoomLevel: 'saved on quit' });
});

test('a write between reading and replacing the file is kept: the repair starts over from it', noSymlinks, (t) => {
  const s = setup(t);
  let staged = 0;
  const lateWrite = () => {
    // Another writer (a second repair run, say) saves after the read, before the replace.
    if (++staged === 1) {
      const items = JSON.parse(readFileSync(s.file, 'utf8'));
      writeFileSync(s.file, JSON.stringify({ ...items, late: 'write' }, null, 2));
    }
  };
  assert.equal(repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, staged: lateWrite }).status, 'repaired');
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), { ...repairStoredTabs(storage()).items, late: 'write' });
  assert.equal(staged, 2, 'started over from the newer file');
  assert.deepEqual(readdirSync(s.dir).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
});

/** Saves one setting the way the app's StorageManager does: read, write a temp file, rename it over. */
function hostSave(file, key, value) {
  const items = JSON.parse(readFileSync(file, 'utf8'));
  const tmp = `${file}.${process.pid}.1.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...items, [key]: value }, null, 2));
  renameSync(tmp, file);
}

test('a setting the app saves after the last look at its lock survives the repair', noSymlinks, (t) => {
  const s = setup(t);
  let writes = 0;
  const writing = () => {
    if (++writes === 1) hostSave(s.file, 'zoomLevel', '1.5');
  };
  const result = repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, writing });
  assert.deepEqual(result, { status: 'repaired', changed: 3 });
  assert.equal(writes, 2, 'the first write went to the replaced file; started over from the save');
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), { ...repairStoredTabs(storage()).items, zoomLevel: '1.5' });
});

test('an app that replaces a stale lock and saves after the last lock check keeps its save', noSymlinks, (t) => {
  const s = setup(t);
  const before = JSON.parse(readFileSync(s.file, 'utf8'));
  lockApp(s.dir, 42); // left by a crashed app
  const alive = new Set();
  let writes = 0;
  const writing = () => {
    if (++writes > 1) return;
    // A new instance takes over the stale lock and saves, right before the repair writes.
    unlockApp(s.dir);
    lockApp(s.dir, 43);
    alive.add(43);
    hostSave(s.file, 'zoomLevel', '1.5');
  };
  const result = repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: (pid) => alive.has(pid), writing });
  assert.deepEqual(result, { status: 'app-running' });
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), { ...before, zoomLevel: '1.5' }, 'the save stands, and nothing is written under the new instance');
});

test('a shorter repair is padded, never truncated, and keeps the file\'s mode', { skip: process.platform === 'win32' }, (t) => {
  // Dropping a duplicate tab makes the text shorter than before.
  const panes = { conversationPanes: { both: { tabs: [sidecarTab(LEGACY_SIDECAR_ID, 1), sidecarTab(SIDECAR_ID, 1)], activeTabId: 'x' } } };
  const items = { 'aux-pane-v2-session': JSON.stringify(panes) };
  const s = setup(t, { items });
  chmodSync(s.file, 0o600);
  const before = readFileSync(s.file);
  assert.equal(repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false }).status, 'repaired');
  const after = readFileSync(s.file);
  assert.equal(after.length, before.length);
  assert.match(after.toString(), /\} +$/);
  assert.deepEqual(JSON.parse(after.toString()), repairStoredTabs(items).items);
  assert.equal(statSync(s.file).mode & 0o777, 0o600);
});

test('the file is left alone if the app starts while the repair is writing', noSymlinks, (t) => {
  const s = setup(t);
  const before = readFileSync(s.file, 'utf8');
  lockApp(s.dir, 42);
  let checks = 0;
  const isAlive = () => ++checks > 1;
  assert.deepEqual(repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive }), { status: 'app-running' });
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(readdirSync(s.dir).filter((f) => f.endsWith('.tmp')), []);
});

test('the detached --wait process repairs the real file once the app process exits', { ...noSymlinks, timeout: 20_000 }, async (t) => {
  const s = setup(t, { platform: process.platform });
  const app = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => app.kill());
  lockApp(s.dir, app.pid, hostname());
  const env = { ...process.env, HOME: s.home, XDG_CONFIG_HOME: join(s.home, '.config'), AGY_CTX_NO_MIGRATE: '' };
  // Run from the installed copy, as the sidecar would: the waiter checks that it still is one.
  const sidecar = join(s.root, 'sidecars', 'context_monitor');
  mkdirSync(sidecar, { recursive: true });
  for (const f of ['pane-tabs.mjs', 'updates.mjs', 'parser.mjs']) copyFileSync(join(repoDir, 'sidecars', 'context_monitor', f), join(sidecar, f));
  const waiter = spawn(process.execPath, [join(sidecar, 'pane-tabs.mjs'), '--wait'], { env, stdio: 'ignore' });
  t.after(() => waiter.kill());
  await new Promise((r) => setTimeout(r, 500));
  assert.match(readFileSync(s.file, 'utf8'), new RegExp(LEGACY_SIDECAR_ID), 'untouched while the app runs');
  app.kill();
  const code = await new Promise((r) => waiter.on('exit', r));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), repairStoredTabs(storage()).items);
});

test('ownsCurrentId needs the current copy enabled too: a tab pointed at a disabled copy would still be missing', noSymlinks, (t) => {
  const s = setup(t);
  assert.equal(ownsCurrentId(s), true);
  setPlugins(s.home, { [PLUGIN_NAME]: { enabled: false } });
  assert.equal(ownsCurrentId(s), false);
  setPlugins(s.home, { [PLUGIN_NAME]: { enabled: true } });
  assert.equal(ownsCurrentId(s), true);
});

test('a waiter queued before the current copy is disabled leaves the saved tab alone', noSymlinks, async (t) => {
  const s = setup(t);
  const before = readFileSync(s.file, 'utf8');
  const alive = new Set([42]);
  lockApp(s.dir, 42);
  let polls = 0;
  const sleep = async () => {
    if (++polls === 1) {
      // `agy plugin disable context-intelligence` while the waiter is pending, then the app quits.
      setPlugins(s.home, { [PLUGIN_NAME]: { enabled: false } });
      alive.delete(42);
    }
  };
  const result = await waitThenRepair({ root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: (pid) => alive.has(pid), sleep });
  assert.deepEqual(result, { status: 'skipped' });
  assert.equal(readFileSync(s.file, 'utf8'), before, 'the tab still names the old id, ready for the old copy if it is re-enabled');
});

/** What the app's StorageManager.readRawItems gets from the file: its items, or null when it would call it corrupt. */
function appReads(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * writeSync that writes `limit` bytes in all, then fails, as at a full disk
 * or a file size limit. With `once`, only the first failing call fails.
 */
function failingWrite(limit, code = 'EFBIG', { once = false } = {}) {
  let left = limit;
  let failed = false;
  return (fd, buf, off, len, pos) => {
    if (left <= 0 && !(once && failed)) {
      failed = true;
      throw Object.assign(new Error(code), { code });
    }
    if (failed) return writeSync(fd, buf, off, len, pos);
    const n = writeSync(fd, buf, off, Math.min(len, left), pos);
    left -= n;
    return n;
  };
}

const journalOf = (file) => `${file}.context-intelligence-repair`;

/** Storage whose repair only renames tabs, so the file grows (the new id is longer). */
function growingStorage() {
  const items = storage();
  const panes = JSON.parse(items['aux-pane-v2-session']);
  delete panes.conversationPanes.both;
  return { ...items, 'aux-pane-v2-session': JSON.stringify(panes) };
}
/** Bytes of the repaired text that a cut-off write must reach for the file to be torn. */
function tearAt(items) {
  const a = JSON.stringify(items, null, 2);
  const b = JSON.stringify(repairStoredTabs(items).items, null, 2);
  let i = 0;
  while (a[i] === b[i]) i++;
  return Buffer.byteLength(b.slice(0, i)) + 10;
}
const growthOf = (items) => Buffer.byteLength(JSON.stringify(repairStoredTabs(items).items, null, 2)) - Buffer.byteLength(JSON.stringify(items, null, 2));

test('a write that stops short while the file grows leaves the app every saved key', noSymlinks, (t) => {
  const s = setup(t, { items: growingStorage() });
  const before = appReads(s.file);
  assert.ok(growthOf(growingStorage()) > 3);
  const result = repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, writeImpl: failingWrite(3) });
  assert.deepEqual(result, { status: 'failed', error: 'EFBIG' });
  assert.deepEqual(appReads(s.file), before);
  assert.equal(existsSync(journalOf(s.file)), false);
});

test('a write that stops short while overwriting puts the old text back', noSymlinks, (t) => {
  const s = setup(t, { items: growingStorage() });
  const text = readFileSync(s.file, 'utf8');
  const growth = growthOf(growingStorage());
  assert.ok(growth > 0);
  // Grows fully, then writes part of the new text and fails; writing the old text back works.
  const result = repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, writeImpl: failingWrite(growth + tearAt(growingStorage()), 'ENOSPC', { once: true }) });
  assert.deepEqual(result, { status: 'failed', error: 'ENOSPC' });
  assert.deepEqual(appReads(s.file), JSON.parse(text), 'the app reads every key it saved');
  assert.equal(existsSync(journalOf(s.file)), false);
  // A later run repairs as usual.
  assert.equal(repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false }).status, 'repaired');
  assert.deepEqual(appReads(s.file), repairStoredTabs(growingStorage()).items);
});

test('a write that fails right before its end still puts back a file the app reads in full', noSymlinks, (t) => {
  const items = growingStorage();
  const s = setup(t, { items });
  const text = readFileSync(s.file, 'utf8');
  const next = Buffer.byteLength(JSON.stringify(repairStoredTabs(items).items, null, 2));
  // Past the old text's end: what's written back must cover the new bytes there too.
  const result = repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, writeImpl: failingWrite(growthOf(items) + next - 2, 'EIO', { once: true }) });
  assert.deepEqual(result, { status: 'failed', error: 'EIO' });
  assert.deepEqual(appReads(s.file), JSON.parse(text));
});

test('a repair killed mid-write is undone from its journal, even while the app runs', noSymlinks, (t) => {
  const items = growingStorage();
  const s = setup(t, { items });
  const text = readFileSync(s.file, 'utf8');
  // Writing the old text back fails too, as a kill would leave it: cut off, journal kept.
  const result = repairPaneTabs({ home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => false, writeImpl: failingWrite(growthOf(items) + tearAt(items)) });
  assert.equal(result.status, 'failed');
  const torn = appReads(s.file);
  assert.notDeepEqual(torn, JSON.parse(text), 'neither the old file...');
  assert.notDeepEqual(torn, repairStoredTabs(items).items, '...nor the repaired one');
  const journal = JSON.parse(readFileSync(journalOf(s.file), 'utf8'));
  assert.equal(journal.old.trimEnd(), text);

  // The app starts again; its sidecar's first call puts the file back before the app's next save.
  lockApp(s.dir, 42);
  const opts = { root: s.root, home: s.home, env: {}, platform: PLATFORM, host: HOST, isAlive: () => true, spawnImpl: () => ({ pid: 1, on() {}, unref() {} }) };
  assert.equal(startPaneTabRepair(opts), 'waiting');
  assert.deepEqual(appReads(s.file), JSON.parse(text));
  assert.equal(existsSync(journalOf(s.file)), false);
});

test('recoverJournal only undoes a cut-off write: a save the app made since stands', noSymlinks, (t) => {
  const s = setup(t);
  const text = readFileSync(s.file, 'utf8');
  const next = JSON.stringify({ x: 'y'.repeat(text.length - 8) });
  assert.equal(next.length, text.length);
  const journal = JSON.stringify({ old: text, new: next });
  // The app saved over the file since.
  writeFileSync(journalOf(s.file), journal);
  hostSave(s.file, 'zoomLevel', '1.5');
  const saved = readFileSync(s.file, 'utf8');
  assert.equal(recoverJournal({ file: s.file }), false);
  assert.equal(readFileSync(s.file, 'utf8'), saved);
  assert.equal(existsSync(journalOf(s.file)), false, 'dropped');
  // The write finished.
  writeFileSync(s.file, next);
  writeFileSync(journalOf(s.file), journal);
  assert.equal(recoverJournal({ file: s.file }), false);
  assert.equal(readFileSync(s.file, 'utf8'), next);
  // An unreadable journal is dropped, the file left as it is.
  writeFileSync(journalOf(s.file), '{"old": ');
  assert.equal(recoverJournal({ file: s.file }), false);
  assert.equal(readFileSync(s.file, 'utf8'), next);
  assert.equal(existsSync(journalOf(s.file)), false);
  // Cut off partway: put back, and kept for the next try while that fails.
  writeFileSync(s.file, next.slice(0, 40) + text.slice(40));
  writeFileSync(journalOf(s.file), journal);
  assert.equal(recoverJournal({ file: s.file, writeImpl: failingWrite(0, 'EIO') }), false);
  assert.equal(readFileSync(journalOf(s.file), 'utf8'), journal);
  assert.equal(recoverJournal({ file: s.file }), true);
  assert.equal(readFileSync(s.file, 'utf8'), text);
  assert.equal(existsSync(journalOf(s.file)), false);
});
