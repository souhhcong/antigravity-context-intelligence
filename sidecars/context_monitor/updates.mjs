// Opt-in update check and one-click update for the Antigravity plugin.
//
// This is the only module that touches the network, and only when the pane
// asks: the side pane calls /api/update-status after the user turns on
// "Check for updates", which reads the latest GitHub release. Updating
// re-runs `agy plugin install <repo>`, which replaces the installed copy (or,
// for a release under the new id, installs beside it and hands over to it).
import { execFile, spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findAgyBinary } from './parser.mjs';

export const PLUGIN_NAME = 'context-monitor';
// The id later releases install under. agy puts a release in
// plugins/<its plugin.json name>, so updating to one of those lands beside this
// copy; that copy then moves the old install itself (its migrate.mjs).
export const RENAMED_PLUGIN_NAME = 'context-intelligence';
const OUR_REPOS = ['https://github.com/souhhcong/antigravity-context-intelligence', 'https://github.com/souhhcong/antigravity-context-monitor'];
export const REPO_URL = 'https://github.com/souhhcong/antigravity-context-intelligence';
export const LATEST_RELEASE_API = 'https://api.github.com/repos/souhhcong/antigravity-context-intelligence/releases/latest';
export const CHECK_TTL_MS = 6 * 3_600_000;
const ERROR_BACKOFF_MS = 15 * 60_000;
const FORCE_MIN_MS = 30_000;
const INSTALL_TIMEOUT_MS = 180_000;

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** `[major, minor, patch, prerelease]` from `v1.2.3` / `1.2.3-rc.1`, or null. */
export function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ''] : null;
}

/**
 * <0, 0 or >0 like a sort comparator, with SemVer precedence for
 * prereleases (1.4.0-rc.1 < 1.4.0); unparseable versions compare equal.
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  if (pa[3] === pb[3]) return 0;
  if (!pa[3]) return 1;
  if (!pb[3]) return -1;
  return pa[3].localeCompare(pb[3], 'en', { numeric: true });
}

/** The same release, prerelease included: `v1.4.0` is `1.4.0`, `1.4.0-rc.1` isn't. */
export function sameVersion(a, b) {
  return Boolean(a && b) && String(a).trim().replace(/^v/, '') === String(b).trim().replace(/^v/, '');
}

/** The `version` in the plugin's own plugin.json. */
export function installedVersion(root = DEFAULT_ROOT) {
  try {
    return String(JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf-8')).version || '');
  } catch {
    return '';
  }
}

/**
 * Where `agy plugin install` puts this plugin for `home`. runUpdate runs agy
 * with HOME=home, so this is exactly the path the install replaces.
 */
export function installPath({ home = homedir() } = {}) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_NAME);
}

/**
 * The version agy installed under RENAMED_PLUGIN_NAME, if that install is this
 * project's (its plugin.json names this repository), else ''.
 */
export function renamedVersion({ home = homedir() } = {}) {
  try {
    const m = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'plugins', RENAMED_PLUGIN_NAME, 'plugin.json'), 'utf-8'));
    const repo = String(m?.repository || '').replace(/\.git$/, '').replace(/\/+$/, '');
    return m?.name === RENAMED_PLUGIN_NAME && OUR_REPOS.includes(repo) ? String(m.version || '') : '';
  } catch {
    return '';
  }
}

/** The newer of this copy and a renamed install of it, so a finished move reads as up to date. */
function effectiveVersion({ root, home }) {
  const own = installedVersion(root);
  const moved = renamedVersion({ home });
  return moved && compareVersions(moved, own) > 0 ? moved : own;
}

/**
 * Starts the renamed install's own migration (disable this copy, carry its
 * data and /statusline path over, uninstall it), detached so this reply
 * goes out first. Older renamed releases without migrate.mjs move it on
 * their first run instead.
 */
