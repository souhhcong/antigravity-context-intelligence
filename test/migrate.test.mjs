// Moving an install made under the old id (context-monitor) to the
// current one: which old copies it may touch, the settings rewrite, the
// plugin_data copy, the agy disable -> uninstall sequence, and the view-only
// plugin (legacy-view/) installed under the old id afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LEGACY_PLUGIN_NAME,
  LEGACY_VIEW_DIR,
  OUR_REPOS,
  RETRY_MS,
  copyPluginData,
  legacyKind,
  legacyPath,
  migrateSettings,
  needsMigration,
  referencesLegacy,
  rewriteLegacyPaths,
  runMigration,
  settingsStillReferenceLegacy,
  startMigration,
  statePath,
} from '../sidecars/context_monitor/migrate.mjs';
import { findAgyBinary } from '../sidecars/context_monitor/parser/platform.mjs';
import { PLUGIN_NAME } from '../sidecars/context_monitor/updates.mjs';
import { repoDir } from './helpers/zip.mjs';

const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';

/** A throwaway HOME with the current id installed, plus optionally an old copy. */
function setup(t, { legacy = 'ours' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agy-migrate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plugins = join(home, '.gemini', 'config', 'plugins');
  const root = join(plugins, PLUGIN_NAME);
  mkdirSync(join(root, 'cli'), { recursive: true });
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({ name: PLUGIN_NAME, version: '2.0.0', repository: OUR_REPOS[0] }));
  writeFileSync(join(root, 'cli', 'statusline.mjs'), '');
  cpSync(join(repoDir, LEGACY_VIEW_DIR), join(root, LEGACY_VIEW_DIR), { recursive: true });
  const old = legacyPath({ home });
  if (legacy === 'ours' || legacy === 'ours-old-url' || legacy === 'foreign') {
    mkdirSync(join(old, 'cli'), { recursive: true });
    const repository = legacy === 'foreign' ? 'https://github.com/someone-else/context-monitor' : legacy === 'ours' ? OUR_REPOS[0] : `${OUR_REPOS[1]}.git`;
    writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME, version: '1.4.1', repository }));
    writeFileSync(join(old, 'cli', 'statusline.mjs'), '');
  } else if (legacy === 'linked') {
    const checkout = join(home, 'checkout');
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME, version: '1.4.1', repository: OUR_REPOS[0] }));
    symlinkSync(checkout, old, DIR_LINK);
  }
  return { home, root, old };
}

/**
 * agy stand-in: records each call; `uninstall` removes the old folder and
 * `install <dir>` copies a folder to plugins/<its plugin.json name>, like agy does.
 */
function fakeAgy({ home, fail = {} }) {
  const calls = [];
  const execFileImpl = (bin, args, opts, cb) => {
    calls.push(args.join(' '));
    assert.equal(opts.env.HOME, home, 'agy runs against the same HOME');
    const verb = args[1];
    if (fail[verb]) return setImmediate(() => cb(new Error(fail[verb]), '', fail[verb]));
    if (verb === 'uninstall') rmSync(legacyPath({ home }), { recursive: true, force: true });
    if (verb === 'install') {
      const { name } = JSON.parse(readFileSync(join(args[2], 'plugin.json'), 'utf8'));
      const dest = join(home, '.gemini', 'config', 'plugins', name);
      rmSync(dest, { recursive: true, force: true });
      cpSync(args[2], dest, { recursive: true });
    }
    return setImmediate(() => cb(null, verb === 'uninstall' ? `Uninstalled plugin "${args[2]}"` : '', ''));
  };
  return { calls, execFileImpl };
}

/** The agy calls that end every move: the view-only plugin goes in under the old id. */
const viewCalls = (root) => [`plugin install ${join(root, LEGACY_VIEW_DIR)}`, `plugin enable ${LEGACY_PLUGIN_NAME}`];
const MOVE_CALLS = (root) => [`plugin disable ${LEGACY_PLUGIN_NAME}`, `plugin uninstall ${LEGACY_PLUGIN_NAME}`, ...viewCalls(root)];

const USER_STATUSLINE =
  'node -e "const fs=require(\'fs\'),p=process.argv[1];if(fs.existsSync(p))import(require(\'url\').pathToFileURL(p).href).catch(()=>{})" "/Users/u/.gemini/config/plugins/context-monitor/cli/statusline.mjs"';

function userStatusline(home, rel = 'cli/statusline.mjs') {
  const script = join(home, '.gemini', 'config', 'plugins', LEGACY_PLUGIN_NAME, ...rel.split('/'));
  return `node -e "const fs=require('fs'),p=process.argv[1];if(fs.existsSync(p))import(require('url').pathToFileURL(p).href).catch(()=>{})" "${script}"`;
}

test('the id changed, and only an old copy of this project is ours to move', (t) => {
  assert.equal(PLUGIN_NAME, 'context-intelligence');
  assert.notEqual(LEGACY_PLUGIN_NAME, PLUGIN_NAME);
  assert.equal(legacyKind(setup(t)), 'ours');
  assert.equal(legacyKind(setup(t, { legacy: 'ours-old-url' })), 'ours', 'pre-rename manifests carried the old repository URL');
  assert.equal(legacyKind(setup(t, { legacy: 'foreign' })), 'foreign');
  assert.equal(legacyKind(setup(t, { legacy: 'linked' })), 'linked', 'a symlinked checkout is a developer setup');
  assert.equal(legacyKind(setup(t, { legacy: 'none' })), 'absent');
  // A copy running from the old folder itself is not an "old install".
  const { home, old } = setup(t);
  assert.equal(legacyKind({ root: old, home }), 'self');
});

test('needsMigration: only the current install moves an old copy, at most every RETRY_MS', (t) => {
  const { home, root, old } = setup(t);
  const nowMs = 1_000_000_000;
  assert.equal(needsMigration({ root, home, nowMs, env: {} }), true);
  assert.equal(needsMigration({ root, home, nowMs, env: { AGY_CTX_NO_MIGRATE: '1' } }), false);
  assert.equal(needsMigration({ root: old, home, nowMs, env: {} }), false, 'the old copy never moves itself');
  assert.equal(needsMigration({ root: join(home, 'elsewhere'), home, nowMs, env: {} }), false, 'a copy agy does not run under the id');
  writeFileSync(statePath({ home }), JSON.stringify({ lastAttemptMs: nowMs - 1000 }));
  assert.equal(needsMigration({ root, home, nowMs, env: {} }), false);
  assert.equal(needsMigration({ root, home, nowMs: nowMs + RETRY_MS, env: {} }), true);
  for (const legacy of ['foreign', 'linked', 'none']) {
    const s = setup(t, { legacy });
    assert.equal(needsMigration({ ...s, nowMs, env: {} }), false, legacy);
  }
});

