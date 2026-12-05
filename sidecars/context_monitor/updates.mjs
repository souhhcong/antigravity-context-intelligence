// Opt-in update check and one-click update for the Antigravity plugin.
//
// This is the only module that touches the network, and only when the pane
// asks: the side pane calls /api/update-status after the user turns on
// "Check for updates", which reads the latest GitHub release. Updating
// re-runs `agy plugin install <repo>`, which replaces the installed copy.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findAgyBinary } from './parser.mjs';

export const PLUGIN_NAME = 'context-monitor';
export const REPO_URL = 'https://github.com/souhhcong/antigravity-context-monitor';
export const LATEST_RELEASE_API = 'https://api.github.com/repos/souhhcong/antigravity-context-monitor/releases/latest';
export const CHECK_TTL_MS = 6 * 3_600_000;
const ERROR_BACKOFF_MS = 15 * 60_000;
const FORCE_MIN_MS = 30_000;
const INSTALL_TIMEOUT_MS = 180_000;

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Numeric `major.minor.patch` from `v1.2.3` / `1.2.3-rc.1`, or null. */
export function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** <0, 0 or >0 like a sort comparator; unparseable versions compare equal. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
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

const state = { latest: null, releaseUrl: '', checkedAtMs: 0, lastAttemptMs: 0, error: '', inFlight: null };
let updateInFlight = null;
// How the last Update in this sidecar process ended: { ok, error, current }.
// A restarted sidecar starts with none, which the pane reads as "restarted".
let lastUpdate = null;

/** Test seam: forget the cached release and any update attempt. */
export function resetUpdateState() {
  Object.assign(state, { latest: null, releaseUrl: '', checkedAtMs: 0, lastAttemptMs: 0, error: '', inFlight: null });
  updateInFlight = null;
  lastUpdate = null;
}

function statusFrom({ root, home }) {
  const current = installedVersion(root);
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
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
  root = DEFAULT_ROOT,
  env = process.env,
  home = homedir(),
} = {}) {
  const fresh = state.checkedAtMs && nowMs - state.checkedAtMs < (force ? FORCE_MIN_MS : CHECK_TTL_MS);
  const backingOff = Boolean(state.error) && nowMs - state.lastAttemptMs < (force ? FORCE_MIN_MS : ERROR_BACKOFF_MS);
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

/**
 * Re-installs the plugin from GitHub with `agy plugin install`, which
 * replaces the installed copy. Refuses unless this copy is agy-managed and a
 * newer release has been seen, and only reports success once the installed
 * plugin.json is newer than before: agy installs the repo's current release,
 * not a pinned tag, so the version on disk is the proof.
 */
export function runUpdate({
  root = DEFAULT_ROOT,
  env = process.env,
  home = homedir(),
  agyBin,
  execFileImpl = execFile,
  requested,
} = {}) {
  if (updateInFlight) return updateInFlight;
  const kind = installKind({ root, home });
  if (kind !== 'managed') {
    return Promise.resolve({ ...statusFrom({ root, home }), ok: false, error: NOT_UPDATABLE[kind] });
  }
  const before = installedVersion(root);
  const expected = state.latest;
  if (!expected || !before || compareVersions(expected, before) <= 0) {
    return Promise.resolve({ ...statusFrom({ root, home }), ok: false, error: 'No newer release to install. Check for updates first.' });
  }
  // The pane asks for the release it showed; if a newer one appeared since,
  // make the user look at it before installing.
  if (requested && requested !== expected) {
    return Promise.resolve({ ...statusFrom({ root, home }), ok: false, error: `A different release (v${expected}) is now the latest. Check it, then update.` });
  }
  const bin = agyBin || findAgyBinary({ env, home });
  const attempt = new Promise((resolve) => {
    execFileImpl(
      bin,
      ['plugin', 'install', REPO_URL],
      { timeout: INSTALL_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: { ...env, HOME: home } },
      (err, stdout, stderr) => {
        const output = `${stdout || ''}${stderr || ''}`.trim();
        const after = installedVersion(root);
        let outcome;
        if (err) outcome = { ok: false, error: installErrorText(err, output) };
        else if (!after || compareVersions(after, before) <= 0) {
          outcome = { ok: false, error: `agy finished, but the installed version is still v${after || before}. Try again.` };
        } else outcome = { ok: true, error: null };
        lastUpdate = { ...outcome, current: after || before };
        resolve({ ...outcome, previous: before, expected, current: after || before });
      },
    );
  });
  updateInFlight = attempt.then((r) => {
    updateInFlight = null;
    return { ...statusFrom({ root, home }), ...r };
  });
  return updateInFlight;
}
