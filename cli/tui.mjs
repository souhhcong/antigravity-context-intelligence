#!/usr/bin/env node
// @ts-check
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ID_RE } from '../sidecars/context_monitor/parser/transcript.mjs';
import { CACHE_DROP_EVENTS } from '../sidecars/context_monitor/parser/prompt-cache.mjs';
import {
  appDataDirFromTranscriptPath,
  findTranscriptFile,
} from '../sidecars/context_monitor/parser/platform.mjs';
import {
  extractConversationTitle,
  listRecentConversations,
} from '../sidecars/context_monitor/parser/sessions.mjs';
import { loadBetaConfig, saveBetaConfig } from '../sidecars/context_monitor/parser/beta.mjs';
import { readDailySpending } from '../sidecars/context_monitor/parser/spending.mjs';
import {
  getCachedAccountUsage,
  quotaBalanceForModel,
  quotaGroupForModel,
  refreshAccountUsage,
} from '../sidecars/context_monitor/parser/quota.mjs';
import {
  readContextSnapshot,
  readDirectTranscriptSnapshot,
} from '../sidecars/context_monitor/parser/snapshot.mjs';
import {
  ANSI,
  BETA_ITEMS,
  CATEGORIES,
  CATEGORY_BY_KEY,
  COMPACT_PRESETS,
  LIMIT_PRESETS,
  TTL_PRESETS,
  applyManualTtl,
  describeCacheEvent,
  describeTtl,
  evaluateCacheWarmth,
  evaluateCompaction,
  fmtBytes,
  fmtDuration,
  fmtLimit,
  fmtPct,
  fmtRelTime,
  fmtTok,
  fmtUsd,
  cliUsage,
  HELP_FLAG,
  nonEmpty,
  parseCliFlags,
  formatPresetLabel,
  friendlyAppLabel,
  isDirectEntrypoint,
  loadCliConfig,
  matchesAppFilter,
  padVisible,
  paint,
  readSessionBeacon,
  renderSegmentedBar,
  resolveAppDataDirs,
  resolveLimit,
  sanitizeTerminalText,
  saveCliConfig,
  truncateVisible,
  visibleLen,
} from './shared.mjs';

/** @typedef {import('./shared.mjs').CliConfig} CliConfig */
/** @typedef {import('./shared.mjs').LooseSnapshot} LooseSnapshot */
/** A session as the picker overlay lists it. @typedef {{ id: string, title: string, appName: string, appLabel: string, mtimeMs: number, size: number, isSubagent: boolean }} TuiSession */
/** @typedef {ReturnType<typeof createInitialState>} TuiState */
/** @typedef {{ appDataDirs?: string[], app?: string, env?: NodeJS.ProcessEnv, home?: string }} DirOptions */

const TABS = ['overview', 'history', 'cache', 'settings'];
const VALID_TABS = new Set(TABS);
const SIBLING_BUDGET_MS = 25;
const MODEL_COLORS = [69, 208, 135, 77, 38];
/** How long one batch of the cost overlay may read transcripts. */
const COST_BATCH_MS = 60;
const COST_BARS = '▁▂▃▄▅▆▇█';

/** @param {string[]} [argv] */
/** @type {import('./shared.mjs').CliFlag[]} */
const FLAGS = [
  {
    names: ['-c', '--conversation'], key: 'conversation', arg: '<id>', help: 'Pin a conversation UUID (default: auto-follow)',
    parse: (id) => {
      if (id && id !== 'auto' && !ID_RE.test(id)) throw new Error(`Invalid --conversation UUID "${id}"`);
      return id === 'auto' ? '' : id;
    },
  },
  { names: ['-d', '--app-data-dir'], key: 'appDataDirs', repeat: true, parse: nonEmpty('--app-data-dir value'), arg: '<dir>', help: 'Add/override Antigravity app data dir (repeatable)' },
  { names: ['--app'], key: 'app', parse: (v) => nonEmpty('--app value')(v.toLowerCase()), arg: '<name>', help: 'Filter app dirs: all (default), cli, app, ide' },
  {
    names: ['--tab'], key: 'tab', arg: '<name>', help: 'Initial tab: overview (default), history, cache, settings',
    parse: (raw) => {
      const val = raw.toLowerCase();
      if (!VALID_TABS.has(val)) throw new Error(`Invalid --tab "${val}" (expected overview, history, cache, or settings)`);
      return val;
    },
  },
  {
    names: ['--interval'], key: 'interval', arg: '<ms>', help: 'Poll interval in ms (default: 1000, range: 250-60000)',
    parse: (raw) => {
      if (!/^\d+$/.test(raw) || Number(raw) < 250 || Number(raw) > 60_000) {
        throw new Error(`Invalid --interval "${raw}" (expected integer 250-60000 ms)`);
      }
      return Number(raw);
    },
  },
  { names: ['--no-color'], key: 'color', value: false, help: 'Disable ANSI colors' },
  { names: ['--color'], key: 'color' },
  { names: ['--once'], key: 'once', help: 'Render one frame to stdout and exit' },
  HELP_FLAG,
];

/** @param {string[]} [argv] */
export function parseArgs(argv = [], { env = process.env } = {}) {
  return parseCliFlags(argv, {
    conversation: '',
    appDataDirs: /** @type {string[]} */ ([]),
    app: 'all',
    tab: 'overview',
    interval: 1000,
    color: !env?.NO_COLOR,
    once: false,
    help: false,
  }, FLAGS);
}

export function usageText() {
  return cliUsage([
    'Usage: tui.mjs [options]',
    '',
    'Interactive companion TUI for Antigravity CLI (4 tabs: Overview, History, Cache, Settings).',
    'Auto-follows the active agy terminal via the /statusline session beacon or latest transcript.',
  ], FLAGS);
}

/**
 * @param {Partial<ReturnType<typeof parseArgs>>} [opts]
 * @param {{ cliConfig?: CliConfig | null, betaConfig?: Record<string, boolean> | null }} [configs]
 */
export function createInitialState(opts = {}, { cliConfig = null, betaConfig = null } = {}) {
  return {
    tab: VALID_TABS.has(opts.tab) ? opts.tab : 'overview',
    pinnedConvId: opts.conversation || '',
    followSource: opts.conversation ? 'pinned' : 'none',
    resolvedConvId: '',
    sessionTitle: '',
    etag: '',
    rawSnapshot: /** @type {LooseSnapshot | null} */ (null),
    snapshot: /** @type {LooseSnapshot | null} */ (null),
    sessions: /** @type {TuiSession[]} */ ([]),
    wasteExpanded: false,
    subagentsExpanded: false,
    overviewScroll: 0,
    historyScroll: 0,
    cacheScroll: 0,
    selectedTurnIdx: /** @type {number | null} */ (null),
    historyModelFilter: /** @type {string | null} */ (null),
    selectedBinIdx: 0,
    cacheModelIdx: 0,
    settingsCursor: 0,
    overlay: /** @type {'help' | 'sessions' | 'cost' | null} */ (null),
    sessionCursor: 0,
    /** All-session cost; null until everything is read. */
    spending: /** @type {ReturnType<typeof readDailySpending> | null} */ (null),
    /** The day picked in the cost overlay: 0 for all, else 1 for the oldest day on. */
    costDay: 0,
    costCursor: 0,
    cliConfig: cliConfig || { limit: 'auto', compactAt: 'auto', ttl: 'auto' },
    betaConfig: betaConfig || /** @type {Record<string, boolean>} */ ({}),
    color: opts.color !== false,
    statusFlash: '',
  };
}

/**
 * @param {TuiState} state
 * @param {DirOptions} [options]
 */
export function refreshSessionList(state, { appDataDirs = [], app = 'all', env = process.env, home = homedir() } = {}) {
  const dirs = resolveAppDataDirs({ appDataDirs, app, env, home });
  state.sessions = listRecentConversations({ appDataDirs: dirs, limit: 20, excludeSubagents: false, budgetMs: 80 }).map(
    (s) => ({
      id: s.id,
      title: sanitizeTerminalText(s.title || ''),
      appName: s.appName,
      appLabel: friendlyAppLabel(s.appName),
      mtimeMs: s.mtimeMs,
      size: s.size,
      isSubagent: Boolean(s.isSubagent),
    }),
  );
  return state.sessions;
}

/**
 * @param {TuiState} state
 * @param {DirOptions & { cwd?: string, nowMs?: number, force?: boolean }} [options]
 */
