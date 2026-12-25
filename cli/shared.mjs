// @ts-check
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { effectiveContextLimit } from '../sidecars/context_monitor/parser/models.mjs';
import {
  applyManualTtl,
  predictCacheWarmProbability,
} from '../sidecars/context_monitor/parser/prompt-cache.mjs';
import { findAppDataDirs } from '../sidecars/context_monitor/parser/platform.mjs';
import {
  clampCompactionPlan,
  estimateTurnsToTarget,
} from '../sidecars/context_monitor/parser/compaction.mjs';
import { BETA_FLAGS } from '../sidecars/context_monitor/parser/beta.mjs';

export { applyManualTtl };

export const DEFAULT_TTL_MS = 300_000;

export const LIMIT_PRESETS = ['auto', '128000', '200000', '256000', '400000', '512000', '1000000', '2000000'];
export const COMPACT_PRESETS = [
  'auto',
  'off',
  '128000',
  '150000',
  '200000',
  '250000',
  '400000',
  '512000',
  'pct:75',
  'pct:80',
  'pct:85',
];
export const TTL_PRESETS = ['auto', '300000', '600000', '900000', '1800000', '3600000'];

const LIMIT_SET = new Set(LIMIT_PRESETS);
const COMPACT_SET = new Set(COMPACT_PRESETS);
const TTL_SET = new Set(TTL_PRESETS);

export const CATEGORIES = [
  { key: 'files', label: 'Files', shortLabel: 'Files', color256: 69 },
  { key: 'skills', label: 'Skills', shortLabel: 'Skills', color256: 135 },
  { key: 'terminal', label: 'Terminal', shortLabel: 'Term', color256: 38 },
  { key: 'web', label: 'Web', shortLabel: 'Web', color256: 37 },
  { key: 'mcpTools', label: 'MCP tools', shortLabel: 'MCP', color256: 141 },
  { key: 'systemPrompt', label: 'System prompt', shortLabel: 'Sys', color256: 77 },
  { key: 'summary', label: 'Summary', shortLabel: 'Sum', color256: 105 },
  { key: 'thinking', label: 'Thinking', shortLabel: 'Think', color256: 208 },
  { key: 'assistant', label: 'Assistant', shortLabel: 'Asst', color256: 205 },
  { key: 'userMessages', label: 'User messages', shortLabel: 'User', color256: 220 },
];

export const CATEGORY_BY_KEY = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));

/** @type {Record<string, { label: string, hook: string, desc: string }>} */
const BETA_META = {
  compactionNudge: {
    label: 'Compaction nudge',
    hook: 'PreInvocation',
    desc: 'Nudge agent to wrap up and suggest /compact when compact-ready.',
  },
  duplicateReadGuard: {
    label: 'Duplicate read guard',
    hook: 'PreToolUse',
    desc: 'Block unchanged re-reads still in context once; retry goes through.',
  },
  runawayOutputAlert: {
    label: 'Runaway output alert',
    hook: 'PreInvocation',
    desc: 'Nudge toward filtered/paged output after a 25K+ token tool step.',
  },
  heavyContextSubagentNudge: {
    label: 'Heavy-context subagent nudge',
    hook: 'PreInvocation',
    desc: 'Suggest delegating research at 150K+ context growing 5K+/turn.',
  },
  quotaPressureNudge: {
    label: 'Quota pressure nudge',
    hook: 'PreInvocation',
    desc: 'Keep steps lean when active model group has <= 20% 5h/weekly quota.',
  },
  selfInspectionSkill: {
    label: 'Self-inspection CLI',
    hook: 'Skill',
    desc: 'Unlock the context-intelligence skill local CLI.',
  },
};

export const BETA_ITEMS = BETA_FLAGS.map((flag) => ({
  flag,
  ...(BETA_META[flag] || { label: flag, hook: '-', desc: '' }),
}));

/** @type {Record<string, string>} */
const APP_ALIASES = {
  cli: 'antigravity-cli',
  app: 'antigravity',
  ide: 'antigravity-ide',
};

// eslint-disable-next-line no-control-regex -- matches terminal escape sequences on purpose
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex -- strips control characters on purpose
const CTRL_RE = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * @param {unknown} str
 */
