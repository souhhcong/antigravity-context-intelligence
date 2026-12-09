// Repoints Context tabs that the Antigravity app saved under the plugin's old id.
//
// The app keeps each session's side-pane tabs in its app_storage.json and
// names a plugin's pane by its sidecar id, `<plugin.json name>/<sidecar>`.
// Sessions whose Context tab was opened before the rename still name
// `context-monitor/context_monitor`, which no sidecar registers any more, so
// switching back to one shows the app's own "UI view does not exist". The app
// draws that message in place of this plugin's page, so the page can't offer a
// way out: the saved tabs have to name the current id instead.
//
// The app holds that state in memory and writes all of it back on its next tab
// change, so the file is only rewritten while the app is closed: right away
// when it already is (a hook run from agy CLI), otherwise by a small detached
// process that waits for the app to quit.
import { spawn } from 'node:child_process';
import { closeSync, fstatSync, fsyncSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LEGACY_PLUGIN_NAME, PLUGIN_NAME } from './updates.mjs';

export const SIDECAR_NAME = 'context_monitor';
export const LEGACY_SIDECAR_ID = `${LEGACY_PLUGIN_NAME}/${SIDECAR_NAME}`;
export const SIDECAR_ID = `${PLUGIN_NAME}/${SIDECAR_NAME}`;
// Short, so a quit followed by a quick relaunch is still seen as a quit: the
// relaunched app reads the old tabs back into memory, after which the file can
// only be fixed when that instance quits. Each poll is a readlink and a kill(0).
export const POLL_MS = 250;
const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The app's tab id for a sidecar view (`sidecar__<sidecar id>__<path>`). */
const tabId = (sidecarId, path) => `sidecar__${sidecarId}__${path}`;

/** The Antigravity app's Electron user-data folder, which holds app_storage.json. */
export function appDataDir({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Antigravity');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity');
}

function waiterPidPath({ home }) {
  return join(home, '.gemini', '.context-intelligence-pane-tabs.pid');
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Who holds the app's single-instance lock. Electron keeps a `SingletonLock`
 * link to `<host>-<pid>` in its user-data folder (macOS, Linux) or a
 * `lockfile` (Windows) while it runs. Returns { pid } for a process on this
 * host, { unknown: true } when there is a lock without a pid to check, or {}.
 */
export function lockOwner({ dir, platform = process.platform, host = hostname() }) {
  if (platform === 'win32') {
    try {
      statSync(join(dir, 'lockfile'));
      return { unknown: true };
    } catch (err) {
      return err?.code === 'ENOENT' ? {} : { unknown: true };
    }
  }
  let target;
  try {
    target = readlinkSync(join(dir, 'SingletonLock'));
  } catch (err) {
    return err?.code === 'ENOENT' ? {} : { unknown: true };
  }
  const m = /^(.*)-(\d+)$/.exec(target);
  return m && m[1] === host ? { pid: Number(m[2]) } : { unknown: true };
}

/**
 * True while the app may be running. Anything unclear (a lock from another
 * host, an unreadable lock, Windows' lockfile) counts as running, so the file
 * is never written under a live app.
 */
export function isAppRunning({ dir, platform = process.platform, isAlive = pidAlive, host = hostname() }) {
  const owner = lockOwner({ dir, platform, host });
  return owner.unknown ? true : owner.pid ? isAlive(owner.pid) : false;
}

/** Points one pane's old-id tabs at the current id. Returns how many it changed. */
function repairPane(pane) {
  const before = pane.tabs;
  let changed = 0;
  pane.tabs = before.filter((tab) => {
    const view = tab?.content?.type === 'sidecarView' ? tab.content.sidecarView : null;
    if (!view || view.sidecarId !== LEGACY_SIDECAR_ID) return true;
    changed++;
    const id = tabId(SIDECAR_ID, view.path);
    if (pane.activeTabId === tab.id) pane.activeTabId = id;
    // Reopening Plugins → Context in that session added the current tab beside it.
    if (before.some((other) => other !== tab && other?.id === id)) return false;
    tab.id = id;
    view.sidecarId = SIDECAR_ID;
    return true;
  });
  return changed;
}

function repairTree(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return 0;
  if (Array.isArray(node)) return node.reduce((n, item) => n + repairTree(item, depth + 1), 0);
  let changed = Array.isArray(node.tabs) ? repairPane(node) : 0;
  for (const value of Object.values(node)) changed += repairTree(value, depth + 1);
  return changed;
}

/**
 * app_storage.json's items with every saved tab of the old sidecar id pointed
 * at the current one (or dropped where the pane already has that tab).
 * Values are JSON strings, as the app stores them. Doesn't modify `items`.
 */
export function repairStoredTabs(items) {
  const out = { ...items };
  let changed = 0;
  for (const [key, raw] of Object.entries(items)) {
    if (typeof raw !== 'string' || !raw.includes(LEGACY_SIDECAR_ID)) continue;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      continue;
    }
    const n = repairTree(value);
    if (n) {
      out[key] = JSON.stringify(value);
      changed += n;
    }
  }
  return { items: out, changed };
}

