// @ts-check
// Prompt cache: why a request missed, TTL estimates and survival curves.

import { cleanUserPromptTitle } from './transcript.mjs';
import { FILE_READ_TOOLS, classifyTool, describeToolCall, truncateText } from './tools.mjs';
import { normalizeModelKey } from './models.mjs';

/** @typedef {import('./types.mjs').Turn} Turn */
/** @typedef {import('./types.mjs').ToolCall} ToolCall */
/** @typedef {import('./types.mjs').TranscriptStep} TranscriptStep */
/** @typedef {import('./types.mjs').SurvivalEvent} SurvivalEvent */
/** @typedef {import('./types.mjs').TtlObservation} TtlObservation */

const DEFAULT_TTL_MS = 300_000;

const TTL_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;

const CANDIDATE_TTLS_SEC = Array.from({ length: 41 }, (_, i) => Math.round(60 * Math.pow(60, i / 40)));

const CANDIDATE_SHARPNESS = [2, 4, 8, 16];

/**
 * @param {unknown} content
 */
export function systemMessageInner(content) {
  const s = String(content || '');
  const i = s.lastIndexOf('<SYSTEM_MESSAGE>');
  const inner = i >= 0 ? s.slice(i + '<SYSTEM_MESSAGE>'.length) : s;
  return inner.replace(/<\/SYSTEM_MESSAGE>[\s\S]*$/, '').trim();
}

/**
 * A short name for what a harness SYSTEM_MESSAGE injected.
 * @param {unknown} content
 */
