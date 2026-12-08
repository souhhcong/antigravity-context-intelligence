// One-time move from the plugin's old id (context-monitor) to its current one.
//
// agy installs a plugin to ~/.gemini/config/plugins/<plugin.json name>, so
// once the id changed, reinstalling (or the old Update button) put this copy
// in plugins/context-intelligence beside the old plugins/context-monitor, and
// both ran: two Context panes, every hook twice. The new copy cleans that up:
//
//   1. disables the old copy (stops its pane and hooks; its files stay, so a
//      saved /statusline path into it keeps working),
//   2. copies plugin_data/context-monitor into plugin_data/context-intelligence
//      without overwriting anything,
//   3. points paths into the old folder in agy's settings.json (the
//      /statusline command) at the same file in the new folder, after backing
//      the file up,
//   4. uninstalls the old copy once nothing in settings.json points into it.
//
// It only touches an old copy that is a real folder whose plugin.json names
// this project's repository; a symlinked checkout (a developer setup) or a
// different plugin that happens to share the id is left alone. A failed step
// is logged and retried later (at most every RETRY_MS).
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findAgyBinary } from './parser.mjs';
import { PLUGIN_NAME, installPath } from './updates.mjs';

export const LEGACY_PLUGIN_NAME = 'context-monitor';
/** Repository URLs this project's plugin.json has carried, before and after the rename. */
export const OUR_REPOS = Object.freeze([
  'https://github.com/souhhcong/antigravity-context-intelligence',
  'https://github.com/souhhcong/antigravity-context-monitor',
]);
export const RETRY_MS = 10 * 60_000;
const LOCK_STALE_MS = 5 * 60_000;
const AGY_TIMEOUT_MS = 60_000;
const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// A path to or into the old install, with either separator and any case
// (Windows paths are case-insensitive): .gemini/config/plugins/context-monitor
// where the name ends there (a separator, quote, space, ; ) or the end), so a
// sibling such as context-monitor-bench or context-monitor.old never matches.
const LEGACY_PATH_RE = new RegExp(`(\\.gemini[\\\\/]+config[\\\\/]+plugins[\\\\/]+)${LEGACY_PLUGIN_NAME}(?![\\w.-])`, 'gi');

export function legacyPath({ home = homedir() } = {}) {
  return join(home, '.gemini', 'config', 'plugins', LEGACY_PLUGIN_NAME);
}
export function statePath({ home = homedir() } = {}) {
  return join(home, '.gemini', 'context-intelligence-migration.json');
}
function lockPath({ home }) {
  return join(home, '.gemini', '.context-intelligence-migration.lock');
}
/** agy CLI's settings, where `/statusline <command>` is saved. */
export function settingsPaths({ home = homedir() } = {}) {
  return [join(home, '.gemini', 'antigravity-cli', 'settings.json')];
}

const normRepo = (url) => String(url || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

/** Sets a file's permission bits exactly (the umask can narrow a mode given at creation). */
function keepMode(path, mode) {
  if (mode !== undefined && process.platform !== 'win32') chmodSync(path, mode);
}

function writeAtomic(path, text, { mode } = {}) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
  keepMode(tmp, mode);
  renameSync(tmp, path);
}

/** Only "no such file" proves a path is gone; any other error (say, EACCES) does not. */
function isGone(path) {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

/**
 * What sits at plugins/context-monitor, from this copy's point of view:
 * 'absent'; 'linked' (a symlink, left alone); 'foreign' (not this project's
 * plugin, left alone); 'self' (this very copy runs from there, so it's not
 * an old install); or 'ours' (an old install of this plugin to migrate).
 */
export function legacyKind({ root = DEFAULT_ROOT, home = homedir() } = {}) {
  const path = legacyPath({ home });
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    // Unreadable is not absent: leave whatever is there alone.
    return err?.code === 'ENOENT' ? 'absent' : 'foreign';
  }
  if (st.isSymbolicLink()) return 'linked';
  if (!st.isDirectory()) return 'foreign';
  try {
    if (realpathSync(path) === realpathSync(root)) return 'self';
  } catch {
    return 'foreign';
  }
  const manifest = readJson(join(path, 'plugin.json'));
  if (manifest?.name !== LEGACY_PLUGIN_NAME) return 'foreign';
  // Ours only if a URL names this project and none names another one (a fork
  // that kept our homepage but set its own repository is not ours).
  const urls = [manifest.repository, manifest.homepage].map(normRepo).filter(Boolean);
  return urls.length && urls.every((u) => OUR_REPOS.includes(u)) ? 'ours' : 'foreign';
}

