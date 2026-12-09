#!/usr/bin/env node
// @ts-check
import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ID_RE,
  appDataDirFromTranscriptPath,
  findTranscriptFile,
  getCachedAccountUsage,
  listRecentConversations,
  quotaBalanceForModel,
  quotaGroupForModel,
  readContextSnapshot,
  readDirectTranscriptSnapshot,
} from '../sidecars/context_monitor/parser.mjs';
import {
  ANSI,
  CATEGORIES,
  COMPACT_PRESETS,
  LIMIT_PRESETS,
  TTL_PRESETS,
  applyManualTtl,
  evaluateCacheWarmth,
  evaluateCompaction,
  fmtLimit,
  fmtPct,
  fmtTok,
  fmtUsd,
  forEachCliFlag,
  isDirectEntrypoint,
  loadCliConfig,
  paint,
  renderSegmentedBar,
  resolveAppDataDirs,
  resolveLimit,
  truncateVisible,
  visibleLen,
  writeSessionBeacon,
} from './shared.mjs';

const SIBLING_BUDGET_MS = 15;
const VALID_LINES = new Set(['auto', '1', '2']);
const LIMIT_SET = new Set(LIMIT_PRESETS);
const COMPACT_SET = new Set(COMPACT_PRESETS);
const TTL_SET = new Set(TTL_PRESETS);

/** @typedef {import('./shared.mjs').CliConfig} CliConfig */
/** @typedef {import('./shared.mjs').LooseSnapshot} LooseSnapshot */
/**
 * A quota bucket as Antigravity or `agy usage` sends it: field names vary by
 * version (`remaining_fraction` or `remainingFraction`, ...), so every read
 * checks the value. MAP_KEY holds the key it had in a map of buckets.
 * @typedef {{ [key: string | symbol]: any }} RawQuotaBucket
 */
/**
 * @typedef {object} QuotaWindow
 * @property {number} remainingFraction 0..1
 * @property {number | null} resetTimeMs
 */
/** Command-line options as parseArgs returns them; any may be left out. */
/** @typedef {Partial<ReturnType<typeof parseArgs>>} StatuslineOptions */
/**
 * What Antigravity pipes to the statusline on stdin (see parseStdinPayload).
 * @typedef {object} StatuslinePayload
 * @property {boolean} [hasPayload]
 * @property {string} [conversationId]
 * @property {string} [transcriptPath]
 * @property {string} [cwd]
 * @property {string} [modelName]
 * @property {string} [title]
 * @property {number | null} [terminalWidth]
 * @property {any} [quota]
 */

/**
 * @param {string[]} [argv]
 * @param {{ env?: NodeJS.ProcessEnv, columns?: number }} [options]
 */
