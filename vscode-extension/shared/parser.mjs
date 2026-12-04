import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const ID_RE = /^[0-9a-f-]{8,}$/i;

const PARSER_VERSION = 11;
const DEFAULT_TTL_MS = 300_000;
const TTL_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const CANDIDATE_TTLS_SEC = Array.from({ length: 41 }, (_, i) => Math.round(60 * Math.pow(60, i / 40)));
const CANDIDATE_SHARPNESS = [2, 4, 8, 16];
const CROSS_SESSION_LIMIT = 40;
const CROSS_SESSION_SCAN_TTL_MS = 60_000;

const snapshotCache = new Map();
const ttlObsCache = new Map();
const crossSessionScanCache = new Map();
const MAX_CACHE_ENTRIES = 64;

const FILE_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
]);

const SHELL_TOOLS = new Set([
  'run_command',
  'command_status',
  'send_command_input',
  'read_terminal',
  'manage_task',
]);

const WEB_TOOLS = new Set([
  'search_web',
  'read_url_content',
  'browser',
]);

const EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const DYNAMIC_KEYS = [
  'files',
  'skills',
  'terminal',
  'web',
  'mcpTools',
  'thinking',
  'assistant',
  'userMessages',
];

const SCALABLE_KEYS = [...DYNAMIC_KEYS, 'summary'];

// Whole-file / line-range reads whose result text sits in context verbatim.
const CONTENT_READ_TOOLS = new Set(['read_file', 'view_file']);