test('rewriteLegacyPaths repoints only paths into the old install folder', () => {
  assert.equal(
    rewriteLegacyPaths(USER_STATUSLINE),
    USER_STATUSLINE.replace('plugins/context-monitor/cli', 'plugins/context-intelligence/cli'),
  );
  assert.equal(rewriteLegacyPaths('node ~/.gemini/config/plugins/context-monitor/cli/statusline.mjs --lines 2'), 'node ~/.gemini/config/plugins/context-intelligence/cli/statusline.mjs --lines 2');
  assert.equal(rewriteLegacyPaths('node C:\\Users\\u\\.gemini\\config\\plugins\\context-monitor\\cli\\statusline.mjs'), 'node C:\\Users\\u\\.gemini\\config\\plugins\\context-intelligence\\cli\\statusline.mjs');
  for (const keep of [
    '~/.gemini/context-monitor-beta.json',
    '~/.gemini/config/plugins/context-monitor-bench/cli/statusline.mjs',
    '/opt/plugins/context-monitor/cli/statusline.mjs',
    'node ~/.gemini/config/plugins/context-monitorx/cli.mjs',
  ]) {
    assert.equal(rewriteLegacyPaths(keep), keep);
    assert.equal(referencesLegacy(keep), false, keep);
  }
  assert.equal(referencesLegacy(USER_STATUSLINE), true);
  assert.equal(referencesLegacy(USER_STATUSLINE), true, 'no lastIndex carry-over between calls');
});

test('migrateSettings rewrites the statusline once, keeps a backup and every other key', (t) => {
  const { home } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const cmd = userStatusline(home);
  const original = { statusLine: { type: 'command', command: cmd, enabled: true, stack_with_default: true }, trustedWorkspaces: ['/Users/u'] };
  writeFileSync(file, JSON.stringify(original, null, 2));
  const res = migrateSettings({ home });
  assert.deepEqual(res, { rewritten: [file], stillReferenced: [], unresolved: [] });
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(after, { ...original, statusLine: { ...original.statusLine, command: rewriteLegacyPaths(cmd) } });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.${LEGACY_PLUGIN_NAME}.bak`, 'utf8')), original);
  // Nothing left to change: a second run is a no-op and the backup stays the original.
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [], unresolved: [] });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.${LEGACY_PLUGIN_NAME}.bak`, 'utf8')), original);

  // A file that isn't plain JSON is never rewritten, and keeps the old copy needed.
  const jsonc = `// mine\n{ "statusLine": { "command": "node ~/.gemini/config/plugins/context-monitor/cli/statusline.mjs" }, }\n`;
  writeFileSync(file, jsonc);
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: [] });
  assert.equal(readFileSync(file, 'utf8'), jsonc);
});

test('migrateSettings never writes over a save agy made after it read the file', (t) => {
  const { home } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const cmd = userStatusline(home);
  writeFileSync(file, JSON.stringify({ statusLine: { command: cmd } }));
  // agy saves the file between the read and the write.
  let reads = 0;
  const readFile = (path, enc) => {
    if (path === file && ++reads === 2) writeFileSync(file, JSON.stringify({ statusLine: { command: cmd }, theme: 'dark' }));
    return readFileSync(path, enc);
  };
  const res = migrateSettings({ home, readFile });
  assert.deepEqual(res.rewritten, []);
  assert.deepEqual(res.stillReferenced, [file]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).theme, 'dark', "agy's save survives");
});

test('copyPluginData copies each app\'s old plugin_data without overwriting', (t) => {
  const { home } = setup(t);
  for (const app of ['antigravity', 'antigravity-cli']) {
    mkdirSync(join(home, '.gemini', app, 'plugin_data', LEGACY_PLUGIN_NAME, 'hooks'), { recursive: true });
    writeFileSync(join(home, '.gemini', app, 'plugin_data', LEGACY_PLUGIN_NAME, 'hooks', 'a.json'), 'old');
  }
  const kept = join(home, '.gemini', 'antigravity-cli', 'plugin_data', PLUGIN_NAME, 'hooks', 'a.json');
  mkdirSync(join(kept, '..'), { recursive: true });
  writeFileSync(kept, 'new');
  const { copied, failed } = copyPluginData({ home });
  assert.equal(copied.length, 2);
  assert.deepEqual(failed, []);
  assert.equal(readFileSync(join(home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME, 'hooks', 'a.json'), 'utf8'), 'old');
  assert.equal(readFileSync(kept, 'utf8'), 'new', 'state the new copy already wrote wins');
});

test('runMigration disables, copies, repoints the statusline, then swaps the old copy for the view', async (t) => {
  const { home, root, old } = setup(t);
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: userStatusline(home) } }));
  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'done', res.detail);
  assert.deepEqual(agy.calls, MOVE_CALLS(root));
  assert.equal(existsSync(join(old, 'cli')), false, 'the old install is gone');
  assert.equal(legacyKind({ root, home }), 'view', 'the view-only plugin took its place');
  assert.equal(existsSync(join(root, 'plugin.json')), true, 'the current copy is untouched');
  assert.match(JSON.parse(readFileSync(settings, 'utf8')).statusLine.command, /plugins[\\/]context-intelligence[\\/]cli[\\/]statusline\.mjs/);
  const state = JSON.parse(readFileSync(statePath({ home }), 'utf8'));
  assert.equal(state.status, 'done');
  assert.equal(state.legacyView, true);
  assert.equal(needsMigration({ root, home, nowMs: 5 + RETRY_MS, env: {} }), false, 'nothing left to move');
});

test('runMigration keeps the old copy disabled while settings still point into it', async (t) => {
  const { home, root, old } = setup(t);
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{ "statusLine": { "command": "node ~/.gemini/config/plugins/context-monitor/cli/statusline.mjs" }, }');
  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'waiting');
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`]);
  assert.equal(existsSync(join(old, 'plugin.json')), true, 'the statusline path keeps working');
});

test('runMigration stops at a failed agy step and retries later', async (t) => {
  const { home, root, old } = setup(t);
  const disableFails = fakeAgy({ home, fail: { disable: 'boom' } });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: disableFails.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'failed');
  assert.deepEqual(disableFails.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`], 'never uninstalls after a failed disable');
  assert.equal(existsSync(old), true);
  assert.equal(needsMigration({ root, home, nowMs: 6, env: {} }), false, 'throttled');
  assert.equal(needsMigration({ root, home, nowMs: 5 + RETRY_MS, env: {} }), true, 'retried later');

  const uninstallFails = fakeAgy({ home, fail: { uninstall: 'nope' } });
  const res2 = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: uninstallFails.execFileImpl, nowMs: 7 });
  assert.equal(res2.status, 'failed');
  assert.match(res2.detail, /uninstall/);
});