export function parseArgs(argv = [], { env = process.env, columns = process.stdout?.columns } = {}) {
  const defaultWidth = Number(columns) || Number(env?.COLUMNS) || 100;
  const opts = {
    lines: 'auto',
    width: Math.max(20, Math.floor(defaultWidth)),
    widthExplicit: false,
    conversation: '',
    transcript: '',
    appDataDirs: /** @type {string[]} */ ([]),
    app: 'all',
    limit: '',
    compact: '',
    ttl: '',
    beacon: true,
    color: !env?.NO_COLOR,
    help: false,
  };

  forEachCliFlag(argv, (flag, takeValue, arg) => {
    if (flag === '--help' || flag === '-h') {
      opts.help = true;
    } else if (flag === '--no-beacon') {
      opts.beacon = false;
    } else if (flag === '--no-color') {
      opts.color = false;
    } else if (flag === '--color') {
      opts.color = true;
    } else if (flag === '--lines') {
      const v = takeValue().trim().toLowerCase();
      if (!VALID_LINES.has(v)) throw new Error(`Invalid --lines "${v}" (expected auto, 1, or 2)`);
      opts.lines = v;
    } else if (flag === '--width') {
      const raw = takeValue().trim();
      if (!/^\d+$/.test(raw) || Number(raw) < 20) {
        throw new Error(`Invalid --width "${raw}" (expected integer >= 20)`);
      }
      opts.width = Number(raw);
      opts.widthExplicit = true;
    } else if (flag === '--conversation' || flag === '-c') {
      const id = takeValue().trim();
      if (id && !ID_RE.test(id)) throw new Error(`Invalid --conversation UUID "${id}"`);
      opts.conversation = id;
    } else if (flag === '--transcript' || flag === '-t') {
      const p = takeValue().trim();
      if (!p) throw new Error('Invalid --transcript path');
      opts.transcript = p;
    } else if (flag === '--app-data-dir' || flag === '-d') {
      const dir = takeValue().trim();
      if (!dir) throw new Error('Invalid --app-data-dir value');
      opts.appDataDirs.push(dir);
    } else if (flag === '--app') {
      const val = takeValue().trim().toLowerCase();
      if (!val) throw new Error('Invalid --app value');
      opts.app = val;
    } else if (flag === '--limit') {
      const val = takeValue().trim().toLowerCase();
      if (!LIMIT_SET.has(val)) throw new Error(`Invalid --limit "${val}"`);
      opts.limit = val;
    } else if (flag === '--compact') {
      const val = takeValue().trim().toLowerCase();
      if (!COMPACT_SET.has(val)) throw new Error(`Invalid --compact "${val}"`);
      opts.compact = val;
    } else if (flag === '--ttl') {
      const val = takeValue().trim().toLowerCase();
      if (!TTL_SET.has(val)) throw new Error(`Invalid --ttl "${val}"`);
      opts.ttl = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  });
  return opts;
}

export function usageText() {
  return [
    'Usage: statusline.mjs [options]',
    '',
    'Compact 1-2 line Antigravity CLI (/statusline) telemetry radar.',
    'Reads agy session JSON on stdin when piped and writes a session beacon for tui.mjs.',
    '',
    'Options:',
    '      --lines <auto|1|2>      auto (default: 2nd line on alerts), 1, or 2',
    '      --width <cols>          Max visible width (default: terminal columns or 100)',
    '  -c, --conversation <id>     Conversation UUID (overrides stdin)',
    '  -t, --transcript <path>     Direct transcript_full.jsonl or transcript.jsonl path',
    '  -d, --app-data-dir <dir>    Add/override Antigravity app data dir (repeatable)',
    '      --app <name>            Filter app dirs: all (default), cli, app, ide',
    '      --limit <preset>        Override context window ceiling',
    '      --compact <preset>      Override compact alert threshold',
    '      --ttl <preset>          Override cache TTL window',
    '      --no-beacon             Do not update the session beacon file',
    '      --no-color              Disable ANSI colors',
    '  -h, --help                  Show this help',
  ].join('\n');
}

/**
 * @param {unknown} rawText The statusline JSON Antigravity writes to stdin.
 * @returns {StatuslinePayload}
 */
export function parseStdinPayload(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return { hasPayload: false };
  try {
    const obj = JSON.parse(s);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { hasPayload: false };
    const conversationId = String(obj.conversationId || obj.session_id || '').trim();
    const transcriptPath = String(obj.transcriptPath || obj.transcript_path || '').trim();
    const wsDir =
      typeof obj.workspace === 'string'
        ? obj.workspace
        : obj.workspace?.current_dir || obj.workspace?.project_dir || '';
    const cwd = String(
      obj.cwd || wsDir || obj.workspacePaths?.current_dir || obj.workspacePaths?.project_dir || obj.project_dir || '',
    ).trim();
    const modelName =
      typeof obj.modelName === 'string'
        ? obj.modelName.trim()
        : String(obj.model?.display_name || obj.model?.id || '').trim();
    const title = String(obj.title || '').trim();
    const rawWidth = Number(obj.terminal_width ?? obj.terminalWidth);
    const terminalWidth = Number.isFinite(rawWidth) && rawWidth >= 20 ? Math.floor(rawWidth) : null;
    const quota = obj.quota ?? obj.quotas ?? null;
    return { hasPayload: true, conversationId, transcriptPath, cwd, modelName, title, terminalWidth, quota };
  } catch {
    return { hasPayload: false };
  }
}

function loadPersistedAccountUsage(env = process.env) {
  const candidates = [];
  if (env.AGY_CTX_USAGE_CACHE) candidates.push(env.AGY_CTX_USAGE_CACHE);
  if (env.AGY_CTX_HOOK_STATE_DIR) candidates.push(join(env.AGY_CTX_HOOK_STATE_DIR, 'account-usage.json'));
  if (env.PLUGIN_DATA) candidates.push(join(env.PLUGIN_DATA, 'hooks', 'account-usage.json'));
  candidates.push(join(tmpdir(), 'agy-context-monitor-hooks', 'account-usage.json'));
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
      if (
        data &&
        typeof data === 'object' &&
        ((data.groups && typeof data.groups === 'object') || Array.isArray(data.models) || data.fetchedAtMs)
      ) {
        return data;
      }
    } catch {
      // Try next cache location.
    }
  }
  return undefined;
}