/** True when this copy is the one agy runs under the current id. */
export function isCurrentInstall({ root = DEFAULT_ROOT, home = homedir() } = {}) {
  try {
    return realpathSync(installPath({ home })) === realpathSync(root);
  } catch {
    return false;
  }
}

/** Cheap enough to call on every hook run: a couple of stats and one small JSON read. */
export function needsMigration({ root = DEFAULT_ROOT, home = homedir(), nowMs = Date.now(), env = process.env } = {}) {
  if (env.AGY_CTX_NO_MIGRATE === '1') return false;
  if (PLUGIN_NAME === LEGACY_PLUGIN_NAME) return false;
  if (!existsSync(legacyPath({ home }))) return false;
  if (legacyKind({ root, home }) !== 'ours') return false;
  if (!isCurrentInstall({ root, home })) return false;
  const last = Number(readJson(statePath({ home }))?.lastAttemptMs) || 0;
  return !(last && nowMs - last < RETRY_MS);
}

/** `text` with every path into the old install pointed at the same file in the new one. */
export function rewriteLegacyPaths(text) {
  return String(text).replace(LEGACY_PATH_RE, `$1${PLUGIN_NAME}`);
}

export function referencesLegacy(text) {
  LEGACY_PATH_RE.lastIndex = 0;
  const hit = LEGACY_PATH_RE.test(String(text));
  LEGACY_PATH_RE.lastIndex = 0;
  return hit;
}

/**
 * Whether a settings file's text points into the old install. JSON is checked
 * after decoding (JSON may write "/" as "\/"); anything else by its raw text.
 */
function settingsReferenceLegacy(text) {
  try {
    return referencesLegacy(JSON.stringify(JSON.parse(text)));
  } catch {
    return referencesLegacy(text);
  }
}

/** True when any settings file points into the old install, or can't be read to tell. */
export function settingsStillReferenceLegacy({ home = homedir(), readFile = readFileSync } = {}) {
  return settingsPaths({ home }).some((path) => {
    try {
      return settingsReferenceLegacy(readFile(path, 'utf-8'));
    } catch (err) {
      return err?.code !== 'ENOENT';
    }
  });
}

const PATH_ROOT_RE = /^(?:[\\/]|~[\\/]|[a-z]:[\\/]|\\\\|\$(?:HOME|\{HOME\}|env:USERPROFILE)[\\/]|%USERPROFILE%[\\/]|file:\/\/)/i;

/**
 * Quote character wrapping `index` in `str` when the quoted span itself begins
 * with a path (e.g. `"/Users/u/.../cli/my wrapper.mjs"`), else null. A shell
 * command string like `bash -c "node ~/.gemini/.../cli/statusline.mjs --lines 2"`
 * returns null so flags after the path aren't treated as part of the filename.
 */
function enclosingPathQuote(str, index) {
  let quote = null;
  let quoteStart = -1;
  for (let i = 0; i < index; i++) {
    const ch = str[i];
    if (quote === null) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        quoteStart = i;
      } else if (ch === '\\' && i + 1 < index && (str[i + 1] === '"' || str[i + 1] === "'" || str[i + 1] === '\\')) {
        i++;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '\\' && i + 1 < index && str[i + 1] === '"') {
      i++;
    } else if (ch === '"') {
      quote = null;
    }
  }
  if (!quote) return null;
  const before = str.slice(quoteStart + 1, index);
  return before === '' || PATH_ROOT_RE.test(before) ? quote : null;
}

/**
 * Relative path inside the plugin folder after a LEGACY_PATH_RE match, or ''
 * when the match ends at the plugin folder itself.
 */