export function describeSystemMessage(content) {
  const inner = systemMessageInner(content);
  if (/^\[Context Intelligence\]/.test(inner)) return 'Context Intelligence nudge';
  if (/^Reminder: work efficiently/i.test(inner)) return 'efficiency reminder';
  if (/plan mode is (on|off)|\[plan review/i.test(inner)) return 'plan-mode notice';
  if (/BROWSER_HOST_FACTS/.test(inner)) return 'browser host facts';
  if (/All your (subagents|background tasks)/i.test(inner)) return 'background-task notice';
  if (/latest_browser_step_result/i.test(inner)) return 'browser step result';
  const sender = inner.match(/^\[Message\][^\n]*?\bsender=(\S+)/i)?.[1] || '';
  if (sender && sender !== 'system') return /\/task-\d+/.test(sender) ? 'background task result' : 'subagent message';
  return 'harness message';
}

// Tools whose effect is to change the tool set or system prompt the next request carries.
const TOOLSET_TOOL_RE = /plugin|marketplace|install|enable|disable|connect|mcp_server|load_tool|skill/i;

const NON_TOOLSET_TOOLS = new Set(['call_mcp_tool', 'read_resource', 'list_resources']);

const HARNESS_REPROMPT_RE = /you did not call any tools|continue calling tools/i;

/**
 * Best guess at what changed the prompt prefix between two turns of one model,
 * from the steps in between and the previous turn's own tool calls.
 * Returns `{ kind, label, detail, others }`.
 * @param {{ between?: TranscriptStep[], prevToolCalls?: ToolCall[], prevStepIndex?: number | null }} [options]
 */
export function attributeCacheBreak({ between = [], prevToolCalls = [], prevStepIndex = null } = {}) {
  /** @type {Array<{ kind: string, label: string, detail: string }>} */
  const causes = [];
  /** @param {string} kind @param {string} label @param {string} detail */
  const add = (kind, label, detail) => {
    if (!causes.some((c) => c.kind === kind)) causes.push({ kind, label, detail });
  };

  // Steps are often logged a few indices out of order, so only a user message
  // numbered before the previous turn marks a rewind (the history was cut back
  // to it and renumbered).
  if (
    Number.isFinite(prevStepIndex) &&
    between.some((s) => (s?.type === 'USER_INPUT' || s?.source === 'USER_EXPLICIT') && Number.isFinite(s.step_index) && s.step_index < prevStepIndex)
  ) {
    add('rewind', 'Rewind / edit', 'The conversation was rewound to an earlier message and continued from there');
  }

  for (const tc of prevToolCalls) {
    if (FILE_READ_TOOLS.has(tc?.name) && classifyTool(tc.name, tc.args) === 'skills') {
      const desc = describeToolCall(tc);
      add('skill', `Skill loaded: ${desc.label}`, desc.detail);
    }
  }
  const toolset = prevToolCalls
    .map((tc) => tc?.name)
    .filter((n) => typeof n === 'string' && !NON_TOOLSET_TOOLS.has(n) && !FILE_READ_TOOLS.has(n) && TOOLSET_TOOL_RE.test(n));
  if (toolset.length) {
    add('tools', 'Tool set changed', `Plugin/MCP tool calls before this turn: ${[...new Set(toolset)].join(', ')}`);
  }

  for (const s of between) {
    if (s?.type === 'SYSTEM_MESSAGE') {
      const what = describeSystemMessage(s.content);
      add('system_message', `Harness injection: ${what}`, truncateText(systemMessageInner(s.content), 160));
    }
  }
  for (const s of between) {
    if (s?.type === 'USER_INPUT' || s?.source === 'USER_EXPLICIT') {
      const text = String(s.content || '');
      if (HARNESS_REPROMPT_RE.test(text)) {
        add('reprompt', 'Harness re-prompt', truncateText(cleanUserPromptTitle(text) || text, 160));
      } else {
        add('user', 'New user message', truncateText(cleanUserPromptTitle(text), 160));
      }
    }
  }
  if (prevToolCalls.some((tc) => tc?.name === 'enter_plan_mode' || tc?.name === 'exit_plan_mode')) {
    add('plan_mode', 'Plan mode toggled', 'The system prompt changes with plan mode');
  }
  if (between.some((s) => s?.type === 'ERROR_MESSAGE')) {
    add('error', 'API error / retry', 'A failed request was retried in between');
  }

  if (!causes.length) {
    return {
      kind: 'unknown',
      label: 'No visible cause',
      detail: 'Nothing in the transcript changed the prefix: likely a provider-side eviction or routing change',
      others: [],
    };
  }
  const [first, ...rest] = causes;
  return { ...first, others: rest.map((c) => c.label) };
}

// attributeCacheBreak kinds that really rewrite the prompt prefix. A new user
// message only appends, and "unknown" means nothing visible changed.
export const PREFIX_BREAK_KINDS = new Set(['rewind', 'skill', 'tools', 'plan_mode', 'system_message', 'reprompt', 'error']);

// A miss this close below the effective TTL is still most likely an expiry.
const LIKELY_TTL_FRACTION = 0.8;

/** Cache-miss events with no visible prefix change, classified against a TTL. */
const UNATTRIBUTED_MISS_EVENTS = new Set(['ttl_expired', 'likely_ttl_expired', 'cache_evicted', 'cache_miss']);

/** Every per-turn cacheEvent that re-billed a cached prefix (a "cache drop"). */
export const CACHE_DROP_EVENTS = new Set([...UNATTRIBUTED_MISS_EVENTS, 'prefix_mutated']);

/**
 * Classify a cache miss that has no visible prefix mutation by its gap against
 * the model's effective TTL (learned profile or manual override):
 * `ttl_expired` (at or past it), `likely_ttl_expired` (just below it),
 * `cache_evicted` (well below it: provider eviction or routing, not expiry), or
 * `cache_miss` when the gap is unknown (no usable timestamps).
 * @param {number | null | undefined} gapMs
 * @param {number | null | undefined} ttlMs
 * @returns {'ttl_expired' | 'likely_ttl_expired' | 'cache_evicted' | 'cache_miss'}
 */
export function classifyUnattributedMiss(gapMs, ttlMs) {
  if (gapMs == null || !Number.isFinite(gapMs)) return 'cache_miss';
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
  if (gapMs >= ttl) return 'ttl_expired';
  if (gapMs >= ttl * LIKELY_TTL_FRACTION) return 'likely_ttl_expired';
  return 'cache_evicted';
}

/**
 * Re-classify turns' unattributed cache misses (`missUnattributed: true`)
 * against `ttlForKey(modelKey)` (a TTL profile or a number of ms) and recount
 * the drop totals. Returns `{ turns, busts }`; inputs are not mutated.
 * @template {object} B
 * @param {Turn[]} [turns]
 * @param {B} [busts] The snapshot's bust counts; other fields pass through.
 * @param {(modelKey: string) => number | { ttlMs?: number, source?: string } | null} [ttlForKey]
 */
export function classifyCacheMisses(turns = [], busts = /** @type {B} */ ({}), ttlForKey = () => null) {
  const counts = { ttlExpired: 0, likelyTtlExpired: 0, evicted: 0, unknown: 0 };
  /** @type {Record<string, keyof typeof counts>} */
  const field = { ttl_expired: 'ttlExpired', likely_ttl_expired: 'likelyTtlExpired', cache_evicted: 'evicted', cache_miss: 'unknown' };
  const memo = new Map();
  const ttlFor = (/** @type {string} */ model) => {
    const k = normalizeModelKey(model);
    if (!memo.has(k)) {
      const v = ttlForKey(k);
      // Where the TTL came from: 'manual' (a number), 'learned', or 'prior' (nothing learned yet).
      if (typeof v === 'number') memo.set(k, { ms: v, source: 'manual' });
      else if (Number(v?.ttlMs) > 0) memo.set(k, { ms: Number(v.ttlMs), source: v.source === 'prior' ? 'prior' : 'learned' });
      else memo.set(k, { ms: DEFAULT_TTL_MS, source: 'prior' });
    }
    return memo.get(k);
  };
  const out = turns.map((t) => {
    if (!t?.missUnattributed) return t;
    const { ms: missTtlMs, source: missTtlSource } = ttlFor(t.model);
    const cacheEvent = classifyUnattributedMiss(t.gapMs, missTtlMs);
    counts[field[cacheEvent]] += 1;
    return cacheEvent === t.cacheEvent && missTtlMs === t.missTtlMs && missTtlSource === t.missTtlSource
      ? t
      : { ...t, cacheEvent, missTtlMs, missTtlSource };
  });
  return { turns: out, busts: /** @type {B & typeof counts} */ ({ ...busts, ...counts }) };
}

/**
 * Re-classify unattributed cache misses against a manual TTL override (ms or 'auto').
 * Any snapshot shape (or an `unchanged` reply, returned as is) is accepted.
 * @template {{ [key: string]: any } | null | undefined} T
 * @param {T} snap
 * @param {string | number} [ttlSetting]
 * @returns {T}
 */
export function applyManualTtl(snap, ttlSetting = 'auto') {
  const manualMs = ttlSetting && ttlSetting !== 'auto' ? Number(ttlSetting) : 0;
  if (!(manualMs > 0) || !Array.isArray(snap?.turns)) return snap;
  const { turns, busts } = classifyCacheMisses(snap.turns, snap.cache?.busts || {}, () => manualMs);
  return { ...snap, turns, cache: { ...(snap.cache || {}), manualTtlMs: manualMs, busts } };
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
 * @param {SurvivalEvent[]} [events]
 * @param {{ excludedCompactions?: number }} [options]
 */
export function buildSurvivalSummary(events = [], { excludedCompactions = 0 } = {}) {
  const bins = SURVIVAL_BINS.map((b) => ({
    ...b,
    hits: 0,
    misses: 0,
    total: 0,
    rate: /** @type {number | null} */ (null),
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
 * @param {number} elapsedMs
 * @param {{ ttlMs?: number, sharpness?: number } | null | undefined} ttlProfile
 */
export function predictCacheWarmProbability(elapsedMs, ttlProfile) {
  const ttlMs = Math.max(1, Number(ttlProfile?.ttlMs) || DEFAULT_TTL_MS);
  const sharpness = Math.max(0.5, Number(ttlProfile?.sharpness) || 8);
  const t = Math.max(0, Number(elapsedMs) || 0);
  return 1 / (1 + Math.pow(t / ttlMs, sharpness));
}

/**
 * Estimate an adaptive per-model cache TTL profile from censored warm/cold gap observations.
 * @param {TtlObservation[]} [observations]
 * @param {{ nowMs?: number, priorMs?: number }} [options]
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