/**
 * @param {RawQuotaBucket | null | undefined} bucket
 * @returns {number | null}
 */
function readBucketFraction(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const frac = bucket.remaining_fraction ?? bucket.remainingFraction;
  if (typeof frac === 'number' && Number.isFinite(frac) && frac >= 0 && frac <= 1) return frac;
  const pct = bucket.remaining_percentage ?? bucket.remainingPercentage ?? bucket.remaining_pct;
  if (typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100) return pct / 100;
  return null;
}

/**
 * @param {RawQuotaBucket | null | undefined} bucket
 * @returns {number | null}
 */
function readBucketResetMs(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const raw =
    bucket.resetTimeMs ??
    bucket.reset_time_ms ??
    bucket.resetTime ??
    bucket.reset_time ??
    bucket.resets_at ??
    bucket.resetAt;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * @param {RawQuotaBucket | null | undefined} bucket
 * @param {number} nowMs
 * @returns {QuotaWindow | null}
 */
function normalizeQuotaWindow(bucket, nowMs) {
  const remainingFraction = readBucketFraction(bucket);
  if (remainingFraction == null) return null;
  const resetTimeMs = readBucketResetMs(bucket);
  if (resetTimeMs != null && resetTimeMs <= nowMs) return null;
  return { remainingFraction, resetTimeMs };
}

// Returns the same group keys as quotaGroupForModel: Claude and GPT models
// share Antigravity's third-party ('3p') quota, so their buckets map there too.
/**
 * @param {unknown} raw
 */
function quotaGroupForTag(raw) {
  const tag = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (!tag) return '';
  if (/claude|anthropic|opus|sonnet|haiku/.test(tag)) return '3p';
  if (/gemini|google/.test(tag)) return 'gemini';
  if (/openai|gpt|codex|(?:^|[^a-z0-9])(?:3p|o[134])(?:[^a-z0-9]|$)/.test(tag)) return '3p';
  // quotaGroupForModel puts every non-third-party model, including a plain
  // 'Orchestrator', in Gemini's group. Third-party names are checked first, so
  // 'Orchestrator (Claude ...)' stays '3p'.
  if (/orchestrat/.test(tag)) return 'gemini';
  return '';
}

// A quota map's key (e.g. 'gpt-5h'), kept beside any embedded id so an opaque
// id (e.g. 'bucket-17') cannot hide the group or window the key names.
const MAP_KEY = Symbol('quotaMapKey');

// Checks each identifying field in precedence order, so an opaque id or map
// key (e.g. 'bucket-17') does not hide a recognizable name or label.
/**
 * @param {RawQuotaBucket} bucket
 */
function inferBucketGroup(bucket) {
  if (!bucket || typeof bucket !== 'object') return '';
  for (const field of ['group', 'model', 'id', MAP_KEY, 'name', 'label']) {
    const group = quotaGroupForTag(bucket[field]);
    if (group) return group;
  }
  return '';
}

// A window field only ever names a window, so any 7d/wk/week substring counts
// (e.g. 'rolling7days', '7dRolling').
const WEEKLY_WINDOW_RE = /week|wk|7\s*[-_]?\s*d/;
// Ids, map keys, labels and names may be opaque, so 'wk' there must end the
// word and not continue a hex run ('3p_wk', not 'wkspace-1' or 'a3wk').
const WEEKLY_WORD_RE = /week|(?:^|[^a-f0-9])wk(?:ly)?(?:[^a-z0-9]|$)/;
const SEVEN_DAY_RE = /7\s*[-_]?\s*d(?:ays?)?/g;

// A camelCase hump also ends a word, so 'wk' there counts when it is a whole
// word: 'gemini-wkRolling', 'quotaWk', 'WKRolling'. 'wkspace-1' has no such
// word, and neither does an opaque mixed-case id like 'xYwkQ2'.
/**
 * @param {string} raw
 */
function hasWeeklyCamelWord(raw) {
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => word === 'wk' || word === 'wkly');
}

