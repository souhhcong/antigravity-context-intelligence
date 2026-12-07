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
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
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
// A path into the old install, with either separator: .gemini/config/plugins/context-monitor/
const LEGACY_PATH_RE = new RegExp(`(\\.gemini[\\\\/]+config[\\\\/]+plugins[\\\\/]+)${LEGACY_PLUGIN_NAME}(?=[\\\\/])`, 'g');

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

const sameRepo = (url) => OUR_REPOS.includes(String(url || '').trim().replace(/\.git$/, '').replace(/\/+$/, ''));

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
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
  } catch {
    return 'absent';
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
  return sameRepo(manifest.repository) || sameRepo(manifest.homepage) ? 'ours' : 'foreign';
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

function rewriteStrings(value) {
  if (typeof value === 'string') return rewriteLegacyPaths(value);
  if (Array.isArray(value)) return value.map(rewriteStrings);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteStrings(v)]));
  return value;
}

/**
 * Repoints old-install paths in agy's settings files. A file that doesn't
 * parse as plain JSON is left untouched (and still counts as referencing the
 * old install if its text does). The first rewrite keeps a .bak copy.
 * Returns { rewritten: [paths], stillReferenced: [paths] }.
 */
export function migrateSettings({ home = homedir(), readFile = readFileSync } = {}) {
  const rewritten = [];
  const stillReferenced = [];
  for (const path of settingsPaths({ home })) {
    let text;
    try {
      text = readFile(path, 'utf-8');
    } catch {
      continue;
    }
    if (!referencesLegacy(text)) continue;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      stillReferenced.push(path);
      continue;
    }
    const next = rewriteStrings(data);
    const out = `${JSON.stringify(next, null, 2)}\n`;
    try {
      const backup = `${path}.${LEGACY_PLUGIN_NAME}.bak`;
      if (!existsSync(backup)) writeFileSync(backup, text);
      // agy may have saved the file since it was read: never write over that.
      if (readFile(path, 'utf-8') !== text) throw new Error('settings changed while migrating');
      writeAtomic(path, out);
      rewritten.push(path);
    } catch {
      stillReferenced.push(path);
      continue;
    }
    if (referencesLegacy(out)) stillReferenced.push(path);
  }
  return { rewritten, stillReferenced };
}

/** Copies each app's plugin_data/context-monitor into plugin_data/<current id>, never overwriting. */
export function copyPluginData({ home = homedir() } = {}) {
  const copied = [];
  const gemini = join(home, '.gemini');
  let apps = [];
  try {
    apps = readdirSync(gemini, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return copied;
  }
  for (const app of apps) {
    const from = join(gemini, app, 'plugin_data', LEGACY_PLUGIN_NAME);
    const to = join(gemini, app, 'plugin_data', PLUGIN_NAME);
    try {
      if (!statSync(from).isDirectory()) continue;
    } catch {
      continue;
    }
    try {
      cpSync(from, to, { recursive: true, force: false, errorOnExist: false });
      copied.push(to);
    } catch {
      // Hook and statusline state only: losing it means a nudge may fire once more.
    }
  }
  return copied;
}

function agy(args, { bin, env, home, execFileImpl }) {
  return new Promise((resolve) => {
    execFileImpl(bin, args, { timeout: AGY_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: { ...env, HOME: home } }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout || ''}${stderr || ''}`.trim(), error: err ? String(err.message || err) : '' });
    });
  });
}

function takeLock({ home, nowMs }) {
  const lock = lockPath({ home });
  try {
    mkdirSync(lock);
    return true;
  } catch {
    try {
      if (nowMs - statSync(lock).mtimeMs < LOCK_STALE_MS) return false;
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      return true;
    } catch {
      return false;
    }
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
  if (!takeLock({ home, nowMs })) return { status: 'skipped', detail: 'another migration is running', steps: [] };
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
    const opts = { bin: agyBin || findAgyBinary({ env, home }), env, home, execFileImpl };
    const disabled = await agy(['plugin', 'disable', LEGACY_PLUGIN_NAME], opts);
    steps.push({ step: 'disable', ok: disabled.ok, output: disabled.output || disabled.error });
    if (!disabled.ok) return record('failed', `agy plugin disable ${LEGACY_PLUGIN_NAME} failed: ${disabled.error}`);

    steps.push({ step: 'plugin_data', copied: copyPluginData({ home }) });

    const settings = migrateSettings({ home });
    steps.push({ step: 'settings', ...settings });
    if (settings.stillReferenced.length) {
      return record('waiting', `kept the disabled old copy: ${settings.stillReferenced.join(', ')} still points into it`);
    }

    const removed = await agy(['plugin', 'uninstall', LEGACY_PLUGIN_NAME], opts);
    steps.push({ step: 'uninstall', ok: removed.ok, output: removed.output || removed.error });
    if (!removed.ok || existsSync(legacyPath({ home }))) {
      return record('failed', `agy plugin uninstall ${LEGACY_PLUGIN_NAME} failed: ${removed.error || 'the folder is still there'}`);
    }
    return record('done', `moved from ${LEGACY_PLUGIN_NAME} to ${PLUGIN_NAME}`);
  } catch (err) {
    return record('failed', String(err?.message || err));
  } finally {
    try {
      rmSync(lockPath({ home }), { recursive: true, force: true });
    } catch {
      // A stale lock expires on its own.
    }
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
