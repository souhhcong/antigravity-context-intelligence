// @ts-check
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
//   4. uninstalls the old copy once nothing in settings.json points into it,
//   5. installs legacy-view/ in its place and enables it: a view-only plugin
//      under the old id, so Context tabs that sessions saved under
//      `context-monitor/context_monitor` keep opening (the same pane, served
//      from this install) instead of showing "UI view does not exist".
//      Installs that finished steps 1-4 under an earlier version get it too.
//
// It only touches an old copy that is a real folder whose plugin.json names
// this project's repository; a symlinked checkout (a developer setup) or a
// different plugin that happens to share the id is left alone. A failed step
// is logged and retried later (at most every RETRY_MS).
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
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
/** The view-only plugin installed under the old id, relative to this plugin's root. */
export const LEGACY_VIEW_DIR = 'legacy-view';
const LEGACY_VIEW_ENTRY = join('sidecars', 'context_monitor', 'legacy-view.mjs');
const LOCK_STALE_MS = 5 * 60_000;
const AGY_TIMEOUT_MS = 60_000;
const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// A path to or into the old install, with either separator and any case
// (Windows paths are case-insensitive): .gemini/config/plugins/context-monitor
// where the name ends there (a separator, quote, space, ; ) or the end), so a
// sibling such as context-monitor-bench or context-monitor.old never matches.
/** @typedef {ReturnType<typeof homeMatchers>} HomeInfo */
/** Where a path match sits in shell-quoted text (scanContextBefore). @typedef {{ prefix: string, pathQuote: string | null, outerShellQuote: string | null }} ShellContext */
/** @typedef {{ bin: string, env: NodeJS.ProcessEnv, home: string, execFileImpl: typeof execFile }} AgyOptions */
/** @typedef {{ ok: boolean, output: string, error: string }} AgyResult */
/** @typedef {'done' | 'waiting' | 'failed' | 'skipped'} MigrationStatus */
/** One step of a run, as recorded in the state file. @typedef {{ step: string, [key: string]: unknown }} MigrationStep */

const LEGACY_PATH_RE = new RegExp(`(\\.gemini[\\\\/]+config[\\\\/]+plugins[\\\\/]+)${LEGACY_PLUGIN_NAME}(?![\\w.-])`, 'gi');

export function legacyPath({ home = homedir() } = {}) {
  return join(home, '.gemini', 'config', 'plugins', LEGACY_PLUGIN_NAME);
}
export function statePath({ home = homedir() } = {}) {
  return join(home, '.gemini', 'context-intelligence-migration.json');
}
/**
 * @param {{ home: string }} options
 */
function lockPath({ home }) {
  return join(home, '.gemini', '.context-intelligence-migration.lock');
}
/** agy CLI's settings, where `/statusline <command>` is saved. */
export function settingsPaths({ home = homedir() } = {}) {
  return [join(home, '.gemini', 'antigravity-cli', 'settings.json')];
}

const normRepo = (/** @type {unknown} */ url) => String(url || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');

/**
 * Parsed JSON, else null. Its shape is another program's, so callers check fields.
 * @param {string} path
 * @returns {any}
 */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Sets a file's permission bits exactly (the umask can narrow a mode given at creation).
 * @param {string} path
 * @param {number | undefined} mode
 */
function keepMode(path, mode) {
  if (mode !== undefined && process.platform !== 'win32') chmodSync(path, mode);
}

/**
 * @param {string} path
 * @param {string} text
 * @param {{ mode?: number }} [options]
 */
function writeAtomic(path, text, { mode } = {}) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
  keepMode(tmp, mode);
  renameSync(tmp, path);
}

/**
 * Only "no such file" proves a path is gone; any other error (say, EACCES) does not.
 * @param {string} path
 */