// A 7d token in an id, map key, label or name counts even when glued to a
// word ('usage7d', '7dRolling', 'rolling7days', 'P7D'), but not inside an
// opaque id: touching another digit ('bucket-a7d9', or '17d', which is not
// seven days) or within an all-hex run ('3f7d2a1b', 'fa7dce').
/**
 * @param {string} tag
 */
function hasSevenDayToken(tag) {
  for (const m of tag.matchAll(SEVEN_DAY_RE)) {
    const before = /[a-z0-9]*$/.exec(tag.slice(0, m.index))[0];
    const after = /^[a-z0-9]*/.exec(tag.slice(m.index + m[0].length))[0];
    if (/\d$/.test(before) || /^\d/.test(after)) continue;
    if ((before || after) && /^[a-f0-9]+$/.test(before + m[0] + after)) continue;
    return true;
  }
  return false;
}

/**
 * @param {unknown} raw
 * @param {boolean} explicit A `window` field, which may name the window more loosely.
 */
function quotaWindowForTag(raw, explicit) {
  const tag = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (!tag) return '';
  const weekly = explicit
    ? WEEKLY_WINDOW_RE.test(tag)
    : WEEKLY_WORD_RE.test(tag) || hasWeeklyCamelWord(/** @type {string} */ (raw)) || hasSevenDayToken(tag); // tag is set, so raw is a string
  if (weekly) return 'weekly';
  if (/hour|five|(?:^|[^a-z0-9])5\s*h(?:rs?)?(?:[^a-z0-9]|$)/.test(tag)) return 'fiveHour';
  return '';
}

// An explicit window wins; otherwise the first id, map key, label or name that
// names a window decides, so an opaque id does not hide a weekly label.
// Unrecognized buckets count as five-hour.
/**
 * @param {RawQuotaBucket} bucket
 */
function inferBucketWindow(bucket) {
  const explicit = quotaWindowForTag(bucket.window, true);
  if (explicit) return explicit;
  for (const field of ['id', MAP_KEY, 'label', 'name']) {
    const win = quotaWindowForTag(bucket[field], false);
    if (win) return win;
  }
  return 'fiveHour';
}

/**
 * @param {any} rawQuota The `quota` field of the statusline payload: an accountUsage, a window pair, one bucket, or a list or map of buckets.
 * @param {string} [activeModel]
 * @param {number} [nowMs]
 */