/** A comparable key for a file path: forward slashes, no file:// prefix, no trailing slash. */
export function normalizeFilePath(raw) {
  let p = unquoteArg(raw).trim();
  if (!p) return '';
  p = p.replace(/^file:\/\//i, '').replace(/\\/g, '/');
  if (/^\/[a-z]:\//i.test(p)) p = p.slice(1);
  p = p.replace(/\/{2,}/g, '/').replace(/\/\.(?=\/|$)/g, '');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  // Windows drive paths are case-insensitive.
  if (/^[a-z]:\//i.test(p)) p = p.toLowerCase();
  return p;
}

function lineArg(v) {
  const n = Number.parseInt(unquoteArg(v), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Line range a read covers: null for the whole file, else { start, end } (end null = to EOF). */
export function readLineRange(args = {}) {
  const start = lineArg(args?.StartLine ?? args?.startLine ?? args?.start_line);
  const end = lineArg(args?.EndLine ?? args?.endLine ?? args?.end_line);
  if (start == null && end == null) return null;
  if ((start == null || start <= 1) && end == null) return null;
  return { start: start ?? 1, end: end != null && end >= (start ?? 1) ? end : null };
}

/** True when a later read of `outer` contains everything an earlier read of `inner` returned. */
export function rangeCovers(outer, inner) {
  if (outer == null) return true;
  if (inner == null) return false;
  if (outer.start > inner.start) return false;
  if (outer.end == null) return true;
  return inner.end != null && inner.end <= outer.end;
}

function readPathArg(args) {
  return args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile;
}

function editPathArg(args) {
  return args?.TargetFile || args?.Path || args?.AbsolutePath || args?.File;
}

/**
 * Tracks file reads since the last compaction and which of them a later edit
 * (stale) or a later covering read (duplicate) has superseded.
 */
function createDeadWeightTracker() {
  const reads = [];
  return {
    reset() {
      reads.length = 0;
    },
    /** `turn`: the turn whose context first held this read's result. */
    read(tc, tokens, turn = null) {
      const key = normalizeFilePath(readPathArg(tc?.args));
      if (!key) return;
      const range = readLineRange(tc.args);
      for (const r of reads) {
        if (r.status === 'live' && r.key === key && rangeCovers(range, r.range)) {
          r.status = 'duplicate';
          r.supersededTurn = turn;
        }
      }
      reads.push({
        key,
        path: unquoteArg(readPathArg(tc.args)),
        range,
        label: basename(key) || key,
        tokens: Math.max(0, tokens || 0),
        status: 'live',
        turn,
        supersededTurn: null,
      });
    },
    /** `turn`: the turn whose context first reflected the edit (null: after the latest turn). */
    edit(tc, turn = null) {
      const key = normalizeFilePath(editPathArg(tc?.args));
      if (!key) return;
      for (const r of reads) {
        if (r.status === 'live' && r.key === key) {
          r.status = 'stale';
          r.supersededTurn = turn;
        }
      }
    },
    summarize(cap) {
      let live = 0;
      let stale = 0;
      let dup = 0;
      let staleCount = 0;
      let dupCount = 0;
      for (const r of reads) {
        if (r.status === 'live') {
          live += r.tokens;
        } else if (r.status === 'stale') {
          stale += r.tokens;
          staleCount += 1;
        } else if (r.status === 'duplicate') {
          dup += r.tokens;
          dupCount += 1;
        }
      }
      const totalTracked = live + stale + dup;
      const limit = Math.max(0, cap || 0);
      const ratio = totalTracked > limit ? (totalTracked > 0 ? limit / totalTracked : 0) : 1;
      const groups = new Map();
      for (const r of reads) {
        if (r.status === 'live') continue;
        const gk = `${r.status}\u0000${r.key}`;
        const g = groups.get(gk) || {
          label: r.label,
          detail: r.path || r.key,
          reason: r.status,
          tokens: 0,
          count: 0,
          turns: [],
          supersededTurn: null,
        };
        g.tokens += r.tokens;
        g.count += 1;
        if (r.turn != null && !g.turns.includes(r.turn)) g.turns.push(r.turn);
        // Latest superseding turn; null (after the latest turn) is the latest of all.
        if (g.count === 1 || r.supersededTurn == null || (g.supersededTurn != null && r.supersededTurn > g.supersededTurn)) {
          g.supersededTurn = r.supersededTurn;
        }
        groups.set(gk, g);
      }
      const topItems = [...groups.values()]
        .map((g) => ({ ...g, turns: g.turns.sort((a, b) => a - b), tokens: Math.round(g.tokens * ratio) }))
        .filter((g) => g.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens)
        .slice(0, 5);
      const staleTokens = Math.round(stale * ratio);
      const duplicateTokens = Math.round(dup * ratio);
      return {
        totalTokens: Math.min(limit, staleTokens + duplicateTokens),
        staleTokens,
        staleCount,
        duplicateTokens,
        duplicateCount: dupCount,
        topItems,
      };
    },
  };
}

/**
 * True when running inside Windows Subsystem for Linux.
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

function cleanUserPromptTitle(raw) {
  let text = String(raw || '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/<\/?CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length > 56) text = `${text.slice(0, 55)}…`;
  return text;
}

/**
 * Extract a concise title from the first user prompt in a transcript file (reads at most 32KB).
 */
export function extractConversationTitle(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(32768);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return '';
    const chunk = buf.subarray(0, bytesRead).toString('utf-8');
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
      try {
        const obj = JSON.parse(trimmed);
        if ((obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') && typeof obj.content === 'string') {
          const title = cleanUserPromptTitle(obj.content);
          if (title) return title;
        }
      } catch {
        // Ignore truncated trailing line or malformed JSON.
      }
    }
  } catch {
    // Ignore unreadable file.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  return '';
}

function collectTranscriptCandidates(appDataDirs) {
  const candidates = [];
  const brainMtimes = [];
  for (const appData of appDataDirs) {
    const brainDir = join(appData, 'brain');
    let entries = [];
    try {
      const brainStat = statSync(brainDir);
      brainMtimes.push(`${brainDir}:${brainStat.mtimeMs}`);
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const appName = basename(appData);
    for (const ent of entries) {
      if (!ent.isDirectory() || !ID_RE.test(ent.name)) continue;
      const logsDir = join(brainDir, ent.name, '.system_generated', 'logs');
      for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const candidate = join(logsDir, fileName);
        try {
          const stat = statSync(candidate);
          if (stat.isFile()) {
            candidates.push({
              id: ent.name,
              path: candidate,
              appName,
              ino: stat.ino,
              mtimeMs: stat.mtimeMs,
              size: stat.size,
            });
            break;
          }
        } catch {
          // Check next transcript file candidate.
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { candidates, brainSig: brainMtimes.join('|') };
}

/**
 * List recent Antigravity conversations across app data directories, newest first.
 */
export function listRecentConversations({ appDataDirs = findAppDataDirs(), limit = 20 } = {}) {
  const { candidates } = collectTranscriptCandidates(appDataDirs);
  return candidates.slice(0, Math.max(0, limit)).map((c) => ({
    id: c.id,
    path: c.path,
    appName: c.appName,
    mtimeMs: c.mtimeMs,
    size: c.size,
    title: extractConversationTitle(c.path),
  }));
}

const UPPER_TOKENS = new Set(['gpt', 'o1', 'o3', 'o4', 'ai']);

/**
 * Normalize a raw model identifier by lowercasing and stripping effort-level suffixes.
 */
export function normalizeModelKey(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  return rawModel.trim().toLowerCase().replace(/-(xhigh|high|medium|low|xlow|minimal|max)$/i, '');
}

/**
 * Extract trailing effort suffix (xhigh, high, medium, low, xlow, minimal, max) from a raw model identifier.
 */
export function extractModelEffort(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const m = rawModel.trim().toLowerCase().match(/-(xhigh|high|medium|low|xlow|minimal|max)$/i);
  return m ? m[1] : '';
}

const SURVIVAL_BINS = [
  { id: '0-1m', label: '0–1m', minMs: 0, maxMs: 60_000 },
  { id: '1-2m', label: '1–2m', minMs: 60_000, maxMs: 120_000 },
  { id: '2-3m', label: '2–3m', minMs: 120_000, maxMs: 180_000 },
  { id: '3-4m', label: '3–4m', minMs: 180_000, maxMs: 240_000 },
  { id: '4-5m', label: '4–5m', minMs: 240_000, maxMs: 300_000 },
  { id: '5-10m', label: '5–10m', minMs: 300_000, maxMs: 600_000 },
  { id: '10-15m', label: '10–15m', minMs: 600_000, maxMs: 900_000 },
  { id: '>15m', label: '>15m', minMs: 900_000, maxMs: Infinity },
];

/**
 * Aggregate empirical cache survival events into piecewise bins, self-evictions, effort switches, and capped plot dots.
 */
export function buildSurvivalSummary(events = [], { excludedCompactions = 0 } = {}) {
  const bins = SURVIVAL_BINS.map((b) => ({
    ...b,
    hits: 0,
    misses: 0,
    total: 0,
    rate: null,
  }));

  const sameEffort = [];
  const effortSamples = [];
  let effortCount = 0;
  let effortMissedCount = 0;

  for (const e of events || []) {
    if (!e) continue;
    if (e.effortSwitch) {
      effortCount += 1;
      const missed = !e.warm;
      if (missed) effortMissedCount += 1;
      effortSamples.push({
        gapMs: Math.round(e.gapMs || 0),
        idleMs: e.idleMs != null ? Math.round(e.idleMs) : null,
        fromEffort: e.fromEffort || '',
        toEffort: e.toEffort || '',
        missed,
        missedTokens: Math.round(e.missedTokens || 0),
        observedAtMs: e.observedAtMs || 0,
      });
      continue;
    }
    if (!Number.isFinite(e.gapMs) || e.gapMs < 0 || typeof e.warm !== 'boolean') continue;
    sameEffort.push(e);
  }

  let totalCalls = 0;
  let hits = 0;
  let misses = 0;
  let longestHitEvent = null;
  let selfCount = 0;
  let selfMinRunMs = Infinity;
  let selfMaxRunMs = 0;
  let selfWasted = 0;
  const selfGapsMs = [];

  for (const e of sameEffort) {
    const binIdx = bins.findIndex((b) => e.gapMs >= b.minMs && e.gapMs < b.maxMs);
    if (binIdx < 0) continue;
    const bin = bins[binIdx];
    totalCalls += 1;
    bin.total += 1;
    if (e.warm) {
      hits += 1;
      bin.hits += 1;
      if (!longestHitEvent || e.gapMs > longestHitEvent.gapMs) {
        longestHitEvent = e;
      }
    } else {
      misses += 1;
      bin.misses += 1;
      if (e.selfEviction) {
        selfCount += 1;
        const runMs = Math.max(0, Math.round(e.prevRunMs || 0));
        if (runMs < selfMinRunMs) selfMinRunMs = runMs;
        if (runMs > selfMaxRunMs) selfMaxRunMs = runMs;
        selfWasted += Math.max(0, Math.round(e.missedTokens || 0));
        if (selfGapsMs.length < 12) selfGapsMs.push(Math.round(e.gapMs));
      }
    }
  }

  for (const bin of bins) {
    bin.rate = bin.total > 0 ? bin.hits / bin.total : null;
  }

  const ordered = [...sameEffort].sort((a, b) => (b.observedAtMs || 0) - (a.observedAtMs || 0));
  const hitCounts = new Map();
  const missCounts = new Map();
  const dots = [];

  for (const e of ordered) {
    const bin = bins.find((b) => e.gapMs >= b.minMs && e.gapMs < b.maxMs);
    if (!bin) continue;
    const maxPerOutcome = bin.id === '0-1m' ? 18 : bin.id === '>15m' ? 24 : 28;
    const counts = e.warm ? hitCounts : missCounts;
    const cur = counts.get(bin.id) || 0;
    const mustKeep = e === longestHitEvent || (!e.warm && e.selfEviction);
    if (!mustKeep && cur >= maxPerOutcome) continue;
    counts.set(bin.id, cur + 1);
    const dotRetention = Math.min(1, Math.max(0, e.retention || 0));
    dots.push({
      gapMs: Math.round(e.gapMs),
      warm: e.warm,
      retention: Number(dotRetention.toFixed(3)),
      selfEviction: Boolean(e.selfEviction),
      runMs: Math.round(e.prevRunMs || 0),
      idleMs: e.idleMs != null ? Math.round(e.idleMs) : null,
      binId: bin.id,
    });
  }
  dots.reverse();

  const sortedEffort = [...effortSamples]
    .sort((a, b) => (b.observedAtMs || 0) - (a.observedAtMs || 0))
    .slice(0, 10)
    .map(({ observedAtMs: _ts, ...rest }) => rest);

  return {
    totalCalls,
    hits,
    misses,
    bins,
    longestHit: longestHitEvent
      ? {
          gapMs: Math.round(longestHitEvent.gapMs),
          retention: Number(Math.min(1, Math.max(0, longestHitEvent.retention || 0)).toFixed(3)),
        }
      : null,
    selfEvictions: {
      count: selfCount,
      minRunMs: selfCount > 0 && Number.isFinite(selfMinRunMs) ? selfMinRunMs : 0,
      maxRunMs: selfCount > 0 ? selfMaxRunMs : 0,
      wastedTokens: selfWasted,
      gapsMs: selfGapsMs,
    },
    effortSwitches: {
      count: effortCount,
      missedCount: effortMissedCount,
      samples: sortedEffort,
    },
    excludedCompactions,
    dots,
  };
}

/**
 * Predict cache survival probability P(warm | elapsedMs) from a TTL profile.
 */
export function predictCacheWarmProbability(elapsedMs, ttlProfile) {
  const ttlMs = Math.max(1, Number(ttlProfile?.ttlMs) || DEFAULT_TTL_MS);
  const sharpness = Math.max(0.5, Number(ttlProfile?.sharpness) || 8);
  const t = Math.max(0, Number(elapsedMs) || 0);
  return 1 / (1 + Math.pow(t / ttlMs, sharpness));
}

/**
 * Estimate an adaptive per-model cache TTL profile from censored warm/cold gap observations.
 */
export function estimateTtlProfile(observations = [], { nowMs = Date.now(), priorMs = DEFAULT_TTL_MS } = {}) {
  const valid = [];
  for (const obs of observations || []) {
    if (!obs || !Number.isFinite(obs.gapMs) || obs.gapMs < 15_000 || typeof obs.warm !== 'boolean') continue;
    const obsAt = Number.isFinite(obs.observedAtMs) ? obs.observedAtMs : nowMs;
    const ageMs = Math.max(0, nowMs - obsAt);
    const weight = Math.max(0.05, Math.pow(0.5, ageMs / TTL_HALF_LIFE_MS));
    valid.push({
      gapMs: obs.gapMs,
      gapSec: obs.gapMs / 1000,
      warm: obs.warm,
      ageMs,
      weight,
    });
  }

  const points = [...valid]
    .sort((a, b) => a.ageMs - b.ageMs)
    .slice(0, 60)
    .map((item) => ({
      gapMs: Math.round(item.gapMs),
      warm: item.warm,
      ageDays: Number((item.ageMs / 86_400_000).toFixed(1)),
      weight: Number(item.weight.toFixed(2)),
    }));

  let warmCount = 0;
  let coldCount = 0;
  let allWarmMax = 0;
  let recentWarmMax = 0;
  let allColdMin = Infinity;
  let recentColdMin = Infinity;

  for (const item of valid) {
    if (item.warm) {
      warmCount += 1;
      if (item.gapMs > allWarmMax) allWarmMax = item.gapMs;
      if (item.weight >= 0.25 && item.gapMs > recentWarmMax) recentWarmMax = item.gapMs;
    } else {
      coldCount += 1;
      if (item.gapMs < allColdMin) allColdMin = item.gapMs;
      if (item.weight >= 0.25 && item.gapMs < recentColdMin) recentColdMin = item.gapMs;
    }
  }

  const sampleCount = valid.length;
  const longestWarmMs = recentWarmMax > 0 ? recentWarmMax : allWarmMax;
  const shortestColdMs = Number.isFinite(recentColdMin)
    ? recentColdMin
    : Number.isFinite(allColdMin)
      ? allColdMin
      : 0;

  if (sampleCount < 2) {
    return {
      ttlMs: priorMs,
      source: 'prior',
      regime: 'fixed',
      sharpness: 8,
      sampleCount,
      warmCount,
      coldCount,
      longestWarmMs,
      shortestColdMs,
      points,
    };
  }

  if (coldCount === 0) {
    if (longestWarmMs > priorMs * 0.85) {
      return {
        ttlMs: Math.min(3_600_000, Math.round(Math.max(priorMs, longestWarmMs * 1.15))),
        source: 'lower-bound',
        regime: 'fixed',
        sharpness: 8,
        sampleCount,
        warmCount,
        coldCount,
        longestWarmMs,
        shortestColdMs,
        points,
      };
    }
    return {
      ttlMs: priorMs,
      source: 'prior',
      regime: 'fixed',
      sharpness: 8,
      sampleCount,
      warmCount,
      coldCount,
      longestWarmMs,
      shortestColdMs,
      points,
    };
  }

  const recent = valid.filter((item) => item.weight >= 0.25);
  const fitPool =
    recent.some((item) => item.warm) && recent.some((item) => !item.warm) ? recent : valid;

  const priorSec = Math.max(1, priorMs / 1000);
  let bestScore = -Infinity;
  let bestT = Math.round(priorSec);
  let bestK = 8;

  for (const T of CANDIDATE_TTLS_SEC) {
    const tPriorPenalty = 0.6 * Math.pow(Math.log(T / priorSec), 2);
    for (const k of CANDIDATE_SHARPNESS) {
      let ll = 0;
      for (const item of fitPool) {
        const pRaw = 1 / (1 + Math.pow(item.gapSec / T, k));
        const p = Math.min(1 - 1e-6, Math.max(1e-6, pRaw));
        ll += item.weight * (item.warm ? Math.log(p) : Math.log(1 - p));
      }
      const score = ll - tPriorPenalty - 0.35 * Math.pow(Math.log(k / 8), 2);
      if (score > bestScore) {
        bestScore = score;
        bestT = T;
        bestK = k;
      }
    }
  }

  const regime =
    warmCount > 0 && coldCount > 0 && (longestWarmMs > shortestColdMs * 1.25 || bestK <= 3)
      ? 'variable'
      : 'fixed';

  return {
    ttlMs: bestT * 1000,
    source: 'learned',
    regime,
    sharpness: bestK,
    sampleCount,
    warmCount,
    coldCount,
    longestWarmMs,
    shortestColdMs,
    points,
  };
}

/**
 * Clear in-memory parser caches (primarily for isolated test runs).
 */
export function clearParserCaches() {
  snapshotCache.clear();
  ttlObsCache.clear();
  crossSessionScanCache.clear();
  lineCache.clear();
  parserStats.fullReads = 0;
  parserStats.incrementalReads = 0;
  parserStats.siblingParses = 0;
}

/**
 * Convert a raw model identifier into a clean human-readable display string.
 */
export function formatModelName(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const stripped = rawModel.trim().replace(/-(xhigh|high|medium|low|xlow|minimal|max)$/i, '');
  if (!stripped) return '';
  if (/(?:^|[-_])neon(?:$|[-_])/i.test(stripped)) return 'Orchestrator';
  const rawParts = stripped.split(/[-_]+/).filter(Boolean);
  const merged = [];
  for (const part of rawParts) {
    if (/^\d+$/.test(part) && merged.length > 0 && /^\d+$/.test(merged[merged.length - 1])) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}.${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged
    .map((part) => {
      const lower = part.toLowerCase();
      if (UPPER_TOKENS.has(lower)) return lower.toUpperCase();
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/**
 * Format a compact header model string for single-model or plan-execute orchestrator sessions.
 */
export function formatHeaderModelName(plannerModel, executorModel, fallbackModel = '') {
  const pName = formatModelName(plannerModel);
  const eName = formatModelName(executorModel);
  if (pName && eName && pName !== eName) {
    const pWords = pName.split(/\s+/);
    const eWords = eName.split(/\s+/);
    let prefixLen = 0;
    while (
      prefixLen < pWords.length &&
      prefixLen < eWords.length - 1 &&
      pWords[prefixLen].toLowerCase() === eWords[prefixLen].toLowerCase()
    ) {
      prefixLen += 1;
    }
    const shortExec = eWords.slice(prefixLen).join(' ');
    return `${pName} · ${shortExec}`;
  }
  return formatModelName(fallbackModel || plannerModel || executorModel);
}

/**
 * Infer a model's maximum context window size (in tokens) from its identifier.
 */
export function inferModelContextLimit(rawModel) {
  const m = String(rawModel || '').toLowerCase().trim();
  if (!m) return 200_000;
  if (/gemini-1\.5-pro/.test(m)) return 2_000_000;
  if (/gemini-(?:1\.5|2|2\.5|3|4)/.test(m)) return 1_000_000;
  if (/claude/.test(m)) return /-1m\b/.test(m) ? 1_000_000 : 200_000;
  if (/gpt-4\.1/.test(m)) return 1_000_000;
  if (/gpt-5/.test(m)) return 400_000;
  if (/\bo[134](?:-|$)/.test(m)) return 200_000;
  if (/gpt-4o/.test(m)) return 128_000;
  return 200_000;
}

/**
 * Safely unwrap JSON-quoted string arguments stored in transcript tool_calls.
 */
export function unquoteArg(val) {
  if (val == null) return '';
  if (typeof val !== 'string') return String(val);
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return val;
}

/**
 * Classify a tool name and its arguments into one of the clean tool-result buckets.
 */
export function classifyTool(toolName, args = {}) {
  if (FILE_READ_TOOLS.has(toolName)) {
    const rawPath = unquoteArg(
      args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile || args?.DirectoryPath || args?.SearchPath,
    );
    if (/\/skills\//i.test(rawPath) || /\\skills\\/i.test(rawPath) || /SKILL\.md$/i.test(rawPath)) {
      return 'skills';
    }
    return 'files';
  }
  if (SHELL_TOOLS.has(toolName)) return 'terminal';
  if (WEB_TOOLS.has(toolName)) return 'web';
  return 'mcpTools';
}

function truncateText(str, maxLen = 36) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Produce a concise human-readable label and detail string for a transcript tool call.
 */
export function describeToolCall(tc) {
  const tool = tc?.name || 'tool';
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};

  if (FILE_READ_TOOLS.has(tool)) {
    const rawPath = unquoteArg(
      args.Path || args.AbsolutePath || args.File || args.TargetFile || args.DirectoryPath || args.SearchPath,
    );
    if (rawPath) {
      let base = basename(rawPath) || rawPath;
      if (/^skill\.md$/i.test(base)) {
        const parent = basename(dirname(rawPath));
        if (parent && parent !== '.' && parent !== '/') {
          base = `${parent}/${base}`;
        }
      }
      const start = unquoteArg(args.StartLine);
      const end = unquoteArg(args.EndLine);
      const range = start && end ? `:${start}-${end}` : start ? `:${start}` : '';
      return { label: `${base}${range}`, detail: rawPath, tool };
    }
    const query = unquoteArg(args.Query || args.Pattern);
    if (query) {
      return { label: `${tool}: ${truncateText(query, 28)}`, detail: query, tool };
    }
    return { label: tool, detail: tool, tool };
  }

  if (tool === 'run_command') {
    const summary = unquoteArg(args.toolSummary);
    const cmd = unquoteArg(args.CommandLine);
    const label = summary ? truncateText(summary, 38) : truncateText(cmd, 38) || 'Command';
    return { label, detail: cmd || label, tool };
  }

  if (tool === 'search_web') {
    const query = unquoteArg(args.query);
    return {
      label: query ? `Web: ${truncateText(query, 32)}` : 'Web search',
      detail: query || 'search_web',
      tool,
    };
  }

  if (tool === 'read_url_content') {
    const url = unquoteArg(args.Url || args.url);
    return { label: truncateText(url, 36) || 'Read URL', detail: url || 'read_url_content', tool };
  }

  if (EDIT_TOOLS.has(tool)) {
    const rawPath = unquoteArg(args.Path || args.TargetFile || args.AbsolutePath);
    const base = rawPath ? basename(rawPath) || rawPath : '';
    const verb = tool === 'write_file' ? 'Write' : 'Edit';
    return {
      label: base ? `${verb} ${base}` : tool,
      detail: rawPath || tool,
      tool,
    };
  }

  if (tool === 'call_mcp_tool') {
    const srv = unquoteArg(args.ServerName);
    const fn = unquoteArg(args.ToolName);
    const combined = srv && fn ? `${srv}/${fn}` : fn || srv || 'MCP call';
    return { label: truncateText(combined, 38), detail: combined, tool };
  }

  if (tool === 'read_resource' || tool === 'list_resources') {
    const uri = unquoteArg(args.Uri || args.ServerName);
    return { label: uri ? truncateText(uri, 34) : tool, detail: uri || tool, tool };
  }

  if (tool === 'exit_plan_mode') {
    return { label: 'Execution plan', detail: 'exit_plan_mode plan', tool };
  }

  return { label: tool, detail: tool, tool };
}

// Far above any real context window, low enough that sums over a session stay finite.
const MAX_STEP_TOKENS = 1e12;

/** A transcript token count as a finite, non-negative number (0 when absent or junk). */
function tokenCount(v) {
  return Number.isFinite(v) ? Math.min(MAX_STEP_TOKENS, Math.max(0, v)) : 0;
}

function allocateProportionally(total, weights, fallbackKey, keys = DYNAMIC_KEYS) {
  const out = {};
  let sumWeights = 0;
  let maxKey = fallbackKey;
  let maxWeight = -1;

  for (const k of keys) {
    const w = Math.max(0, weights[k] || 0);
    sumWeights += w;
    if (w > maxWeight) {
      maxWeight = w;
      maxKey = k;
    }
    out[k] = 0;
  }

  if (total <= 0) return out;
  if (sumWeights <= 0) {
    out[fallbackKey] = total;
    return out;
  }

  let allocated = 0;
  for (const k of keys) {
    const w = Math.max(0, weights[k] || 0);
    const share = Math.floor((total * w) / sumWeights);
    out[k] = share;
    allocated += share;
  }
  out[maxKey] += total - allocated;
  return out;
}

/**
 * Parse a transcript JSONL string into context breakdown, cache metrics, top hogs, and turn history.
 */
export function parseTranscript(text, fileSizeBytes = 0, fallbackMtimeMs = 0) {
  return analyzeTranscriptSteps(parseJsonLines(String(text ?? '')), fileSizeBytes, fallbackMtimeMs);
}

function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    // Ignore a torn trailing line while a write is in flight.
    return null;
  }
}

function parseJsonLines(text, into = []) {
  for (const line of text.split('\n')) {
    const obj = parseJsonLine(line);
    if (obj) into.push(obj);
  }
  return into;
}

const NEWLINE = 0x0a;
const SIG_BYTES = 256;
const MAX_LINE_CACHE_ENTRIES = 8;
const lineCache = new Map();
const parserStats = { fullReads: 0, incrementalReads: 0, siblingParses: 0 };

/**
 * Counters for how transcripts were read since the last `clearParserCaches()`
 * (full re-parses, incremental appends, sibling-session parses).
 */
export function parserCacheStats() {
  return { ...parserStats, lineCacheEntries: lineCache.size };
}

function readBytes(fd, position, length) {
  const buf = Buffer.allocUnsafe(Math.max(0, length));
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, position + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/**
 * Read a transcript's parsed JSONL steps, re-parsing only bytes appended since
 * the last call. Only complete (newline-terminated) lines are committed; a
 * trailing partial line is parsed on each read but never cached. Falls back to
 * a full parse when the file shrank, was replaced (inode), its head or the
 * bytes just before the committed offset changed (rewrite), or the parser
 * version changed. The returned array is equivalent to
 * `parseJsonLines(readFileSync(path, 'utf-8'))`.
 */
export function readTranscriptSteps(path, stat = statSync(path)) {
  const size = Math.max(0, Number(stat.size) || 0);
  let fd;
  try {
    fd = openSync(path, 'r');
    // 64-bit NTFS file IDs lose low bits as a Number; compare the exact value.
    // (Some filesystems report 0; the head/tail signatures still guard those.)
    const ino = String(fstatSync(fd, { bigint: true }).ino);
    let entry = lineCache.get(path);
    let start = 0;
    if (
      entry &&
      entry.version === PARSER_VERSION &&
      entry.ino === ino &&
      size >= entry.offset &&
      entry.offset > 0
    ) {
      const headLen = Math.min(SIG_BYTES, entry.offset);
      const tailLen = Math.min(SIG_BYTES, entry.offset);
      const head = readBytes(fd, 0, headLen);
      const tail = readBytes(fd, entry.offset - tailLen, tailLen);
      if (head.equals(entry.headSig) && tail.equals(entry.tailSig)) {
        start = entry.offset;
      } else {
        entry = null;
      }
    } else {
      entry = null;
    }

    const chunk = readBytes(fd, start, size - start);
    const lastNl = chunk.lastIndexOf(NEWLINE);
    const committedEnd = lastNl >= 0 ? lastNl + 1 : 0;
    const steps = entry ? entry.steps : [];
    if (committedEnd > 0) parseJsonLines(chunk.subarray(0, committedEnd).toString('utf-8'), steps);
    const offset = start + committedEnd;

    if (entry) parserStats.incrementalReads += 1;
    else parserStats.fullReads += 1;

    if (offset > 0) {
      const headSig = entry && entry.headSig.length >= Math.min(SIG_BYTES, offset)
        ? entry.headSig
        : Buffer.from(start === 0 ? chunk.subarray(0, Math.min(SIG_BYTES, offset)) : readBytes(fd, 0, Math.min(SIG_BYTES, offset)));
      const tailLen = Math.min(SIG_BYTES, offset);
      const tailSig =
        committedEnd >= tailLen
          ? Buffer.from(chunk.subarray(committedEnd - tailLen, committedEnd))
          : readBytes(fd, offset - tailLen, tailLen);
      lineCache.delete(path);
      if (lineCache.size >= MAX_LINE_CACHE_ENTRIES) lineCache.delete(lineCache.keys().next().value);
      lineCache.set(path, { version: PARSER_VERSION, ino, offset, steps, headSig, tailSig });
    } else {
      lineCache.delete(path);
    }

    const tailStep = committedEnd < chunk.length ? parseJsonLine(chunk.subarray(committedEnd).toString('utf-8')) : null;
    return tailStep ? [...steps, tailStep] : steps.slice();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Analyze already-parsed transcript steps (see `readTranscriptSteps`) into a snapshot.
 */
export function analyzeTranscriptSteps(steps, fileSizeBytes = 0, fallbackMtimeMs = 0) {
  const buckets = {
    files: 0,
    skills: 0,
    terminal: 0,
    web: 0,
    mcpTools: 0,
    systemPrompt: 0,
    summary: 0,
    thinking: 0,
    assistant: 0,
    userMessages: 0,
  };

  let prevCtx = 0;
  let prevOutput = 0;
  let prevModel = '';
  let prevModelKey = '';
  let prevPhase = 'plan';
  let prevTurnIdx = -1;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let peakContext = 0;
  let rawModel = '';
  let inExecutionPhase = false;
  let usedPlanExecute = false;
  let plannerModel = '';
  let executorModel = '';
  let pendingCheckpoint = null;

  const turns = [];
  const allHogs = [];
  const modelCaches = new Map();
  const lastByModelPhase = new Map();
  const lastCtxByModel = new Map();
  const ttlObservations = [];
  const survivalEvents = [];
  let compactionCount = 0;
  const busts = {
    ttlExpired: 0,
    prefixMutated: 0,
    wastedTokens: 0,
  };
  const deadWeight = createDeadWeightTracker();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      inExecutionPhase = false;
      continue;
    }
    if (step.type === 'CHECKPOINT') {
      const done =
        step.status === 'DONE' ||
        (Number.isFinite(step.output_tokens) && step.output_tokens > 0) ||
        (typeof step.content === 'string' && step.content.length > 0);
      if (!done) continue;
      inExecutionPhase = false;
      compactionCount += 1;
      lastByModelPhase.clear();
      lastCtxByModel.clear();
      deadWeight.reset();
      const summaryTokens =
        Number.isFinite(step.output_tokens) && step.output_tokens > 0
          ? tokenCount(step.output_tokens)
          : Math.ceil((typeof step.content === 'string' ? step.content.length : 0) / 3.8);
      for (const k of DYNAMIC_KEYS) {
        buckets[k] = 0;
      }
      buckets.summary = summaryTokens;
      for (const entry of modelCaches.values()) {
        entry.cachedPrefix = 0;
        entry.newInput = 0;
        entry.cacheRate = 0;
        entry.compacted = true;
      }
      allHogs.length = 0;
      if (summaryTokens >= 50) {
        allHogs.push({
          label: 'Compaction summary',
          detail: 'Compacted conversation context summary',
          tool: 'CHECKPOINT',
          category: 'summary',
          tokens: summaryTokens,
          turn: turns.length + 1,
        });
      }
      pendingCheckpoint = {
        stepIndex: Number.isFinite(step.step_index) ? step.step_index : i,
        createdAt: step.created_at || null,
        summaryTokens,
        preCompactCtx: pendingCheckpoint ? pendingCheckpoint.preCompactCtx : prevCtx,
        index: i,
      };
      continue;
    }
    if (
      step.type !== 'PLANNER_RESPONSE' ||
      (!Number.isFinite(step.input_tokens) && !Number.isFinite(step.cache_read_tokens))
    ) {
      continue;
    }

    const newInput = tokenCount(step.input_tokens);
    const cacheRead = tokenCount(step.cache_read_tokens);
    const output = tokenCount(step.output_tokens);
    const ctx = newInput + cacheRead;
    const turnNumber = turns.length + 1;

    totalOutput += output;
    if (ctx > peakContext) peakContext = ctx;
    if (typeof step.model === 'string' && step.model) {
      rawModel = step.model;
      if (inExecutionPhase) {
        executorModel = step.model;
      } else {
        plannerModel = step.model;
      }
    }

    const prevStep = !pendingCheckpoint && prevTurnIdx >= 0 ? steps[prevTurnIdx] : null;
    const prevToolCalls = Array.isArray(prevStep?.tool_calls) ? prevStep.tool_calls : [];

    const betweenStart = pendingCheckpoint ? pendingCheckpoint.index + 1 : prevTurnIdx + 1;
    const between = steps.slice(betweenStart, i);
    const est = {
      files: 0,
      skills: 0,
      terminal: 0,
      web: 0,
      mcpTools: 0,
      thinking: 0,
      assistant: 0,
      userMessages: 0,
    };
    const pendingHogs = [];
    const readEst = new Map();
    let toolCount = 0;
    let toolResultIdx = 0;

    for (const s of between) {
      const isUser = s.type === 'USER_INPUT' || s.source === 'USER_EXPLICIT';
      const contentLen = typeof s.content === 'string' ? s.content.length : 0;
      if (isUser) {
        const mediaCount = Array.isArray(s.media) ? s.media.length : 0;
        est.userMessages += Math.ceil(contentLen / 3.5) + mediaCount * 258;
      } else if (
        s.type !== 'PLANNER_RESPONSE' &&
        s.type !== 'SYSTEM_MESSAGE' &&
        s.type !== 'ERROR_MESSAGE' &&
        s.type !== 'CHECKPOINT'
      ) {
        const tc = prevToolCalls[toolResultIdx];
        toolResultIdx += 1;
        toolCount += 1;
        const cat = classifyTool(tc?.name, tc?.args);
        const estTok = Math.ceil(contentLen / 3.2);
        est[cat] += estTok;
        if (cat === 'files' && CONTENT_READ_TOOLS.has(tc?.name)) {
          readEst.set(toolResultIdx - 1, estTok);
        }
        if (estTok >= 40) {
          const desc = describeToolCall(tc);
          pendingHogs.push({
            label: desc.label,
            detail: desc.detail,
            tool: desc.tool,
            category: cat,
            estTokens: estTok,
            turn: turnNumber,
          });
        }
      }
    }

    if (prevStep) {
      const rawThinkingLen = typeof prevStep.thinking === 'string' ? prevStep.thinking.length : 0;
      const contentLen = typeof prevStep.content === 'string' ? prevStep.content.length : 0;
      let assistantCallChars = 0;
      let planChars = 0;

      for (const tc of prevToolCalls) {
        let tcLen = 0;
        try {
          tcLen = JSON.stringify(tc).length;
        } catch {
          tcLen = 0;
        }
        if (tc?.name === 'exit_plan_mode') {
          planChars += tcLen;
          const planEst = Math.ceil(tcLen / 3.5);
          if (planEst >= 50) {
            pendingHogs.push({
              label: 'Execution plan',
              detail: 'exit_plan_mode plan',
              tool: 'exit_plan_mode',
              category: 'thinking',
              estTokens: planEst,
              turn: turnNumber,
            });
          }
        } else {
          assistantCallChars += tcLen;
          if (EDIT_TOOLS.has(tc?.name)) {
            const editEst = Math.ceil(tcLen / 3.5);
            if (editEst >= 50) {
              const desc = describeToolCall(tc);
              pendingHogs.push({
                label: desc.label,
                detail: desc.detail,
                tool: desc.tool,
                category: 'assistant',
                estTokens: editEst,
                turn: turnNumber,
              });
            }
          }
        }
      }

      const estAssistant = Math.ceil((contentLen + assistantCallChars) / 3.5);
      const estThinkingRaw = Math.ceil((rawThinkingLen + planChars) / 3.5);
      const unprintedGap = Math.max(0, prevOutput - estAssistant - estThinkingRaw);
      est.assistant = estAssistant;
      est.thinking = estThinkingRaw + unprintedGap;
    }

    let compacted = false;
    let delta = prevTurnIdx === -1 ? ctx : ctx - prevCtx;
    let topContributors = null;
    // Scale from estimated read sizes to tokens actually in context (0 = drop).
    let readScale = 0;

    if (pendingCheckpoint) {
      compacted = true;
      delta = ctx - pendingCheckpoint.preCompactCtx;
      buckets.systemPrompt = Math.min(buckets.systemPrompt, ctx);
      const remAfterSys = Math.max(0, ctx - buckets.systemPrompt);
      for (const k of DYNAMIC_KEYS) {
        buckets[k] = 0;
      }
      if (remAfterSys <= buckets.summary) {
        buckets.summary = remAfterSys;
      } else {
        const extra = remAfterSys - buckets.summary;
        const nonSummaryEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
        if (nonSummaryEst > 0) {
          const dynamicShare = Math.min(extra, nonSummaryEst);
          const additions = allocateProportionally(dynamicShare, est, 'userMessages');
          for (const k of DYNAMIC_KEYS) {
            buckets[k] = additions[k];
          }
          buckets.summary += extra - dynamicShare;
          const scale = dynamicShare / nonSummaryEst;
          readScale = scale;
          topContributors = rankContributors(pendingHogs, scale);
          for (const hog of pendingHogs) {
            const tokens = Math.round(hog.estTokens * scale);
            if (tokens >= 50) {
              allHogs.push({
                label: hog.label,
                detail: hog.detail,
                tool: hog.tool,
                category: hog.category,
                tokens,
                turn: hog.turn,
              });
            }
          }
        } else {
          buckets.summary += extra;
        }
      }
      const summaryIdx = allHogs.findIndex(
        (h) => h.tool === 'CHECKPOINT' && h.category === 'summary',
      );
      if (buckets.summary >= 50) {
        if (summaryIdx >= 0) {
          allHogs[summaryIdx].tokens = buckets.summary;
          allHogs[summaryIdx].turn = turnNumber;
        } else {
          allHogs.push({
            label: 'Compaction summary',
            detail: 'Compacted conversation context summary',
            tool: 'CHECKPOINT',
            category: 'summary',
            tokens: buckets.summary,
            turn: turnNumber,
          });
        }
      } else if (summaryIdx >= 0) {
        allHogs.splice(summaryIdx, 1);
      }
      pendingCheckpoint = null;
    } else if (prevTurnIdx === -1) {
      buckets.userMessages = Math.min(ctx, est.userMessages);
      buckets.systemPrompt = Math.max(0, ctx - buckets.userMessages);
    } else if (delta >= 0) {
      const totalEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
      const additions = allocateProportionally(delta, est, 'thinking');
      for (const k of DYNAMIC_KEYS) {
        buckets[k] += additions[k];
      }
      const scale = totalEst > 0 ? delta / totalEst : 1;
      readScale = scale;
      for (const hog of pendingHogs) {
        const tokens = Math.round(hog.estTokens * scale);
        if (tokens >= 50) {
          allHogs.push({
            label: hog.label,
            detail: hog.detail,
            tool: hog.tool,
            category: hog.category,
            tokens,
            turn: hog.turn,
          });
        }
      }
    } else {
      const sameModel = !prevModel || (step.model || rawModel) === prevModel;
      // A drop on a hand-off to another model only means compaction if that
      // model's own context shrank; otherwise it is just a smaller context.
      const prevOwnCtx = lastCtxByModel.get(normalizeModelKey(step.model || rawModel));
      compacted = sameModel || (prevOwnCtx != null && ctx < prevOwnCtx * 0.7);
      buckets.systemPrompt = Math.min(buckets.systemPrompt, ctx);
      const rem = Math.max(0, ctx - buckets.systemPrompt);
      const priorNonSys = SCALABLE_KEYS.reduce((acc, k) => acc + buckets[k], 0);
      const nextScaled = allocateProportionally(rem, buckets, 'thinking', SCALABLE_KEYS);
      for (const k of SCALABLE_KEYS) {
        buckets[k] = nextScaled[k];
      }
      if (compacted && priorNonSys > 0) {
        const ratio = rem / priorNonSys;
        for (const hog of allHogs) {
          hog.tokens = Math.round(hog.tokens * ratio);
        }
      }
      if (compacted) {
        deadWeight.reset();
      } else {
        const totalEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
        readScale = totalEst > 0 ? Math.min(1, rem / totalEst) : 0;
      }
    }

    // Replay the previous turn's calls in order: a read joins the context,
    // an edit supersedes every earlier read of that file.
    for (let j = 0; j < prevToolCalls.length; j++) {
      const tc = prevToolCalls[j];
      if (readEst.has(j)) {
        if (readScale > 0) deadWeight.read(tc, Math.round(readEst.get(j) * readScale), turnNumber);
      } else if (EDIT_TOOLS.has(tc?.name)) {
        deadWeight.edit(tc, turnNumber);
      }
    }

    const turnModel = step.model || rawModel;
    const turnModelName = formatModelName(turnModel);
    const turnModelKey = normalizeModelKey(turnModel);
    const turnEffort = extractModelEffort(turnModel);
    const phase = inExecutionPhase ? 'exec' : 'plan';

    // Blame this turn's growth on its tool calls, measured against this
    // model's own previous context: on a hand-off between models (e.g.
    // Orchestrator ↔ executor) the raw delta mostly reflects the other
    // model's context size, not what was added.
    if (!compacted && topContributors == null && prevTurnIdx >= 0) {
      const crossModel = turnModelKey !== prevModelKey;
      const prevOwnCtx = lastCtxByModel.get(turnModelKey);
      const ownDelta = crossModel ? (prevOwnCtx != null ? ctx - prevOwnCtx : null) : delta;
      const totalEst = DYNAMIC_KEYS.reduce((acc, k) => acc + est[k], 0);
      if (ownDelta != null && ownDelta > 0 && totalEst > 0) {
        // Across a hand-off the delta also spans the other model's turns, so
        // never scale estimates up beyond what was actually read.
        const scale = crossModel ? Math.min(1, ownDelta / totalEst) : ownDelta / totalEst;
        topContributors = rankContributors(pendingHogs, scale);
      }
    }
    const modelPhaseKey = `${turnModelKey}:${phase}`;
    const prevSame = lastByModelPhase.get(modelPhaseKey) || null;

    const turnTs = step.created_at ? Date.parse(step.created_at) : NaN;
    const hasTurnTs = Number.isFinite(turnTs);
    const turnMs = hasTurnTs ? turnTs : fallbackMtimeMs || 0;

    let turnEndMs = turnMs;
    if (hasTurnTs && i + 1 < steps.length) {
      const nextStep = steps[i + 1];
      const isNextBoundary =
        nextStep.type === 'USER_INPUT' ||
        nextStep.source === 'USER_EXPLICIT' ||
        nextStep.type === 'PLANNER_RESPONSE' ||
        nextStep.type === 'CHECKPOINT';
      if (!isNextBoundary && nextStep.created_at) {
        const nextTs = Date.parse(nextStep.created_at);
        if (Number.isFinite(nextTs) && nextTs >= turnMs) {
          turnEndMs = nextTs;
        }
      }
    }

    let turnGapMs = null;
    let idleMs = null;
    let prevRunMs = 0;
    if (prevSame && hasTurnTs && prevSame.hasTs && turnMs >= prevSame.turnStartMs) {
      turnGapMs = turnMs - prevSame.turnStartMs;
      prevRunMs = prevSame.turnEndMs > prevSame.turnStartMs ? prevSame.turnEndMs - prevSame.turnStartMs : 0;
      idleMs = Math.max(0, turnMs - prevSame.turnEndMs);
    }

    const isIncompleteTurn =
      ctx === 0 || (typeof step.status === 'string' && step.status !== 'DONE');
    const hasHarnessMessage = between.some(
      (s) => s.type === 'SYSTEM_MESSAGE' || s.type === 'ERROR_MESSAGE',
    );
    const isConsecutiveSameModelPhase =
      prevTurnIdx >= 0 && turnModelKey === prevModelKey && phase === prevPhase;

    const retention = prevSame && prevSame.ctx > 0 ? Math.min(1, Math.max(0, cacheRead / prevSame.ctx)) : 0;
    const isEffortSwitch = Boolean(
      !compacted &&
        !isIncompleteTurn &&
        !hasHarnessMessage &&
        isConsecutiveSameModelPhase &&
        prevSame &&
        turnEffort &&
        prevSame.effort &&
        turnEffort !== prevSame.effort,
    );
    let selfEviction = false;

    if (
      !compacted &&
      !isIncompleteTurn &&
      !hasHarnessMessage &&
      isConsecutiveSameModelPhase &&
      prevSame &&
      turnGapMs !== null &&
      prevSame.ctx >= 4096
    ) {
      if (isEffortSwitch) {
        survivalEvents.push({
          modelKey: turnModelKey,
          effortSwitch: true,
          fromEffort: prevSame.effort,
          toEffort: turnEffort,
          gapMs: turnGapMs,
          idleMs,
          prevRunMs,
          warm: retention >= 0.5,
          retention,
          missedTokens: Math.max(0, prevSame.ctx - cacheRead),
          observedAtMs: turnMs,
        });
      } else if (retention >= 0.5 || retention < 0.1) {
        const warm = retention >= 0.5;
        selfEviction = Boolean(!warm && prevRunMs >= 45_000 && idleMs !== null && idleMs <= 5_000);
        survivalEvents.push({
          modelKey: turnModelKey,
          effortSwitch: false,
          gapMs: turnGapMs,
          idleMs,
          prevRunMs,
          warm,
          retention,
          missedTokens: warm ? 0 : Math.max(0, prevSame.ctx - cacheRead),
          selfEviction,
          observedAtMs: turnMs,
        });

        if (turnGapMs >= 15_000) {
          if (warm) {
            ttlObservations.push({
              modelKey: turnModelKey,
              modelName: turnModelName,
              gapMs: turnGapMs,
              warm: true,
              observedAtMs: turnMs,
            });
          } else if (turnGapMs >= 30_000 && !selfEviction) {
            ttlObservations.push({
              modelKey: turnModelKey,
              modelName: turnModelName,
              gapMs: turnGapMs,
              warm: false,
              observedAtMs: turnMs,
            });
          }
        }
      }
    }

    totalCacheRead += cacheRead;
    let cacheEvent = null;
    let missedCacheTokens = 0;
    if (compacted) {
      cacheEvent = 'compacted';
    } else if (prevTurnIdx >= 0 && (turnModelKey !== prevModelKey || phase !== prevPhase)) {
      cacheEvent = 'model_switch';
    } else if (isEffortSwitch && retention < 0.25) {
      cacheEvent = 'effort_switch';
    } else if (
      !isIncompleteTurn &&
      !hasHarnessMessage &&
      prevSame &&
      prevSame.ctx >= 4096 &&
      retention < 0.25
    ) {
      missedCacheTokens = Math.max(0, prevSame.ctx - cacheRead);
      if (turnGapMs !== null && turnGapMs < 30_000) {
        cacheEvent = 'prefix_mutated';
        busts.prefixMutated += 1;
        busts.wastedTokens += missedCacheTokens;
      } else {
        cacheEvent = 'ttl_expired';
        busts.ttlExpired += 1;
        busts.wastedTokens += missedCacheTokens;
      }
    }

    if (turnModelName) {
      const prevEntry = modelCaches.get(turnModelName);
      modelCaches.set(turnModelName, {
        model: turnModel,
        modelKey: turnModelKey,
        modelName: turnModelName,
        cachedPrefix: cacheRead,
        newInput,
        contextTokens: ctx,
        cacheRate: ctx > 0 ? cacheRead / ctx : 0,
        lastOutput: output,
        totalOutput: (prevEntry?.totalOutput || 0) + output,
        turnCount: (prevEntry?.turnCount || 0) + 1,
        lastTurnAt: step.created_at || null,
        lastTurnMs: turnMs,
        compacted: false,
      });
    }

    if (!isIncompleteTurn) {
      lastCtxByModel.set(turnModelKey, ctx);
      lastByModelPhase.set(modelPhaseKey, {
        ctx,
        turnStartMs: turnMs,
        turnEndMs,
        hasTs: hasTurnTs,
        model: turnModel,
        effort: turnEffort,
        phase,
      });
    }

    turns.push({
      turn: turnNumber,
      stepIndex: Number.isFinite(step.step_index) ? step.step_index : i,
      createdAt: step.created_at || null,
      model: turnModel,
      modelName: turnModelName,
      contextTokens: ctx,
      cacheReadTokens: cacheRead,
      newInputTokens: newInput,
      outputTokens: output,
      deltaTokens: delta,
      cacheRate: ctx > 0 ? cacheRead / ctx : 0,
      toolCount,
      compacted,
      cacheEvent,
      gapMs: turnGapMs,
      missedCacheTokens,
      ...(topContributors ? { topContributors } : {}),
    });

    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        if (tc?.name === 'exit_plan_mode') {
          inExecutionPhase = true;
          usedPlanExecute = true;
        } else if (tc?.name === 'enter_plan_mode') {
          inExecutionPhase = false;
        }
      }
    }

    prevCtx = ctx;
    prevOutput = output;
    prevModel = turnModel || prevModel;
    if (!isIncompleteTurn) {
      prevModelKey = turnModelKey || prevModelKey;
      prevPhase = phase;
    }
    prevTurnIdx = i;
  }

  // Edits issued by the latest turn already make earlier reads stale for the next request.
  if (!pendingCheckpoint && prevTurnIdx >= 0 && Array.isArray(steps[prevTurnIdx]?.tool_calls)) {
    for (const tc of steps[prevTurnIdx].tool_calls) {
      if (EDIT_TOOLS.has(tc?.name)) deadWeight.edit(tc);
    }
  }

  const realTurnCount = turns.length;
  const compactedPending = Boolean(pendingCheckpoint);
  if (pendingCheckpoint) {
    const compactedCtx = buckets.systemPrompt + buckets.summary;
    turns.push({
      turn: turns.length + 1,
      stepIndex: pendingCheckpoint.stepIndex,
      createdAt: pendingCheckpoint.createdAt,
      model: '',
      modelName: '',
      contextTokens: compactedCtx,
      cacheReadTokens: 0,
      newInputTokens: compactedCtx,
      outputTokens: pendingCheckpoint.summaryTokens,
      deltaTokens: compactedCtx - pendingCheckpoint.preCompactCtx,
      cacheRate: 0,
      toolCount: 0,
      compacted: true,
      isCheckpoint: true,
      cacheEvent: 'compacted',
      gapMs: null,
      missedCacheTokens: 0,
    });
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const currentContext = lastTurn ? lastTurn.contextTokens : 0;
  const plannerModelName = formatModelName(plannerModel);
  const executorModelName = usedPlanExecute ? formatModelName(executorModel) : '';
  const modelName = usedPlanExecute
    ? formatHeaderModelName(plannerModel, executorModel, rawModel)
    : formatModelName(rawModel);
  const modelContextLimit =
    usedPlanExecute && plannerModel && executorModel
      ? Math.min(inferModelContextLimit(plannerModel), inferModelContextLimit(executorModel))
      : inferModelContextLimit(rawModel);

  const lastTurnAt = lastTurn?.createdAt || null;
  const parsedLastMs = lastTurnAt ? Date.parse(lastTurnAt) : NaN;
  const lastTurnMs = Number.isFinite(parsedLastMs) ? parsedLastMs : fallbackMtimeMs || 0;

  const refNowMs = Number.isFinite(parsedLastMs) ? parsedLastMs : fallbackMtimeMs > 0 ? fallbackMtimeMs : Date.now();
  const obsByModel = new Map();
  for (const obs of ttlObservations) {
    const k = obs.modelKey || '';
    let arr = obsByModel.get(k);
    if (!arr) {
      arr = [];
      obsByModel.set(k, arr);
    }
    arr.push(obs);
  }
  const survByModel = new Map();
  for (const ev of survivalEvents) {
    const k = ev.modelKey || '';
    let arr = survByModel.get(k);
    if (!arr) {
      arr = [];
      survByModel.set(k, arr);
    }
    arr.push(ev);
  }
  const ttlProfileForKey = (k) => estimateTtlProfile(obsByModel.get(k) || [], { nowMs: refNowMs });
  const survivalForKey = (k) =>
    buildSurvivalSummary(survByModel.get(k) || [], { excludedCompactions: compactionCount });

  const topHogs = allHogs
    .filter((h) => h.tokens >= 50)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  const cacheModels = [];
  const seenCacheModels = new Set();
  const pushCacheModel = (name) => {
    if (!name || seenCacheModels.has(name)) return;
    const entry = modelCaches.get(name);
    if (!entry) return;
    seenCacheModels.add(name);
    cacheModels.push({
      ...entry,
      ttl: ttlProfileForKey(entry.modelKey),
      survival: survivalForKey(entry.modelKey),
    });
  };
  pushCacheModel(plannerModelName);
  pushCacheModel(executorModelName);
  for (const name of modelCaches.keys()) {
    pushCacheModel(name);
  }

  const activeModelKey = normalizeModelKey(rawModel || executorModel || plannerModel);
  const activeTtl =
    (activeModelKey && ttlProfileForKey(activeModelKey)) ||
    (cacheModels.length > 0 ? cacheModels[cacheModels.length - 1].ttl : estimateTtlProfile([], { nowMs: refNowMs }));
  const activeSurvival =
    (activeModelKey && survivalForKey(activeModelKey)) ||
    (cacheModels.length > 0
      ? cacheModels[cacheModels.length - 1].survival
      : buildSurvivalSummary([], { excludedCompactions: compactionCount }));

  return {
    hasData: turns.length > 0,
    rawModel,
    modelName,
    plannerModelName,
    executorModelName,
    modelContextLimit,
    currentContext,
    compactedPending,
    breakdown: { ...buckets },
    cache: {
      cachedPrefix: lastTurn ? lastTurn.cacheReadTokens : 0,
      newInput: lastTurn ? lastTurn.newInputTokens : 0,
      cacheRate: lastTurn ? lastTurn.cacheRate : 0,
      lastOutput: lastTurn ? lastTurn.outputTokens : 0,
      peakContext,
      totalOutput,
      totalCacheRead,
      busts,
      ttl: activeTtl,
      survival: activeSurvival,
      transcriptBytes: fileSizeBytes,
      lastTurnAt,
      lastTurnMs,
      compacted: compactedPending,
      models: cacheModels,
    },
    topHogs,
    turnCount: realTurnCount,
    turns,
    ttlObservations,
    survivalEvents,
    compactionCount,
    growth: computeContextGrowth(turns),
    deadWeight: deadWeight.summarize(buckets.files),
  };
}

const GROWTH_WINDOW = 8;

/**
 * Recent context growth since the last compaction, per model. Each model's
 * rate is the median of its last few context changes, each divided by the
 * number of session turns between them, so it is in tokens per session turn
 * whichever model runs next (an Orchestrator planning once per five executor
 * turns grows ~1/5 as fast per session turn as it does per own turn).
 */
export function computeContextGrowth(turns = []) {
  let start = 0;
  for (let i = 0; i < turns.length; i++) {
    // A checkpoint ends the old context; the first real turn after a
    // compaction is the new baseline.
    if (turns[i]?.isCheckpoint) start = i + 1;
    else if (turns[i]?.compacted) start = i;
  }
  const byModel = new Map();
  let turnsSinceCompact = 0;
  for (let i = start; i < turns.length; i++) {
    const t = turns[i];
    if (!t || t.isCheckpoint || !(t.contextTokens > 0)) continue;
    turnsSinceCompact += 1;
    const name = t.modelName || '';
    let m = byModel.get(name);
    if (!m) {
      m = { modelName: name, points: [], lastIdx: -1 };
      byModel.set(name, m);
    }
    m.points.push({ idx: i, ctx: t.contextTokens });
    m.lastIdx = i;
  }
  const models = [...byModel.values()]
    .sort((a, b) => b.lastIdx - a.lastIdx)
    .map(({ modelName, points }) => {
      const rates = [];
      for (let i = 1; i < points.length; i++) {
        rates.push((points[i].ctx - points[i - 1].ctx) / Math.max(1, points[i].idx - points[i - 1].idx));
      }
      const recent = rates.slice(-GROWTH_WINDOW).sort((a, b) => a - b);
      let perTurn = 0;
      if (recent.length > 0) {
        const mid = Math.floor(recent.length / 2);
        perTurn = Math.round(recent.length % 2 ? recent[mid] : (recent[mid - 1] + recent[mid]) / 2);
      }
      return { modelName, contextTokens: points[points.length - 1].ctx, perTurn, sampleTurns: recent.length };
    });
  return { turnsSinceCompact, models };
}

/**
 * Turns until the first model's context reaches `target` at its recent rate.
 * Null when that would be noise: too few turns since the last compaction, no
 * model growing, a model already at the target, or more than 200 turns away.
 */
export function estimateTurnsToTarget(growth, target, { maxTurns = 200 } = {}) {
  if (!growth || !(target > 0) || (growth.turnsSinceCompact || 0) < 3) return null;
  const models = Array.isArray(growth.models) ? growth.models : [];
  let best = null;
  for (const m of models) {
    if (!(m.contextTokens < target)) return null;
    if ((m.sampleTurns || 0) < 2 || !(m.perTurn > 0)) continue;
    const turns = Math.ceil((target - m.contextTokens) / m.perTurn);
    if (!best || turns < best.turns) best = { turns, perTurn: m.perTurn, sampleTurns: m.sampleTurns, modelName: m.modelName };
  }
  if (!best || best.turns > maxTurns) return null;
  return { ...best, multiModel: models.length > 1 };
}

function rankContributors(hogs, scale) {
  const ranked = [];
  for (const h of hogs) {
    const tokens = Math.round(h.estTokens * scale);
    if (Number.isFinite(tokens) && tokens >= 50) ranked.push({ label: h.label, category: h.category, tokens });
  }
  if (ranked.length === 0) return null;
  return ranked.sort((a, b) => b.tokens - a.tokens).slice(0, 2);
}

function setLruCache(map, key, value) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function getCrossSessionCacheLearning(
  dirs,
  activePath,
  activeKey,
  activeObservations,
  activeSurvivalEvents,
  activeCompactions,
) {
  setLruCache(ttlObsCache, activePath, {
    key: activeKey,
    observations: activeObservations || [],
    survivalEvents: activeSurvivalEvents || [],
    compactionCount: activeCompactions || 0,
  });

  const nowMs = Date.now();
  const dirKey = dirs.join('\0');
  let scanEntry = crossSessionScanCache.get(dirKey);

  let currentBrainSigs = null;
  if (scanEntry && nowMs - scanEntry.scannedAtMs < CROSS_SESSION_SCAN_TTL_MS) {
    const sigParts = [];
    for (const d of dirs) {
      const brainDir = join(d, 'brain');
      try {
        sigParts.push(`${brainDir}:${statSync(brainDir).mtimeMs}`);
      } catch {
        // Ignore missing brain directory.
      }
    }
    currentBrainSigs = sigParts.join('|');
    if (currentBrainSigs !== scanEntry.brainSig) {
      scanEntry = null;
    }
  } else {
    scanEntry = null;
  }

  if (!scanEntry) {
    const { candidates, brainSig } = collectTranscriptCandidates(dirs);
    scanEntry = {
      scannedAtMs: nowMs,
      brainSig,
      files: candidates.slice(0, CROSS_SESSION_LIMIT),
    };
    setLruCache(crossSessionScanCache, dirKey, scanEntry);
  }

  const obsByModel = new Map();
  const survByModel = new Map();
  let totalCompactions = activeCompactions || 0;

  const pushGrouped = (map, items) => {
    for (const item of items || []) {
      const k = item?.modelKey || '';
      if (!k) continue;
      let arr = map.get(k);
      if (!arr) {
        arr = [];
        map.set(k, arr);
      }
      arr.push(item);
    }
  };

  pushGrouped(obsByModel, activeObservations);
  pushGrouped(survByModel, activeSurvivalEvents);

  for (const file of scanEntry.files) {
    if (file.path === activePath) continue;
    const fileKey = `v${PARSER_VERSION}:${file.ino}:${file.size}:${file.mtimeMs}`;
    let obsEntry = ttlObsCache.get(file.path);
    if (!obsEntry || obsEntry.key !== fileKey) {
      const snapCached = snapshotCache.get(file.path);
      if (snapCached && snapCached.key === fileKey) {
        obsEntry = {
          key: fileKey,
          observations: snapCached.snapshot.ttlObservations || [],
          survivalEvents: snapCached.snapshot.survivalEvents || [],
          compactionCount: snapCached.snapshot.compactionCount || 0,
        };
      } else {
        try {
          const text = readFileSync(file.path, 'utf-8');
          parserStats.siblingParses += 1;
          const parsed = parseTranscript(text, file.size, file.mtimeMs);
          obsEntry = {
            key: fileKey,
            observations: parsed.ttlObservations || [],
            survivalEvents: parsed.survivalEvents || [],
            compactionCount: parsed.compactionCount || 0,
          };
        } catch {
          obsEntry = { key: fileKey, observations: [], survivalEvents: [], compactionCount: 0 };
        }
      }
      setLruCache(ttlObsCache, file.path, obsEntry);
    } else {
      ttlObsCache.delete(file.path);
      ttlObsCache.set(file.path, obsEntry);
    }
    pushGrouped(obsByModel, obsEntry.observations);
    pushGrouped(survByModel, obsEntry.survivalEvents);
    totalCompactions += obsEntry.compactionCount || 0;
  }

  return {
    profileForKey: (modelKey) => estimateTtlProfile(obsByModel.get(modelKey) || [], { nowMs }),
    survivalForKey: (modelKey) =>
      buildSurvivalSummary(survByModel.get(modelKey) || [], { excludedCompactions: totalCompactions }),
  };
}

function enrichSnapshotTtl(snapshot, activePath, activeKey, dirs) {
  const { ttlObservations, survivalEvents, compactionCount, ...publicSnap } = snapshot;
  const { profileForKey, survivalForKey } = getCrossSessionCacheLearning(
    dirs,
    activePath,
    activeKey,
    ttlObservations,
    survivalEvents,
    compactionCount,
  );
  const models = (publicSnap.cache?.models || []).map((m) => ({
    ...m,
    ttl: m.modelKey ? profileForKey(m.modelKey) : m.ttl,
    survival: m.modelKey ? survivalForKey(m.modelKey) : m.survival,
  }));
  const activeKeyNorm = normalizeModelKey(publicSnap.rawModel);
  const activeModelEntry = models.find((m) => m.modelKey === activeKeyNorm);
  const activeTtl =
    activeModelEntry?.ttl ||
    (activeKeyNorm ? profileForKey(activeKeyNorm) : null) ||
    (models.length > 0 ? models[models.length - 1].ttl : publicSnap.cache?.ttl);
  const activeSurvival =
    activeModelEntry?.survival ||
    (activeKeyNorm ? survivalForKey(activeKeyNorm) : null) ||
    (models.length > 0 ? models[models.length - 1].survival : publicSnap.cache?.survival);

  return {
    ...publicSnap,
    cache: {
      ...publicSnap.cache,
      ttl: activeTtl,
      survival: activeSurvival,
      models,
    },
  };
}

/**
 * Read and cache a conversation's context snapshot, returning `{ unchanged: true }`
 * when the client's `etag` matches the current file stat key.
 */
export function readContextSnapshot(conversationId, { etag = '', appDataDirs } = {}) {
  const dirs = appDataDirs || findAppDataDirs();
  const found = findTranscriptFile(conversationId, dirs);
  if (!found) {
    return { conversationId, etag: 'empty', hasData: false };
  }

  const { path, stat } = found;
  const key = `v${PARSER_VERSION}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  if (etag && etag === key) {
    return { conversationId, unchanged: true, etag: key };
  }

  const cached = snapshotCache.get(path);
  if (cached && cached.key === key) {
    snapshotCache.delete(path);
    snapshotCache.set(path, cached);
    return {
      conversationId,
      etag: key,
      ...enrichSnapshotTtl(cached.snapshot, path, key, dirs),
    };
  }

  const snapshot = analyzeTranscriptSteps(readTranscriptSteps(path, stat), stat.size, stat.mtimeMs);
  setLruCache(snapshotCache, path, { key, snapshot });

  return {
    conversationId,
    etag: key,
    ...enrichSnapshotTtl(snapshot, path, key, dirs),
  };
}