export function pollSnapshot(
  state,
  { appDataDirs = [], app = 'all', cwd = process.cwd(), env = process.env, home = homedir(), nowMs = Date.now(), force = false } = {},
) {
  const dirs = resolveAppDataDirs({ appDataDirs, app, env, home });
  const startMs = performance.now();
  const disableUsage = env?.AGY_CTX_DISABLE_USAGE === '1';
  if (!disableUsage) {
    refreshAccountUsage?.({ force: force || state.etag === '', env, home });
  }

  let resolvedId = '';
  let directPath = '';
  let sessionTitle = '';
  let followSource = 'none';

  if (state.pinnedConvId) {
    const found = findTranscriptFile(state.pinnedConvId, dirs);
    if (found) {
      resolvedId = state.pinnedConvId;
      sessionTitle = sanitizeTerminalText(extractConversationTitle(found.path) || '');
      followSource = 'pinned';
    }
  }

  if (!resolvedId && !state.pinnedConvId) {
    const beacon = readSessionBeacon({ cwd, nowMs }, { env, home });
    if (beacon?.conversationId && ID_RE.test(beacon.conversationId)) {
      const found = findTranscriptFile(beacon.conversationId, dirs);
      if (found) {
        resolvedId = beacon.conversationId;
        sessionTitle = sanitizeTerminalText(extractConversationTitle(found.path) || '');
        followSource = beacon.match === 'terminal' || beacon.match === 'cwd' ? 'beacon-cwd' : 'beacon-recent';
      }
    }
    if (!resolvedId && beacon?.transcriptPath) {
      const candidate = resolve(beacon.transcriptPath);
      const inferredDir = appDataDirFromTranscriptPath(candidate);
      if (matchesAppFilter(inferredDir, app)) {
        try {
          if (statSync(candidate).isFile()) {
            directPath = candidate;
            resolvedId =
              beacon.conversationId && ID_RE.test(beacon.conversationId) ? beacon.conversationId : `path:${candidate}`;
            sessionTitle = sanitizeTerminalText(extractConversationTitle(candidate) || '');
            followSource = beacon.match === 'terminal' || beacon.match === 'cwd' ? 'beacon-cwd' : 'beacon-recent';
          }
        } catch {
          // Ignore missing beacon transcript file.
        }
      }
    }
  }

  if (!resolvedId && !state.pinnedConvId) {
    const latest = listRecentConversations({
      appDataDirs: dirs,
      limit: 1,
      excludeSubagents: true,
      budgetMs: SIBLING_BUDGET_MS,
    })[0];
    if (latest) {
      resolvedId = latest.id;
      sessionTitle = sanitizeTerminalText(latest.title || '');
      followSource = 'latest';
    }
  }

  state.followSource = followSource;

  if (!resolvedId) {
    const changed = Boolean(state.resolvedConvId || state.rawSnapshot);
    state.resolvedConvId = '';
    state.sessionTitle = '';
    state.etag = '';
    state.rawSnapshot = null;
    state.snapshot = null;
    return changed;
  }

  const switched = resolvedId !== state.resolvedConvId;
  const prefix = `${resolvedId}|`;
  const rawEtag = !force && !switched && state.etag.startsWith(prefix) ? state.etag.slice(prefix.length) : '';
  const remaining = Math.max(0, SIBLING_BUDGET_MS - (performance.now() - startMs));

  const snap = directPath
    ? readDirectTranscriptSnapshot(directPath, { appDataDirs: dirs, env, home, etag: rawEtag })
    : readContextSnapshot(resolvedId, {
        etag: rawEtag,
        appDataDirs: dirs,
        siblingBudgetMs: remaining,
        nowMs,
        ...(disableUsage ? { accountUsage: null } : {}),
      });

  if (switched) {
    state.resolvedConvId = resolvedId;
    state.selectedTurnIdx = null;
    state.historyModelFilter = null;
    state.cacheModelIdx = 0;
    state.overviewScroll = 0;
    state.historyScroll = 0;
    state.cacheScroll = 0;
  }
  state.sessionTitle = sessionTitle;

  if (!snap) {
    state.rawSnapshot = null;
    state.snapshot = null;
    state.etag = '';
    return true;
  }

  if (snap.unchanged && !switched) {
    if (snap.etag) state.etag = `${prefix}${snap.etag}`;
    return false;
  }

  state.rawSnapshot = snap;
  state.snapshot = applyManualTtl(snap, state.cliConfig.ttl);
  state.etag = snap.etag && snap.etag !== 'empty' && snap.etag !== 'none' ? `${prefix}${snap.etag}` : '';
  return true;
}

const ESC = '\x1b';
/** How long a lone Escape waits for the rest of a sequence before it counts as the Escape key. */
export const ESCAPE_TIMEOUT_MS = 50;
/**
 * How long a partial sequence (`ESC [`, `ESC [ 1 ;`, `ESC O`) waits for its
 * remaining bytes. These can only be the start of a key the TUI ignores or of
 * an arrow split across reads, so waiting longer costs nothing visible.
 */
export const PARTIAL_SEQUENCE_TIMEOUT_MS = 500;

/**
 * Length of the escape sequence that starts at `s[i]` (an ESC), or -1 when `s`
 * ends before the sequence does and more bytes may still arrive. With
 * `flush`, whatever has arrived counts as complete.
 *
 * - CSI `ESC [ params final` and SS3 `ESC O params final` are one key each.
 * - ESC before any other character is Meta (Alt) held with that key, which
 *   terminals encode with an Escape prefix: `ESC q` is Meta+q, one key.
 * - `ESC ESC [ A` is Meta with an arrow (iTerm2's Option+Up), also one key.
 * @param {string} s
 * @param {number} i
 * @param {boolean} flush
 * @returns {number}
 */
function escapeLength(s, i, flush) {
  const next = s[i + 1];
  if (next === undefined) return flush ? 1 : -1;
  if (next === '[' || next === 'O') {
    let j = i + 2;
    // Parameter (0x30-0x3f) and intermediate (0x20-0x2f) bytes. SS3 takes them
    // too: some terminfo entries send F13 as `ESC O 2 P` (Shift+F1).
    while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j += 1;
    if (j >= s.length) return flush ? j - i : -1;
    const c = s.charCodeAt(j);
    // A final byte ends the sequence; anything else means it was Meta+[ or
    // Meta+O after all, and the bytes after it are keys of their own.
    return c >= 0x40 && c <= 0x7e ? j + 1 - i : 2;
  }
  if (next === ESC) {
    const inner = escapeLength(s, i + 1, flush);
    return inner < 0 ? -1 : 1 + inner;
  }
  return 1 + String.fromCodePoint(/** @type {number} */ (s.codePointAt(i + 1))).length;
}

/**
 * Splits buffered stdin input into single keys. A read can hold several keys
 * when they arrive together (typing ahead while a frame draws, a paste, a slow
 * link), and decodeKey only understands one at a time. A read can also end
 * partway through a key (`ESC [` now, `B` in the next read); that tail comes
 * back as `rest` to be prepended to the next read, unless `flush` says no more
 * bytes are coming.
 * @param {Buffer | string | null | undefined} buf
 * @param {{ flush?: boolean }} [opts]
 * @returns {{ keys: string[], rest: string }}
 */
export function splitKeys(buf, { flush = false } = {}) {
  const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  const keys = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === ESC) {
      const len = escapeLength(s, i, flush);
      if (len < 0) return { keys, rest: s.slice(i) };
      keys.push(s.slice(i, i + len));
      i += len;
    } else if (s[i] === '\r' && s[i + 1] === '\n') {
      keys.push('\r');
      i += 2;
    } else {
      const ch = String.fromCodePoint(/** @type {number} */ (s.codePointAt(i)));
      keys.push(ch);
      i += ch.length;
    }
  }
  return { keys, rest: '' };
}

/**
 * Turns stdin reads into whole keys, holding back a key that a read cut short
 * until its remaining bytes arrive. A lone Escape is only known to be the
 * Escape key once nothing follows it for `escapeTimeoutMs`.
 * @param {(keys: string[]) => void} onKeys
 * @param {{ escapeTimeoutMs?: number, partialTimeoutMs?: number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [opts]
 */
export function createKeyReader(
  onKeys,
  {
    escapeTimeoutMs = ESCAPE_TIMEOUT_MS,
    partialTimeoutMs = PARTIAL_SEQUENCE_TIMEOUT_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  // Keeps a UTF-8 character that a read split in two from turning into U+FFFD.
  const decoder = new StringDecoder('utf8');
  let pending = '';
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  const stopTimer = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };
  /** @param {boolean} flush */
  const emit = (flush) => {
    const { keys, rest } = splitKeys(pending, { flush });
    pending = rest;
    if (keys.length) onKeys(keys);
  };
  return {
    /** @param {Buffer | string} chunk */
    push(chunk) {
      stopTimer();
      pending += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      emit(false);
      if (!pending) return;
      timer = setTimer(
        () => {
          timer = null;
          emit(true);
        },
        pending === ESC ? escapeTimeoutMs : partialTimeoutMs,
      );
    },
    dispose: stopTimer,
  };
}

/**
 * @param {Buffer | string | null | undefined} buf
 */