export function normalizeIncomingQuota(rawQuota, activeModel = '', nowMs = Date.now()) {
  if (!rawQuota || typeof rawQuota !== 'object') return null;

  // Case 1: accountUsage shape ({ groups: { ... } })
  if (!Array.isArray(rawQuota) && rawQuota.groups && typeof rawQuota.groups === 'object') {
    return quotaBalanceForModel(rawQuota, activeModel, nowMs);
  }

  // Case 2: direct { fiveHour/five_hour, weekly } or single bucket
  if (!Array.isArray(rawQuota)) {
    const raw5 = rawQuota.fiveHour ?? rawQuota.five_hour;
    const rawW = rawQuota.weekly;
    if (raw5 || rawW) {
      const fiveHour = normalizeQuotaWindow(raw5, nowMs);
      const weekly = normalizeQuotaWindow(rawW, nowMs);
      return fiveHour || weekly ? { fiveHour, weekly } : null;
    }
    if (readBucketFraction(rawQuota) != null) {
      const win = normalizeQuotaWindow(rawQuota, nowMs);
      if (!win) return null;
      return inferBucketWindow(rawQuota) === 'weekly' ? { fiveHour: null, weekly: win } : { fiveHour: win, weekly: null };
    }
  }

  // Case 3: array of buckets or map of bucket objects
  /** @type {RawQuotaBucket[]} */
  let buckets = [];
  if (Array.isArray(rawQuota)) {
    buckets = rawQuota.filter((/** @type {unknown} */ b) => b && typeof b === 'object');
  } else if (Array.isArray(rawQuota.buckets)) {
    buckets = rawQuota.buckets.filter((/** @type {unknown} */ b) => b && typeof b === 'object');
  } else {
    for (const [k, v] of Object.entries(rawQuota)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        buckets.push({ ...v, [MAP_KEY]: k });
      }
    }
  }
  if (buckets.length === 0) return null;

  const targetGroup = activeModel ? quotaGroupForModel(activeModel) : '';
  let selected = buckets;
  if (targetGroup) {
    const tagged = buckets.filter((b) => inferBucketGroup(b) !== '');
    if (tagged.length > 0) {
      const matched = buckets.filter((b) => inferBucketGroup(b) === targetGroup);
      selected = matched;
    }
  }

  let fiveHour = null;
  let weekly = null;
  for (const b of selected) {
    const win = normalizeQuotaWindow(b, nowMs);
    if (!win) continue;
    if (inferBucketWindow(b) === 'weekly') {
      if (!weekly || win.remainingFraction < weekly.remainingFraction) weekly = win;
    } else if (!fiveHour || win.remainingFraction < fiveHour.remainingFraction) {
      fiveHour = win;
    }
  }
  return fiveHour || weekly ? { fiveHour, weekly } : null;
}

/**
 * @param {LooseSnapshot | null} snap
 * @param {any} accountUsage The cached `agy usage` result; undefined when not loaded, null when disabled.
 * @param {string | undefined} payloadModelName
 * @param {number} nowMs
 * @param {any} [payloadQuota]
 */
function attachQuota(snap, accountUsage, payloadModelName, nowMs, payloadQuota = null) {
  if (!snap) return snap;
  const activeModel = snap.rawModel || payloadModelName || snap.modelName || '';
  if (payloadQuota) {
    const incomingQuota = normalizeIncomingQuota(payloadQuota, activeModel, nowMs);
    if (incomingQuota) {
      return {
        ...snap,
        incomingQuota,
        ...(accountUsage !== undefined ? { accountUsage } : {}),
      };
    }
  }
  if (accountUsage === undefined) return snap;
  const activeQuota = accountUsage ? quotaBalanceForModel(accountUsage, activeModel, nowMs) : null;
  return { ...snap, accountUsage, activeQuota };
}

/**
 * @param {StatuslineOptions} [opts]
 * @param {StatuslinePayload} [payload]
 */
export function resolveStatuslineWidth(opts = {}, payload = {}) {
  if (opts.widthExplicit) return opts.width;
  if (payload?.terminalWidth != null && Number.isFinite(payload.terminalWidth) && payload.terminalWidth >= 20) {
    return Math.floor(payload.terminalWidth);
  }
  return opts.width;
}

/**
 * @param {{ opts?: StatuslineOptions, payload?: StatuslinePayload, env?: NodeJS.ProcessEnv, home?: string, nowMs?: number }} [args]
 */