function isGone(path) {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

/**
 * @param {string} gitDir
 */
function gitOriginUrl(gitDir) {
  try {
    const text = readFileSync(join(gitDir, 'config'), 'utf-8');
    const sec = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(text);
    const m = sec && /^\s*url\s*=\s*(.+)$/m.exec(sec[1]);
    return m ? normRepo(m[1]) : '';
  } catch {
    return '';
  }
}

/**
 * @param {{ home: string }} options
 */
function isImportedByAgy({ home }) {
  const manifest = readJson(join(home, '.gemini', 'config', 'import_manifest.json'));
  return Array.isArray(manifest?.imports) && manifest.imports.some((/** @type {{ name?: unknown } | null} */ entry) => entry?.name === LEGACY_PLUGIN_NAME);
}

/**
 * True when a `.git` entry inside the old plugin folder matches an agy
 * URL install (shallow clone of OUR_REPOS recorded in import_manifest.json),
 * rather than a developer's in-place git clone or worktree. Returns null when
 * no `.git` entry exists.
 * @param {string} pluginDir
 * @param {string} home
 * @returns {boolean | null}
 */
function isAgyManagedClone(pluginDir, home) {
  const gitDir = join(pluginDir, '.git');
  let gitSt;
  try {
    gitSt = lstatSync(gitDir);
  } catch (err) {
    return err?.code === 'ENOENT' ? null : false;
  }
  if (!gitSt.isDirectory()) return false;
  if (!existsSync(join(gitDir, 'shallow'))) return false;
  if (!OUR_REPOS.includes(gitOriginUrl(gitDir))) return false;
  return isImportedByAgy({ home });
}

/**
 * What sits at plugins/context-monitor, from this copy's point of view:
 * 'absent'; 'linked' (a symlink, left alone); 'checkout' (an in-place git
 * clone/worktree, left alone); 'foreign' (not this project's plugin, left
 * alone); 'self' (this very copy runs from there, so it's not an old install);
 * 'view' (legacy-view/, already in place); or 'ours' (an old install of this
 * plugin to migrate).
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
  const clone = isAgyManagedClone(path, home);
  if (clone === false) return 'checkout';
  const manifest = readJson(join(path, 'plugin.json'));
  if (manifest?.name !== LEGACY_PLUGIN_NAME) return 'foreign';
  // Ours only if a URL names this project and none names another one (a fork
  // that kept our homepage but set its own repository is not ours).
  const urls = [manifest.repository, manifest.homepage].map(normRepo).filter(Boolean);
  if (!urls.length || !urls.every((u) => OUR_REPOS.includes(u))) return 'foreign';
  return existsSync(join(path, LEGACY_VIEW_ENTRY)) ? 'view' : 'ours';
}

/**
 * True when the old copy is gone (moved by this or an earlier version) but
 * the legacy view isn't installed and enabled yet. A view the user later
 * uninstalled or disabled stays that way.
 * @param {any} state The recorded migration state (readJson), if any.
 */
function wantsLegacyView(state) {
  return (
    state?.from === LEGACY_PLUGIN_NAME &&
    state?.to === PLUGIN_NAME &&
    state.legacyView !== true &&
    (state.status === 'done' || state.moved === true)
  );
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
  const state = readJson(statePath({ home }));
  if (!existsSync(legacyPath({ home })) && !wantsLegacyView(state)) return false;
  const kind = legacyKind({ root, home });
  if (kind !== 'ours' && !((kind === 'absent' || kind === 'view') && wantsLegacyView(state))) return false;
  if (!isCurrentInstall({ root, home })) return false;
  const last = Number(state?.lastAttemptMs) || 0;
  return !(last && nowMs - last < RETRY_MS);
}

/**
 * `text` with every path into the old install pointed at the same file in the new one.
 * @param {string} text
 */
export function rewriteLegacyPaths(text) {
  return String(text).replace(LEGACY_PATH_RE, `$1${PLUGIN_NAME}`);
}

/**
 * @param {unknown} text
 */
export function referencesLegacy(text) {
  LEGACY_PATH_RE.lastIndex = 0;
  const hit = LEGACY_PATH_RE.test(String(text));
  LEGACY_PATH_RE.lastIndex = 0;
  return hit;
}

/**
 * Whether a settings file's text points into the active home's old install.
 * JSON is checked after decoding (JSON may write "/" as "\/"); anything else
 * by its raw text.
 * @param {string} text
 * @param {HomeInfo} homeInfo
 */
function settingsReferenceLegacy(text, homeInfo) {
  try {
    return hasActiveLegacyInValue(JSON.parse(text), homeInfo);
  } catch {
    return hasActiveLegacyInString(String(text).replace(/\\\//g, '/'), homeInfo);
  }
}

/**
 * @param {string} childPath
 * @param {string} dirPath
 */
function isInsideDir(childPath, dirPath) {
  try {
    const child = realpathSync(childPath);
    const dir = realpathSync(dirPath);
    const rel = relative(dir, child);
    return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
  } catch {
    return false;
  }
}

/** True when any settings file points into or lives inside the old install, or can't be read to tell. */
export function settingsStillReferenceLegacy({ home = homedir(), readFile = readFileSync } = {}) {
  const homeInfo = homeMatchers(home);
  const oldDir = legacyPath({ home });
  return settingsPaths({ home }).some((path) => {
    if (isInsideDir(path, oldDir)) return true;
    try {
      return settingsReferenceLegacy(readFile(path, 'utf-8'), homeInfo);
    } catch (err) {
      return err?.code !== 'ENOENT';
    }
  });
}

const PATH_ROOT_RE = /^(?:[\\/]|~[\\/]|[a-z]:[\\/]|\\\\|\$(?:HOME|\{HOME\}|env:USERPROFILE)[\\/]|%USERPROFILE%[\\/]|file:\/\/)/i;

/**
 * @param {unknown} p
 * @param {boolean} [caseInsensitive]
 */
function normFsPath(p, caseInsensitive = false) {
  const str = String(p || '');
  const unc = str.startsWith('\\\\') || str.startsWith('//');
  let out = str.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  if (unc && !out.startsWith('//')) out = `/${out}`;
  if (out === '') out = '/';
  if (caseInsensitive) out = out.toLowerCase();
  return out;
}

/**
 * @param {string} home
 */
function homeMatchers(home) {
  const homeResolved = resolve(home);
  let homeReal = homeResolved;
  try {
    homeReal = realpathSync(homeResolved);
  } catch {
    // Use the resolved path when home cannot be realpathed.
  }
  const oldDir = legacyPath({ home });
  const oldResolved = resolve(oldDir);
  let oldReal = oldResolved;
  try {
    oldReal = realpathSync(oldResolved);
  } catch {
    // Old dir may not exist or cannot be realpathed.
  }
  const win = process.platform === 'win32';
  return {
    home,
    oldDir,
    exact: new Set([normFsPath(homeResolved, win), normFsPath(homeReal, win)]),
    lower: new Set([normFsPath(homeResolved, true), normFsPath(homeReal, true)]),
    oldExact: new Set([normFsPath(oldResolved, win), normFsPath(oldReal, win)]),
    oldLower: new Set([normFsPath(oldResolved, true), normFsPath(oldReal, true)]),
  };
}

/**
 * @param {string} word
 * @param {boolean} windowsPath
 */
function dequoteShellWord(word, windowsPath) {
  const isWin = windowsPath || /^[a-z]:[\\/]|^\\\\/i.test(word.replace(/^["']+/, ''));
  let out = '';
  let quote = null;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (quote === null) {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (!isWin && ch === '\\' && i + 1 < word.length) {
        out += word[++i];
      } else {
        out += ch;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
      else out += ch;
    } else if (!isWin && ch === '\\' && i + 1 < word.length && (word[i + 1] === '"' || word[i + 1] === '\\')) {
      out += word[++i];
    } else if (ch === '"') {
      quote = null;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * @param {string} str
 * @param {number} index
 * @param {boolean} windowsPath
 * @returns {ShellContext}
 */
function scanContextBefore(str, index, windowsPath) {
  let quote = null;
  let quoteStart = -1;
  let innerSingle = false;
  let innerSingleStart = -1;
  let wordStart = 0;
  for (let i = 0; i < index; i++) {
    const ch = str[i];
    if (quote === null) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        quoteStart = i;
        innerSingle = false;
        innerSingleStart = -1;
      } else if (!windowsPath && ch === '\\' && i + 1 < index && /[\s"'`;|&<>()]/.test(str[i + 1])) {
        i++;
      } else if (/[\s;|&<>()\r\n]/.test(ch)) {
        wordStart = i + 1;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '\\' && i + 1 < index && str[i + 1] === '"') {
      i++;
    } else if (ch === '"') {
      quote = null;
      innerSingle = false;
    } else if (ch === "'") {
      innerSingle = !innerSingle;
      if (innerSingle) innerSingleStart = i;
    }
  }
  if (quote === '"' && innerSingle) {
    const fromInner = str.slice(innerSingleStart + 1, index);
    if (fromInner === '' || PATH_ROOT_RE.test(fromInner)) {
      return { prefix: fromInner, pathQuote: "'", outerShellQuote: '"' };
    }
  }
  if (quote !== null) {
    const fromQuote = str.slice(quoteStart + 1, index);
    if (!innerSingle && (fromQuote === '' || PATH_ROOT_RE.test(fromQuote))) {
      return { prefix: fromQuote, pathQuote: quote, outerShellQuote: null };
    }
    let start = fromQuote.length;
    while (start > 0 && !/[\s"'`;|&<>()\r\n]/.test(fromQuote[start - 1])) start--;
    return { prefix: fromQuote.slice(start), pathQuote: null, outerShellQuote: quote };
  }
  return { prefix: dequoteShellWord(str.slice(wordStart, index), windowsPath), pathQuote: null, outerShellQuote: null };
}

/**
 * @param {string} rawPrefix
 * @param {HomeInfo} homeInfo
 */
function isActiveHomePrefix(rawPrefix, homeInfo) {
  const cleaned = String(rawPrefix || '').replace(/^[^\\/]+=/, '');
  const base = cleaned.replace(/[\\/]+$/, '');
  if (!base) return false;
  if (/^(?:~|\$(?:HOME|\{HOME\}|env:USERPROFILE)|%USERPROFILE%)$/i.test(base)) return true;
  if (/^file:\/\//i.test(base)) {
    let fsPath;
    try {
      fsPath = fileURLToPath(base);
    } catch {
      fsPath = decodeURIComponent(base.replace(/^file:\/\//i, ''));
    }
    const ci = process.platform === 'win32' || /^[a-z]:|^\\\\/i.test(fsPath);
    const set = ci ? homeInfo.lower : homeInfo.exact;
    if (set.has(normFsPath(fsPath, ci))) return true;
    try {
      return set.has(normFsPath(realpathSync(fsPath), ci));
    } catch {
      return false;
    }
  }
  if (/^\/|^\\\\|^[a-z]:(?:[\\/]|$)/i.test(base)) {
    const ci = process.platform === 'win32' || /^[a-z]:|^\\\\/i.test(base);
    const set = ci ? homeInfo.lower : homeInfo.exact;
    if (set.has(normFsPath(base, ci))) return true;
    try {
      return set.has(normFsPath(realpathSync(base), ci));
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * @param {string} str
 * @param {HomeInfo} homeInfo
 * @returns {Array<{ m: RegExpExecArray, ctx: ShellContext }>}
 */
function activeMatches(str, homeInfo) {
  const hits = [];
  for (const m of String(str).matchAll(LEGACY_PATH_RE)) {
    const ctx = scanContextBefore(str, m.index, m[1].includes('\\'));
    if (isActiveHomePrefix(ctx.prefix, homeInfo)) hits.push({ m, ctx });
  }
  return hits;
}

/**
 * @param {string} str
 */
function splitShellWords(str) {
  const words = [];
  let cur = '';
  let hasWord = false;
  let quoted = false;
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote === null) {
      if (/[\s;|&<>()\r\n]/.test(ch)) {
        if (hasWord) {
          words.push({ text: cur, quoted });
          cur = '';
          hasWord = false;
          quoted = false;
        }
        continue;
      }
      hasWord = true;
      if (ch === '"' || ch === "'") {
        quote = ch;
        quoted = true;
      } else if (ch === '\\' && i + 1 < str.length && !/^[a-z]:[\\/]|^\\\\/i.test(cur) && str[i + 1] !== '/' && str[i + 1] !== '\\') {
        cur += str[++i];
      } else {
        cur += ch;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (ch === '\\' && i + 1 < str.length && str[i + 1] === '"') {
      cur += str[++i];
    } else if (ch === '"') {
      quote = null;
    } else {
      cur += ch;
    }
  }
  if (hasWord) words.push({ text: cur, quoted });
  return words;
}

/**
 * @param {string} word
 * @param {string} home
 */
function resolveStaticWordPath(word, home) {
  const cleaned = String(word || '').replace(/^[^\\/]+=/, '');
  if (!cleaned) return '';
  if (/^file:\/\//i.test(cleaned)) {
    try {
      return fileURLToPath(cleaned);
    } catch {
      return decodeURIComponent(cleaned.replace(/^file:\/\//i, ''));
    }
  }
  const homePrefix = /^(?:~|\$(?:HOME|\{HOME\}|env:USERPROFILE)|%USERPROFILE%)(?=$|[\\/])/i.exec(cleaned);
  if (homePrefix) {
    const rest = cleaned.slice(homePrefix[0].length).replace(/^[\\/]+/, '');
    const parts = rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
    return parts.length ? resolve(home, ...parts) : resolve(home);
  }
  if (/^\/|^\\\\|^[a-z]:(?:[\\/]|$)/i.test(cleaned)) {
    if (/^[a-z]:|^\\\\/i.test(cleaned) && process.platform !== 'win32') {
      return posix.normalize(cleaned.replace(/\\/g, '/'));
    }
    return resolve(cleaned);
  }
  return '';
}

const RELATIVE_LEGACY_RE = new RegExp(`(?:^|/)(?:\\.gemini/config/plugins|config/plugins|plugins)/${LEGACY_PLUGIN_NAME}(?:$|/)`, 'i');

/**
 * @param {string} word
 * @param {HomeInfo} homeInfo
 */
function wordPointsIntoLegacy(word, homeInfo) {
  const resolved = resolveStaticWordPath(word, homeInfo.home);
  if (!resolved) {
    const cleaned = String(word || '').replace(/^[^\\/]+=/, '');
    if (!cleaned) return false;
    const normRel = posix.normalize(cleaned.replace(/\\/g, '/'));
    return RELATIVE_LEGACY_RE.test(normRel);
  }
  const ci = process.platform === 'win32' || /^[a-z]:|^\\\\/i.test(resolved);
  const norm = normFsPath(resolved, ci);
  const oldSet = ci ? homeInfo.oldLower : homeInfo.oldExact;
  for (const oldNorm of oldSet) {
    if (norm === oldNorm || norm.startsWith(`${oldNorm}/`)) return true;
  }
  return isInsideDir(resolved, homeInfo.oldDir);
}

/**
 * @param {string} str
 * @param {HomeInfo} homeInfo
 * @param {number} [depth]
 * @returns {number}
 */
function countDequotedActiveMatches(str, homeInfo, depth = 0) {
  let total = 0;
  for (const { text, quoted } of splitShellWords(String(str))) {
    let count = activeMatches(text, homeInfo).length;
    if (count === 0 && wordPointsIntoLegacy(text, homeInfo)) count = 1;
    if (depth === 0 && quoted && /[\s"'`;|&<>()]/.test(text)) {
      count = Math.max(count, countDequotedActiveMatches(text, homeInfo, 1));
    }
    total += count;
  }
  return total;
}

/**
 * @param {string} str
 * @param {HomeInfo} homeInfo
 */
function hasActiveLegacyInString(str, homeInfo) {
  return activeMatches(str, homeInfo).length > 0 || countDequotedActiveMatches(str, homeInfo) > 0;
}

/**
 * @param {unknown} value
 * @param {HomeInfo} homeInfo
 * @returns {boolean}
 */
function hasActiveLegacyInValue(value, homeInfo) {
  if (typeof value === 'string') return hasActiveLegacyInString(value, homeInfo);
  if (Array.isArray(value)) return value.some((item) => hasActiveLegacyInValue(item, homeInfo));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => hasActiveLegacyInString(k, homeInfo) || hasActiveLegacyInValue(v, homeInfo));
  }
  return false;
}

/**
 * Relative path inside the plugin folder after a LEGACY_PATH_RE match, or ''
 * when the match ends at the plugin folder itself. Returns { ok: false } when
 * the shell argument cannot be statically verified (e.g. unclosed quote or $var).
 * @param {string} str
 * @param {number} matchEnd
 * @param {ShellContext} ctx
 * @param {string} matchedPrefix
 */
function extractLegacySubpath(str, matchEnd, ctx, matchedPrefix) {
  const lead = str[matchEnd];
  if (lead !== '/' && lead !== '\\') return { ok: true, subpath: '' };
  const windowsPath = matchedPrefix.includes('\\');
  let raw = '';
  let activeQuote = ctx.pathQuote;
  const outerShellQuote = ctx.outerShellQuote;
  for (let i = matchEnd + 1; i < str.length; i++) {
    const ch = str[i];
    if (activeQuote) {
      if (ch === activeQuote) {
        activeQuote = null;
        continue;
      }
      if (activeQuote === '"' && !windowsPath && ch === '\\' && i + 1 < str.length && (str[i + 1] === '"' || str[i + 1] === '\\' || str[i + 1] === '$')) {
        raw += str[++i];
        continue;
      }
      if (activeQuote === '"' && !windowsPath && (ch === '$' || ch === '`')) return { ok: false, subpath: '' };
      raw += ch;
    } else {
      if (outerShellQuote && ch === outerShellQuote) break;
      if (/[\s;|&<>()\r\n]/.test(ch)) break;
      if (ch === '"' || ch === "'") {
        activeQuote = ch;
        continue;
      }
      if (!windowsPath && ch === '\\' && i + 1 < str.length) {
        raw += str[++i];
        continue;
      }
      if (!windowsPath && (ch === '$' || ch === '`')) return { ok: false, subpath: '' };
      raw += ch;
    }
  }
  if (activeQuote) return { ok: false, subpath: '' };
  return { ok: true, subpath: raw };
}

/**
 * @param {string} targetRoot
 * @param {string} subpath
 * @param {string} oldDir
 */
function targetExists(targetRoot, subpath, oldDir) {
  if (!subpath || /[\\/]$/.test(subpath)) return false;
  const base = resolve(targetRoot);
  const candidate = resolve(base, ...subpath.split(/[\\/]+/));
  const rel = relative(base, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  try {
    if (!statSync(candidate).isFile()) return false;
    if (oldDir && isInsideDir(candidate, oldDir)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} targetRoot
 * @param {string} subpath
 */
function isTargetDirectory(targetRoot, subpath) {
  const clean = subpath.replace(/[\\/]+$/, '');
  if (!clean) return true;
  const base = resolve(targetRoot);
  const candidate = resolve(base, ...clean.split(/[\\/]+/));
  const rel = relative(base, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {string} str
 * @param {string} targetRoot
 * @param {HomeInfo} homeInfo
 * @param {Set<string>} unresolved
 */
function rewriteVerifiedString(str, targetRoot, homeInfo, unresolved) {
  const hits = activeMatches(str, homeInfo);
  const shellHits = countDequotedActiveMatches(str, homeInfo);
  if (shellHits > hits.length) {
    unresolved.add('<non-canonical path>');
    return { value: str, changed: false };
  }
  if (!hits.length) return { value: str, changed: false };
  const missing = [];
  for (const { m, ctx } of hits) {
    const parsed = extractLegacySubpath(str, m.index + m[0].length, ctx, m[1]);
    if (!parsed.ok) {
      missing.push('<dynamic path>');
    } else if (!targetExists(targetRoot, parsed.subpath, homeInfo.oldDir)) {
      if (!parsed.subpath) {
        missing.push('<plugin directory>');
      } else if (/[\\/]$/.test(parsed.subpath) || isTargetDirectory(targetRoot, parsed.subpath)) {
        missing.push(`${parsed.subpath.replace(/\\/g, '/').replace(/\/+$/, '')}/ (directory)`);
      } else {
        missing.push(parsed.subpath.replace(/\\/g, '/'));
      }
    }
  }
  if (missing.length) {
    for (const item of missing) unresolved.add(item);
    return { value: str, changed: false };
  }
  let out = '';
  let last = 0;
  for (const { m } of hits) {
    out += str.slice(last, m.index) + m[1] + PLUGIN_NAME;
    last = m.index + m[0].length;
  }
  out += str.slice(last);
  return { value: out, changed: out !== str };
}

/**
 * @param {unknown} value
 * @param {string} targetRoot
 * @param {HomeInfo} homeInfo
 * @param {{ changed: boolean, unresolved: Set<string> }} state
 * @returns {unknown}
 */
function rewriteStrings(value, targetRoot, homeInfo, state) {
  if (typeof value === 'string') {
    const res = rewriteVerifiedString(value, targetRoot, homeInfo, state.unresolved);
    if (res.changed) state.changed = true;
    return res.value;
  }
  if (Array.isArray(value)) return value.map((item) => rewriteStrings(item, targetRoot, homeInfo, state));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteStrings(v, targetRoot, homeInfo, state)]));
  }
  return value;
}

/**
 * Repoints old-install paths in agy's settings files when they belong to the
 * active home's install and the replacement target exists in the new install.
 * A file that doesn't parse as plain JSON, or references a path missing from
 * the new install, is left untouched (and still counts as referencing the old
 * install). The first rewrite keeps a .bak copy.
 * Returns { rewritten: [paths], stillReferenced: [paths], unresolved: [targets] }.
 */
export function migrateSettings({ home = homedir(), readFile = readFileSync, targetRoot = installPath({ home }) } = {}) {
  const homeInfo = homeMatchers(home);
  const oldDir = legacyPath({ home });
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
    // If settings.json itself resolves inside the old install, uninstalling it would leave settings dangling.
    if (isInsideDir(target, oldDir)) {
      stillReferenced.push(path);
      continue;
    }
    if (!settingsReferenceLegacy(text, homeInfo)) continue;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      stillReferenced.push(path);
      continue;
    }
    const state = { changed: false, unresolved };
    const next = rewriteStrings(data, targetRoot, homeInfo, state);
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
    if (settingsReferenceLegacy(out, homeInfo)) stillReferenced.push(path);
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
 * @param {string} from
 * @param {string} to
 * @param {{ top?: boolean }} [options]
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
  /** @type {string[]} */
  const copied = [];
  /** @type {string[]} */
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

/**
 * @param {string[]} args
 * @param {AgyOptions} options
 * @returns {Promise<AgyResult>}
 */
function agy(args, { bin, env, home, execFileImpl }) {
  const agyEnv = process.platform === 'win32' ? { ...env, HOME: home, USERPROFILE: home } : { ...env, HOME: home };
  return new Promise((resolve) => {
    execFileImpl(bin, args, { timeout: AGY_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: agyEnv }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout || ''}${stderr || ''}`.trim(), error: err ? String(err.message || err) : '' });
    });
  });
}

/**
 * Takes the migration lock: a file holding a token, so a run only ever
 * releases its own lock. Returns the token, or '' when another run holds it.
 * @param {{ home: string, nowMs: number }} options
 * @returns {string}
 */
function takeLock({ home, nowMs }) {
  const lock = lockPath({ home });
  const token = randomUUID();
  const create = () => {
    writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
    keepMode(lock, 0o600);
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

/**
 * @param {{ home: string, token: string }} options
 */
function releaseLock({ home, token }) {
  const lock = lockPath({ home });
  try {
    if (readFileSync(lock, 'utf-8') === token) unlinkSync(lock);
  } catch {
    // Already gone, or a stale lock that expires on its own.
  }
}

/**
 * @param {string} dir
 * @param {string[]} args
 * @returns {Promise<{ ok: boolean, stdout: string }>}
 */
function runGit(dir, args) {
  return new Promise((resolvePromise) => {
    execFile('git', ['-C', dir, ...args], { timeout: AGY_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      resolvePromise({ ok: !err, stdout: String(stdout || '') });
    });
  });
}

/**
 * @param {string} dir
 */
async function isCleanSingleCommitClone(dir) {
  const status = await runGit(dir, ['status', '--porcelain']);
  if (!status.ok || status.stdout.trim() !== '') return false;
  const count = await runGit(dir, ['rev-list', '--count', 'HEAD']);
  return count.ok && count.stdout.trim() === '1';
}

/**
 * Runs the migration once. Resolves to the recorded state:
 * { status: 'done' | 'waiting' | 'failed' | 'skipped', detail, steps, lastAttemptMs }.
 * @param {{
 *   root?: string, home?: string, env?: NodeJS.ProcessEnv, agyBin?: string, execFileImpl?: typeof execFile,
 *   gitCheckImpl?: (dir: string) => Promise<boolean>, nowMs?: number,
 * }} [options]
 */
export async function runMigration({
  root = DEFAULT_ROOT,
  home = homedir(),
  env = process.env,
  agyBin,
  execFileImpl = execFile,
  gitCheckImpl = isCleanSingleCommitClone,
  nowMs = Date.now(),
} = {}) {
  const kind = legacyKind({ root, home });
  const movable = kind === 'ours' || ((kind === 'absent' || kind === 'view') && wantsLegacyView(readJson(statePath({ home }))));
  if (!movable || !isCurrentInstall({ root, home })) {
    return { status: 'skipped', detail: movable ? 'not running from the current install' : `old copy is ${kind}`, steps: /** @type {MigrationStep[]} */ ([]) };
  }
  const token = takeLock({ home, nowMs });
  if (!token) return { status: 'skipped', detail: 'another migration is running', steps: [] };
  /** @type {MigrationStep[]} */
  const steps = [];
  /**
   * @param {MigrationStatus} status
   * @param {string} detail
   * @param {{ moved?: boolean, legacyView?: boolean }} [extra]
   */
  const record = (status, detail, extra = {}) => {
    const state = { status, detail, steps, lastAttemptMs: nowMs, from: LEGACY_PLUGIN_NAME, to: PLUGIN_NAME, ...extra };
    try {
      writeAtomic(statePath({ home }), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // Without the record it simply retries sooner.
    }
    return state;
  };
  /** @type {AgyOptions} */
  let opts;
  let oldCopyGone = false;
  const moved = `moved from ${LEGACY_PLUGIN_NAME} to ${PLUGIN_NAME}`;
  // Step 5, once the old copy is gone: `agy plugin install <dir>` puts the
  // view under the old id (unless an earlier attempt did), and the enable
  // brings it up in the running app.
  const installLegacyView = async () => {
    oldCopyGone = true;
    if (legacyKind({ root, home }) !== 'view') {
      const source = join(root, LEGACY_VIEW_DIR);
      const installed = await agy(['plugin', 'install', source], opts);
      steps.push({ step: 'legacy-view', ok: installed.ok, output: installed.output || installed.error });
      if (legacyKind({ root, home }) !== 'view') {
        return record('failed', `agy plugin install ${source} failed: ${installed.error || 'the view is not in place'}`, { moved: true });
      }
    }
    const enabled = await agy(['plugin', 'enable', LEGACY_PLUGIN_NAME], opts);
    steps.push({ step: 'enable-legacy-view', ok: enabled.ok, output: enabled.output || enabled.error });
    if (!enabled.ok) return record('failed', `agy plugin enable ${LEGACY_PLUGIN_NAME} failed: ${enabled.error}`, { moved: true });
    return record('done', `${moved}; old Context tabs open through ${LEGACY_VIEW_DIR}`, { moved: true, legacyView: true });
  };
  try {
    opts = { bin: agyBin || findAgyBinary({ env, home }), env, home, execFileImpl };
    // Another run may have finished (or got further) while this one waited to start.
    const now = legacyKind({ root, home });
    if (now === 'view' && !wantsLegacyView(readJson(statePath({ home })))) return record('done', moved, { moved: true, legacyView: true });
    if (now === 'view' || now === 'absent') return await installLegacyView();
    if (now !== 'ours') return record('skipped', `old copy is ${now}`);
    if (existsSync(join(legacyPath({ home }), '.git')) && !(await gitCheckImpl(legacyPath({ home })))) {
      return record('skipped', 'old copy has local git changes');
    }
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
    if (before === 'absent') return await installLegacyView();
    if (before !== 'ours') return record('skipped', `old copy is ${before}`);
    const removed = await agy(['plugin', 'uninstall', LEGACY_PLUGIN_NAME], opts);
    steps.push({ step: 'uninstall', ok: removed.ok, output: removed.output || removed.error });
    // The folder being gone is what counts (another run may have removed it first).
    if (!isGone(legacyPath({ home }))) {
      return record('failed', `agy plugin uninstall ${LEGACY_PLUGIN_NAME} failed: ${removed.error || 'the folder is still there'}`);
    }
    return await installLegacyView();
  } catch (err) {
    return record('failed', String(err?.message || err), oldCopyGone ? { moved: true } : {});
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
    writeAtomic(statePath({ home }), `${JSON.stringify({ ...prev, status: prev.status || 'started', lastAttemptMs: nowMs }, null, 2)}\n`, { mode: 0o600 });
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