/**
 * Whether agy has disabled the plugin in plugins/<folder>. agy keeps that in
 * ~/.gemini/config/config.json as `plugins.<folder>.enabled: false` (what
 * `agy plugin disable` writes; the migration's first step), and runs a plugin
 * that has no entry there.
 */
function pluginDisabled({ home }) {
  const plugins = readJson(join(home, '.gemini', 'config', 'config.json'))?.plugins;
  return (folder) => plugins?.[folder]?.enabled === false;
}

/**
 * True when agy runs this copy under the current id (a plugins/ entry,
 * symlinked or not, that resolves here and whose plugin.json names it), and
 * no enabled plugin still registers the old sidecar id. A disabled old copy
 * (the migration keeps one while settings still point into it) registers
 * nothing, so its saved tabs already show the error.
 */
export function ownsCurrentId({ root = DEFAULT_ROOT, home = homedir() } = {}) {
  if (PLUGIN_NAME === LEGACY_PLUGIN_NAME) return false;
  const plugins = join(home, '.gemini', 'config', 'plugins');
  let self;
  let entries;
  try {
    self = realpathSync(root);
    entries = readdirSync(plugins);
  } catch {
    return false;
  }
  const disabled = pluginDisabled({ home });
  let owns = false;
  for (const name of entries) {
    const id = readJson(join(plugins, name, 'plugin.json'))?.name;
    if (id === LEGACY_PLUGIN_NAME) {
      if (!disabled(name)) return false;
      continue;
    }
    if (id !== PLUGIN_NAME) continue;
    try {
      if (realpathSync(join(plugins, name)) === self) owns = true;
    } catch {
      // Unreadable entry: not this copy.
    }
  }
  return owns;
}