export function loadStatuslineSnapshot({
  opts = {},
  payload = {},
  env = process.env,
  home = homedir(),
  nowMs = Date.now(),
} = {}) {
  const explicitMode = Boolean(opts.conversation || opts.transcript);
  const convId = explicitMode ? opts.conversation || '' : payload.conversationId || '';
  const transcriptPath = explicitMode ? opts.transcript || '' : payload.transcriptPath || '';
  const modelHint = explicitMode ? '' : payload.modelName;
  const payloadQuota = explicitMode ? null : payload.quota;
  const cwd = payload.cwd || '';

  if (opts.beacon !== false && (convId || transcriptPath)) {
    writeSessionBeacon({ conversationId: convId, transcriptPath, cwd, nowMs }, { env, home });
  }

  const dirs = resolveAppDataDirs({ appDataDirs: opts.appDataDirs, app: opts.app, env, home });
  const accountUsage = env.AGY_CTX_DISABLE_USAGE === '1' ? null : loadPersistedAccountUsage(env);

  if (convId && ID_RE.test(convId)) {
    const inferredDir = transcriptPath ? appDataDirFromTranscriptPath(resolve(transcriptPath)) : '';
    const searchDirs = inferredDir && !dirs.includes(inferredDir) ? [inferredDir, ...dirs] : dirs;
    if (findTranscriptFile(convId, searchDirs)) {
      return attachQuota(
        readContextSnapshot(convId, {
          etag: '',
          appDataDirs: searchDirs,
          siblingBudgetMs: SIBLING_BUDGET_MS,
          nowMs,
          ...(accountUsage !== undefined ? { accountUsage } : {}),
        }),
        accountUsage,
        modelHint,
        nowMs,
        payloadQuota,
      );
    }
  }

  if (transcriptPath) {
    const direct = readDirectTranscriptSnapshot(transcriptPath, { appDataDirs: dirs, env, home });
    if (direct) return attachQuota(direct, accountUsage, modelHint, nowMs, payloadQuota);
  }

  // When agy piped a session payload or an explicit -c/-t was passed, never
  // fall back to an unrelated session on disk.
  if (explicitMode || payload.hasPayload) {
    return null;
  }

  const latest = listRecentConversations({
    appDataDirs: dirs,
    limit: 1,
    excludeSubagents: true,
    budgetMs: SIBLING_BUDGET_MS,
  })[0];
  if (!latest) return null;
  return attachQuota(
    readContextSnapshot(latest.id, {
      etag: '',
      appDataDirs: dirs,
      siblingBudgetMs: SIBLING_BUDGET_MS,
      nowMs,
      ...(accountUsage !== undefined ? { accountUsage } : {}),
    }),
    accountUsage,
    modelHint,
    nowMs,
    payloadQuota,
  );
}

/**
 * @param {any} snap
 * @param {any} comp
 * @param {{ nowMs?: number, accountUsage?: any }} [options]
 */