test('runMigration never touches a symlinked, foreign or absent old copy, and holds a lock', async (t) => {
  for (const legacy of ['linked', 'foreign', 'none']) {
    const s = setup(t, { legacy });
    const agy = fakeAgy({ home: s.home });
    const res = await runMigration({ ...s, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl });
    assert.equal(res.status, 'skipped', legacy);
    assert.deepEqual(agy.calls, [], legacy);
  }
  const { home, root } = setup(t);
  mkdirSync(join(home, '.gemini', '.context-intelligence-migration.lock'));
  const agy = fakeAgy({ home });
  const busy = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: Date.now() });
  assert.equal(busy.status, 'skipped');
  assert.deepEqual(agy.calls, []);
});

test('startMigration spawns a detached run only when one is needed', (t) => {
  const spawned = [];
  const spawnImpl = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { unref() {} };
  };
  const s = setup(t);
  assert.equal(startMigration({ ...s, env: {}, spawnImpl }), true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, process.execPath);
  assert.match(spawned[0].args[0], /migrate\.mjs$/);
  assert.equal(spawned[0].args[1], '--run');
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(startMigration({ ...s, env: {}, spawnImpl }), false, 'the attempt is claimed before the run records anything');
  assert.equal(JSON.parse(readFileSync(statePath({ home: s.home }), 'utf8')).status, 'started');
  assert.equal(startMigration({ ...setup(t, { legacy: 'linked' }), env: {}, spawnImpl }), false);
  const fresh = setup(t);
  assert.equal(startMigration({ ...fresh, env: { AGY_CTX_NO_MIGRATE: '1' }, spawnImpl }), false);
  assert.equal(spawned.length, 1);
});

test('a fork that kept our homepage but names its own repository is not ours', (t) => {
  const { home, root, old } = setup(t);
  writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME, repository: 'https://github.com/someone/fork', homepage: OUR_REPOS[0] }));
  assert.equal(legacyKind({ root, home }), 'foreign');
  writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME, homepage: `${OUR_REPOS[1]}/` }));
  assert.equal(legacyKind({ root, home }), 'ours');
});

test('settings that cannot be read keep the old copy; Windows paths match in any case', (t) => {
  const { home } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ statusLine: { command: userStatusline(home) } }));
  const denied = () => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  };
  assert.deepEqual(migrateSettings({ home, readFile: denied }), { rewritten: [], stillReferenced: [file], unresolved: [] });
  const win = 'node C:\\Users\\U\\.GEMINI\\Config\\Plugins\\CONTEXT-MONITOR\\cli\\statusline.mjs';
  assert.equal(referencesLegacy(win), true);
  assert.equal(rewriteLegacyPaths(win), 'node C:\\Users\\U\\.GEMINI\\Config\\Plugins\\context-intelligence\\cli\\statusline.mjs');
});