export function sanitizeTerminalText(str) {
  return String(str ?? '')
    .replace(ANSI_RE, '')
    .replace(CTRL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @param {number} cp
 */
function isWideCodePoint(cp) {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/**
 * @param {number} cp
 */
function isZeroWidthCodePoint(cp) {
  return (
    cp === 0x200d ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  );
}

/**
 * @param {string} seg
 */
function segmentDisplayWidth(seg) {
  let w = 0;
  for (const ch of seg) {
    const cp = ch.codePointAt(0);
    if (cp == null || isZeroWidthCodePoint(cp)) continue;
    w += isWideCodePoint(cp) ? 2 : 1;
  }
  return w;
}

const GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/**
 * @param {string} text
 * @returns {string[]}
 */
function splitGraphemes(text) {
  if (!GRAPHEME_SEGMENTER) return [...text];
  return [...GRAPHEME_SEGMENTER.segment(text)].map((s) => s.segment);
}

export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  fg256: (/** @type {number} */ n) => `\x1b[38;5;${n}m`,
};

/**
 * @param {unknown} text
 * @param {string | null | undefined} code
 * @param {boolean} [useColor]
 */
export function paint(text, code, useColor = true) {
  const s = String(text ?? '');
  if (!useColor || !code || !s) return s;
  return `${code}${s}${ANSI.reset}`;
}

/**
 * @param {unknown} str
 */
export function stripAnsi(str) {
  return String(str ?? '').replace(ANSI_RE, '');
}

/**
 * @param {unknown} str
 */
export function visibleLen(str) {
  const plain = stripAnsi(str);
  let width = 0;
  for (const seg of splitGraphemes(plain)) {
    width += segmentDisplayWidth(seg);
  }
  return width;
}

/**
 * @param {unknown} str
 * @param {number} maxWidth
 */
export function truncateVisible(str, maxWidth) {
  const limit = Math.max(0, Math.floor(Number(maxWidth) || 0));
  if (limit === 0) return '';
  const raw = String(str ?? '');
  if (visibleLen(raw) <= limit) return raw;

  let out = '';
  let vis = 0;
  let i = 0;
  let sawAnsi = false;
  const target = limit > 1 ? limit - 1 : limit;

  while (i < raw.length && vis < target) {
    if (raw[i] === '\x1b' && raw[i + 1] === '[') {
      const end = raw.indexOf('m', i + 2);
      if (end > i) {
        out += raw.slice(i, end + 1);
        i = end + 1;
        sawAnsi = true;
        continue;
      }
    }
    const nextEsc = raw.indexOf('\x1b', i);
    const chunk = nextEsc === -1 ? raw.slice(i) : raw.slice(i, nextEsc);
    let consumed = 0;
    let stopped = false;
    for (const seg of splitGraphemes(chunk)) {
      const w = segmentDisplayWidth(seg);
      if (vis + w > target) {
        stopped = true;
        break;
      }
      out += seg;
      vis += w;
      consumed += seg.length;
    }
    i += consumed;
    if (stopped) break;
  }
  if (limit > 1) out += '…';
  if (sawAnsi) out += ANSI.reset;
  return out;
}

/**
 * @param {unknown} str
 * @param {number} width
 * @param {'left' | 'right' | 'center'} [align]
 */
export function padVisible(str, width, align = 'left') {
  const target = Math.max(0, Math.floor(Number(width) || 0));
  const clipped = truncateVisible(str, target);
  const gap = Math.max(0, target - visibleLen(clipped));
  if (gap === 0) return clipped;
  const spaces = ' '.repeat(gap);
  if (align === 'right') return spaces + clipped;
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + clipped + ' '.repeat(gap - left);
  }
  return clipped + spaces;
}

/**
 * @param {unknown} n
 */
export function fmtTok(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(v);
}

/**
 * @param {unknown} n
 */
export function fmtLimit(n) {
  const v = Number(n) || 200_000;
  if (v >= 1_000_000) {
    const m = v / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(v / 1_000)}K`;
}

/**
 * @param {unknown} frac
 */
export function fmtPct(frac) {
  const n = Number(frac);
  if (!Number.isFinite(n)) return '0%';
  const pct = n * 100;
  return `${pct >= 10 || pct === 0 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

/**
 * @param {unknown} n
 * @param {boolean} [estimated]
 * @param {string} [approx]
 */
export function fmtUsd(n, estimated = false, approx = '~') {
  const val = Number(n);
  if (!Number.isFinite(val)) return '$0.00';
  const prefix = estimated ? `${approx}$` : '$';
  if (val > 0 && val < 0.01) return `${prefix}${val.toFixed(4)}`;
  return `${prefix}${val.toFixed(2)}`;
}

/**
 * @param {unknown} ms
 */
export function fmtDuration(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m${String(remSec).padStart(2, '0')}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs >= 24) return hrs % 24 > 0 ? `${Math.floor(hrs / 24)}d${hrs % 24}h` : `${hrs / 24}d`;
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h${remMin}m` : `${hrs}h`;
}

/**
 * @param {unknown} ms
 */
export function fmtClock(ms) {
  const totalSec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return m > 0 ? `${h}h${m}m` : `${h}h`;
  }
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}

/**
 * @param {unknown} mtimeMs
 * @param {number} [nowMs]
 */
export function fmtRelTime(mtimeMs, nowMs = Date.now()) {
  const sec = Math.max(0, Math.floor((nowMs - Number(mtimeMs || 0)) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/**
 * @param {unknown} bytes
 */
export function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/**
 * @param {unknown} appName
 */
export function friendlyAppLabel(appName) {
  const key = String(appName || '').toLowerCase();
  if (key === 'antigravity-cli') return 'CLI';
  if (key === 'antigravity') return 'App';
  if (key === 'antigravity-ide') return 'IDE';
  return String(appName || '');
}

/**
 * @param {string | null | undefined} dirPath
 * @param {string} [app]
 */
export function matchesAppFilter(dirPath, app = 'all') {
  const filter = String(app || 'all').trim().toLowerCase();
  if (!filter || filter === 'all') return true;
  if (!dirPath) return false;
  const targetName = APP_ALIASES[filter] || filter;
  return basename(resolve(dirPath)).toLowerCase() === targetName;
}

/**
 * @param {{ appDataDirs?: string[], app?: string, env?: NodeJS.ProcessEnv, home?: string }} [options]
 * @returns {string[]}
 */
export function resolveAppDataDirs({ appDataDirs = [], app = 'all', env = process.env, home = homedir() } = {}) {
  /** @type {string[]} */
  const dirs = [];
  if (appDataDirs.length > 0) {
    for (const d of appDataDirs) {
      const resolved = resolve(d);
      if (!dirs.includes(resolved)) dirs.push(resolved);
    }
  } else {
    for (const d of findAppDataDirs({ env, home })) {
      if (!dirs.includes(d)) dirs.push(d);
    }
  }
  const filter = String(app || 'all').trim().toLowerCase();
  if (!filter || filter === 'all') return dirs;
  const targetName = APP_ALIASES[filter] || filter;
  return dirs.filter((d) => basename(d).toLowerCase() === targetName);
}

/**
 * @param {LooseSnapshot | null | undefined} snap
 * @param {string} [limitSetting]
 */
export function resolveLimit(snap, limitSetting = 'auto') {
  const n = Number(limitSetting);
  if (limitSetting && limitSetting !== 'auto' && Number.isFinite(n) && n > 0) return n;
  return effectiveContextLimit(snap);
}

/**
 * @param {string} [compactSetting]
 * @param {number} [limit]
 * @param {LooseSnapshot | null} [snap]
 */
export function resolveCompactTarget(compactSetting = 'auto', limit = 0, snap = null) {
  const s = String(compactSetting || 'auto');
  if (s === 'off') return null;
  if (s === 'auto') return clampCompactionPlan(snap?.compactionPlan, limit)?.target ?? null;
  if (s.startsWith('pct:')) {
    const pct = Number(s.slice(4));
    return Number.isFinite(pct) && pct > 0 && limit > 0 ? Math.round((limit * pct) / 100) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * @param {LooseSnapshot | null | undefined} snap
 * @param {number} [nowMs]
 */
export function evaluateCacheWarmth(snap, nowMs = Date.now()) {
  const cache = snap?.cache || {};
  const ttl = cache.ttl || null;
  const manualMs = Number(cache.manualTtlMs) || 0;
  const regime = manualMs > 0 ? 'fixed' : ttl?.regime === 'variable' ? 'variable' : 'fixed';
  const ttlMs = manualMs > 0 ? manualMs : Math.max(1, Number(ttl?.ttlMs) || DEFAULT_TTL_MS);

  if (cache.compacted) {
    return { state: 'reset', short: 'reset', label: 'Reset after compact', ttlMs, regime };
  }
  // A first turn that read nothing from cache has just written it: "Warming"
  // while the TTL says it is still warm, then the usual expiring/cold states.
  const firstWrite = (snap?.turnCount || 0) <= 1 && (cache.cachedPrefix || 0) === 0;
  const warming = { state: 'warming', short: 'warming', label: 'Warming', ttlMs, regime };
  const last = Number(cache.lastTurnMs) || 0;
  if (!last) {
    return firstWrite ? warming : { state: 'unknown', short: '', label: 'Unknown', ttlMs, regime };
  }
  const elapsedMs = Math.max(0, nowMs - last);

  if (regime === 'variable') {
    const prob = predictCacheWarmProbability(elapsedMs, ttl);
    const pct = Math.round(prob * 100);
    if (pct >= 70) {
      return firstWrite ? warming : { state: 'warm', short: `~${pct}%`, label: `~${pct}% likely warm`, ttlMs, regime };
    }
    if (pct >= 35) return { state: 'expiring', short: `~${pct}%`, label: `~${pct}% likely warm`, ttlMs, regime };
    return { state: 'cold', short: 'cold', label: `Likely cold (${fmtDuration(elapsedMs)} idle)`, ttlMs, regime };
  }

  const remMs = ttlMs - elapsedMs;
  if (remMs > 0) {
    const warnMs = Math.min(60_000, ttlMs * 0.2);
    if (firstWrite && remMs > warnMs) return warming;
    return {
      state: remMs <= warnMs ? 'expiring' : 'warm',
      short: fmtClock(remMs),
      label: `Warm · ~${fmtClock(remMs)} left`,
      ttlMs,
      regime,
    };
  }
  const pastMs = elapsedMs - ttlMs;
  if (pastMs < 60_000) return { state: 'cold', short: 'cold', label: 'Expired', ttlMs, regime };
  return { state: 'cold', short: 'cold', label: `Cold (${fmtDuration(pastMs)} past TTL)`, ttlMs, regime };
}

/**
 * @param {LooseSnapshot | null | undefined} snap
 * @param {number} limit
 * @param {string} [compactSetting]
 * @param {number} [nowMs]
 */
export function evaluateCompaction(snap, limit, compactSetting = 'auto', nowMs = Date.now()) {
  if (!snap || !snap.hasData) {
    return {
      status: 'unknown',
      label: '',
      target: null,
      countdownKind: null,
      plan: null,
      turnsLeft: null,
      reasons: [],
      urgent: false,
    };
  }
  const s = String(compactSetting || 'auto');
  if (s === 'off') {
    const turnsLeft = snap.compactedPending ? null : estimateTurnsToTarget(snap.growth, limit);
    return {
      status: 'off',
      label: 'Off',
      target: null,
      countdownKind: turnsLeft ? 'full' : null,
      plan: null,
      turnsLeft,
      reasons: [],
      urgent: false,
    };
  }

  const plan = s === 'auto' ? clampCompactionPlan(snap.compactionPlan, limit) : null;
  const target = resolveCompactTarget(s, limit, snap);
  const ctx = Number(snap.currentContext) || 0;
  const belowFloor = Boolean(plan?.floorAboveCap);
  const reached = target != null && ctx >= target && !belowFloor;
  const inBand = plan ? !belowFloor && ctx >= plan.lo : false;
  const warmth = evaluateCacheWarmth(snap, nowMs);
  const reasons = [];
  if (!reached && inBand && !snap.compactedPending) {
    if (Number(snap.cache?.lastTurnMs) > 0 && warmth.state === 'cold') {
      reasons.push('cache cold');
    }
    const dead = Number(snap.deadWeight?.totalTokens) || 0;
    if (ctx > 0 && dead / ctx >= 0.15) {
      reasons.push(`${fmtTok(dead)} reclaimable`);
    }
  }

  const countdownTarget = belowFloor ? null : target;
  const turnsLeft = snap.compactedPending ? null : estimateTurnsToTarget(snap.growth, countdownTarget || limit);
  const countdownKind = turnsLeft ? (countdownTarget ? 'compact' : 'full') : null;

  let status = 'below_band';
  let label = target != null ? `Target ${fmtLimit(target)}` : '';
  if (belowFloor && target != null && ctx >= target) {
    status = 'window_below_floor';
    label = 'Window < floor';
  } else if (reached) {
    status = 'compact_ready';
    label = 'Compact ready';
  } else if (inBand && !snap.compactedPending && reasons.length > 0) {
    status = 'good_window';
    label = 'Cheap to compact';
  } else if (inBand) {
    status = 'in_band';
    label = 'In compact band';
  }

  const urgent = status === 'compact_ready' || status === 'good_window' || (turnsLeft != null && turnsLeft.turns <= 3);
  return { status, label, target, countdownKind, plan, turnsLeft, reasons, urgent };
}

/**
 * @param {LooseSnapshot | null | undefined} ttl A TTL profile (the parser's estimateTtlProfile).
 */
export function describeTtl(ttl) {
  const n = Number(ttl?.sampleCount) || 0;
  const gaps = `${n} gap${n === 1 ? '' : 's'}`;
  if (!ttl || ttl.source === 'prior') return `default ~5m (learning, ${gaps})`;
  if (ttl.source === 'lower-bound') return `>= ${fmtDuration(ttl.longestWarmMs)} (no cold miss yet)`;
  if (ttl.regime === 'variable') return `~${fmtDuration(ttl.ttlMs)} variable (${gaps})`;
  return `~${fmtDuration(ttl.ttlMs)} learned (${gaps})`;
}

/**
 * @param {LooseSnapshot | null | undefined} turn
 */
export function describeCacheEvent(turn) {
  if (!turn?.cacheEvent) return '';
  if (turn.cacheBreak?.label) return sanitizeTerminalText(turn.cacheBreak.label);
  /** @type {Record<string, string>} */
  const map = {
    ttl_expired: 'TTL expired',
    likely_ttl_expired: 'likely TTL expired',
    cache_evicted: 'evicted before TTL',
    cache_miss: 'cache miss',
    prefix_mutated: 'prefix changed',
    model_switch: 'model switch',
    compacted: 'compacted',
  };
  return map[turn.cacheEvent] || sanitizeTerminalText(turn.cacheEvent);
}

/**
 * @param {string} kind
 * @param {unknown} value
 */
export function formatPresetLabel(kind, value) {
  const v = String(value || 'auto');
  if (v === 'auto') return 'Auto';
  if (v === 'off') return 'Off';
  if (kind === 'ttl') {
    const ms = Number(v);
    return Number.isFinite(ms) && ms > 0 ? fmtDuration(ms) : 'Auto';
  }
  if (v.startsWith('pct:')) return `${v.slice(4)}%`;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? fmtLimit(n) : 'Auto';
}

/**
 * @param {Record<string, unknown>} [breakdown]
 * @param {number} [usedTokens]
 * @param {number} [limit]
 * @param {number} [width]
 * @param {{ color?: boolean, compactTarget?: number | null }} [options]
 */
export function renderSegmentedBar(breakdown = {}, usedTokens = 0, limit = 1, width = 20, { color = true, compactTarget = null } = {}) {
  const w = Math.max(1, Math.floor(width));
  const denom = Math.max(1, Number(limit) || 1);
  const used = Math.max(0, Math.min(denom, Number(usedTokens) || 0));
  const usedCells = Math.min(w, Math.round((used / denom) * w));

  const entries = CATEGORIES.map((c) => ({
    ...c,
    tokens: Math.max(0, Number(breakdown?.[c.key]) || 0),
  }))
    .filter((c) => c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  const totalBreakdown = entries.reduce((sum, e) => sum + e.tokens, 0);
  const cells = [];

  if (usedCells > 0 && totalBreakdown > 0) {
    let remaining = usedCells;
    for (let i = 0; i < entries.length && remaining > 0; i += 1) {
      const e = entries[i];
      const share = i === entries.length - 1 ? remaining : Math.round((e.tokens / totalBreakdown) * usedCells);
      const count = Math.min(remaining, Math.max(share > 0 ? share : 0, i === 0 && usedCells > 0 ? 1 : 0));
      for (let k = 0; k < count; k += 1) {
        cells.push({ ch: '█', code: ANSI.fg256(e.color256) });
      }
      remaining -= count;
    }
    while (cells.length < usedCells) {
      cells.push({ ch: '█', code: ANSI.fg256(entries[0].color256) });
    }
  } else {
    for (let k = 0; k < usedCells; k += 1) {
      cells.push({ ch: '█', code: ANSI.blue });
    }
  }

  while (cells.length < w) {
    cells.push({ ch: '░', code: ANSI.gray });
  }

  if (compactTarget != null && compactTarget > 0 && compactTarget < denom && w >= 8) {
    const idx = Math.max(1, Math.min(w - 2, Math.round((compactTarget / denom) * w)));
    cells[idx] = { ch: '│', code: ANSI.yellow };
  }

  return cells.map((c) => paint(c.ch, c.code, color)).join('');
}

// ---- Shared CLI display config (persisted across statusline & TUI) ---------

export function cliConfigPath({ env = process.env, home = homedir() } = {}) {
  return env.AGY_CTX_CLI_CONFIG || join(home, '.gemini', 'context-monitor-cli.json');
}

/** @typedef {ReturnType<typeof normalizeCliConfig>} CliConfig */
/**
 * A context snapshot as the CLI receives it: readContextSnapshot's or
 * readDirectTranscriptSnapshot's result, plus fields the CLI adds (quota,
 * manual TTL). The CLI reads it field by field with fallbacks, so it stays
 * loosely typed here; the parser's ContextSnapshot is the precise shape.
 * @typedef {{ [key: string]: any }} LooseSnapshot
 */

/**
 * @param {unknown} raw
 */
export function normalizeCliConfig(raw) {
  const obj = /** @type {{ limit?: unknown, compactAt?: unknown, ttl?: unknown }} */ (raw && typeof raw === 'object' ? raw : {});
  const limit = LIMIT_SET.has(String(obj.limit)) ? String(obj.limit) : 'auto';
  const compactAt = COMPACT_SET.has(String(obj.compactAt)) ? String(obj.compactAt) : 'auto';
  const ttl = TTL_SET.has(String(obj.ttl)) ? String(obj.ttl) : 'auto';
  return { limit, compactAt, ttl };
}

export function loadCliConfig({ env = process.env, home = homedir() } = {}) {
  try {
    const raw = JSON.parse(readFileSync(cliConfigPath({ env, home }), 'utf8'));
    return normalizeCliConfig(raw);
  } catch {
    return normalizeCliConfig({});
  }
}

/**
 * @param {string} filePath
 * @param {unknown} data
 * @param {{ pretty?: boolean }} [options]
 */
export function atomicWriteJson(filePath, data, { pretty = true } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  writeFileSync(tmp, pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data), 'utf8');
  renameSync(tmp, filePath);
}

/**
 * Where the hooks keep their state without a plugin data folder. One per user:
 * `/tmp` is shared on Linux, and a folder another user made can't be written.
 */
export function hookTempDir() {
  const uid = process.getuid?.();
  return join(tmpdir(), `agy-context-monitor-hooks${uid == null ? '' : `-${uid}`}`);
}

/**
 * @param {string} metaUrl
 * @param {string | undefined} [argv1]
 */
export function isDirectEntrypoint(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(resolve(argv1));
  } catch {
    return metaUrl === pathToFileURL(resolve(argv1)).href;
  }
}

/**
 * One command-line flag. Without `parse` it is a switch that sets `key` to
 * `value` (true by default). With `parse` it takes a value (`--flag=value` or
 * the next argument): `parse` gets it trimmed and returns what to store, or
 * undefined to store nothing; `repeat` appends to the array at `key`.
 * `help` (after `arg`, if any) is its usage line; flags without one are unlisted.
 * @typedef {{ names: string[], key: string, value?: unknown, parse?: (raw: string, opts: any) => unknown, repeat?: boolean, arg?: string, help?: string }} CliFlag
 */

/**
 * `defaults` updated by `argv`; throws on an unknown flag or a missing value.
 * @template T
 * @param {string[]} argv
 * @param {T} defaults
 * @param {CliFlag[]} flags
 * @returns {T}
 */
export function parseCliFlags(argv, defaults, flags) {
  const opts = /** @type {any} */ (defaults);
  const byName = new Map(flags.flatMap((f) => f.names.map((n) => [n, f])));
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const flag = byName.get(name);
    if (!flag) throw new Error(`Unknown argument: ${arg}`);
    if (!flag.parse) {
      opts[flag.key] = 'value' in flag ? flag.value : true;
      continue;
    }
    if (eq <= 0 && i + 1 >= argv.length) throw new Error(`Missing value for ${name}`);
    const val = flag.parse((eq > 0 ? arg.slice(eq + 1) : argv[++i]).trim(), opts);
    if (val === undefined) continue;
    if (flag.repeat) opts[flag.key].push(val);
    else opts[flag.key] = val;
  }
  return defaults;
}

/**
 * Help text: `head` lines, a blank line, then one aligned line per listed flag.
 * @param {string[]} head
 * @param {CliFlag[]} flags
 */
export function cliUsage(head, flags) {
  const lines = flags.filter((f) => f.help).map((f) => {
    const short = f.names.find((n) => !n.startsWith('--'));
    const long = f.names.find((n) => n.startsWith('--'));
    return `  ${short ? `${short}, ` : '    '}${long}${f.arg ? ` ${f.arg}` : ''}`.padEnd(30) + f.help;
  });
  return [...head, '', 'Options:', ...lines].join('\n');
}

/** A `parse` that rejects an empty value with `Invalid <what>`. @param {string} what */
export const nonEmpty = (what) => (/** @type {string} */ v) => {
  if (!v) throw new Error(`Invalid ${what}`);
  return v;
};

/** The `--help` flag every command takes. @type {CliFlag} */
export const HELP_FLAG = { names: ['-h', '--help'], key: 'help', help: 'Show this help' };

export function saveCliConfig(patch = {}, { env = process.env, home = homedir() } = {}) {
  const current = loadCliConfig({ env, home });
  const next = normalizeCliConfig({ ...current, ...(patch || {}) });
  atomicWriteJson(cliConfigPath({ env, home }), next);
  return next;
}

// ---- Session beacon correlation (statusline -> TUI) ------------------------

const MAX_BEACON_CWDS = 16;

/**
 * Which conversation a terminal pane or working directory last showed.
 * @typedef {{ conversationId: string, transcriptPath: string, cwd: string, terminalKey: string, updatedAtMs: number }} BeaconEntry
 */

export function detectTerminalKey(env = process.env) {
  const keys = [
    ['TMUX_PANE', 'tmux'],
    ['WEZTERM_PANE', 'wezterm'],
    ['KITTY_WINDOW_ID', 'kitty'],
    ['ZELLIJ_PANE_ID', 'zellij'],
    ['ITERM_SESSION_ID', 'iterm'],
    ['TERM_SESSION_ID', 'term'],
    ['WT_SESSION', 'wt'],
  ];
  for (const [envVar, prefix] of keys) {
    const val = String(env?.[envVar] || '').trim();
    if (val) return `${prefix}:${val}`;
  }
  return '';
}

export function beaconPath({ env = process.env, home = homedir() } = {}) {
  return env.AGY_CTX_CLI_BEACON || join(home, '.gemini', 'context-monitor-cli-beacon.json');
}

/**
 * @param {unknown} cwd
 */
function normalizeCwdKey(cwd) {
  const s = String(cwd || '').trim();
  if (!s) return '';
  return resolve(s).replace(/[/\\]+$/, '');
}

/**
 * @param {string} file
 */
function beaconEntriesDir(file) {
  return `${file}.d`;
}

/**
 * @param {string} key
 */
function hashBeaconKey(key) {
  return createHash('sha256').update(String(key)).digest('hex').slice(0, 24);
}

/**
 * A JSON object from disk, else null. Its fields are read with fallbacks.
 * @param {string} filePath
 * @returns {{ [key: string]: any } | null}
 */
function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} dir
 * @param {string} prefix
 * @param {number} [maxEntries]
 */
function pruneBeaconEntries(dir, prefix, maxEntries = MAX_BEACON_CWDS) {
  try {
    const names = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.json'));
    if (names.length <= maxEntries) return;
    const entries = names.map((name) => {
      const p = join(dir, name);
      const data = readJsonFile(p);
      return { path: p, updatedAtMs: Number(data?.updatedAtMs) || 0 };
    });
    entries
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(maxEntries)
      .forEach((it) => {
        try {
          unlinkSync(it.path);
        } catch {
          // Ignore concurrent unlink races.
        }
      });
  } catch {
    // Ignore directory read errors.
  }
}

/**
 * @param {{ conversationId?: string, transcriptPath?: string, cwd?: string, terminalKey?: string, nowMs?: number }} [session]
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 */
export function writeSessionBeacon(
  { conversationId = '', transcriptPath = '', cwd = '', terminalKey, nowMs = Date.now() } = {},
  { env = process.env, home = homedir() } = {},
) {
  if (!conversationId && !transcriptPath) return null;
  const file = beaconPath({ env, home });
  const entriesDir = beaconEntriesDir(file);

  const normCwd = normalizeCwdKey(cwd);
  const termKey = terminalKey !== undefined ? String(terminalKey || '') : detectTerminalKey(env);
  const entry = {
    conversationId: String(conversationId || ''),
    transcriptPath: String(transcriptPath || ''),
    cwd: normCwd,
    terminalKey: termKey,
    updatedAtMs: Number(nowMs) || Date.now(),
  };

  // Write per-pane and per-cwd entries as independent atomic files so
  // concurrent statusline refreshes never lose each other's updates.
  let termWriteOk = false;
  let cwdWriteOk = false;
  if (termKey) {
    try {
      atomicWriteJson(join(entriesDir, `t-${hashBeaconKey(termKey)}.json`), entry);
      termWriteOk = true;
      pruneBeaconEntries(entriesDir, 't-', MAX_BEACON_CWDS);
    } catch {
      // Fall back to main beacon JSON below.
    }
  }
  if (normCwd) {
    try {
      atomicWriteJson(join(entriesDir, `c-${hashBeaconKey(normCwd)}.json`), entry);
      cwdWriteOk = true;
      pruneBeaconEntries(entriesDir, 'c-', MAX_BEACON_CWDS);
    } catch {
      // Fall back to main beacon JSON below.
    }
  }

  try {
    const existing = readJsonFile(file) || {};
    const byTerminal = existing.byTerminal && typeof existing.byTerminal === 'object' ? { ...existing.byTerminal } : {};
    const byCwd = existing.byCwd && typeof existing.byCwd === 'object' ? { ...existing.byCwd } : {};
    if (termKey) {
      if (termWriteOk) delete byTerminal[termKey];
      else byTerminal[termKey] = entry;
    }
    if (normCwd) {
      if (cwdWriteOk) delete byCwd[normCwd];
      else byCwd[normCwd] = entry;
    }
    /**
     * @param {Record<string, BeaconEntry>} map
     * @param {string} prefix
     * @param {'terminalKey' | 'cwd'} keyField
     * @returns {Record<string, BeaconEntry>}
     */
    const pruneFallbackMap = (map, prefix, keyField) => {
      const entries = Object.entries(map);
      if (entries.length === 0) return {};
      const fileByKey = new Map();
      /** @type {Array<{ source: 'file' | 'fallback', key: string, ts: number, entry?: BeaconEntry }>} */
      const combined = [];
      try {
        for (const name of readdirSync(entriesDir)) {
          if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
          const v = readJsonFile(join(entriesDir, name));
          if (!v) continue;
          const ts = Number(v.updatedAtMs) || 0;
          const k = v[keyField] ? String(v[keyField]) : name;
          if (v[keyField]) fileByKey.set(k, Math.max(fileByKey.get(k) || 0, ts));
          combined.push({ source: 'file', key: k, ts });
        }
      } catch {
        // Directory may not exist or be unreadable.
      }
      for (const [k, v] of entries) {
        if (!v) continue;
        const ts = Number(v.updatedAtMs) || 0;
        if (fileByKey.has(k) && fileByKey.get(k) >= ts) continue;
        combined.push({ source: 'fallback', key: k, ts, entry: v });
      }
      combined.sort((a, b) => b.ts - a.ts);
      /** @type {Record<string, BeaconEntry>} */
      const kept = {};
      for (const item of combined.slice(0, MAX_BEACON_CWDS)) {
        if (item.source === 'fallback') kept[item.key] = item.entry;
      }
      return kept;
    };
    /** @type {{ latest: BeaconEntry, byTerminal?: Record<string, BeaconEntry>, byCwd?: Record<string, BeaconEntry> }} */
    const next = { latest: entry };
    const keptTerm = pruneFallbackMap(byTerminal, 't-', 'terminalKey');
    const keptCwd = pruneFallbackMap(byCwd, 'c-', 'cwd');
    if (Object.keys(keptTerm).length) next.byTerminal = keptTerm;
    if (Object.keys(keptCwd).length) next.byCwd = keptCwd;
    atomicWriteJson(file, next);
  } catch {
    // Never fail statusline if beacon path is read-only.
  }
  return entry;
}

/**
 * @template {{ updatedAtMs?: unknown }} T
 * @param {T | null | undefined} a
 * @param {T | null | undefined} b
 * @returns {T | null}
 */
function pickFresher(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (Number(b.updatedAtMs) || 0) > (Number(a.updatedAtMs) || 0) ? b : a;
}

/**
 * @param {{ cwd?: string, terminalKey?: string, nowMs?: number, maxCwdAgeMs?: number, maxGlobalAgeMs?: number }} [query]
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 */
export function readSessionBeacon(
  { cwd = process.cwd(), terminalKey, nowMs = Date.now(), maxCwdAgeMs = 30 * 60_000, maxGlobalAgeMs = 10 * 60_000 } = {},
  { env = process.env, home = homedir() } = {},
) {
  const file = beaconPath({ env, home });
  const entriesDir = beaconEntriesDir(file);
  const parsed = readJsonFile(file);

  const termKey = terminalKey !== undefined ? String(terminalKey || '') : detectTerminalKey(env);
  if (termKey) {
    const exactTerm = pickFresher(
      readJsonFile(join(entriesDir, `t-${hashBeaconKey(termKey)}.json`)),
      parsed?.byTerminal?.[termKey] || null,
    );
    if (exactTerm && nowMs - (exactTerm.updatedAtMs || 0) <= maxCwdAgeMs) {
      return { ...exactTerm, match: 'terminal' };
    }
  }

  const normCwd = normalizeCwdKey(cwd);
  if (normCwd) {
    const exact = pickFresher(
      readJsonFile(join(entriesDir, `c-${hashBeaconKey(normCwd)}.json`)),
      parsed?.byCwd?.[normCwd] || null,
    );
    if (exact && nowMs - (exact.updatedAtMs || 0) <= maxCwdAgeMs) {
      return { ...exact, match: 'cwd' };
    }

    const cwdCandidates = [];
    try {
      for (const name of readdirSync(entriesDir)) {
        if (!name.startsWith('c-') || !name.endsWith('.json')) continue;
        const v = readJsonFile(join(entriesDir, name));
        if (v?.cwd) cwdCandidates.push([v.cwd, v]);
      }
    } catch {
      // Directory may not exist yet.
    }
    if (parsed?.byCwd && typeof parsed.byCwd === 'object') {
      for (const [k, v] of Object.entries(parsed.byCwd)) {
        if (v) cwdCandidates.push([k, v]);
      }
    }

    let bestAncestor = null;
    for (const [k, v] of cwdCandidates) {
      if (!v || nowMs - (v.updatedAtMs || 0) > maxCwdAgeMs) continue;
      if (normCwd.startsWith(`${k}/`) || normCwd.startsWith(`${k}\\`)) {
        if (
          !bestAncestor ||
          k.length > bestAncestor.key.length ||
          (k.length === bestAncestor.key.length && (v.updatedAtMs || 0) > (bestAncestor.entry.updatedAtMs || 0))
        ) {
          bestAncestor = { key: k, entry: v };
        }
      }
    }
    if (bestAncestor) return { ...bestAncestor.entry, match: 'cwd' };
  }

  let latest = parsed?.latest || null;
  try {
    for (const name of readdirSync(entriesDir)) {
      if (!name.endsWith('.json')) continue;
      const v = readJsonFile(join(entriesDir, name));
      if (v) latest = pickFresher(latest, v);
    }
  } catch {
    // Directory may not exist yet.
  }
  if (latest && nowMs - (latest.updatedAtMs || 0) <= maxGlobalAgeMs) {
    return { ...latest, match: 'recent' };
  }
  return null;
}