function collectAlerts(snap, comp, { nowMs = Date.now(), accountUsage } = {}) {
  const alerts = [];
  const ctx = Number(snap.currentContext) || 0;

  if (comp.status === 'compact_ready') {
    alerts.push('Compact ready');
  } else if (comp.status === 'good_window') {
    const why = comp.reasons.length ? ` (${comp.reasons.join(', ')})` : '';
    alerts.push(`Cheap to compact${why}`);
  } else if (comp.status !== 'off' && comp.turnsLeft && comp.turnsLeft.turns <= 3) {
    const dest = comp.countdownKind === 'compact' ? 'compact' : 'full';
    alerts.push(`~${comp.turnsLeft.turns}t to ${dest}`);
  }

  const dw = snap.deadWeight || {};
  const deadTotal = Number(dw.totalTokens) || 0;
  if (deadTotal >= 15_000 || (ctx > 0 && deadTotal / ctx >= 0.1)) {
    const parts = [];
    if (dw.staleCount > 0) parts.push(`${dw.staleCount} stale`);
    if (dw.duplicateCount > 0) parts.push(`${dw.duplicateCount} dup`);
    alerts.push(`Waste ${fmtTok(deadTotal)}${parts.length ? ` (${parts.join(', ')})` : ''}`);
  }

  const busts = snap.cache?.busts || {};
  const bustsTotal =
    (busts.ttlExpired || 0) +
    (busts.likelyTtlExpired || 0) +
    (busts.evicted || 0) +
    (busts.unknown || 0) +
    (busts.prefixMutated || 0);
  if (bustsTotal > 0) {
    const topCause = Object.entries(busts.causes || {}).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    const detail = [];
    if (topCause) detail.push(topCause);
    else if (busts.ttlExpired || busts.likelyTtlExpired) detail.push('TTL');
    else if (busts.prefixMutated) detail.push('prefix');
    if (busts.wastedTokens > 0) detail.push(`-${fmtTok(busts.wastedTokens)}`);
    alerts.push(`${bustsTotal} bust${bustsTotal === 1 ? '' : 's'}${detail.length ? ` (${detail.join(', ')})` : ''}`);
  }

  const activeModel = snap.rawModel || snap.modelName || '';
  let quota = null;
  if (accountUsage !== undefined) {
    quota = accountUsage ? quotaBalanceForModel(accountUsage, activeModel, nowMs) : null;
  } else if (snap.incomingQuota !== undefined) {
    quota = snap.incomingQuota;
  } else if (snap.accountUsage !== undefined) {
    quota = snap.accountUsage ? quotaBalanceForModel(snap.accountUsage, activeModel, nowMs) : null;
  } else if ('activeQuota' in snap) {
    quota = snap.activeQuota;
  } else if (activeModel && getCachedAccountUsage()) {
    quota = quotaBalanceForModel(getCachedAccountUsage(), activeModel, nowMs);
  } else if (snap.cost?.quota) {
    const cq = snap.cost.quota;
    if (!activeModel || !cq.group || cq.group === quotaGroupForModel(activeModel)) {
      quota = cq;
    }
  }
  if (quota) {
    /**
     * @param {Partial<QuotaWindow> | null | undefined} win
     */
    const unexpired = (win) => {
      if (!win || typeof win.remainingFraction !== 'number' || !Number.isFinite(win.remainingFraction)) return null;
      if (Number.isFinite(win.resetTimeMs) && win.resetTimeMs <= nowMs) return null;
      return win.remainingFraction;
    };
    const qParts = [];
    const r5 = unexpired(quota.fiveHour);
    const rw = unexpired(quota.weekly);
    if (r5 != null && r5 <= 0.25) qParts.push(`5h ${Math.round(r5 * 100)}%`);
    if (rw != null && rw <= 0.25) qParts.push(`wk ${Math.round(rw * 100)}%`);
    if (qParts.length) alerts.push(`Quota ${qParts.join(' ')}`);
  }

  const sub = snap.subagents || null;
  if (sub && sub.count > 0) {
    const heavy = Number(sub.heavy) || 0;
    alerts.push(`${sub.count} sub${heavy > 0 ? ` (${heavy} heavy)` : ''}`);
  }

  return alerts;
}

/**
 * @param {any} rawSnap
 * @param {{ lines?: string, width?: number, color?: boolean, cliConfig?: Partial<CliConfig>, nowMs?: number, accountUsage?: any }} [options]
 */