function readText(path) {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

/** The repaired form of the file's text, or null when it has no old-id tab. */
function planRepair(text) {
  if (text === null || !text.includes(LEGACY_SIDECAR_ID)) return null;
  let items;
  try {
    items = JSON.parse(text);
  } catch {
    return null;
  }
  if (!items || typeof items !== 'object' || Array.isArray(items)) return null;
  const { items: fixed, changed } = repairStoredTabs(items);
  // The app's own format (JSON.stringify with 2-space indent).
  return changed ? { out: JSON.stringify(fixed, null, 2), changed } : null;
}

function readFd(fd) {
  try {
    return readFileSync(fd, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Overwrites the open file from the start in one go. A shorter text is padded
 * with trailing spaces (valid JSON), so no truncate leaves a moment where the
 * file holds a cut-off copy.
 */
function overwrite(fd, text, oldText) {
  const oldBytes = Buffer.byteLength(oldText);
  let buf = Buffer.from(text, 'utf-8');
  if (buf.length < oldBytes) buf = Buffer.concat([buf, Buffer.alloc(oldBytes - buf.length, 0x20)]);
  for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off, off);
  fsyncSync(fd);
}

/** True when `path` still names the open file (nothing was renamed over it). */
function stillAt(fd, path) {
  try {
    const a = fstatSync(fd);
    const b = statSync(path);
    return a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

const WRITE_ATTEMPTS = 3;

/**
 * Rewrites the app's saved old-id tabs if the app is closed. Returns
 * { status: 'repaired', changed } | { status: 'app-running' } | { status: 'none' }
 * | { status: 'busy' } (the file kept changing under it; a later run retries).
 *
 * The app has no lock on the file to share: it saves by reading it, writing a
 * temp file and renaming that over it. So the repair writes into the file it
 * read, through the descriptor it read it from, instead of renaming a copy
 * over it. A save that lands at any point after that read, even after the
 * last look at the app's lock, renames a new file over the path: it stands,
 * the repair's write goes to the replaced file, and the repair starts over
 * from the save. (The app writes in place only where rename is refused, on
 * Windows, where the repair never writes.)
 */
export function repairPaneTabs({
  home = homedir(),
  platform = process.platform,
  env = process.env,
  isAlive = pidAlive,
  host = hostname(),
  // Test hooks: after planning (before the last comparison), and after the
  // last look at the app's lock (right before the write).
  staged = () => {},
  writing = () => {},
} = {}) {
  const dir = appDataDir({ home, platform, env });
  const file = join(dir, 'app_storage.json');
  const running = () => isAppRunning({ dir, platform, isAlive, host });
  // While the app runs, only look: it would write its in-memory copy back over a change.
  if (running()) return { status: planRepair(readText(file)) ? 'app-running' : 'none' };
  // Read only now that it's closed, so its last save on quit is in what gets rewritten.
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    let fd;
    try {
      fd = openSync(file, 'r+');
    } catch {
      return { status: 'none' };
    }
    try {
      const text = readFd(fd);
      const plan = planRepair(text);
      if (!plan) return { status: 'none' };
      staged();
      // A writer that saved since the read: start over from its save.
      if (!stillAt(fd, file) || readText(file) !== text) continue;
      if (running()) return { status: 'app-running' };
      writing();
      overwrite(fd, plan.out, text);
      // Something renamed a save over the file since it was opened: that save
      // stands, and this write went to the file it replaced.
      if (!stillAt(fd, file)) continue;
      return { status: 'repaired', changed: plan.changed };
    } finally {
      closeSync(fd);
    }
  }
  return { status: 'busy' };
}

/**
 * Repairs the saved tabs now when the app is closed; while it runs, starts one
 * detached process that does so once it quits. Never throws. Returns
 * 'repaired' | 'waiting' | 'none' | 'skipped' | 'failed'.
 */
export function startPaneTabRepair({
  root = DEFAULT_ROOT,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  isAlive = pidAlive,
  host = hostname(),
  spawnImpl = spawn,
} = {}) {
  try {
    if (env.AGY_CTX_NO_MIGRATE === '1' || !ownsCurrentId({ root, home })) return 'skipped';
    const pidFile = waiterPidPath({ home });
    const waiter = Number(readFileSafe(pidFile));
    if (waiter > 0 && isAlive(waiter)) return 'waiting';
    const result = repairPaneTabs({ home, platform, env, isAlive, host });
    if (result.status !== 'app-running') return result.status;
    const child = spawnImpl(process.execPath, [fileURLToPath(import.meta.url), '--wait'], {
      detached: true,
      stdio: 'ignore',
      env,
      windowsHide: true,
    });
    // A failed launch arrives as an 'error' event; unhandled, it would crash the hook or sidecar.
    child.on?.('error', () => {});
    child.unref?.();
    if (child.pid) writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
    return 'waiting';
  } catch {
    return 'failed';
  }
}

function readFileSafe(path) {
  try {
    return readFileSync(path, 'utf-8').trim();
  } catch {
    return '';
  }
}

/**
 * Waits for the app to quit, then repairs. Resolves to repairPaneTabs' result.
 * It waits for the process that held the lock to exit, not only for the lock
 * to go, since the app may still be saving after removing its lock. A
 * relaunch between two polls shows up as a new pid: the new instance already
 * holds the old tabs in memory, so it waits for that one to quit too.
 */
export async function waitThenRepair({
  root = DEFAULT_ROOT,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  isAlive = pidAlive,
  host = hostname(),
  pollMs = POLL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const dir = appDataDir({ home, platform, env });
  let lastPid = 0;
  for (;;) {
    const owner = lockOwner({ dir, platform, host });
    if (owner.pid) lastPid = owner.pid;
    const busy = owner.unknown || (owner.pid && isAlive(owner.pid)) || (lastPid && isAlive(lastPid));
    if (busy) {
      await sleep(pollMs);
      continue;
    }
    // Checked again now, not only when the wait began: the plugins may have
    // changed meanwhile (e.g. the old copy reinstalled), and the old id must
    // stay in saved tabs while a plugin still registers it.
    if (env.AGY_CTX_NO_MIGRATE === '1' || !ownsCurrentId({ root, home })) return { status: 'skipped' };
    const result = repairPaneTabs({ home, platform, env, isAlive, host });
    if (result.status !== 'app-running') return result;
  }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint() && process.argv[2] === '--wait') {
  const pidFile = waiterPidPath({ home: homedir() });
  try {
    await waitThenRepair();
  } finally {
    if (readFileSafe(pidFile) === String(process.pid)) {
      try {
        unlinkSync(pidFile);
      } catch {
        // Gone already.
      }
    }
  }
}