export function decodeKey(buf) {
  const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  if (!s) return '';
  if (s === '\x03') return 'ctrl+c';
  if (s === '\x1b') return 'escape';
  if (s === '\r' || s === '\n') return 'enter';
  if (s === '\t') return 'tab';
  if (s === '\x1b[Z') return 'shift+tab';
  if (s === '\x1b[A' || s === '\x1bOA') return 'up';
  if (s === '\x1b[B' || s === '\x1bOB') return 'down';
  if (s === '\x1b[C' || s === '\x1bOC') return 'right';
  if (s === '\x1b[D' || s === '\x1bOD') return 'left';
  if (s === '\x1b[H' || s === '\x1bOH' || s === '\x1b[1~') return 'home';
  if (s === '\x1b[F' || s === '\x1bOF' || s === '\x1b[4~') return 'end';
  if (s === '\x1b[5~') return 'pageup';
  if (s === '\x1b[6~') return 'pagedown';
  // Any other escape sequence is a key the TUI has no binding for: Meta+q,
  // Ctrl+Up, F5. Ignore it rather than act on one of its bytes.
  if (s[0] === ESC) return '';
  return s[0];
}

/**
 * @param {string[]} list
 * @param {unknown} current
 * @param {number} [delta]
 */
function cyclePreset(list, current, delta = 1) {
  const idx = list.indexOf(String(current));
  const nextIdx = ((idx < 0 ? 0 : idx) + delta + list.length) % list.length;
  return list[nextIdx];
}

/**
 * @param {TuiState} state
 * @returns {LooseSnapshot[]}
 */
function visibleHistoryTurns(state) {
  const all = /** @type {LooseSnapshot[]} */ (state.snapshot?.turns || []).filter((t) => !t.isCheckpoint || (t.compacted && t.compaction));
  if (!state.historyModelFilter) return all;
  return all.filter((t) => {
    const model = t.modelName || t.model;
    if (t.isCheckpoint && !model) return true;
    return model === state.historyModelFilter;
  });
}

/**
 * @param {TuiState} state
 * @returns {string[]}
 */
function historyModels(state) {
  const set = new Set();
  for (const t of state.snapshot?.turns || []) {
    if (!t.isCheckpoint && (t.modelName || t.model)) set.add(t.modelName || t.model);
  }
  return [...set];
}

/**
 * @param {TuiState} state
 * @returns {LooseSnapshot[]}
 */
function cacheModelList(state) {
  const models = state.snapshot?.cache?.models || [];
  if (models.length > 0) return models;
  if (state.snapshot?.cache?.survival) {
    return [{ modelName: state.snapshot.modelName || 'Active model', survival: state.snapshot.cache.survival, ttl: state.snapshot.cache.ttl }];
  }
  return [];
}

/**
 * @param {TuiState} state
 * @param {string} key
 * @param {{
 *   onSaveCliConfig?: (patch: { [key: string]: unknown }) => object | void,
 *   onSaveBetaConfig?: (patch: { [key: string]: unknown }) => object | void,
 *   onRefreshSessions?: () => void,
 *   onReadCost?: () => void,
 * }} [handlers] Each save returns the stored config, or nothing to keep the patch as is.
 */
export function handleKey(
  state,
  key,
  { onSaveCliConfig = () => {}, onSaveBetaConfig = () => {}, onRefreshSessions = () => {}, onReadCost = () => {} } = {},
) {
  const res = { quit: false, needsRefresh: false, needsRender: false };
  if (!key) return res;

  state.statusFlash = '';

  if (key === 'ctrl+c') {
    res.quit = true;
    return res;
  }

  if (state.overlay === 'help') {
    if (key === 'escape' || key === '?' || key === 'q' || key === 'enter') {
      state.overlay = null;
      res.needsRender = true;
    }
    return res;
  }

  if (state.overlay === 'sessions') {
    const count = 1 + state.sessions.length;
    if (key === 'escape' || key === 's') {
      state.overlay = null;
      res.needsRender = true;
    } else if (key === 'down' || key === 'j') {
      state.sessionCursor = (state.sessionCursor + 1) % count;
      res.needsRender = true;
    } else if (key === 'up' || key === 'k') {
      state.sessionCursor = (state.sessionCursor - 1 + count) % count;
      res.needsRender = true;
    } else if (key === 'enter' || key === ' ') {
      if (state.sessionCursor === 0) {
        state.pinnedConvId = '';
        state.statusFlash = 'Following Auto session';
      } else {
        const picked = state.sessions[state.sessionCursor - 1];
        if (picked) {
          state.pinnedConvId = picked.id;
          const label = sanitizeTerminalText(picked.title || '') || picked.id.slice(0, 8);
          state.statusFlash = `Pinned ${label}`;
        }
      }
      state.etag = '';
      state.overlay = null;
      res.needsRefresh = true;
      res.needsRender = true;
    }
    return res;
  }

  if (state.overlay === 'cost') {
    const sessions = costSessions(state);
    const picked = sessions[state.costCursor];
    if (key === 'escape' || key === 'c' || key === 'q') {
      state.overlay = null;
    } else if ((key === 'down' || key === 'j') && sessions.length) {
      state.costCursor = (state.costCursor + 1) % sessions.length;
    } else if ((key === 'up' || key === 'k') && sessions.length) {
      state.costCursor = (state.costCursor - 1 + sessions.length) % sessions.length;
    } else if (['left', 'h', 'right', 'l', 'home', 'end'].includes(key) && state.spending) {
      const last = state.spending.days.length;
      const step = key === 'left' || key === 'h' ? -1 : 1;
      state.costDay = key === 'home' ? 0 : key === 'end' ? last : Math.max(0, Math.min(last, state.costDay + step));
      state.costCursor = 0;
    } else if ((key === 'enter' || key === ' ') && picked) {
      state.pinnedConvId = picked.id;
      state.statusFlash = `Pinned ${sanitizeTerminalText(picked.title) || picked.id.slice(0, 8)}`;
      state.etag = '';
      state.overlay = null;
      res.needsRefresh = true;
    } else {
      return res;
    }
    res.needsRender = true;
    return res;
  }

  if (key === 'q') {
    res.quit = true;
    return res;
  }
  if (key === '?') {
    state.overlay = 'help';
    res.needsRender = true;
    return res;
  }
  if (key === 's') {
    onRefreshSessions();
    state.overlay = 'sessions';
    const pinnedIdx = state.pinnedConvId ? state.sessions.findIndex((s) => s.id === state.pinnedConvId) : -1;
    state.sessionCursor = pinnedIdx >= 0 ? pinnedIdx + 1 : 0;
    res.needsRender = true;
    return res;
  }
  if (key === 'c') {
    state.overlay = 'cost';
    state.costDay = 0;
    state.costCursor = 0;
    onReadCost();
    res.needsRender = true;
    return res;
  }
  if (key === 'r') {
    state.etag = '';
    state.statusFlash = 'Refreshed';
    res.needsRefresh = true;
    res.needsRender = true;
    return res;
  }

  if (key === '1') {
    state.tab = 'overview';
    res.needsRender = true;
    return res;
  }
  if (key === '2') {
    state.tab = 'history';
    res.needsRender = true;
    return res;
  }
  if (key === '3') {
    state.tab = 'cache';
    res.needsRender = true;
    return res;
  }
  if (key === '4') {
    state.tab = 'settings';
    res.needsRender = true;
    return res;
  }
  if (key === 'tab' || key === 'shift+tab') {
    const idx = TABS.indexOf(state.tab);
    const delta = key === 'tab' ? 1 : -1;
    state.tab = TABS[(idx + delta + TABS.length) % TABS.length];
    res.needsRender = true;
    return res;
  }

  if (state.tab === 'overview') {
    if (key === 'w') {
      state.wasteExpanded = !state.wasteExpanded;
      res.needsRender = true;
    } else if (key === 'u') {
      state.subagentsExpanded = !state.subagentsExpanded;
      res.needsRender = true;
    } else if (key === 'down' || key === 'j') {
      state.overviewScroll = (state.overviewScroll || 0) + 1;
      res.needsRender = true;
    } else if (key === 'up' || key === 'k') {
      state.overviewScroll = Math.max(0, (state.overviewScroll || 0) - 1);
      res.needsRender = true;
    } else if (key === 'pagedown') {
      state.overviewScroll = (state.overviewScroll || 0) + 5;
      res.needsRender = true;
    } else if (key === 'pageup') {
      state.overviewScroll = Math.max(0, (state.overviewScroll || 0) - 5);
      res.needsRender = true;
    } else if (key === 'home') {
      state.overviewScroll = 0;
      res.needsRender = true;
    } else if (key === 'end') {
      state.overviewScroll = 9999;
      res.needsRender = true;
    }
    return res;
  }

  if (state.tab === 'history') {
    const turns = visibleHistoryTurns(state);
    if (key === 'm') {
      const models = historyModels(state);
      if (models.length > 1) {
        const idx = state.historyModelFilter ? models.indexOf(state.historyModelFilter) : -1;
        state.historyModelFilter = idx + 1 >= models.length ? null : models[idx + 1];
        state.selectedTurnIdx = null;
        state.historyScroll = 0;
        res.needsRender = true;
      }
      return res;
    }
    if (key === 'down' || key === 'j') {
      state.historyScroll = (state.historyScroll || 0) + 1;
      res.needsRender = true;
      return res;
    }
    if (key === 'up' || key === 'k') {
      state.historyScroll = Math.max(0, (state.historyScroll || 0) - 1);
      res.needsRender = true;
      return res;
    }
    if (key === 'pagedown') {
      state.historyScroll = (state.historyScroll || 0) + 5;
      res.needsRender = true;
      return res;
    }
    if (key === 'pageup') {
      state.historyScroll = Math.max(0, (state.historyScroll || 0) - 5);
      res.needsRender = true;
      return res;
    }
    if (turns.length === 0) return res;
    const cur = state.selectedTurnIdx == null ? turns.length - 1 : Math.min(state.selectedTurnIdx, turns.length - 1);
    if (key === 'left' || key === 'h') {
      state.selectedTurnIdx = Math.max(0, cur - 1);
      res.needsRender = true;
    } else if (key === 'right' || key === 'l') {
      state.selectedTurnIdx = Math.min(turns.length - 1, cur + 1);
      res.needsRender = true;
    } else if (key === 'home') {
      state.selectedTurnIdx = 0;
      res.needsRender = true;
    } else if (key === 'end') {
      state.selectedTurnIdx = turns.length - 1;
      res.needsRender = true;
    }
    return res;
  }

  if (state.tab === 'cache') {
    const models = cacheModelList(state);
    if (key === 'm' && models.length > 1) {
      state.cacheModelIdx = (state.cacheModelIdx + 1) % models.length;
      state.cacheScroll = 0;
      res.needsRender = true;
      return res;
    }
    if (key === 'down' || key === 'j') {
      state.cacheScroll = (state.cacheScroll || 0) + 1;
      res.needsRender = true;
      return res;
    }
    if (key === 'up' || key === 'k') {
      state.cacheScroll = Math.max(0, (state.cacheScroll || 0) - 1);
      res.needsRender = true;
      return res;
    }
    if (key === 'pagedown') {
      state.cacheScroll = (state.cacheScroll || 0) + 5;
      res.needsRender = true;
      return res;
    }
    if (key === 'pageup') {
      state.cacheScroll = Math.max(0, (state.cacheScroll || 0) - 5);
      res.needsRender = true;
      return res;
    }
    const bins = models[state.cacheModelIdx]?.survival?.bins || state.snapshot?.cache?.survival?.bins || [];
    const maxIdx = Math.max(0, bins.length - 1);
    if (key === 'left' || key === 'h') {
      state.selectedBinIdx = Math.max(0, state.selectedBinIdx - 1);
      res.needsRender = true;
    } else if (key === 'right' || key === 'l') {
      state.selectedBinIdx = Math.min(maxIdx, state.selectedBinIdx + 1);
      res.needsRender = true;
    } else if (key === 'home') {
      state.selectedBinIdx = 0;
      res.needsRender = true;
    } else if (key === 'end') {
      state.selectedBinIdx = maxIdx;
      res.needsRender = true;
    }
    return res;
  }

  if (state.tab === 'settings') {
    const totalItems = 3 + BETA_ITEMS.length;
    if (key === 'down' || key === 'j') {
      state.settingsCursor = (state.settingsCursor + 1) % totalItems;
      res.needsRender = true;
    } else if (key === 'up' || key === 'k') {
      state.settingsCursor = (state.settingsCursor - 1 + totalItems) % totalItems;
      res.needsRender = true;
    } else if (key === 'enter' || key === ' ' || key === 'right' || key === 'left' || key === 'l' || key === 'h') {
      const delta = key === 'left' || key === 'h' ? -1 : 1;
      if (state.settingsCursor <= 2) {
        const prev = state.cliConfig;
        const field = state.settingsCursor === 0 ? 'limit' : state.settingsCursor === 1 ? 'compactAt' : 'ttl';
        const presets = state.settingsCursor === 0 ? LIMIT_PRESETS : state.settingsCursor === 1 ? COMPACT_PRESETS : TTL_PRESETS;
        const nextVal = cyclePreset(presets, prev[field], delta);
        const patch = { [field]: nextVal };
        try {
          const saved = onSaveCliConfig(patch);
          state.cliConfig = saved && typeof saved === 'object' ? { ...prev, ...saved } : { ...prev, ...patch };
          if (state.rawSnapshot) state.snapshot = applyManualTtl(state.rawSnapshot, state.cliConfig.ttl);
          const label = field === 'limit' ? 'Ceiling' : field === 'compactAt' ? 'Compact alert' : 'Cache TTL';
          const kind = field === 'limit' ? 'limit' : field === 'compactAt' ? 'compact' : 'ttl';
          state.statusFlash = `${label}: ${formatPresetLabel(kind, nextVal)}`;
        } catch (err) {
          state.statusFlash = `Save failed: ${sanitizeTerminalText(err?.message || 'write error')}`;
        }
        res.needsRender = true;
      } else if (key === 'enter' || key === ' ') {
        const item = BETA_ITEMS[state.settingsCursor - 3];
        if (item) {
          const nextVal = !state.betaConfig[item.flag];
          try {
            const saved = onSaveBetaConfig({ [item.flag]: nextVal });
            state.betaConfig =
              saved && typeof saved === 'object'
                ? { ...state.betaConfig, ...saved }
                : { ...state.betaConfig, [item.flag]: nextVal };
            state.statusFlash = `${item.label}: ${nextVal ? 'ON' : 'OFF'}`;
          } catch (err) {
            state.statusFlash = `Save failed: ${sanitizeTerminalText(err?.message || 'write error')}`;
          }
          res.needsRender = true;
        }
      }
    }
    return res;
  }

  return res;
}