test('the settings rewrite keeps the file private and writes through a symlink', { skip: process.platform === 'win32' }, (t) => {
  const { home } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const real = join(home, 'dotfiles', 'settings.json');
  mkdirSync(join(real, '..'), { recursive: true });
  writeFileSync(real, JSON.stringify({ statusLine: { command: userStatusline(home) } }));
  chmodSync(real, 0o600);
  const file = join(dir, 'settings.json');
  symlinkSync(real, file);
  assert.deepEqual(migrateSettings({ home }), { rewritten: [file], stillReferenced: [], unresolved: [] });
  assert.equal(lstatSync(file).isSymbolicLink(), true, 'the link is kept');
  assert.match(JSON.parse(readFileSync(real, 'utf8')).statusLine.command, /plugins\/context-intelligence\//);
  assert.equal(statSync(real).mode & 0o777, 0o600);
  assert.equal(statSync(`${file}.${LEGACY_PLUGIN_NAME}.bak`).mode & 0o777, 0o600);
});

test('a plugin_data copy that fails keeps the old copy for the next attempt', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { home, root, old } = setup(t);
  const locked = join(home, '.gemini', 'antigravity-cli', 'plugin_data', LEGACY_PLUGIN_NAME, 'hooks');
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, 'a.json'), 'old');
  chmodSync(locked, 0o000);
  const agy = fakeAgy({ home });
  let res;
  try {
    res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  } finally {
    chmodSync(locked, 0o755);
  }
  assert.equal(res.status, 'waiting', res.detail);
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`], 'no uninstall');
  assert.equal(existsSync(old), true);
});

test('a run that finds the old copy already removed by another records done, not failed', async (t) => {
  const { home, root, old } = setup(t);
  const agy = fakeAgy({ home, fail: { uninstall: 'plugin "context-monitor" is not installed' } });
  const execFileImpl = (bin, args, opts, cb) => {
    if (args[1] === 'uninstall') rmSync(old, { recursive: true, force: true });
    return agy.execFileImpl(bin, args, opts, cb);
  };
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'done', res.detail);
});

test('the lock: a run releases only its own, and takes over a stale one', async (t) => {
  const { home, root } = setup(t);
  const lock = join(home, '.gemini', '.context-intelligence-migration.lock');
  writeFileSync(lock, 'someone-else');
  const busy = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: fakeAgy({ home }).execFileImpl, nowMs: Date.now() });
  assert.equal(busy.status, 'skipped');
  assert.equal(readFileSync(lock, 'utf8'), 'someone-else', "another run's lock is left alone");
  // Left behind by a crashed run (an older build used a directory): taken over, then released.
  rmSync(lock);
  mkdirSync(lock);
  const then = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, then, then);
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: fakeAgy({ home }).execFileImpl, nowMs: Date.now() });
  assert.equal(res.status, 'done', res.detail);
  assert.equal(existsSync(lock), false);
});

test('a launch that fails after spawning does not crash the hook or sidecar', (t) => {
  const child = Object.assign(new EventEmitter(), { unref() {} });
  assert.equal(startMigration({ ...setup(t), env: {}, spawnImpl: () => child }), true);
  assert.doesNotThrow(() => child.emit('error', Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' })));
});

test('settings JSON is checked after decoding, so an escaped slash still counts', (t) => {
  const { home } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const escapedHome = home.replace(/\\/g, '\\\\').replace(/\//g, '\\/');
  writeFileSync(file, `{"statusLine":{"command":"node ${escapedHome}\\/.gemini\\/config\\/plugins\\/context-monitor\\/cli\\/statusline.mjs"}}`);
  assert.equal(settingsStillReferenceLegacy({ home }), true);
  assert.deepEqual(migrateSettings({ home }), { rewritten: [file], stillReferenced: [], unresolved: [] });
  assert.match(JSON.parse(readFileSync(file, 'utf8')).statusLine.command, /plugins\/context-intelligence\/cli/);
  assert.equal(settingsStillReferenceLegacy({ home }), false);
  const denied = () => {
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  };
  assert.equal(settingsStillReferenceLegacy({ home, readFile: denied }), true, "can't tell, so keep the old copy");
});

test('plugin_data under a symlinked app folder is copied too', { skip: process.platform === 'win32' }, (t) => {
  const { home } = setup(t);
  const elsewhere = join(home, 'elsewhere', 'antigravity-cli');
  mkdirSync(join(elsewhere, 'plugin_data', LEGACY_PLUGIN_NAME), { recursive: true });
  writeFileSync(join(elsewhere, 'plugin_data', LEGACY_PLUGIN_NAME, 'state.json'), 'old');
  symlinkSync(elsewhere, join(home, '.gemini', 'antigravity-cli'), DIR_LINK);
  const { copied, failed } = copyPluginData({ home });
  assert.deepEqual(failed, []);
  assert.equal(copied.length, 1);
  assert.equal(readFileSync(join(elsewhere, 'plugin_data', PLUGIN_NAME, 'state.json'), 'utf8'), 'old');
});

test('an old copy that cannot be inspected is not treated as gone', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const { home, root } = setup(t);
  const plugins = join(home, '.gemini', 'config', 'plugins');
  chmodSync(plugins, 0o000);
  let kind;
  try {
    kind = legacyKind({ root, home });
  } finally {
    chmodSync(plugins, 0o755);
  }
  assert.notEqual(kind, 'absent');
  assert.notEqual(kind, 'ours');
});

test('the settings rewrite keeps the exact mode, whatever the umask', { skip: process.platform === 'win32' }, (t) => {
  const { home } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ statusLine: { command: userStatusline(home) } }));
  chmodSync(file, 0o664);
  const prev = process.umask(0o077);
  try {
    assert.deepEqual(migrateSettings({ home }), { rewritten: [file], stillReferenced: [], unresolved: [] });
  } finally {
    process.umask(prev);
  }
  assert.equal(statSync(file).mode & 0o777, 0o664);
  assert.equal(statSync(`${file}.${LEGACY_PLUGIN_NAME}.bak`).mode & 0o777, 0o664);
});

test('an app folder that cannot be read holds the move back instead of being skipped', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const { home } = setup(t);
  const vault = join(home, 'vault');
  mkdirSync(join(vault, 'antigravity-cli', 'plugin_data', LEGACY_PLUGIN_NAME), { recursive: true });
  symlinkSync(join(vault, 'antigravity-cli'), join(home, '.gemini', 'antigravity-cli'), DIR_LINK);
  symlinkSync(join(home, 'nowhere'), join(home, '.gemini', 'dangling'), DIR_LINK);
  chmodSync(vault, 0o000);
  let res;
  try {
    res = copyPluginData({ home });
  } finally {
    chmodSync(vault, 0o755);
  }
  assert.deepEqual(res.failed, [join(home, '.gemini', 'antigravity-cli')], 'a dangling link is not a failure');
});

test('a path that ends at the old install folder is repointed too', () => {
  for (const [before, after] of [
    ['wrap --root ~/.gemini/config/plugins/context-monitor', 'wrap --root ~/.gemini/config/plugins/context-intelligence'],
    ['wrap --root ~/.gemini/config/plugins/context-monitor --lines 2', 'wrap --root ~/.gemini/config/plugins/context-intelligence --lines 2'],
    ['wrap "/Users/u/.gemini/config/plugins/context-monitor"', 'wrap "/Users/u/.gemini/config/plugins/context-intelligence"'],
    ["wrap '/Users/u/.gemini/config/plugins/context-monitor'", "wrap '/Users/u/.gemini/config/plugins/context-intelligence'"],
  ]) {
    assert.equal(referencesLegacy(before), true, before);
    assert.equal(rewriteLegacyPaths(before), after);
  }
});

test('an unreadable entry that is not an app folder does not hold the move back', { skip: process.platform === 'win32' }, (t) => {
  const { home } = setup(t);
  const loop = join(home, '.gemini', 'GEMINI.md');
  symlinkSync(loop, loop);
  assert.deepEqual(copyPluginData({ home }).failed, []);
});

test('a path that ends at the old folder before a shell operator is repointed too', () => {
  for (const [before, after] of [
    ['cd ~/.gemini/config/plugins/context-monitor; node cli/statusline.mjs', 'cd ~/.gemini/config/plugins/context-intelligence; node cli/statusline.mjs'],
    ['node "$(realpath ~/.gemini/config/plugins/context-monitor)/cli/statusline.mjs"', 'node "$(realpath ~/.gemini/config/plugins/context-intelligence)/cli/statusline.mjs"'],
    ['cd ~/.gemini/config/plugins/context-monitor&&node cli/statusline.mjs', 'cd ~/.gemini/config/plugins/context-intelligence&&node cli/statusline.mjs'],
  ]) {
    assert.equal(referencesLegacy(before), true, before);
    assert.equal(rewriteLegacyPaths(before), after);
  }
  for (const keep of ['~/.gemini/config/plugins/context-monitor.old/cli.mjs', '~/.gemini/config/plugins/context-monitor_2/cli.mjs']) {
    assert.equal(referencesLegacy(keep), false, keep);
  }
});

test('plugin_data kept elsewhere through a link is copied, and private folders stay private', { skip: process.platform === 'win32' }, (t) => {
  const { home } = setup(t);
  const store = join(home, 'store');
  mkdirSync(join(store, 'hooks'), { recursive: true });
  writeFileSync(join(store, 'hooks', 'a.json'), 'old');
  chmodSync(join(store, 'hooks'), 0o700);
  const data = join(home, '.gemini', 'antigravity-cli', 'plugin_data');
  mkdirSync(data, { recursive: true });
  symlinkSync(store, join(data, LEGACY_PLUGIN_NAME), DIR_LINK);
  const prev = process.umask(0o022);
  let res;
  try {
    res = copyPluginData({ home });
  } finally {
    process.umask(prev);
  }
  assert.deepEqual(res.failed, []);
  assert.equal(readFileSync(join(data, PLUGIN_NAME, 'hooks', 'a.json'), 'utf8'), 'old');
  assert.equal(statSync(join(data, PLUGIN_NAME, 'hooks')).mode & 0o777, 0o700);
});

test('findAgyBinary finds the desktop binary in ~/.gemini/bin and runMigration uses it', async (t) => {
  const { home, root } = setup(t);
  const exe = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const desktopBin = join(home, '.gemini', 'bin', exe);
  // A directory at the candidate path is skipped, not treated as a binary.
  mkdirSync(desktopBin, { recursive: true });
  assert.notEqual(findAgyBinary({ env: {}, home }), desktopBin);
  rmSync(desktopBin, { recursive: true });

  mkdirSync(join(home, '.gemini', 'bin'), { recursive: true });
  writeFileSync(desktopBin, '');
  if (process.platform !== 'win32') {
    chmodSync(desktopBin, 0o644);
    assert.notEqual(findAgyBinary({ env: {}, home }), desktopBin, 'non-executable Unix file is skipped');
    chmodSync(desktopBin, 0o755);
  }
  assert.equal(findAgyBinary({ env: {}, home }), desktopBin);

  // ~/.local/bin still takes precedence when both exist.
  const localBin = join(home, '.local', 'bin', exe);
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  writeFileSync(localBin, '');
  if (process.platform !== 'win32') chmodSync(localBin, 0o755);
  assert.equal(findAgyBinary({ env: {}, home }), localBin);
  rmSync(localBin);

  // Windows candidates include %LOCALAPPDATA%\agy\bin\agy.exe and ~/.gemini/bin/agy.exe.
  const winHome = mkdtempSync(join(tmpdir(), 'agy-win-bin-'));
  t.after(() => rmSync(winHome, { recursive: true, force: true }));
  const winLocalAppDataBin = join(winHome, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  mkdirSync(join(winHome, 'AppData', 'Local', 'agy', 'bin'), { recursive: true });
  writeFileSync(winLocalAppDataBin, '');
  assert.equal(findAgyBinary({ env: {}, home: winHome, platform: 'win32' }), winLocalAppDataBin);

  const customLocalAppData = join(winHome, 'CustomLocal');
  const customWinBin = join(customLocalAppData, 'agy', 'bin', 'agy.exe');
  mkdirSync(join(customLocalAppData, 'agy', 'bin'), { recursive: true });
  writeFileSync(customWinBin, '');
  assert.equal(findAgyBinary({ env: { LOCALAPPDATA: customLocalAppData }, home: winHome, platform: 'win32' }), customWinBin);

  const winDesktopBin = join(winHome, '.gemini', 'bin', 'agy.exe');
  mkdirSync(join(winHome, '.gemini', 'bin'), { recursive: true });
  writeFileSync(winDesktopBin, '');
  assert.equal(findAgyBinary({ env: {}, home: winHome, platform: 'win32' }), winDesktopBin);

  // runMigration without explicit agyBin invokes ~/.gemini/bin/agy.
  const bins = [];
  const agy = fakeAgy({ home });
  const execFileImpl = (bin, args, opts, cb) => {
    bins.push(bin);
    return agy.execFileImpl(bin, args, opts, cb);
  };
  const res = await runMigration({ root, home, env: {}, execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'done', res.detail);
  assert.deepEqual(bins, [desktopBin, desktopBin, desktopBin, desktopBin]);
});

test('migrateSettings and runMigration keep the old copy disabled when a custom target is missing', async (t) => {
  const { home, root, old } = setup(t);
  const wrapper = join(old, 'cli', 'statusline-local.mjs');
  writeFileSync(wrapper, '// user custom wrapper');
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const original = JSON.stringify({
    statusLine: { command: 'node ~/.gemini/config/plugins/context-monitor/cli/statusline-local.mjs --lines 2' },
  });
  writeFileSync(file, original);

  const res = migrateSettings({ home });
  assert.deepEqual(res, { rewritten: [], stillReferenced: [file], unresolved: ['cli/statusline-local.mjs'] });
  assert.equal(readFileSync(file, 'utf8'), original, 'settings.json is untouched');
  assert.equal(existsSync(`${file}.${LEGACY_PLUGIN_NAME}.bak`), false, 'no backup created when nothing changed');

  const agy = fakeAgy({ home });
  const run = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(run.status, 'waiting', run.detail);
  assert.match(run.detail, /cli\/statusline-local\.mjs/);
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`], 'never uninstalls while wrapper is unresolved');
  assert.equal(existsSync(wrapper), true, 'the custom wrapper in the old folder survives');
  const settingsStep = run.steps.find((s) => s.step === 'settings');
  assert.deepEqual(settingsStep?.unresolved, ['cli/statusline-local.mjs']);
});

