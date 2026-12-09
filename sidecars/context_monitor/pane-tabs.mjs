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
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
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
 * True when agy runs this copy under the current id (an enabled plugins/
 * entry, symlinked or not, that resolves here and whose plugin.json names
 * it), and no enabled plugin still registers the old sidecar id. A tab
 * pointed at a disabled copy would only trade one missing view for another. A disabled old copy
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
    if (id !== PLUGIN_NAME || disabled(name)) continue;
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

const SPACE = 0x20;

/** Writes all of `buf` at `pos`; a write that makes no progress is an error. */
function writeAll(fd, buf, pos, writeImpl) {
  for (let off = 0; off < buf.length; ) {
    const n = writeImpl(fd, buf, off, buf.length - off, pos + off);
    if (!(n > 0)) throw Object.assign(new Error('short write'), { code: 'EIO' });
    off += n;
  }
}

/** `buf` with spaces after it up to `length` bytes (JSON allows trailing spaces). */
const padded = (buf, length) => (buf.length < length ? Buffer.concat([buf, Buffer.alloc(length - buf.length, SPACE)]) : buf);

/** The file holds a JSON object, as the app's StorageManager needs to read it. */
function isStorageJson(text) {
  try {
    const v = JSON.parse(text);
    return !!v && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
}

/** Writes `text` to `path` through a synced temp file and a rename. */
function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, text, 'utf-8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Replaces the open file's `oldText` with `text` in place, so that the file
 * stays one the app can read when a write stops partway:
 *   1. It first grows to its new length with spaces after the old JSON (still
 *      valid JSON), so a full disk or a file size limit stops it there. A
 *      shorter text is padded with spaces instead, so nothing is truncated.
 *   2. With `journal`, the old and new text are saved there (synced, renamed
 *      into place) before the overwrite, for recoverJournal() after a run
 *      killed in the middle of it.
 *   3. The overwrite then needs no new space. If it fails anyway, the old
 *      text is written back over it.
 * Throws when it couldn't write `text`; the file then holds `oldText`, or,
 * when even writing it back failed, the journal does.
 */
function overwrite(fd, text, oldText, { journal, writeImpl = writeSync } = {}) {
  const old = Buffer.from(oldText, 'utf-8');
  const next = padded(Buffer.from(text, 'utf-8'), old.length);
  if (next.length > old.length) {
    try {
      writeAll(fd, Buffer.alloc(next.length - old.length, SPACE), old.length, writeImpl);
    } catch (err) {
      try {
        ftruncateSync(fd, old.length);
      } catch {
        // Trailing spaces are harmless.
      }
      throw err;
    }
  }
  // Both sides at the same length, so recoverJournal can tell a cut-off write.
  if (journal) writeAtomic(journal, JSON.stringify({ old: padded(old, next.length).toString('utf-8'), new: next.toString('utf-8') }));
  try {
    writeAll(fd, next, 0, writeImpl);
    fsyncSync(fd);
  } catch (err) {
    // Padded: the new text may have got past the old one's end. The journal stays if this fails too.
    writeAll(fd, padded(old, next.length), 0, writeImpl);
    fsyncSync(fd);
    if (journal) rmSync(journal, { force: true });
    throw err;
  }
  if (journal) rmSync(journal, { force: true });
}

/** Where a repair keeps the file's old and new text while it writes over it. */
const journalPath = (file) => `${file}.context-intelligence-repair`;

/**
 * Puts back the file a killed repair left half-written. A write in place
 * leaves each byte either old or new, so a file whose bytes all match one
 * side or the other, but isn't the whole new text, is a cut-off write: the
 * old text is put back. Anything else is a save the app made since (or the
 * finished repair), which stands, and the journal is just dropped. Safe while
 * the app runs: the app re-reads the file on each save, so restoring it
 * before its next save keeps every key, and a save renamed over it meanwhile
 * stands, as in repairPaneTabs. Returns true when it restored the file.
 */
export function recoverJournal({ file, writeImpl = writeSync }) {
  const journal = journalPath(file);
  const raw = readText(journal);
  if (raw === null) return false;
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    saved = null;
  }
  const old = typeof saved?.old === 'string' ? Buffer.from(saved.old, 'utf-8') : null;
  const next = typeof saved?.new === 'string' ? Buffer.from(saved.new, 'utf-8') : null;
  let fd;
  try {
    fd = openSync(file, 'r+');
  } catch {
    fd = null;
  }
  let keep = false;
  try {
    if (fd === null || !old || !next || old.length !== next.length || !isStorageJson(saved.old)) return false;
    const cur = readFileSync(fd);
    if (cur.length !== next.length || cur.equals(next) || cur.equals(old)) return false;
    for (let i = 0; i < cur.length; i++) if (cur[i] !== old[i] && cur[i] !== next[i]) return false;
    keep = true;
    writeAll(fd, old, 0, writeImpl);
    fsyncSync(fd);
    keep = false;
    return true;
  } catch {
    // The journal is kept for the next try.
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
    if (!keep) rmSync(journal, { force: true });
  }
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
 * | { status: 'busy' } (the file kept changing under it; a later run retries)
 * | { status: 'failed', error } (the write failed; the file is as it was).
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
  // Test hooks: after planning (before the last comparison), after the last
  // look at the app's lock (right before the write), and the write itself.
  staged = () => {},
  writing = () => {},
  writeImpl = writeSync,
} = {}) {
  const dir = appDataDir({ home, platform, env });
  const file = join(dir, 'app_storage.json');
  const running = () => isAppRunning({ dir, platform, isAlive, host });
  recoverJournal({ file, writeImpl });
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
      try {
        overwrite(fd, plan.out, text, { journal: journalPath(file), writeImpl });
      } catch (err) {
        return { status: 'failed', error: err?.code || String(err?.message || err) };
      }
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
    // First, whatever else happens: a repair killed while writing left the file half-written.
    recoverJournal({ file: join(appDataDir({ home, platform, env }), 'app_storage.json') });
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