function extractLegacySubpath(str, matchIndex, matchEnd, matchedPrefix) {
  const lead = str[matchEnd];
  if (lead !== '/' && lead !== '\\') return '';
  const quote = enclosingPathQuote(str, matchIndex);
  const windowsPath = matchedPrefix.includes('\\');
  let raw = '';
  for (let i = matchEnd + 1; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) break;
      if (quote === '"' && !windowsPath && ch === '\\' && i + 1 < str.length && (str[i + 1] === '"' || str[i + 1] === '\\')) {
        raw += str[++i];
        continue;
      }
      raw += ch;
    } else {
      if (!windowsPath && ch === '\\' && i + 1 < str.length && /[\s"'`;|&<>()]/.test(str[i + 1])) {
        raw += str[++i];
        continue;
      }
      if (/[\s"'`;|&<>()\r\n]/.test(ch)) break;
      raw += ch;
    }
  }
  return raw;
}

function targetExists(targetRoot, subpath) {
  const base = resolve(targetRoot);
  const trailingSlash = /[\\/]$/.test(subpath);
  const clean = subpath.replace(/[\\/]+$/, '');
  if (clean === '') {
    try {
      return statSync(base).isDirectory();
    } catch {
      return false;
    }
  }
  const candidate = resolve(base, ...clean.split(/[\\/]+/));
  const rel = relative(base, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  try {
    const st = statSync(candidate);
    return trailingSlash ? st.isDirectory() : true;
  } catch {
    return false;
  }
}

function rewriteVerifiedString(str, targetRoot, unresolved) {
  const matches = [...str.matchAll(LEGACY_PATH_RE)];
  if (!matches.length) return { value: str, changed: false };
  const missing = [];
  for (const m of matches) {
    const subpath = extractLegacySubpath(str, m.index, m.index + m[0].length, m[1]);
    if (!targetExists(targetRoot, subpath)) {
      missing.push(subpath ? subpath.replace(/\\/g, '/') : PLUGIN_NAME);
    }
  }
  if (missing.length) {
    for (const item of missing) unresolved.add(item);
    return { value: str, changed: false };
  }
  const value = rewriteLegacyPaths(str);
  return { value, changed: value !== str };
}

function rewriteStrings(value, targetRoot, state) {
  if (typeof value === 'string') {
    const res = rewriteVerifiedString(value, targetRoot, state.unresolved);
    if (res.changed) state.changed = true;
    return res.value;
  }
  if (Array.isArray(value)) return value.map((item) => rewriteStrings(item, targetRoot, state));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteStrings(v, targetRoot, state)]));
  }
  return value;
}

/**
 * Repoints old-install paths in agy's settings files when the replacement
 * target exists in the new install. A file that doesn't parse as plain JSON,
 * or references a path missing from the new install, is left untouched (and
 * still counts as referencing the old install). The first rewrite keeps a .bak
 * copy. Returns { rewritten: [paths], stillReferenced: [paths], unresolved: [targets] }.
 */
export function migrateSettings({ home = homedir(), readFile = readFileSync, targetRoot = installPath({ home }) } = {}) {
  const rewritten = [];
  const stillReferenced = [];
  const unresolved = new Set();
  for (const path of settingsPaths({ home })) {
    let target;
    let text;
    let mode;
    try {
      // A symlinked settings.json (dotfile managers) is written through, not replaced.
      target = realpathSync(path);
      mode = statSync(target).mode & 0o777;
      text = readFile(path, 'utf-8');
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      // Unreadable: it may still point into the old copy, so keep that copy.
      stillReferenced.push(path);
      continue;
    }
    if (!settingsReferenceLegacy(text)) continue;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      stillReferenced.push(path);
      continue;
    }
    const state = { changed: false, unresolved };
    const next = rewriteStrings(data, targetRoot, state);
    if (!state.changed) {
      stillReferenced.push(path);
      continue;
    }
    const out = `${JSON.stringify(next, null, 2)}\n`;
    try {
      const backup = `${path}.${LEGACY_PLUGIN_NAME}.bak`;
      // Same permissions as the original (agy keeps it private, 0600).
      if (!existsSync(backup)) {
        writeFileSync(backup, text, { mode, flag: 'wx' });
        keepMode(backup, mode);
      }
      // agy may have saved the file since it was read: never write over that.
      if (readFile(path, 'utf-8') !== text) throw new Error('settings changed while migrating');
      writeAtomic(target, out, { mode });
      rewritten.push(path);
    } catch {
      stillReferenced.push(path);
      continue;
    }
    if (referencesLegacy(out)) stillReferenced.push(path);
  }
  return { rewritten, stillReferenced, unresolved: [...unresolved] };
}

/**
 * Copies the files under `from` that `to` lacks, never overwriting. Not
 * cpSync: in Node 22 and 24 it aborts the whole process (an uncaught C++
 * exception) on a folder it can't read, where this throws a normal error.
 * The top folder may be a link (relocated storage); links inside it and
 * other special files are skipped (plugin_data holds plain files). New
 * folders keep the source's mode, as copyFileSync does for files.
 */