test('migrateSettings target verification handles quoted paths, shell commands, and multi-path strings', (t) => {
  const { home } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');

  // Quoted custom path with spaces is kept untouched and reported.
  writeFileSync(file, JSON.stringify({ statusLine: { command: `node "${join(home, '.gemini', 'config', 'plugins', LEGACY_PLUGIN_NAME, 'cli', 'statusline local.mjs')}" --lines 2` } }));
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['cli/statusline local.mjs'] });

  // Inline-quoted shell arguments (concatenated word segments) are verified in full, not truncated at the quote.
  for (const cmd of [
    "node ~/.gemini/config/plugins/context-monitor/cli/'custom statusline.mjs'",
    `node "${join(home, '.gemini', 'config', 'plugins', LEGACY_PLUGIN_NAME, 'cli')}/"'custom statusline.mjs'`,
    'bash -c "node ~/.gemini/config/plugins/context-monitor/cli/\'custom statusline.mjs\'"',
  ]) {
    writeFileSync(file, JSON.stringify({ statusLine: { command: cmd } }));
    assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['cli/custom statusline.mjs'] }, cmd);
  }

  // POSIX backslash-escaped space is kept untouched and reported.
  writeFileSync(file, JSON.stringify({ statusLine: { command: 'node ~/.gemini/config/plugins/context-monitor/cli/statusline\\ local.mjs --lines 2' } }));
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['cli/statusline local.mjs'] });

  // Quoted shell command with flags rewrites when the target exists, and skips when it does not.
  writeFileSync(file, JSON.stringify({ statusLine: { command: 'bash -c "node ~/.gemini/config/plugins/context-monitor/cli/statusline-local.mjs --lines 2"' } }));
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['cli/statusline-local.mjs'] });

  writeFileSync(file, JSON.stringify({ statusLine: { command: 'bash -c "node ~/.gemini/config/plugins/context-monitor/cli/statusline.mjs --lines 2"' } }));
  assert.deepEqual(migrateSettings({ home }), { rewritten: [file], stillReferenced: [], unresolved: [] });
  assert.equal(
    JSON.parse(readFileSync(file, 'utf8')).statusLine.command,
    'bash -c "node ~/.gemini/config/plugins/context-intelligence/cli/statusline.mjs --lines 2"',
  );

  // A single string with both a valid target and a missing target is never half-rewritten.
  const mixed = 'node ~/.gemini/config/plugins/context-monitor/cli/statusline-local.mjs --fallback ~/.gemini/config/plugins/context-monitor/cli/statusline.mjs';
  writeFileSync(file, JSON.stringify({ statusLine: { command: mixed } }));
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['cli/statusline-local.mjs'] });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).statusLine.command, mixed);
});