export function startRenameCleanup({ home = homedir(), env = process.env, spawnImpl = spawn } = {}) {
  const script = join(home, '.gemini', 'config', 'plugins', RENAMED_PLUGIN_NAME, 'sidecars', 'context_monitor', 'migrate.mjs');
  if (!existsSync(script)) return false;
  try {
    const child = spawnImpl(process.execPath, [script, '--run'], { detached: true, stdio: 'ignore', env: { ...env, HOME: home }, windowsHide: true });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * 'managed' when this copy is the one `agy plugin install` manages (so
 * reinstalling updates it); 'linked' when the install is a symlink to a
 * checkout (a developer setup that reinstalling would clobber); otherwise
 * 'unmanaged' (running from somewhere agy doesn't own).
 */
export function installKind({ root = DEFAULT_ROOT, home = homedir() } = {}) {
  const target = installPath({ home });
  try {
    if (lstatSync(target).isSymbolicLink()) return 'linked';
    return realpathSync(target) === realpathSync(root) ? 'managed' : 'unmanaged';
  } catch {
    return 'unmanaged';
  }
}

const NOT_UPDATABLE = {
  linked: 'This plugin is a symlinked checkout. Update it with git pull.',
  unmanaged: 'This copy was not installed by agy plugin install, so it can’t update itself.',
};

const state = { latest: null, tag: '', releaseUrl: '', checkedAtMs: 0, lastAttemptMs: 0, error: '', inFlight: null };
let updateInFlight = null;
let updateTarget = null; // the release updateInFlight is installing
// How the last Update in this sidecar process ended: { ok, error, current }.
// A restarted sidecar starts with none, which the pane reads as "restarted".
let lastUpdate = null;

/** Test seam: forget the cached release and any update attempt. */
export function resetUpdateState() {
  Object.assign(state, { latest: null, tag: '', releaseUrl: '', checkedAtMs: 0, lastAttemptMs: 0, error: '', inFlight: null });
  updateInFlight = null;
  updateTarget = null;
  lastUpdate = null;
}

function statusFrom({ root, home }) {
  const current = effectiveVersion({ root, home });
  const kind = installKind({ root, home });
  const updateAvailable = Boolean(state.latest && current && compareVersions(state.latest, current) > 0);
  return {
    current,
    latest: state.latest,
    releaseUrl: state.releaseUrl,
    checkedAtMs: state.checkedAtMs || null,
    error: state.error || null,
    updateAvailable,
    installKind: kind,
    canUpdate: kind === 'managed',
    reason: NOT_UPDATABLE[kind] || null,
    updating: Boolean(updateInFlight),
    lastUpdate,
  };
}

/**
 * Current vs. latest released version. Hits GitHub at most once per
 * CHECK_TTL_MS (or FORCE_MIN_MS when forced), and backs off after errors.
 */
export async function checkForUpdate({
  force = false,
  local = false,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
  root = DEFAULT_ROOT,
  home = homedir(),
} = {}) {
  const fresh = state.checkedAtMs && nowMs - state.checkedAtMs < (force ? FORCE_MIN_MS : CHECK_TTL_MS);
  const backingOff = Boolean(state.error) && nowMs - state.lastAttemptMs < (force ? FORCE_MIN_MS : ERROR_BACKOFF_MS);
  // A local check only reads what's installed: used while waiting for a
  // restart, so a slow GitHub can't delay it.
  if (local) return statusFrom({ root, home });
  if (!state.inFlight && !fresh && !backingOff && typeof fetchImpl === 'function') {
    state.lastAttemptMs = nowMs;
    state.inFlight = (async () => {
      try {
        const res = await fetchImpl(LATEST_RELEASE_API, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'context-monitor-update-check' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw Object.assign(new Error(`GitHub returned ${res.status}`), { status: res.status });
        const body = await res.json();
        const tag = String(body?.tag_name || '');
        if (!parseVersion(tag)) throw new Error('The latest release has no version tag');
        state.latest = tag.replace(/^v/, '');
        state.tag = tag;
        state.releaseUrl = String(body?.html_url || `${REPO_URL}/releases/latest`);
        state.checkedAtMs = nowMs;
        state.error = '';
      } catch (err) {
        state.error = checkErrorText(err);
      } finally {
        state.inFlight = null;
      }
    })();
  }
  if (state.inFlight) await state.inFlight;
  return statusFrom({ root, home });
}

/** A one-line, user-facing reason the release check failed. */
export function checkErrorText(err) {
  const msg = String(err?.message || err || '');
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'GitHub didn’t answer in time. Will retry later.';
  if (err?.status === 403 || err?.status === 429) return 'GitHub rate limit reached. Will retry later.';
  if (err?.status >= 500) return `GitHub is having trouble (${err.status}). Will retry later.`;
  if (err?.status === 404) return 'No published release found on GitHub.';
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|network/i.test(msg)) return 'Couldn’t reach GitHub. Check your connection.';
  return `Couldn’t check for updates: ${msg}`;
}

/** A one-line, user-facing reason `agy plugin install` failed. */
export function installErrorText(err, output = '') {
  if (err?.code === 'ENOENT') return `Couldn’t find the agy command. Run agy plugin install ${REPO_URL} in a terminal.`;
  if (err?.killed || err?.signal === 'SIGTERM') return 'agy plugin install took too long and was stopped. Try again.';
  const line = String(output)
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /error|fail|denied|could not|unable/i.test(l));
  const detail = (line || err?.message || String(err || 'unknown error')).replace(/^error:\s*/i, '');
  return `Update failed: ${detail}`;
}

/** The `agy plugin install` target for one release tag: agy clones that tag. */
export function releaseInstallUrl(tag) {
  return `${REPO_URL}/tree/${tag}`;
}

/**
 * Installs the release the pane showed with `agy plugin install <repo>/tree/<tag>`,
 * which replaces the installed copy. Refuses unless this copy is agy-managed,
 * a newer release has been seen and `requested` names it, and only reports
 * success once the installed plugin.json is exactly that release.
 */
export function runUpdate({
  root = DEFAULT_ROOT,
  env = process.env,
  home = homedir(),
  agyBin,
  execFileImpl = execFile,
  spawnImpl = spawn,
  requested,
} = {}) {
  // A second click for the release being installed joins that install; any
  // other request waits for it to finish.
  if (updateInFlight) {
    if (requested && sameVersion(requested, updateTarget)) return updateInFlight;
    return Promise.resolve({ ...statusFrom({ root, home }), ok: false, error: `An update to v${updateTarget} is already running.` });
  }
  const kind = installKind({ root, home });
  if (kind !== 'managed') {
    return Promise.resolve({ ...statusFrom({ root, home }), ok: false, error: NOT_UPDATABLE[kind] });
  }
  const before = effectiveVersion({ root, home });
  const expected = state.latest;
  if (!expected || !before || compareVersions(expected, before) <= 0) {
    return Promise.resolve({ ...statusFrom({ root, home }), ok: false, error: 'No newer release to install. Check for updates first.' });
  }
  // The pane asks for the release it showed; if a newer one appeared since,
  // make the user look at it before installing.
  if (requested !== expected) {
    const error = requested
      ? `A different release (v${expected}) is now the latest. Check it, then update.`
      : 'Say which release to install.';
    return Promise.resolve({ ...statusFrom({ root, home }), ok: false, error });
  }
  const bin = agyBin || findAgyBinary({ env, home });
  const attempt = new Promise((resolve) => {
    execFileImpl(
      bin,
      ['plugin', 'install', releaseInstallUrl(state.tag || `v${expected}`)],
      { timeout: INSTALL_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: { ...env, HOME: home } },
      (err, stdout, stderr) => {
        const output = `${stdout || ''}${stderr || ''}`.trim();
        // A release under the new id lands in its own folder, not over this copy.
        const after = effectiveVersion({ root, home });
        const moved = !err && sameVersion(renamedVersion({ home }), expected) && !sameVersion(installedVersion(root), expected);
        let outcome;
        if (err) outcome = { ok: false, error: installErrorText(err, output) };
        else if (!after || compareVersions(after, before) <= 0) {
          outcome = { ok: false, error: `agy finished, but the installed version is still v${after || before}. Try again.` };
        } else if (!sameVersion(after, expected)) {
          outcome = { ok: false, error: `agy installed v${after} instead of v${expected}. Check for updates, then try again.` };
        } else outcome = { ok: true, error: null, ...(moved ? { movedTo: RENAMED_PLUGIN_NAME } : {}) };
        if (outcome.ok && moved) startRenameCleanup({ home, env, spawnImpl });
        lastUpdate = { ...outcome, current: after || before };
        resolve({ ...outcome, previous: before, expected, current: after || before });
      },
    );
  });
  updateTarget = expected;
  updateInFlight = attempt.then((r) => {
    updateInFlight = null;
    updateTarget = null;
    return { ...statusFrom({ root, home }), ...r };
  });
  return updateInFlight;
}