function copyMissing(from, to, { top = true } = {}) {
  const st = top ? statSync(from) : lstatSync(from);
  if (st.isDirectory()) {
    const created = !existsSync(to);
    // Never wider than the source for group and others, even while copying
    // (a failed attempt leaves it this way), but always usable by the owner.
    if (created) {
      mkdirSync(to, { recursive: true, mode: (st.mode & 0o777) | 0o700 });
      keepMode(to, (st.mode & 0o777) | 0o700);
    }
    for (const name of readdirSync(from)) copyMissing(join(from, name), join(to, name), { top: false });
    // The exact mode only once its contents are in: an unreadable source must
    // not leave a folder the new copy can't write to.
    if (created) keepMode(to, st.mode & 0o777);
  } else if (st.isFile()) {
    try {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
}

/**
 * Copies each app's plugin_data/context-monitor into plugin_data/<current id>,
 * never overwriting. Returns { copied: [paths], failed: [paths] }; a failed
 * copy keeps the old install so the next attempt can finish it.
 */
export function copyPluginData({ home = homedir() } = {}) {
  const copied = [];
  const failed = [];
  const gemini = join(home, '.gemini');
  let apps = [];
  try {
    // statSync follows symlinks, so an app folder linked from elsewhere counts too.
    apps = readdirSync(gemini).filter((name) => {
      try {
        return statSync(join(gemini, name)).isDirectory();
      } catch (err) {
        // A dangling link is nothing to copy; an unreadable app folder may
        // hold data. Other entries (GEMINI.md, dotfile links) never do.
        if (err?.code !== 'ENOENT' && /^antigravity/i.test(name)) failed.push(join(gemini, name));
        return false;
      }
    });
  } catch {
    return { copied, failed: [gemini] };
  }
  for (const app of apps) {
    const from = join(gemini, app, 'plugin_data', LEGACY_PLUGIN_NAME);
    const to = join(gemini, app, 'plugin_data', PLUGIN_NAME);
    try {
      if (!statSync(from).isDirectory()) continue;
    } catch (err) {
      if (err?.code !== 'ENOENT') failed.push(from);
      continue;
    }
    try {
      copyMissing(from, to);
      copied.push(to);
    } catch {
      failed.push(from);
    }
  }
  return { copied, failed };
}

function agy(args, { bin, env, home, execFileImpl }) {
  return new Promise((resolve) => {
    execFileImpl(bin, args, { timeout: AGY_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: { ...env, HOME: home } }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout || ''}${stderr || ''}`.trim(), error: err ? String(err.message || err) : '' });
    });
  });
}

/**
 * Takes the migration lock: a file holding a token, so a run only ever
 * releases its own lock. Returns the token, or '' when another run holds it.
 */
function takeLock({ home, nowMs }) {
  const lock = lockPath({ home });
  const token = randomUUID();
  const create = () => {
    writeFileSync(lock, token, { flag: 'wx' });
    return token;
  };
  try {
    return create();
  } catch {
    try {
      if (nowMs - statSync(lock).mtimeMs < LOCK_STALE_MS) return '';
      // Stale: move it aside under a name only this run uses. If what got
      // moved is fresh, another run took the stale lock over first: give its
      // lock back and step aside. This narrows, not closes, the window where
      // two runs both start; that is tolerated, since every step is safe to
      // repeat and the old copy is rechecked right before uninstalling.
      const aside = `${lock}.${token}.stale`;
      renameSync(lock, aside);
      if (Date.now() - statSync(aside).mtimeMs < LOCK_STALE_MS) {
        renameSync(aside, lock);
        return '';
      }
      rmSync(aside, { recursive: true, force: true });
      return create();
    } catch {
      return '';
    }
  }
}

function releaseLock({ home, token }) {
  const lock = lockPath({ home });
  try {
    if (readFileSync(lock, 'utf-8') === token) unlinkSync(lock);
  } catch {
    // Already gone, or a stale lock that expires on its own.
  }
}

/**
 * Runs the migration once. Resolves to the recorded state:
 * { status: 'done' | 'waiting' | 'failed' | 'skipped', detail, steps, lastAttemptMs }.
 */
export async function runMigration({
  root = DEFAULT_ROOT,
  home = homedir(),
  env = process.env,
  agyBin,
  execFileImpl = execFile,
  nowMs = Date.now(),
} = {}) {
  const kind = legacyKind({ root, home });
  if (kind !== 'ours' || !isCurrentInstall({ root, home })) {
    return { status: 'skipped', detail: kind === 'ours' ? 'not running from the current install' : `old copy is ${kind}`, steps: [] };
  }
  const token = takeLock({ home, nowMs });
  if (!token) return { status: 'skipped', detail: 'another migration is running', steps: [] };
  const steps = [];
  const record = (status, detail) => {
    const state = { status, detail, steps, lastAttemptMs: nowMs, from: LEGACY_PLUGIN_NAME, to: PLUGIN_NAME };
    try {
      writeAtomic(statePath({ home }), `${JSON.stringify(state, null, 2)}\n`);
    } catch {
      // Without the record it simply retries sooner.
    }
    return state;
  };
  try {
    // Another run may have finished while this one waited to start.
    const now = legacyKind({ root, home });
    if (now === 'absent') return record('done', `moved from ${LEGACY_PLUGIN_NAME} to ${PLUGIN_NAME}`);
    if (now !== 'ours') return record('skipped', `old copy is ${now}`);
    const opts = { bin: agyBin || findAgyBinary({ env, home }), env, home, execFileImpl };
    const disabled = await agy(['plugin', 'disable', LEGACY_PLUGIN_NAME], opts);
    steps.push({ step: 'disable', ok: disabled.ok, output: disabled.output || disabled.error });
    if (!disabled.ok) return record('failed', `agy plugin disable ${LEGACY_PLUGIN_NAME} failed: ${disabled.error}`);

    const data = copyPluginData({ home });
    steps.push({ step: 'plugin_data', ...data });
    if (data.failed.length) {
      return record('waiting', `kept the disabled old copy: couldn't copy ${data.failed.join(', ')}`);
    }

    const settings = migrateSettings({ home, targetRoot: root });
    steps.push({ step: 'settings', ...settings });
    if (settings.stillReferenced.length) {
      const missing = settings.unresolved.length
        ? ` (missing in ${PLUGIN_NAME}: ${settings.unresolved.join(', ')})`
        : '';
      return record('waiting', `kept the disabled old copy: ${settings.stillReferenced.join(', ')} still points into it${missing}`);
    }

    // agy may have saved settings pointing into the old copy since step 3.
    if (settingsStillReferenceLegacy({ home })) {
      return record('waiting', 'kept the disabled old copy: settings still point into it');
    }
    // Uninstall goes by name: make sure that name still means our old copy.
    const before = legacyKind({ root, home });
    if (before === 'absent') return record('done', `moved from ${LEGACY_PLUGIN_NAME} to ${PLUGIN_NAME}`);
    if (before !== 'ours') return record('skipped', `old copy is ${before}`);
    const removed = await agy(['plugin', 'uninstall', LEGACY_PLUGIN_NAME], opts);
    steps.push({ step: 'uninstall', ok: removed.ok, output: removed.output || removed.error });
    // The folder being gone is what counts (another run may have removed it first).
    if (!isGone(legacyPath({ home }))) {
      return record('failed', `agy plugin uninstall ${LEGACY_PLUGIN_NAME} failed: ${removed.error || 'the folder is still there'}`);
    }
    return record('done', `moved from ${LEGACY_PLUGIN_NAME} to ${PLUGIN_NAME}`);
  } catch (err) {
    return record('failed', String(err?.message || err));
  } finally {
    releaseLock({ home, token });
  }
}

/**
 * Starts the migration in a detached process when it's needed, so neither
 * the sidecar's startup nor a hook (which has a 10s budget) waits on agy.
 * Returns true when it started one.
 */
export function startMigration({ root = DEFAULT_ROOT, home = homedir(), env = process.env, nowMs = Date.now(), spawnImpl = spawn } = {}) {
  try {
    if (!needsMigration({ root, home, nowMs, env })) return false;
    // Claim the attempt before spawning, so the prompts and sidecar starts of
    // the next few seconds (before the run records its result) don't each
    // start another one.
    const prev = readJson(statePath({ home })) || {};
    writeAtomic(statePath({ home }), `${JSON.stringify({ ...prev, status: prev.status || 'started', lastAttemptMs: nowMs }, null, 2)}\n`);
    const child = spawnImpl(process.execPath, [fileURLToPath(import.meta.url), '--run'], {
      detached: true,
      stdio: 'ignore',
      env,
      windowsHide: true,
    });
    // A failed launch arrives as an 'error' event; unhandled, it would crash the hook or sidecar.
    // The claimed attempt above makes it retry after RETRY_MS.
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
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

if (isDirectEntrypoint() && process.argv[2] === '--run') {
  const result = await runMigration();
  if (process.stdout.isTTY) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