test('paths outside the active home install are left untouched and do not block migration', async (t) => {
  const { home, root, old } = setup(t);
  const otherTree = mkdtempSync(join(tmpdir(), 'agy-other-tree-'));
  t.after(() => rmSync(otherTree, { recursive: true, force: true }));
  const externalScript = join(otherTree, '.gemini', 'config', 'plugins', LEGACY_PLUGIN_NAME, 'cli', 'statusline.mjs');
  mkdirSync(join(externalScript, '..'), { recursive: true });
  writeFileSync(externalScript, '// external profile statusline');

  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const externalCmd = `node '${externalScript}'`;
  writeFileSync(file, JSON.stringify({ statusLine: { command: externalCmd } }));

  assert.equal(settingsStillReferenceLegacy({ home }), false);
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [], unresolved: [] });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).statusLine.command, externalCmd, 'external path is untouched');

  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'done', res.detail);
  assert.equal(legacyKind({ root, home }), 'view');
  assert.equal(existsSync(join(old, 'cli')), false);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).statusLine.command, externalCmd, 'external path survives migration');

  // A command referencing both the active home and an external tree rewrites only the active home path.
  const combined = `node ~/.gemini/config/plugins/context-monitor/cli/statusline.mjs --extra '${externalScript}'`;
  writeFileSync(file, JSON.stringify({ statusLine: { command: combined } }));
  assert.deepEqual(migrateSettings({ home }), { rewritten: [file], stillReferenced: [], unresolved: [] });
  assert.equal(
    JSON.parse(readFileSync(file, 'utf8')).statusLine.command,
    `node ~/.gemini/config/plugins/context-intelligence/cli/statusline.mjs --extra '${externalScript}'`,
  );
});

test('in-place git checkouts are skipped, while clean agy shallow clones migrate', async (t) => {
  // 1. Developer checkouts (.git dir without shallow/manifest, or .git worktree file) are skipped.
  for (const kind of ['dir', 'file']) {
    const { home, root, old } = setup(t);
    const gitEntry = join(old, '.git');
    if (kind === 'dir') mkdirSync(gitEntry);
    else writeFileSync(gitEntry, 'gitdir: /somewhere/else\n');
    assert.equal(legacyKind({ root, home }), 'checkout', kind);
    assert.equal(needsMigration({ root, home, nowMs: 5, env: {} }), false, kind);
    const agy = fakeAgy({ home });
    const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
    assert.equal(res.status, 'skipped', kind);
    assert.deepEqual(agy.calls, [], kind);
    assert.equal(existsSync(gitEntry), true, kind);
  }

  // 2. Real shallow clone matching `agy plugin install <GitHub URL>` migrates cleanly.
  const srcRepo = mkdtempSync(join(tmpdir(), 'agy-src-repo-'));
  t.after(() => rmSync(srcRepo, { recursive: true, force: true }));
  mkdirSync(join(srcRepo, 'cli'), { recursive: true });
  writeFileSync(join(srcRepo, 'plugin.json'), JSON.stringify({ name: LEGACY_PLUGIN_NAME, version: '1.4.1', repository: OUR_REPOS[0] }));
  writeFileSync(join(srcRepo, 'cli', 'statusline.mjs'), '');
  execFileSync('git', ['init', '-q'], { cwd: srcRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: srcRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: srcRepo });
  execFileSync('git', ['add', '.'], { cwd: srcRepo });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: srcRepo });

  const makeAgyClone = () => {
    const { home, root, old } = setup(t, { legacy: 'none' });
    execFileSync('git', ['clone', '--depth', '1', '-q', `file://${srcRepo}`, old]);
    execFileSync('git', ['-C', old, 'remote', 'set-url', 'origin', `${OUR_REPOS[0]}.git`]);
    writeFileSync(
      join(home, '.gemini', 'config', 'import_manifest.json'),
      JSON.stringify({ imports: [{ name: LEGACY_PLUGIN_NAME, source: 'antigravity' }] }),
    );
    return { home, root, old };
  };

  // Without import_manifest.json, even a shallow clone is treated as a developer checkout.
  {
    const { home, root } = makeAgyClone();
    rmSync(join(home, '.gemini', 'config', 'import_manifest.json'));
    assert.equal(legacyKind({ root, home }), 'checkout');
  }

  // Clean agy-managed shallow clone migrates.
  {
    const { home, root, old } = makeAgyClone();
    assert.equal(legacyKind({ root, home }), 'ours');
    assert.equal(needsMigration({ root, home, nowMs: 5, env: {} }), true);
    const agy = fakeAgy({ home });
    const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
    assert.equal(res.status, 'done', res.detail);
    assert.deepEqual(agy.calls, MOVE_CALLS(root));
    assert.equal(existsSync(join(old, '.git')), false);
    assert.equal(legacyKind({ root, home }), 'view');
  }

  // An agy-managed shallow clone with local uncommitted edits is preserved.
  {
    const { home, root, old } = makeAgyClone();
    const localEdit = join(old, 'local-work.txt');
    writeFileSync(localEdit, 'keep me');
    const agy = fakeAgy({ home });
    const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
    assert.equal(res.status, 'skipped', res.detail);
    assert.deepEqual(agy.calls, []);
    assert.equal(existsSync(localEdit), true);
  }
});

test('relative legacy statusline paths keep the old copy disabled', async (t) => {
  const { home, root, old } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');

  for (const cmd of [
    'cd "$HOME" && node .gemini/config/plugins/context-monitor/cli/statusline.mjs',
    'cd "$HOME/.gemini" && node config/plugins/context-monitor/cli/statusline.mjs',
    'cd "$HOME/.gemini/config" && node plugins/context-monitor/cli/statusline.mjs',
    'cd "$HOME" && node ./.gemini/config/plugins/./context-monitor/cli/statusline.mjs',
  ]) {
    const original = JSON.stringify({ statusLine: { command: cmd } });
    writeFileSync(file, original);
    assert.equal(settingsStillReferenceLegacy({ home }), true, cmd);
    assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['<non-canonical path>'] }, cmd);
    assert.equal(readFileSync(file, 'utf8'), original, cmd);
  }

  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'waiting', res.detail);
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`]);
  assert.equal(existsSync(join(old, 'cli', 'statusline.mjs')), true);
});

test('directory and relative-wrapper statusline commands keep the old copy disabled', async (t) => {
  for (const cmd of [
    'cd ~/.gemini/config/plugins/context-monitor; node cli/statusline-local.mjs',
    'cd ~/.gemini/config/plugins/context-monitor/cli; node statusline-local.mjs',
  ]) {
    const { home, root, old } = setup(t);
    const wrapper = join(old, 'cli', 'statusline-local.mjs');
    writeFileSync(wrapper, '// local wrapper');
    const dir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.json');
    const original = JSON.stringify({ statusLine: { command: cmd } });
    writeFileSync(file, original);

    const m = migrateSettings({ home });
    assert.deepEqual(m.rewritten, [], cmd);
    assert.deepEqual(m.stillReferenced, [file], cmd);
    assert.ok(m.unresolved.length > 0, cmd);
    assert.equal(readFileSync(file, 'utf8'), original, cmd);

    const agy = fakeAgy({ home });
    const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
    assert.equal(res.status, 'waiting', cmd);
    assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`], cmd);
    assert.equal(existsSync(wrapper), true, cmd);
  }
});