// ---- Rendering helpers -----------------------------------------------------

/**
 * @param {string} title
 * @param {string} meta
 * @param {number} width
 * @param {boolean} color
 */
function sectionTitle(title, meta, width, color) {
  const left = paint(title, `${ANSI.bold}`, color);
  if (!meta) return padVisible(left, width);
  const right = paint(meta, ANSI.dim, color);
  const gap = Math.max(1, width - visibleLen(left) - visibleLen(right));
  return truncateVisible(`${left}${' '.repeat(gap)}${right}`, width);
}

/**
 * @param {string} label
 * @param {unknown} value
 * @param {number} width
 * @param {boolean} color
 * @param {string} [valColor]
 */
function kvRow(label, value, width, color, valColor = '') {
  const left = paint(label, ANSI.dim, color);
  const right = valColor ? paint(value, valColor, color) : String(value);
  const gap = Math.max(1, width - visibleLen(left) - visibleLen(right));
  return truncateVisible(`${left}${' '.repeat(gap)}${right}`, width);
}

/**
 * @param {TuiState} state
 * @param {number} width
 * @param {number} nowMs
 * @returns {string[]}
 */
function renderOverviewLeft(state, width, nowMs) {
  const c = state.color;
  const snap = state.snapshot;
  const lines = [];
  const limit = resolveLimit(snap, state.cliConfig.limit);
  const ctx = Number(snap.currentContext) || 0;
  const pct = limit > 0 ? Math.round((ctx / limit) * 100) : 0;
  const comp = evaluateCompaction(snap, limit, state.cliConfig.compactAt, nowMs);

  const pctColor =
    comp.status === 'compact_ready' || pct >= 85
      ? `${ANSI.bold}${ANSI.red}`
      : comp.urgent || pct >= 70
        ? ANSI.yellow
        : ANSI.green;

  lines.push(kvRow(`${paint(`${pct}% used`, pctColor, c)}`, `${fmtTok(ctx)} / ${fmtLimit(limit)}`, width, c));
  lines.push(renderSegmentedBar(snap.breakdown, ctx, limit, Math.max(8, width), { color: c, compactTarget: comp.target }));

  const burnParts = [];
  const activeGrowth = snap.growth?.models?.[0];
  if (activeGrowth?.perTurn > 0) burnParts.push(`+${fmtTok(activeGrowth.perTurn)}/t`);
  if (comp.turnsLeft) burnParts.push(`~${comp.turnsLeft.turns}t to ${comp.countdownKind === 'compact' ? 'compact' : 'full'}`);
  if (comp.label) {
    const cCol = comp.status === 'compact_ready' ? ANSI.red : comp.urgent ? ANSI.yellow : ANSI.dim;
    burnParts.push(paint(comp.label, cCol, c));
  }
  if (burnParts.length) lines.push(truncateVisible(burnParts.join(' · '), width));

  const dw = snap.deadWeight || {};
  const deadTotal = Number(dw.totalTokens) || 0;
  if (deadTotal > 0) {
    const arrow = state.wasteExpanded ? '▾' : '▸';
    lines.push(
      truncateVisible(
        paint(
          `${arrow} Reclaimable: ${fmtTok(deadTotal)} (${dw.staleCount || 0} stale, ${dw.duplicateCount || 0} dup) [w]`,
          ANSI.yellow,
          c,
        ),
        width,
      ),
    );
    if (state.wasteExpanded) {
      for (const item of (dw.topItems || []).slice(0, 4)) {
        lines.push(truncateVisible(`  ${paint(fmtTok(item.tokens), ANSI.dim, c)} ${sanitizeTerminalText(item.label)} (${sanitizeTerminalText(item.reason)})`, width));
      }
    }
  }

  lines.push('');
  lines.push(sectionTitle('Breakdown', `${snap.turnCount || 0} turns`, width, c));
  const sorted = CATEGORIES.map((cat) => ({
    ...cat,
    tokens: Number(snap.breakdown?.[cat.key]) || 0,
  }))
    .filter((cat) => cat.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  const barW = width >= 44 ? 10 : 6;
  for (const cat of sorted) {
    const share = ctx > 0 ? cat.tokens / ctx : 0;
    const filled = Math.min(barW, Math.max(share > 0 ? 1 : 0, Math.round(share * barW)));
    const miniBar = paint('█'.repeat(filled), ANSI.fg256(cat.color256), c) + paint('░'.repeat(barW - filled), ANSI.gray, c);
    const left = `${paint('●', ANSI.fg256(cat.color256), c)} ${padVisible(cat.label, 13)} ${miniBar}`;
    const right = `${fmtTok(cat.tokens)} ${fmtPct(share)}`;
    const gap = Math.max(1, width - visibleLen(left) - visibleLen(right));
    lines.push(truncateVisible(`${left}${' '.repeat(gap)}${right}`, width));
  }
  const freeTok = Math.max(0, limit - ctx);
  lines.push(kvRow('  Free space', `${fmtTok(freeTok)} ${fmtPct(limit > 0 ? freeTok / limit : 0)}`, width, c, ANSI.dim));

  return lines;
}

/**
 * @param {TuiState} state
 * @param {number} width
 * @param {number} nowMs
 * @returns {string[]}
 */
function renderOverviewRight(state, width, nowMs) {
  const c = state.color;
  const snap = state.snapshot;
  const lines = [];

  // Cache section
  const warmth = evaluateCacheWarmth(snap, nowMs);
  const dotColor = warmth.state === 'warm' ? ANSI.green : warmth.state === 'expiring' ? ANSI.yellow : ANSI.red;
  lines.push(sectionTitle('Cache', `${fmtPct(snap.cache?.cacheRate || 0)} cached`, width, c));
  lines.push(kvRow('Status', `${paint('●', dotColor, c)} ${warmth.label}`, width, c));
  lines.push(kvRow('TTL', describeTtl(snap.cache?.ttl), width, c));
  lines.push(kvRow('Cached / New', `${fmtTok(snap.cache?.cachedPrefix || 0)} / ${fmtTok(snap.cache?.newInput || 0)}`, width, c));

  const busts = snap.cache?.busts || {};
  const bustsTotal =
    (busts.ttlExpired || 0) +
    (busts.likelyTtlExpired || 0) +
    (busts.evicted || 0) +
    (busts.unknown || 0) +
    (busts.prefixMutated || 0);
  if (bustsTotal > 0) {
    lines.push(kvRow('Cache drops', `${bustsTotal} (-${fmtTok(busts.wastedTokens || 0)})`, width, c, ANSI.red));
  }

  // Cost & Quota section
  const cost = snap.cost || {};
  lines.push('');
  lines.push(sectionTitle('Cost & Output', cost.total > 0 ? fmtUsd(cost.total, cost.estimated) : '', width, c));
  if (cost.pricingProblem) lines.push(truncateVisible(paint(sanitizeTerminalText(cost.pricingProblem), ANSI.yellow, c), width));
  if (cost.saved > 0) lines.push(kvRow('Cache savings', fmtUsd(cost.saved, cost.estimated), width, c, ANSI.green));
  if (cost.delegation?.saved > 0) {
    lines.push(kvRow('Orchestrator saved', fmtUsd(cost.delegation.saved, cost.estimated), width, c, ANSI.green));
  }
  const activeModel = snap.rawModel || snap.modelName || '';
  const cachedUsage = getCachedAccountUsage();
  let q = null;
  if (cachedUsage && activeModel) {
    q = quotaBalanceForModel(cachedUsage, activeModel, nowMs);
  } else if (cost.quota) {
    if (!activeModel || !cost.quota.group || cost.quota.group === quotaGroupForModel(activeModel)) {
      q = cost.quota;
    }
  }
  if (q) {
    const unexpired = (/** @type {{ remainingFraction?: unknown, resetTimeMs?: number } | null | undefined} */ win) => {
      if (!win || typeof win.remainingFraction !== 'number' || !Number.isFinite(win.remainingFraction)) return null;
      if (Number.isFinite(win.resetTimeMs) && win.resetTimeMs <= nowMs) return null;
      return win.remainingFraction;
    };
    const parts = [];
    const r5 = unexpired(q.fiveHour);
    const rw = unexpired(q.weekly);
    if (r5 != null) parts.push(`5h ${Math.round(r5 * 100)}%`);
    if (rw != null) parts.push(`wk ${Math.round(rw * 100)}%`);
    if (parts.length) lines.push(kvRow(`Quota (${q.groupName || 'model'})`, parts.join(' · '), width, c));
  }
  lines.push(kvRow('Output (last/total)', `${fmtTok(snap.cache?.lastOutput || 0)} / ${fmtTok(snap.cache?.totalOutput || 0)}`, width, c));

  // Subagents section
  const sub = snap.subagents;
  if (sub && sub.count > 0) {
    lines.push('');
    const arrow = state.subagentsExpanded ? '▾' : '▸';
    lines.push(sectionTitle(`${arrow} Subagents [u]`, `${sub.count} · ${fmtTok(sub.totalTokens)}`, width, c));
    lines.push(kvRow('Cache / Cost', `${fmtPct(sub.cacheRate || 0)} · ${fmtUsd(sub.cost || 0, sub.costEstimated)}`, width, c));
    if (state.subagentsExpanded) {
      for (const it of (sub.items || []).slice(0, 5)) {
        const flags = [it.heavyStart ? 'heavy' : '', it.longRun ? 'long' : ''].filter(Boolean).join(',');
        const tag = flags ? ` [${flags}]` : '';
        lines.push(truncateVisible(`  ${sanitizeTerminalText(it.role || 'sub')} (${it.turns}t, ${fmtTok(it.peakContext)})${tag}`, width));
      }
    }
  }

  return lines;
}

/**
 * @param {string[]} rows
 * @param {'overviewScroll' | 'historyScroll' | 'cacheScroll'} scrollKey
 * @param {TuiState} state
 * @param {number} width
 * @param {number} height
 * @returns {string[]}
 */
function sliceScrollableRows(rows, scrollKey, state, width, height) {
  if (rows.length <= height) {
    state[scrollKey] = 0;
    return rows;
  }
  const viewH = height >= 2 ? height - 1 : height;
  const maxScroll = Math.max(0, rows.length - viewH);
  const scroll = Math.max(0, Math.min(state[scrollKey] || 0, maxScroll));
  state[scrollKey] = scroll;
  const slice = rows.slice(scroll, scroll + viewH);
  if (height >= 2) {
    const above = scroll > 0 ? `↑ ${scroll} above` : '';
    const below = scroll < maxScroll ? `↓ ${maxScroll - scroll} more` : '';
    const hint = [above, below, 'j/k or ↑↓ scroll'].filter(Boolean).join(' · ');
    slice.push(paint(truncateVisible(hint, width), ANSI.dim, state.color));
  }
  return slice;
}

/**
 * @param {TuiState} state
 * @param {number} width
 * @param {number} height
 * @param {number} nowMs
 * @returns {string[]}
 */
function renderOverviewTab(state, width, height, nowMs) {
  let allRows;
  if (width >= 96) {
    const gap = 3;
    const leftW = Math.floor((width - gap) / 2);
    const rightW = width - gap - leftW;
    const left = renderOverviewLeft(state, leftW, nowMs);
    const right = renderOverviewRight(state, rightW, nowMs);
    allRows = [];
    const totalLen = Math.max(left.length, right.length);
    for (let i = 0; i < totalLen; i += 1) {
      const l = padVisible(left[i] || '', leftW);
      const r = padVisible(right[i] || '', rightW);
      allRows.push(`${l} ${paint('│', ANSI.gray, state.color)} ${r}`);
    }
  } else {
    const left = renderOverviewLeft(state, width, nowMs);
    const right = renderOverviewRight(state, width, nowMs);
    allRows = [...left, '', ...right];
  }
  return sliceScrollableRows(allRows, 'overviewScroll', state, width, height);
}

/**
 * @param {TuiState} state
 * @param {number} width
 * @param {number} height
 * @returns {string[]}
 */
function renderHistoryTab(state, width, height) {
  const c = state.color;
  const snap = state.snapshot;
  const turns = visibleHistoryTurns(state);
  const models = historyModels(state);
  const lines = [];

  const filterLabel = state.historyModelFilter ? `Model: ${state.historyModelFilter} [m]` : models.length > 1 ? 'All models [m]' : `${turns.length} turns`;
  lines.push(sectionTitle('Turn history', filterLabel, width, c));

  if (turns.length === 0) {
    lines.push(paint('No recorded turns yet.', ANSI.dim, c));
    return lines;
  }

  const selIdx = state.selectedTurnIdx == null ? turns.length - 1 : Math.max(0, Math.min(state.selectedTurnIdx, turns.length - 1));
  const chartHeight = height >= 20 ? 6 : 4;
  const plotW = Math.max(8, width - 7);
  const limit = resolveLimit(snap, state.cliConfig.limit);
  const maxVal = Math.max(1, limit, ...turns.map((t) => Number(t.contextTokens) || 0));
  const compTarget = evaluateCompaction(snap, limit, state.cliConfig.compactAt).target;
  const compRow = compTarget ? Math.max(0, Math.min(chartHeight - 1, chartHeight - 1 - Math.round((compTarget / maxVal) * (chartHeight - 1)))) : -1;

  // Sample turns across plotW columns
  const colsData = [];
  for (let x = 0; x < plotW; x += 1) {
    const tIdx = turns.length === 1 ? 0 : Math.round((x / Math.max(1, plotW - 1)) * (turns.length - 1));
    colsData.push({ turn: turns[tIdx], idx: tIdx });
  }
  const selCol = turns.length === 1 ? 0 : Math.round((selIdx / Math.max(1, turns.length - 1)) * (plotW - 1));

  for (let r = 0; r < chartHeight; r += 1) {
    const yLabel = r === 0 ? padVisible(fmtLimit(maxVal), 6, 'right') : r === chartHeight - 1 ? padVisible('0', 6, 'right') : '      ';
    let rowStr = `${paint(yLabel, ANSI.dim, c)} `;
    for (let x = 0; x < plotW; x += 1) {
      const { turn } = colsData[x];
      const frac = Math.min(1, Math.max(0, (Number(turn.contextTokens) || 0) / maxVal));
      const barTopRow = chartHeight - 1 - Math.round(frac * (chartHeight - 1));
      const mIdx = Math.max(0, models.indexOf(turn.modelName || turn.model));
      const mColor = ANSI.fg256(MODEL_COLORS[mIdx % MODEL_COLORS.length]);
      if (r >= barTopRow) {
        const ch = x === selCol ? '█' : '▓';
        rowStr += paint(ch, x === selCol ? ANSI.bold + mColor : mColor, c);
      } else if (r === compRow) {
        rowStr += paint('─', ANSI.yellow, c);
      } else {
        rowStr += ' ';
      }
    }
    lines.push(truncateVisible(rowStr, width));
  }

  // Event markers row
  let markerRow = '       ';
  for (let x = 0; x < plotW; x += 1) {
    const { turn } = colsData[x];
    if (x === selCol) markerRow += paint('▲', ANSI.bold, c);
    else if (turn.compacted) markerRow += paint('c', ANSI.cyan, c);
    else if (CACHE_DROP_EVENTS.has(turn.cacheEvent)) markerRow += paint('×', ANSI.red, c);
    else markerRow += ' ';
  }
  lines.push(truncateVisible(markerRow, width));

  // Selected turn inspector
  const t = turns[selIdx];
  const deltaNum = Number(t.deltaTokens) || 0;
  const deltaStr = deltaNum ? ` (${deltaNum > 0 ? '+' : '-'}${fmtTok(Math.abs(deltaNum))})` : '';
  if (t.isCheckpoint) {
    lines.push(
      truncateVisible(
        paint(`Compaction checkpoint · ~${fmtTok(t.contextTokens)}${deltaStr} (estimated)`, ANSI.bold, c),
        width,
      ),
    );
  } else {
    lines.push(
      truncateVisible(
        paint(`Turn ${t.turn} · ${sanitizeTerminalText(t.modelName || t.model || 'model')} · ${fmtTok(t.contextTokens)}${deltaStr}`, ANSI.bold, c),
        width,
      ),
    );
    lines.push(
      truncateVisible(
        `Cache ${fmtPct(t.cacheRate || 0)} (${fmtTok(t.cacheReadTokens || 0)} hit / ${fmtTok(t.newInputTokens || 0)} new) · Out ${fmtTok(t.outputTokens || 0)}`,
        width,
      ),
    );
  }
  if (t.cacheEvent) {
    if (CACHE_DROP_EVENTS.has(t.cacheEvent)) {
      lines.push(truncateVisible(paint(`Cache bust: ${describeCacheEvent(t)} (-${fmtTok(t.missedCacheTokens || 0)})`, ANSI.red, c), width));
    } else {
      lines.push(truncateVisible(paint(`Event: ${describeCacheEvent(t)}`, ANSI.cyan, c), width));
    }
  }
  const roi = t.compaction || t.compactionRoi;
  if (t.compacted && roi) {
    const before = Number(roi.beforeTokens ?? roi.before) || 0;
    const after = Number(roi.afterTokens ?? roi.after) || 0;
    const dropPct = Number.isFinite(roi.dropPct) ? Math.round(roi.dropPct) : before > 0 ? Math.round(((before - after) / before) * 100) : 0;
    const reReadCount = Number(roi.reReadFiles ?? roi.rereadCount) || 0;
    const reReadTok = Number(roi.reReadTokens ?? roi.rereadTokens) || 0;
    const roiText = t.isCheckpoint
      ? `Compaction ROI (estimated): ${fmtTok(before)} -> ${fmtTok(after)} (-${dropPct}%)`
      : `Compaction ROI: ${fmtTok(before)} -> ${fmtTok(after)} (-${dropPct}%) · ${reReadCount} re-reads (+${fmtTok(reReadTok)})`;
    lines.push(truncateVisible(paint(roiText, ANSI.cyan, c), width));
  }

  // Top context hogs
  lines.push('');
  const hogs = (snap.topHogs || []).slice(0, 8);
  lines.push(sectionTitle('Top context hogs', `${hogs.length}`, width, c));
  for (const h of hogs) {
    const cat = CATEGORY_BY_KEY[h.category];
    const badge = paint(padVisible(cat?.shortLabel || h.category || 'item', 6), cat ? ANSI.fg256(cat.color256) : ANSI.dim, c);
    const tok = padVisible(fmtTok(h.tokens), 6, 'right');
    lines.push(truncateVisible(`${badge} ${tok}  ${sanitizeTerminalText(h.label)}`, width));
  }

  return sliceScrollableRows(lines, 'historyScroll', state, width, height);
}

/**
 * @param {TuiState} state
 * @param {number} width
 * @param {number} height
 * @returns {string[]}
 */
function renderCacheTab(state, width, height) {
  const c = state.color;
  const models = cacheModelList(state);
  const lines = [];

  const active = models[state.cacheModelIdx] || models[0];
  const modelMeta = models.length > 1 ? `${active?.modelName || 'Model'} [m]` : active?.modelName || '';
  lines.push(sectionTitle('Cache survival', modelMeta, width, c));

  const surv = active?.survival || state.snapshot?.cache?.survival;
  const bins = surv?.bins || [];
  if (bins.length === 0) {
    lines.push(paint('No cache survival observations yet.', ANSI.dim, c));
    return lines;
  }

  const selIdx = Math.max(0, Math.min(state.selectedBinIdx, bins.length - 1));
  const barW = Math.max(8, Math.min(28, width - 26));
  for (let i = 0; i < bins.length; i += 1) {
    const b = bins[i];
    const selected = i === selIdx;
    const prefix = selected ? paint('▸', ANSI.bold, c) : ' ';
    const label = padVisible(b.label || b.id, 6, 'right');
    const rate = b.rate;
    const filled = rate == null ? 0 : Math.round(rate * barW);
    const barColor = rate == null ? ANSI.gray : rate >= 0.7 ? ANSI.green : rate >= 0.35 ? ANSI.yellow : ANSI.red;
    const bar = paint('█'.repeat(filled), barColor, c) + paint('░'.repeat(barW - filled), ANSI.gray, c);
    const stat = rate == null ? paint('  -  (0)', ANSI.dim, c) : `${padVisible(fmtPct(rate), 4, 'right')} (${b.hits}/${b.total})`;
    lines.push(truncateVisible(`${prefix} ${label} ${bar} ${stat}`, width));
  }

  const sb = bins[selIdx];
  lines.push('');
  lines.push(
    truncateVisible(
      paint(
        `Bin ${sb.label || sb.id}: ${sb.total > 0 ? `${fmtPct(sb.rate)} (${sb.hits} hits / ${sb.misses} misses)` : 'no calls'}`,
        ANSI.bold,
        c,
      ),
      width,
    ),
  );

  lines.push('');
  lines.push(sectionTitle('Forensics', `${surv.totalCalls || 0} calls`, width, c));
  lines.push(kvRow('Learned TTL', describeTtl(active?.ttl || state.snapshot?.cache?.ttl), width, c));
  if (surv.longestHit) {
    lines.push(kvRow('Longest warm hit', `${fmtDuration(surv.longestHit.gapMs)} (${fmtPct(surv.longestHit.retention)})`, width, c, ANSI.green));
  }
  if (surv.selfEvictions?.count > 0) {
    lines.push(
      kvRow(
        'Self-evictions',
        `${surv.selfEvictions.count} (-${fmtTok(surv.selfEvictions.wastedTokens)})`,
        width,
        c,
        ANSI.yellow,
      ),
    );
  }
  if (surv.effortSwitches?.count > 0) {
    lines.push(
      kvRow(
        'Effort switches',
        `${surv.effortSwitches.count} (${surv.effortSwitches.missedCount} missed)`,
        width,
        c,
        ANSI.yellow,
      ),
    );
  }
  const causes = Object.entries(state.snapshot?.cache?.busts?.causes || {}).sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (causes.length > 0) {
    lines.push(kvRow('Top bust causes', causes.map(([k, v]) => `${k} (${v})`).join(', '), width, c));
  }

  return sliceScrollableRows(lines, 'cacheScroll', state, width, height);
}

/**
 * @param {TuiState} state
 * @param {number} width
 * @param {number} height
 * @returns {string[]}
 */
function renderSettingsTab(state, width, height) {
  const c = state.color;
  const showDesc = width >= 52 && height >= 19;
  const rows = [];
  rows.push({ line: sectionTitle('Display settings', 'shared with /statusline', width, c), cursor: -1 });

  const displayRows = [
    { label: 'Context ceiling', value: formatPresetLabel('limit', state.cliConfig.limit) },
    { label: 'Compact alert', value: formatPresetLabel('compact', state.cliConfig.compactAt) },
    { label: 'Cache TTL', value: formatPresetLabel('ttl', state.cliConfig.ttl) },
  ];
  for (let i = 0; i < displayRows.length; i += 1) {
    const active = state.settingsCursor === i;
    const ptr = active ? paint('▸', ANSI.bold, c) : ' ';
    const val = `< ${displayRows[i].value} >`;
    rows.push({
      line: kvRow(`${ptr} ${displayRows[i].label}`, val, width, c, active ? ANSI.bold + ANSI.cyan : ''),
      cursor: i,
    });
  }

  const enabledCount = BETA_ITEMS.filter((b) => state.betaConfig[b.flag]).length;
  rows.push({ line: '', cursor: -1 });
  rows.push({ line: sectionTitle('Beta features (opt-in)', `${enabledCount}/${BETA_ITEMS.length}`, width, c), cursor: -1 });

  for (let i = 0; i < BETA_ITEMS.length; i += 1) {
    const item = BETA_ITEMS[i];
    const rowIdx = 3 + i;
    const active = state.settingsCursor === rowIdx;
    const checked = Boolean(state.betaConfig[item.flag]);
    const ptr = active ? paint('▸', ANSI.bold, c) : ' ';
    const box = checked ? paint('[x]', ANSI.green, c) : paint('[ ]', ANSI.dim, c);
    const name = active ? paint(item.label, ANSI.bold, c) : item.label;
    rows.push({
      line: truncateVisible(`${ptr} ${box} ${name} ${paint(`(${item.hook})`, ANSI.dim, c)}`, width),
      cursor: rowIdx,
    });
    if (showDesc) {
      rows.push({ line: truncateVisible(`      ${paint(item.desc, ANSI.dim, c)}`, width), cursor: rowIdx });
    }
  }

  if (rows.length <= height) return rows.map((r) => r.line);

  // Scroll window to keep the active settingsCursor row visible on short terminals.
  const activeIdx = rows.findIndex((r) => r.cursor === state.settingsCursor);
  const start = Math.max(0, Math.min(rows.length - height, Math.max(0, activeIdx - Math.floor(height / 2))));
  return rows.slice(start, start + height).map((r) => r.line);
}

/**
 * @param {string} title
 * @param {string[]} bodyLines
 * @param {number} cols
 * @param {number} bodyHeight
 * @param {boolean} color
 * @param {number} [activeIdx]
 */
function renderOverlayBox(title, bodyLines, cols, bodyHeight, color, activeIdx = 0) {
  const boxW = Math.min(cols - 2, Math.max(36, Math.min(68, cols - 4)));
  const innerW = boxW - 2;
  const maxBody = Math.max(1, bodyHeight - 2);
  let start = 0;
  if (bodyLines.length > maxBody && activeIdx >= 0) {
    start = Math.max(0, Math.min(bodyLines.length - maxBody, activeIdx - Math.floor(maxBody / 2)));
  }
  const clipped = bodyLines.slice(start, start + maxBody);
  const top = `┌─ ${truncateVisible(title, innerW - 3)} ${'─'.repeat(Math.max(0, innerW - visibleLen(title) - 3))}┐`;
  const bottom = `└${'─'.repeat(innerW)}┘`;
  const out = [paint(truncateVisible(top, boxW), ANSI.cyan, color)];
  for (const line of clipped) {
    out.push(`${paint('│', ANSI.cyan, color)}${padVisible(line, innerW)}${paint('│', ANSI.cyan, color)}`);
  }
  out.push(paint(truncateVisible(bottom, boxW), ANSI.cyan, color));
  return out;
}

/** The most expensive sessions of the picked day, or of all days. @param {TuiState} state */
function costSessions(state) {
  const { spending, costDay } = state;
  return (costDay > 0 ? spending?.days[costDay - 1]?.sessions : spending?.sessions) || [];
}

/**
 * The cost overlay's lines, and which of them holds the cursor.
 * @param {TuiState} state
 * @returns {{ items: string[], activeIdx: number }}
 */
function renderCostItems(state) {
  const c = state.color;
  const { spending, costDay } = state;
  if (!spending) return { items: ['Reading past sessions…'], activeIdx: 0 };
  const { days, estimated, total } = spending;
  const max = Math.max(...days.map((d) => d.cost));
  if (!(max > 0)) return { items: [`No cost in the last ${days.length} days.`], activeIdx: 0 };
  const dateOf = (/** @type {string} */ date) => {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };
  const bars = days.map((d, i) => {
    const bar = d.cost > 0 ? COST_BARS[Math.min(COST_BARS.length - 1, Math.floor((d.cost / max) * COST_BARS.length))] : '·';
    return paint(bar, i === costDay - 1 ? `${ANSI.bold}${ANSI.cyan}` : ANSI.dim, c);
  });
  const day = days[costDay - 1];
  const picked = day ? `${dateOf(day.date)}: ${fmtUsd(day.cost, estimated)}` : `Last ${days.length} days: ${fmtUsd(total, estimated)}`;
  const items = [` ${bars.join(' ')}`];
  if (day) items.push(` ${'  '.repeat(costDay - 1)}${paint('▲', ANSI.bold, c)}`);
  items.push(` ${paint(picked, ANSI.bold, c)}`);
  const firstSession = items.length;
  costSessions(state).forEach((s, i) => {
    const ptr = state.costCursor === i ? paint('▸', ANSI.bold, c) : ' ';
    items.push(`${ptr} ${padVisible(fmtUsd(s.cost, estimated), 10, 'right')}  ${sanitizeTerminalText(s.title) || s.id.slice(0, 8)}`);
  });
  return { items, activeIdx: firstSession + state.costCursor };
}

/** @type {Record<string, string[]>} */
const TAB_HINTS = {
  overview: ['↑↓ scroll', 'w waste', 'u subagents'],
  history: ['←→ scrub', '↑↓ scroll', 'm model'],
  cache: ['←→ bin', '↑↓ scroll', 'm model'],
  settings: ['↑↓ select', 'Space toggle'],
};

/**
 * The keys in the footer. In a narrow terminal the least needed go first, so
 * the way to help and out of the view stays on screen.
 * @param {string} tab
 * @param {number} width
 */
function footerHints(tab, width) {
  const own = TAB_HINTS[tab] || [];
  let hints = ['1-4 tabs', ...own, 's sessions', 'c cost', '? help', 'r refresh', 'q quit'];
  for (const drop of ['r refresh', '↑↓ scroll', 'c cost', 's sessions', ...[...own].reverse()]) {
    if (visibleLen(hints.join(' · ')) <= width) break;
    hints = hints.filter((h) => h !== drop);
  }
  return hints.join(' · ');
}

/**
 * @param {TuiState} state
 * @param {number} [cols]
 * @param {number} [rows]
 * @param {{ nowMs?: number }} [options]
 * @returns {string[]}
 */
export function renderFrame(state, cols = 80, rows = 28, { nowMs = Date.now() } = {}) {
  const rawW = Math.max(1, Math.floor(Number(cols) || 80));
  const rawH = Math.max(1, Math.floor(Number(rows) || 28));
  const c = state.color;
  const snap = state.snapshot;

  if (rawW < 30 || rawH < 12) {
    const compact = [];
    if (snap?.hasData) {
      const limit = resolveLimit(snap, state.cliConfig.limit);
      const ctx = Number(snap.currentContext) || 0;
      const pct = limit > 0 ? Math.round((ctx / limit) * 100) : 0;
      compact.push(padVisible(paint(`${pct}% ${fmtTok(ctx)}/${fmtLimit(limit)}`, ANSI.bold, c), rawW));
      if (rawH >= 2) {
        compact.push(padVisible(`Cache ${fmtPct(snap.cache?.cacheRate || 0)}`, rawW));
      }
    } else {
      compact.push(padVisible(paint('Context (waiting)', ANSI.bold, c), rawW));
      if (rawH >= 2) compact.push(padVisible(paint('Resize >= 30x12', ANSI.dim, c), rawW));
    }
    while (compact.length < rawH) {
      if (compact.length === rawH - 1 && rawH >= 3) {
        compact.push(padVisible(paint('Resize >= 30x12 · q quit', ANSI.dim, c), rawW));
      } else {
        compact.push(padVisible('', rawW));
      }
    }
    return compact.slice(0, rawH);
  }

  const w = rawW;
  const h = rawH;

  // Header row 1
  const modeBadge =
    state.followSource === 'pinned' || state.pinnedConvId
      ? paint('PIN', ANSI.yellow, c)
      : state.followSource === 'beacon-cwd' || state.followSource === 'beacon-recent'
        ? paint('AUTO·CLI', ANSI.green, c)
        : paint('AUTO', ANSI.cyan, c);
  const titleText = w < 64 ? 'Context' : 'Context Intelligence';
  const titlePart = paint(titleText, ANSI.bold, c);
  const modelPart = snap?.modelName ? ` · ${sanitizeTerminalText(snap.modelName)}` : '';
  const sessionPart = state.sessionTitle ? ` · ${sanitizeTerminalText(state.sessionTitle)}` : '';
  const header1 = padVisible(`${titlePart} [${modeBadge}]${modelPart}${sessionPart}`, w);

  // Header row 2 (tabs)
  const turnBadge = snap?.turnCount ? ` (${snap.turnCount})` : '';
  const tabDefs = [
    ['overview', '1 Overview'],
    ['history', `2 History${turnBadge}`],
    ['cache', '3 Cache'],
    ['settings', '4 Settings'],
  ];
  const tabBar = tabDefs
    .map(([id, label]) => (state.tab === id ? paint(`[${label}]`, `${ANSI.bold}${ANSI.cyan}`, c) : paint(` ${label} `, ANSI.dim, c)))
    .join(' ');
  const header2 = padVisible(tabBar, w);
  const divider = paint('─'.repeat(w), ANSI.gray, c);

  // Body
  const bodyHeight = Math.max(1, h - 5);
  let bodyLines;
  if (state.overlay === 'sessions') {
    const items = [];
    const autoPtr = state.sessionCursor === 0 ? paint('▸', ANSI.bold, c) : ' ';
    const autoMark = !state.pinnedConvId ? paint('✓', ANSI.green, c) : ' ';
    items.push(`${autoPtr} ${autoMark} Auto (follow CLI beacon / latest)`);
    for (let i = 0; i < state.sessions.length; i += 1) {
      const s = state.sessions[i];
      const ptr = state.sessionCursor === i + 1 ? paint('▸', ANSI.bold, c) : ' ';
      const mark = state.pinnedConvId === s.id ? paint('✓', ANSI.green, c) : ' ';
      const subTag = s.isSubagent ? '[sub] ' : '';
      const label = sanitizeTerminalText(s.title || s.id.slice(0, 8));
      const meta = `${s.appLabel} · ${fmtRelTime(s.mtimeMs, nowMs)} · ${fmtBytes(s.size)}`;
      items.push(`${ptr} ${mark} ${subTag}${label}  ${paint(meta, ANSI.dim, c)}`);
    }
    bodyLines = renderOverlayBox('Select Session (Enter to pick, Esc to close)', items, w, bodyHeight, c, state.sessionCursor);
  } else if (state.overlay === 'cost') {
    const { items, activeIdx } = renderCostItems(state);
    bodyLines = renderOverlayBox('All-session cost (←→ day, Enter to pin, Esc)', items, w, bodyHeight, c, activeIdx);
  } else if (state.overlay === 'help') {
    const helpItems = [
      '1-4 / Tab       Switch tabs (Overview, History, Cache, Settings)',
      'Up/Down/j/k     Scroll tabs / navigate Settings & Sessions',
      'Left/Right/h/l  Scrub turns (History) or bins (Cache) / cycle settings',
      'Home / End      Jump to first / last turn, bin, or Overview edge',
      'w / u           Expand waste / subagents on Overview',
      'm               Cycle model filter on History / Cache',
      's               Open session switcher (Auto or pin any session)',
      'c               Cost of all sessions: Left/Right day, Enter to pin',
      'r               Force refresh',
      'q / Ctrl+C      Quit',
      '',
      'tmux popup tip:',
      'tmux display-popup -E -w 85% -h 85% "node .../cli/tui.mjs"',
    ];
    bodyLines = renderOverlayBox('Keybindings (? or Esc to close)', helpItems, w, bodyHeight, c, 0);
  } else if (state.pinnedConvId && !state.resolvedConvId && state.tab !== 'settings') {
    bodyLines = [
      '',
      padVisible(paint(`Session ${sanitizeTerminalText(state.pinnedConvId)} was not found.`, ANSI.bold, c), w, 'center'),
      padVisible(paint('Press [s] to select a session or go back to Auto.', ANSI.dim, c), w, 'center'),
    ];
  } else if (!snap?.hasData && state.tab !== 'settings') {
    bodyLines = [
      '',
      padVisible(paint('Waiting for Antigravity session data...', ANSI.bold, c), w, 'center'),
      padVisible(paint('Start agy or press [s] to select a session, [4] for Settings.', ANSI.dim, c), w, 'center'),
    ];
  } else if (state.tab === 'overview') {
    bodyLines = renderOverviewTab(state, w, bodyHeight, nowMs);
  } else if (state.tab === 'history') {
    bodyLines = renderHistoryTab(state, w, bodyHeight);
  } else if (state.tab === 'cache') {
    bodyLines = renderCacheTab(state, w, bodyHeight);
  } else {
    bodyLines = renderSettingsTab(state, w, bodyHeight);
  }

  const paddedBody = [];
  for (let i = 0; i < bodyHeight; i += 1) {
    paddedBody.push(padVisible(bodyLines[i] || '', w));
  }

  const cleanFlash = sanitizeTerminalText(state.statusFlash || '');
  const flash = cleanFlash ? `${paint(cleanFlash, ANSI.green, c)} · ` : '';
  const footer = padVisible(`${flash}${paint(footerHints(state.tab, w - visibleLen(flash)), ANSI.dim, c)}`, w);

  return [header1, header2, divider, ...paddedBody, divider, footer];
}

if (isDirectEntrypoint(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n${usageText()}\n`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(`${usageText()}\n`);
    process.exit(0);
  }

  const state = createInitialState(opts, {
    cliConfig: loadCliConfig(),
    betaConfig: loadBetaConfig(),
  });
  pollSnapshot(state, { appDataDirs: opts.appDataDirs, app: opts.app, force: true });

  if (opts.once) {
    const cols = process.stdout.columns || Number(process.env.COLUMNS) || 100;
    const rows = process.stdout.rows || Number(process.env.LINES) || 30;
    process.stdout.write(`${renderFrame(state, cols, rows).join('\n')}\n`);
    process.exit(0);
  }

  let closed = false;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {ReturnType<typeof createKeyReader> | null} */
  let keyReader = null;

  const draw = () => {
    if (closed) return;
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 28;
    const frame = renderFrame(state, cols, rows).join('\n');
    process.stdout.write(`\x1b[H${frame}`);
  };

  // Reads in batches with a pause between, so keys stay responsive, and stops
  // once the overlay is closed.
  /** @type {NodeJS.Timeout | undefined} */
  let costTimer;
  const readCost = () => {
    if (closed || state.overlay !== 'cost') return;
    const data = readDailySpending({ appDataDirs: resolveAppDataDirs({ appDataDirs: opts.appDataDirs, app: opts.app }), budgetMs: COST_BATCH_MS });
    if (data.pending > 0) {
      costTimer = setTimeout(readCost, 10);
      return;
    }
    state.spending = data;
    state.costCursor = Math.max(0, Math.min(state.costCursor, costSessions(state).length - 1));
    draw();
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    keyReader?.dispose();
    try {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
        process.stdin.setRawMode(false);
      }
      process.stdin.pause();
    } catch {
      // Ignore TTY teardown errors.
    }
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  };

  // Before switching screens: a signal that arrives while the first frame is
  // drawing must still restore the terminal.
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  process.stdout.write('\x1b[?1049h\x1b[?25l');
  draw();

  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();

  keyReader = createKeyReader((batch) => {
    let render = false;
    for (const raw of batch) {
      const out = handleKey(state, decodeKey(raw), {
        onSaveCliConfig: (cfg) => saveCliConfig(cfg),
        onSaveBetaConfig: (patch) => saveBetaConfig(patch),
        onRefreshSessions: () => refreshSessionList(state, { appDataDirs: opts.appDataDirs, app: opts.app }),
        onReadCost: () => {
          clearTimeout(costTimer);
          costTimer = setTimeout(readCost, 0);
        },
      });
      if (out.quit) {
        cleanup();
        process.exit(0);
      }
      if (out.needsRefresh) {
        pollSnapshot(state, { appDataDirs: opts.appDataDirs, app: opts.app, force: true });
      }
      render ||= out.needsRender;
    }
    if (render) draw();
  });
  process.stdin.on('data', (chunk) => keyReader?.push(chunk));

  process.stdout.on('resize', draw);

  timer = setInterval(() => {
    pollSnapshot(state, { appDataDirs: opts.appDataDirs, app: opts.app });
    draw();
  }, opts.interval);
}