export function renderStatusline(
  rawSnap,
  { lines = 'auto', width = 100, color = true, cliConfig = {}, nowMs = Date.now(), accountUsage } = {},
) {
  const maxW = Math.max(20, Math.floor(Number(width) || 100));
  const snap = applyManualTtl(rawSnap, cliConfig.ttl || 'auto');

  if (!snap || !snap.hasData) {
    return '';
  }

  const limit = resolveLimit(snap, cliConfig.limit || 'auto');
  const ctx = Number(snap.currentContext) || 0;
  const pct = limit > 0 ? Math.round((ctx / limit) * 100) : 0;
  const comp = evaluateCompaction(snap, limit, cliConfig.compactAt || 'auto', nowMs);
  const warmth = evaluateCacheWarmth(snap, nowMs);

  const pctColor =
    comp.status === 'compact_ready' || pct >= 85
      ? `${ANSI.bold}${ANSI.red}`
      : comp.urgent || pct >= 70
        ? ANSI.yellow
        : ANSI.green;

  const barWidth = maxW >= 72 ? 10 : maxW >= 46 ? 6 : 0;
  const barPart = barWidth > 0 ? `[${renderSegmentedBar(snap.breakdown, ctx, limit, barWidth, { color, compactTarget: comp.target })}] ` : '';
  const core = `${barPart}${paint(`${pct}%`, pctColor, color)} ${fmtTok(ctx)}/${fmtLimit(limit)}`;

  const sep = paint(' · ', ANSI.dim, color);
  const segments = [];

  if (snap.compactedPending) {
    segments.push(paint('Compacted', ANSI.cyan, color));
  } else if (comp.status === 'compact_ready') {
    segments.push(paint('Compact ready', `${ANSI.bold}${ANSI.red}`, color));
  } else if (comp.status === 'good_window') {
    segments.push(paint('Cheap to compact', ANSI.yellow, color));
  } else if (comp.turnsLeft) {
    const tColor = comp.turnsLeft.turns <= 3 ? ANSI.yellow : ANSI.dim;
    segments.push(paint(`~${comp.turnsLeft.turns}t`, tColor, color));
  }

  const hitPct = fmtPct(snap.cache?.cacheRate || 0);
  const dotColor = warmth.state === 'warm' ? ANSI.green : warmth.state === 'expiring' ? ANSI.yellow : ANSI.red;
  const dot = paint('●', dotColor, color);
  const warmShort = warmth.short ? ` ${warmth.short}` : '';
  segments.push(`Cache ${hitPct} ${dot}${warmShort}`);

  if (snap.cost && Number(snap.cost.total) > 0) {
    segments.push(paint(fmtUsd(snap.cost.total, snap.cost.estimated), ANSI.dim, color));
  }

  let line1 = core;
  for (const seg of segments) {
    const candidate = `${line1}${sep}${seg}`;
    if (visibleLen(candidate) <= maxW) {
      line1 = candidate;
    }
  }
  line1 = truncateVisible(line1, maxW);

  if (lines === '1') return line1;

  const alerts = collectAlerts(snap, comp, { nowMs, accountUsage });
  if (alerts.length > 0) {
    const alertPrefix = paint('! ', ANSI.yellow, color);
    const line2 = truncateVisible(`${alertPrefix}${alerts.join(' · ')}`, maxW);
    return `${line1}\n${line2}`;
  }

  if (lines === '2') {
    const topCats = CATEGORIES.map((c) => ({
      label: c.shortLabel,
      tokens: Number(snap.breakdown?.[c.key]) || 0,
    }))
      .filter((c) => c.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 3)
      .map((c) => `${c.label} ${ctx > 0 ? Math.round((c.tokens / ctx) * 100) : 0}%`);
    const outTotal = Number(snap.cache?.totalOutput) || 0;
    if (outTotal > 0) topCats.push(`Out ${fmtTok(outTotal)}`);
    if (topCats.length > 0) {
      const line2 = truncateVisible(paint(topCats.join(' · '), ANSI.dim, color), maxW);
      return `${line1}\n${line2}`;
    }
  }

  return line1;
}

function readStdinBounded(maxBytes = 131_072, timeoutMs = 150) {
  return new Promise((resolvePromise) => {
    if (process.stdin.isTTY) {
      resolvePromise('');
      return;
    }
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      process.stdin.pause();
      if (typeof process.stdin.unref === 'function') {
        process.stdin.unref();
      } else {
        process.stdin.destroy?.();
      }
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
      else finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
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

  const rawStdin = await readStdinBounded();
  const payload = parseStdinPayload(rawStdin);
  const savedCfg = loadCliConfig();
  const cliConfig = {
    limit: opts.limit || savedCfg.limit,
    compactAt: opts.compact || savedCfg.compactAt,
    ttl: opts.ttl || savedCfg.ttl,
  };
  const snap = loadStatuslineSnapshot({ opts, payload });
  const out = renderStatusline(snap, {
    lines: opts.lines,
    width: resolveStatuslineWidth(opts, payload),
    color: opts.color,
    cliConfig,
  });
  if (out) process.stdout.write(`${out}\n`);
}