test('symlinked settings.json pointing inside the old install keeps the old copy disabled', { skip: process.platform === 'win32' }, async (t) => {
  const { home, root, old } = setup(t);
  const target = join(old, 'my-settings.json');
  writeFileSync(target, JSON.stringify({ theme: 'dark' }));
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  symlinkSync(target, file);

  assert.equal(settingsStillReferenceLegacy({ home }), true);
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: [] });

  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'waiting', res.detail);
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).theme, 'dark', 'settings.json is not left dangling');
});

test('dynamic paths do not leak command text into the migration log, and the log is private (0600)', async (t) => {
  const { home, root } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const canary = 'CANARY_VALUE_XYZ';

  for (const cmd of [
    `node ~/.gemini/config/plugins/context-monitor/cli/$SCRIPT --token ${canary}`,
    `node ~/.gemini/config/plugins/context-monitor/cli/'unterminated --token ${canary}`,
  ]) {
    writeFileSync(file, JSON.stringify({ statusLine: { command: cmd } }));
    const m = migrateSettings({ home });
    assert.deepEqual(m, { rewritten: [], stillReferenced: [file], unresolved: ['<dynamic path>'] }, cmd);
    assert.equal(JSON.stringify(m).includes(canary), false, cmd);
  }

  const prev = process.platform === 'win32' ? null : process.umask(0o022);
  try {
    const agy = fakeAgy({ home });
    const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
    assert.equal(res.status, 'waiting', res.detail);
    const logText = readFileSync(statePath({ home }), 'utf8');
    assert.equal(logText.includes(canary), false, 'secret argument never appears in migration log');
    if (process.platform !== 'win32') {
      assert.equal(statSync(statePath({ home })).mode & 0o777, 0o600);
    }

    // startMigration also creates the state file with 0600 permissions.
    const fresh = setup(t);
    const spawned = [];
    assert.equal(startMigration({ ...fresh, env: {}, spawnImpl: () => { spawned.push(1); return { unref() {} }; } }), true);
    assert.equal(spawned.length, 1);
    if (process.platform !== 'win32') {
      assert.equal(statSync(statePath({ home: fresh.home })).mode & 0o777, 0o600);
    }
  } finally {
    if (prev !== null) process.umask(prev);
  }
});

test('statusline paths split across shell quotes or escapes keep the old copy disabled', async (t) => {
  const { home, root, old } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');

  for (const cmd of [
    'node "$HOME/.gemini/config/plugins"/context-monitor/cli/statusline.mjs',
    'node "$HOME"/.gemini/\'config\'/plugins/context-monitor/cli/statusline.mjs',
    'node ~/.gemini/config/plugins/context\\-monitor/cli/statusline.mjs',
    'bash -c "node \\"$HOME/.gemini/config/plugins\\"/context-monitor/cli/statusline.mjs"',
  ]) {
    const original = JSON.stringify({ statusLine: { command: cmd } });
    writeFileSync(file, original);
    assert.equal(settingsStillReferenceLegacy({ home }), true, cmd);
    assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['<non-canonical path>'] }, cmd);
    assert.equal(readFileSync(file, 'utf8'), original, cmd);
  }

  const splitCmd = 'node "$HOME/.gemini/config/plugins"/context-monitor/cli/statusline.mjs';
  writeFileSync(file, JSON.stringify({ statusLine: { command: splitCmd } }));
  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'waiting', res.detail);
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`]);
  assert.equal(existsSync(join(old, 'cli', 'statusline.mjs')), true);
  assert.deepEqual(res.steps.find((s) => s.step === 'settings')?.unresolved, ['<non-canonical path>']);

  // An external-profile split-quoted path is still ignored and left untouched.
  const otherTree = mkdtempSync(join(tmpdir(), 'agy-other-split-'));
  t.after(() => rmSync(otherTree, { recursive: true, force: true }));
  const externalSplit = `node "${otherTree}/.gemini/config/plugins"/context-monitor/cli/statusline.mjs`;
  writeFileSync(file, JSON.stringify({ statusLine: { command: externalSplit } }));
  assert.equal(settingsStillReferenceLegacy({ home }), false);
  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [], unresolved: [] });
});

test('equivalent legacy paths (./.. segments and external symlinks) keep the old copy disabled', async (t) => {
  const { home, root, old } = setup(t);
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');

  for (const cmd of [
    'node ~/.gemini/config/plugins/./context-monitor/cli/statusline.mjs',
    'node ~/.gemini/config/plugins/foo/../context-monitor/cli/statusline.mjs',
  ]) {
    const original = JSON.stringify({ statusLine: { command: cmd } });
    writeFileSync(file, original);
    assert.equal(settingsStillReferenceLegacy({ home }), true, cmd);
    assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['<non-canonical path>'] }, cmd);
    assert.equal(readFileSync(file, 'utf8'), original, cmd);
  }

  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'waiting', res.detail);
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`]);
  assert.equal(existsSync(join(old, 'cli', 'statusline.mjs')), true);

  if (process.platform !== 'win32') {
    mkdirSync(join(home, 'bin'), { recursive: true });
    const link = join(home, 'bin', 'my-statusline.mjs');
    symlinkSync(join(old, 'cli', 'statusline.mjs'), link);
    writeFileSync(file, JSON.stringify({ statusLine: { command: 'node ~/bin/my-statusline.mjs' } }));
    assert.equal(settingsStillReferenceLegacy({ home }), true);
    assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['<non-canonical path>'] });
  }

  // An external tree path with ./ is still ignored.
  const otherTree = mkdtempSync(join(tmpdir(), 'agy-other-dot-'));
  t.after(() => rmSync(otherTree, { recursive: true, force: true }));
  writeFileSync(file, JSON.stringify({ statusLine: { command: `node "${otherTree}/.gemini/config/plugins/./context-monitor/cli/statusline.mjs"` } }));
  assert.equal(settingsStillReferenceLegacy({ home }), false);
});

