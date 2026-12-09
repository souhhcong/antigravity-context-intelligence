// @ts-check
// Where Antigravity keeps its data: app data dirs (WSL included), transcripts, the agy binary.

import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ID_RE } from './transcript.mjs';

/**
 * Infer `<appDataDir>` from `<appDataDir>/brain/<id>/.system_generated/logs/<file>`.
 * @param {string | null | undefined} transcriptPath
 * @param {{ requireLogs?: boolean }} [options]
 * @returns {string}
 */
export function appDataDirFromTranscriptPath(transcriptPath, { requireLogs = false } = {}) {
  if (!transcriptPath) return '';
  const logsDir = dirname(transcriptPath);
  const convDir = dirname(dirname(logsDir));
  const brainDir = dirname(convDir);
  if (basename(brainDir) !== 'brain') return '';
  if (requireLogs && basename(logsDir) !== 'logs') return '';
  return dirname(brainDir);
}

/**
 * True when running inside Windows Subsystem for Linux.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, procVersion?: string }} [options]
 *   procVersion stands in for /proc/version in tests.
 */
export function isWsl({ env = process.env, platform = process.platform, procVersion } = {}) {
  if (platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  let version = procVersion;
  if (version === undefined) {
    try {
      version = readFileSync('/proc/version', 'utf-8');
    } catch {
      version = '';
    }
  }
  return /microsoft|wsl/i.test(version);
}

const WINDOWS_SYSTEM_PROFILES = new Set(['all users', 'default', 'default user', 'public', 'desktop.ini']);

/**
 * Windows `%USERPROFILE%\.gemini` folders as seen from WSL (`/mnt/<drive>/Users/<name>/.gemini`).
 * Antigravity runs on Windows, so from inside WSL its transcripts live on the Windows side.
 */
export function wslWindowsGeminiRoots({ mountRoot = '/mnt' } = {}) {
  /** @type {string[]} */
  const roots = [];
  let drives = [];
  try {
    drives = readdirSync(mountRoot).filter((d) => /^[a-z]$/i.test(d)).sort();
  } catch {
    return roots;
  }
  for (const drive of drives) {
    const usersDir = join(mountRoot, drive, 'Users');
    let users = [];
    try {
      users = readdirSync(usersDir).sort();
    } catch {
      continue;
    }
    for (const user of users) {
      if (WINDOWS_SYSTEM_PROFILES.has(user.toLowerCase())) continue;
      const root = join(usersDir, user, '.gemini');
      if (existsSync(root)) roots.push(root);
    }
  }
  return roots;
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function appDataDirsUnder(root) {
  try {
    return readdirSync(root)
      .sort()
      .map((name) => join(root, name))
      .filter((dir) => existsSync(join(dir, 'brain')));
  } catch {
    return [];
  }
}

/**
 * Locate Antigravity app data directories containing a `brain/` folder.
 *
 * Looks in `~/.gemini/*` on every OS (macOS, Linux, Windows `%USERPROFILE%`).
 * Inside WSL it also looks in the Windows profiles under `/mnt/<drive>/Users`,
 * since Antigravity itself runs on the Windows side.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, platform?: NodeJS.Platform, procVersion?: string, wslMountRoot?: string }} [options]
 * @returns {string[]}
 */
export function findAppDataDirs({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  procVersion,
  wslMountRoot = '/mnt',
} = {}) {
  const dataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const dirs = appDataDirsUnder(join(home, '.gemini'));
  if (isWsl({ env, platform, procVersion })) {
    for (const root of wslWindowsGeminiRoots({ mountRoot: wslMountRoot })) {
      for (const dir of appDataDirsUnder(root)) {
        if (!dirs.includes(dir)) dirs.push(dir);
      }
    }
  }
  return dirs;
}

/**
 * Locate the newest readable transcript file (`transcript_full.jsonl` preferred over
 * `transcript.jsonl`) for a conversation ID.
 * @param {string} conversationId
 * @param {string[]} [appDataDirs]
 */
export function findTranscriptFile(conversationId, appDataDirs = findAppDataDirs()) {
  if (!conversationId || !ID_RE.test(conversationId)) return null;
  for (const appData of appDataDirs) {
    const logsDir = join(appData, 'brain', conversationId, '.system_generated', 'logs');
    for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = join(logsDir, fileName);
      try {
        const stat = statSync(candidate);
        if (stat.isFile()) return { path: candidate, stat };
      } catch {
        // File absent or unreadable; check next candidate.
      }
    }
  }
  return null;
}

export function findAgyBinary({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (env.AGY_BIN) return env.AGY_BIN;
  const exe = platform === 'win32' ? 'agy.exe' : 'agy';
  const winCandidates =
    platform === 'win32'
      ? [
          ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'agy', 'bin', exe)] : []),
          join(home, 'AppData', 'Local', 'agy', 'bin', exe),
        ]
      : [];
  const candidates = [
    join(home, '.local', 'bin', exe),
    join(home, '.gemini', 'bin', exe),
    ...winCandidates,
    join(home, '.antigravity', 'bin', exe),
    ...(platform === 'win32' ? [] : ['/opt/homebrew/bin/agy', '/usr/local/bin/agy']),
  ];
  for (const p of candidates) {
    try {
      if (!statSync(p).isFile()) continue;
      if (platform !== 'win32') accessSync(p, constants.X_OK);
      return p;
    } catch {
      // Missing, unreadable, or non-executable candidate; try the next one.
    }
  }
  return exe;
}