test('a replacement script symlinked back into the old install is rejected', { skip: process.platform === 'win32' }, async (t) => {
  const { home, root, old } = setup(t);
  const newScript = join(root, 'cli', 'statusline.mjs');
  rmSync(newScript);
  symlinkSync(join(old, 'cli', 'statusline.mjs'), newScript);

  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const original = JSON.stringify({ statusLine: { command: 'node ~/.gemini/config/plugins/context-monitor/cli/statusline.mjs' } });
  writeFileSync(file, original);

  assert.deepEqual(migrateSettings({ home }), { rewritten: [], stillReferenced: [file], unresolved: ['cli/statusline.mjs'] });
  assert.equal(readFileSync(file, 'utf8'), original);

  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'waiting', res.detail);
  assert.deepEqual(agy.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`]);
  assert.equal(existsSync(join(old, 'cli', 'statusline.mjs')), true);
});

test('an install a previous version already moved gets the view under the old id once', async (t) => {
  // v1.5.0 uninstalled the old copy and recorded this, leaving saved tabs
  // that name context-monitor/context_monitor with nothing to open them.
  const { home, root, old } = setup(t, { legacy: 'none' });
  const prev = { status: 'done', detail: 'moved from context-monitor to context-intelligence', steps: [], lastAttemptMs: 5, from: LEGACY_PLUGIN_NAME, to: PLUGIN_NAME };
  writeFileSync(statePath({ home }), JSON.stringify(prev));
  assert.equal(needsMigration({ root, home, nowMs: 6, env: {} }), false, 'still throttled by the last attempt');
  assert.equal(needsMigration({ root, home, nowMs: 5 + RETRY_MS, env: {} }), true);
  assert.equal(needsMigration({ root, home, nowMs: 5 + RETRY_MS, env: { AGY_CTX_NO_MIGRATE: '1' } }), false);
  assert.equal(needsMigration({ root: join(home, 'elsewhere'), home, nowMs: 5 + RETRY_MS, env: {} }), false, 'only the current install');

  const agy = fakeAgy({ home });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 + RETRY_MS });
  assert.equal(res.status, 'done', res.detail);
  assert.deepEqual(agy.calls, viewCalls(root), 'nothing else to disable, copy or uninstall');
  assert.equal(legacyKind({ root, home }), 'view');
  assert.equal(existsSync(join(old, 'sidecars', 'context_monitor', 'legacy-view.mjs')), true);
  assert.equal(JSON.parse(readFileSync(statePath({ home }), 'utf8')).legacyView, true);
  assert.equal(needsMigration({ root, home, nowMs: 5 + 3 * RETRY_MS, env: {} }), false, 'done');

  // Uninstalled by the user afterwards: it stays uninstalled.
  rmSync(old, { recursive: true, force: true });
  assert.equal(needsMigration({ root, home, nowMs: 5 + 3 * RETRY_MS, env: {} }), false);
  const again = fakeAgy({ home });
  assert.equal((await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: again.execFileImpl, nowMs: 5 + 3 * RETRY_MS })).status, 'skipped');
  assert.deepEqual(again.calls, []);
});

test('the view goes in only for someone who had the old id', async (t) => {
  // A fresh install, or one whose old copy was never ours to move.
  for (const state of [null, { status: 'skipped', detail: 'old copy is foreign', from: LEGACY_PLUGIN_NAME, to: PLUGIN_NAME, lastAttemptMs: 1 }]) {
    const { home, root } = setup(t, { legacy: 'none' });
    if (state) writeFileSync(statePath({ home }), JSON.stringify(state));
    assert.equal(needsMigration({ root, home, nowMs: 5 + RETRY_MS, env: {} }), false, JSON.stringify(state));
    const agy = fakeAgy({ home });
    const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 + RETRY_MS });
    assert.equal(res.status, 'skipped');
    assert.deepEqual(agy.calls, []);
  }
  // In place already: nothing to do.
  const { home, root, old } = setup(t, { legacy: 'none' });
  cpSync(join(root, LEGACY_VIEW_DIR), old, { recursive: true });
  assert.equal(legacyKind({ root, home }), 'view');
  assert.equal(needsMigration({ root, home, nowMs: 5, env: {} }), false);
  // A copy of the view that names another repository is someone else's.
  const manifest = JSON.parse(readFileSync(join(old, 'plugin.json'), 'utf8'));
  writeFileSync(join(old, 'plugin.json'), JSON.stringify({ ...manifest, repository: 'https://github.com/someone-else/x', homepage: '' }));
  assert.equal(legacyKind({ root, home }), 'foreign');
});

test('a view that fails to install or enable is retried, and the old copy stays gone', async (t) => {
  const { home, root, old } = setup(t);
  const installFails = fakeAgy({ home, fail: { install: 'disk full' } });
  const res = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: installFails.execFileImpl, nowMs: 5 });
  assert.equal(res.status, 'failed');
  assert.match(res.detail, /agy plugin install .*legacy-view failed: disk full/);
  assert.equal(res.moved, true);
  assert.deepEqual(installFails.calls, [`plugin disable ${LEGACY_PLUGIN_NAME}`, `plugin uninstall ${LEGACY_PLUGIN_NAME}`, `plugin install ${join(root, LEGACY_VIEW_DIR)}`], 'never enables what is not there');
  assert.equal(existsSync(old), false);
  assert.equal(needsMigration({ root, home, nowMs: 6, env: {} }), false, 'throttled');
  assert.equal(needsMigration({ root, home, nowMs: 5 + RETRY_MS, env: {} }), true, 'retried later');

  const enableFails = fakeAgy({ home, fail: { enable: 'nope' } });
  const res2 = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: enableFails.execFileImpl, nowMs: 5 + RETRY_MS });
  assert.equal(res2.status, 'failed');
  assert.match(res2.detail, /agy plugin enable context-monitor failed/);
  assert.deepEqual(enableFails.calls, viewCalls(root));
  // The view is installed but disabled: the next attempt only enables it.
  assert.equal(legacyKind({ root, home }), 'view');
  assert.equal(needsMigration({ root, home, nowMs: 5 + 2 * RETRY_MS, env: {} }), true);
  const agy = fakeAgy({ home });
  const res3 = await runMigration({ root, home, env: {}, agyBin: 'agy', execFileImpl: agy.execFileImpl, nowMs: 5 + 2 * RETRY_MS });
  assert.equal(res3.status, 'done', res3.detail);
  assert.deepEqual(agy.calls, [`plugin enable ${LEGACY_PLUGIN_NAME}`]);
  assert.equal(needsMigration({ root, home, nowMs: 5 + 4 * RETRY_MS, env: {} }), false);
});
