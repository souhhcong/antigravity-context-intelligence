// @ts-check
// Quota and account usage: overrides, agy usage output, per-model balances.

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashString, onClearParserCaches } from './state.mjs';
import { findAgyBinary } from './platform.mjs';
import { pricingSignature, resolveModelPricing } from './pricing.mjs';

/** @typedef {import('./types.mjs').TurnUsage} TurnUsage */
/** @typedef {import('./types.mjs').PricingOverrides} PricingOverrides */
/** @typedef {import('./types.mjs').QuotaOverrides} QuotaOverrides */
/** @typedef {import('./types.mjs').QuotaWindowUsage} QuotaWindowUsage */
/** @typedef {import('./types.mjs').QuotaGroupUsage} QuotaGroupUsage */
/** @typedef {import('./types.mjs').AccountUsage} AccountUsage */
/** @typedef {import('./pricing.mjs').CostSummary} CostSummary */

/** @type {Record<string, string>} */
const QUOTA_GROUP_NAMES = {
  gemini: 'Gemini Models',
  '3p': 'Claude and GPT models',
};

const FIVE_HOUR_MS = 5 * 3_600_000;

const WEEKLY_MS = 7 * 86_400_000;

const USAGE_TTL_MS = 180_000;

const USAGE_FORCE_MIN_MS = 15_000;

const USAGE_ERROR_BACKOFF_MS = 60_000;

let quotaFileCache = { path: '', sig: '', overrides: {} };

const quotaCalibrationCache = new Map();

/** @type {{ data: AccountUsage | null, fetchedAtMs: number, sampledAtMs: number, lastAttemptMs: number, lastErrorMs: number, inFlight: Promise<unknown> | null }} */
let accountUsageState = { data: null, fetchedAtMs: 0, sampledAtMs: 0, lastAttemptMs: 0, lastErrorMs: 0, inFlight: null };

/**
 * Map a raw or formatted model name onto its Antigravity quota bucket group.
 * @param {unknown} rawModel
 * @returns {string}
 */
export function quotaGroupForModel(rawModel) {
  return /claude|opus|sonnet|haiku|gpt|o1|o3|o4|codex/i.test(String(rawModel || '')) ? '3p' : 'gemini';
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeQuotaGroupKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s === '*') return '*';
  if (/^gemini\b|gemini-/i.test(s)) return 'gemini';
  if (/^3p\b|3p-|claude|gpt/i.test(s)) return '3p';
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * @param {unknown} v
 * @returns {number | null}
 */
function positiveUsd(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Normalize manual 5h / weekly quota dollar budgets (either `{ quota: ... }`
 * from pricing.json, `{ gemini: { fiveHour, weekly }, '3p': ... }`, or flat
 * `{ fiveHour, weekly }` applying to all groups).
 * @param {any} raw The parsed quota file or pricing.json.
 * @returns {QuotaOverrides}
 */
export function normalizeQuotaOverrides(raw) {
  /** @type {QuotaOverrides} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw.quota && typeof raw.quota === 'object' && !Array.isArray(raw.quota) ? raw.quota : raw;
  const pickPair = (/** @type {any} */ obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const fiveHour = positiveUsd(obj.fiveHour ?? obj['5h'] ?? obj.fiveHourUsd);
    const weekly = positiveUsd(obj.weekly ?? obj['7d'] ?? obj.weeklyUsd);
    if (fiveHour == null && weekly == null) return null;
    return {
      ...(fiveHour != null ? { fiveHour } : {}),
      ...(weekly != null ? { weekly } : {}),
    };
  };
  const flat = pickPair(src);
  if (flat) {
    out['*'] = flat;
    return out;
  }
  for (const [k, v] of Object.entries(src)) {
    const key = normalizeQuotaGroupKey(k);
    const pair = pickPair(v);
    if (key && pair) out[key] = pair;
  }
  return out;
}

/** Quota overrides from `$AGY_CTX_PRICING_FILE`, else `~/.gemini/context-monitor-pricing.json`. */
export function loadQuotaOverrides({ env = process.env, home = homedir() } = {}) {
  const path = env.AGY_CTX_PRICING_FILE || join(home, '.gemini', 'context-monitor-pricing.json');
  let sig = '';
  try {
    const st = statSync(path);
    sig = `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  } catch {
    return {};
  }
  if (quotaFileCache.path === path && quotaFileCache.sig === sig) return quotaFileCache.overrides;
  let overrides = {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    overrides = parsed?.quota ? normalizeQuotaOverrides(parsed.quota) : {};
  } catch {
    overrides = {};
  }
  quotaFileCache = { path, sig, overrides };
  return overrides;
}

/**
 * Parse `agy usage --json` stdout into normalized 5h and weekly buckets per model group.
 * @param {unknown} text The stdout, or JSON already parsed from it.
 * @param {number} [nowMs]
 * @returns {AccountUsage | null}
 */
export function parseAgyUsageOutput(text, nowMs = Date.now()) {
  /** @type {any} */
  let parsed;
  try {
    parsed = typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return null;
  }
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;

  /** @type {Record<string, QuotaGroupUsage>} */
  const groups = {};
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    /** @type {any[]} */
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    const ids = buckets.map((b) => String(b?.id || ''));
    let key = '';
    if (ids.some((id) => id.startsWith('gemini-')) || /gemini/i.test(g.name || '')) key = 'gemini';
    else if (ids.some((id) => id.startsWith('3p-')) || /claude|gpt/i.test(g.name || '')) key = '3p';
    else key = normalizeQuotaGroupKey(g.name);
    if (!key) continue;

    /** @type {QuotaGroupUsage} */
    const entry = { name: String(g.name || QUOTA_GROUP_NAMES[key] || key) };
    for (const b of buckets) {
      const winKey = b?.window === '5h' ? 'fiveHour' : b?.window === 'weekly' ? 'weekly' : '';
      if (!winKey) continue;
      const rem = Number(b.remaining_fraction);
      if (!Number.isFinite(rem)) continue;
      const remainingFraction = Math.max(0, Math.min(1, rem));
      const usedFraction = Math.max(0, Math.min(1, 1 - remainingFraction));
      const rawReset = Date.parse(b.reset_time);
      const resetTimeMs = Number.isFinite(rawReset) && rawReset > 86_400_000 ? rawReset : null;
      const durationMs = winKey === 'fiveHour' ? FIVE_HOUR_MS : WEEKLY_MS;
      const windowStartMs = resetTimeMs != null ? resetTimeMs - durationMs : null;
      entry[winKey] = {
        remainingFraction,
        usedFraction,
        resetTimeMs,
        windowStartMs,
        description: String(b.description || ''),
      };
    }
    if (entry.fiveHour || entry.weekly) groups[key] = entry;
  }
  return Object.keys(groups).length ? { fetchedAtMs: nowMs, groups } : null;
}

/**
 * True once a window's reset time has passed: its balance refilled since the reading.
 * @param {Partial<QuotaWindowUsage> | null | undefined} bucket
 * @param {number} nowMs
 */
function quotaWindowExpired(bucket, nowMs) {
  return Number.isFinite(bucket?.resetTimeMs) && bucket.resetTimeMs <= nowMs;
}

/**
 * The latest window reset in an `agy usage` reading that has already passed, or 0.
 * @param {AccountUsage | null | undefined} usage
 * @param {number} nowMs
 */
export function lastPassedQuotaReset(usage, nowMs) {
  let last = 0;
  for (const entry of Object.values(usage?.groups || {})) {
    for (const bucket of [entry?.fiveHour, entry?.weekly]) {
      if (quotaWindowExpired(bucket, nowMs)) last = Math.max(last, bucket.resetTimeMs);
    }
  }
  return last;
}

/** Most recently fetched (or injected) `agy usage --json` snapshot, or null. */
export function getCachedAccountUsage() {
  return accountUsageState.data;
}

/**
 * Store a parsed `agy usage --json` snapshot directly in the module cache.
 * @param {AccountUsage | null | undefined} usage
 * @param {number} [nowMs]
 */
export function setCachedAccountUsage(usage, nowMs = usage?.fetchedAtMs || Date.now()) {
  accountUsageState.data = usage || null;
  accountUsageState.fetchedAtMs = usage ? nowMs : 0;
  accountUsageState.sampledAtMs = usage ? nowMs : 0;
  accountUsageState.lastAttemptMs = usage ? nowMs : 0;
  accountUsageState.lastErrorMs = 0;
  return accountUsageState.data;
}

/**
 * Trigger an asynchronous `agy usage --json` refresh if stale: past its TTL,
 * or a window has reset since its fetch started. Failed fetches back off
 * before retrying. Never throws and is safe to call fire-and-forget from
 * polling loops or request handlers.
 * @param {{
 *   force?: boolean, agyBin?: string, nowMs?: number, signal?: AbortSignal,
 *   env?: NodeJS.ProcessEnv, home?: string,
 * }} [options]
 */
export function refreshAccountUsage({ force = false, agyBin, nowMs = Date.now(), signal, env = process.env, home = homedir() } = {}) {
  if (env.AGY_CTX_DISABLE_USAGE === '1') return Promise.resolve(null);
  if (accountUsageState.inFlight) return accountUsageState.inFlight;
  const { data, fetchedAtMs, sampledAtMs } = accountUsageState;
  // The TTL counts from when the reading arrived; a reset counts against when
  // its fetch started, since agy may have sampled the balance before a reset
  // that passed while the command ran.
  const fresh = data && nowMs - fetchedAtMs < USAGE_TTL_MS && lastPassedQuotaReset(data, nowMs) <= sampledAtMs;
  if (!force && fresh) {
    return Promise.resolve(data);
  }
  if (!force && accountUsageState.lastErrorMs && nowMs - accountUsageState.lastErrorMs < USAGE_ERROR_BACKOFF_MS) {
    return Promise.resolve(accountUsageState.data);
  }
  if (force && accountUsageState.lastAttemptMs && nowMs - accountUsageState.lastAttemptMs < USAGE_FORCE_MIN_MS) {
    return Promise.resolve(accountUsageState.data);
  }
  const bin = agyBin || findAgyBinary({ env, home });
  accountUsageState.lastAttemptMs = nowMs;
  accountUsageState.inFlight = new Promise((resolve) => {
    execFile(bin, ['usage', '--json'], { timeout: 15_000, maxBuffer: 1024 * 1024, signal }, (err, stdout) => {
      try {
        if (!err && stdout) {
          const parsed = parseAgyUsageOutput(stdout, Date.now());
          if (parsed) {
            accountUsageState.data = parsed;
            accountUsageState.fetchedAtMs = parsed.fetchedAtMs;
            accountUsageState.sampledAtMs = nowMs;
            accountUsageState.lastErrorMs = 0;
            resolve(parsed);
            return;
          }
        }
        accountUsageState.lastErrorMs = Date.now();
        resolve(accountUsageState.data);
      } finally {
        accountUsageState.inFlight = null;
      }
    });
  });
  return accountUsageState.inFlight;
}

/**
 * @param {string[] | null | undefined} dirs
 * @param {NodeJS.ProcessEnv} [env]
 */
export function quotaCalibrationPath(dirs, env = process.env) {
  if (env.AGY_CTX_QUOTA_FILE) return env.AGY_CTX_QUOTA_FILE;
  if (dirs?.[0]) return join(dirs[0], 'sidecar_data', 'context_monitor', 'quota-calibration.json');
  return '';
}

/**
 * @param {string} filePath
 * @returns {{ [key: string]: any } | null}
 */
export function loadQuotaCalibration(filePath) {
  if (!filePath) return null;
  if (quotaCalibrationCache.has(filePath)) return quotaCalibrationCache.get(filePath);
  let data = null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  } catch {
    data = null;
  }
  quotaCalibrationCache.set(filePath, data);
  return data;
}

/**
 * @param {string} filePath
 * @param {{ [key: string]: any } | null} data
 */
export function saveQuotaCalibration(filePath, data) {
  if (!filePath || !data) return;
  quotaCalibrationCache.set(filePath, data);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch {
    // Ignore persistence failures on read-only or restricted filesystems.
  }
}

/**
 * @param {QuotaOverrides | null | undefined} overrides
 */
export function quotaOverridesSignature(overrides) {
  const keys = Object.keys(overrides || {});
  if (!keys.length) return '';
  return hashString(JSON.stringify(keys.sort().map((k) => [k, overrides[k]])));
}

/**
 * The account balance of the quota group that `model` draws from, as
 * `{ group, groupName, fiveHour, weekly }` with each window's
 * `{ remainingFraction, resetTimeMs }` (null when unknown). A window whose
 * reset time has passed since the fetch is unknown too: its balance refilled.
 * Returns null without a model or without usage data for its group.
 * @param {AccountUsage | null | undefined} accountUsage
 * @param {unknown} model
 * @param {number} [nowMs]
 */
export function quotaBalanceForModel(accountUsage, model, nowMs = Date.now()) {
  if (typeof model !== 'string' || !model.trim()) return null;
  const group = quotaGroupForModel(model);
  const entry = accountUsage?.groups?.[group];
  if (!entry || typeof entry !== 'object') return null;
  const win = (/** @type {QuotaWindowUsage | undefined} */ bucket) => {
    // No coercion: an unknown (null) fraction must not read as 0% left.
    const rem = bucket && typeof bucket === 'object' ? bucket.remainingFraction : undefined;
    if (typeof rem !== 'number' || !Number.isFinite(rem) || quotaWindowExpired(bucket, nowMs)) return null;
    return { remainingFraction: rem, resetTimeMs: Number.isFinite(bucket.resetTimeMs) ? bucket.resetTimeMs : null };
  };
  const fiveHour = win(entry.fiveHour);
  const weekly = win(entry.weekly);
  if (!fiveHour && !weekly) return null;
  return { group, groupName: entry.name || QUOTA_GROUP_NAMES[group] || group, fiveHour, weekly };
}

/**
 * Express a session's estimated dollar spend as fractions of its rolling 5-hour
 * and weekly quota limits by pairing `agy usage --json` remaining fractions
 * with cross-session transcript spend over each active window. A window that
 * reset since the reading comes back `expired`, with its balance unknown
 * (null) until a fresh reading arrives. A session longer than a window gets no
 * share of it (null): its whole cost was never spent inside one such window.
 * The summary covers the group this session spent most in; for the balance of
 * the model in use now, see `quotaBalanceForModel`.
 * @param {{
 *   cost?: (CostSummary & { quota?: unknown }) | null, turnUsages?: TurnUsage[], prices?: PricingOverrides,
 *   accountUsage?: AccountUsage | null, quotaOverrides?: QuotaOverrides,
 *   calibration?: { [key: string]: any } | null, nowMs?: number, learningPending?: number, sessionSpanMs?: number,
 * }} [options] `calibration` is the saved quota-calibration.json; `sessionSpanMs` is the time from the session's first turn to its last.
 */
export function computeQuotaSummary({
  cost,
  turnUsages = [],
  prices = {},
  accountUsage = null,
  quotaOverrides = {},
  calibration = null,
  nowMs = Date.now(),
  learningPending = 0,
  sessionSpanMs = 0,
} = {}) {
  if (!cost || !(cost.total > 0) || !Array.isArray(cost.models) || !cost.models.length) {
    return { quota: null, nextCalibration: null };
  }

  const spendByGroup = new Map();
  for (const m of cost.models) {
    const grp = quotaGroupForModel(m.model || m.modelName);
    spendByGroup.set(grp, (spendByGroup.get(grp) || 0) + (m.cost || 0));
  }
  let group = '';
  let sessionCost = 0;
  for (const [grp, amt] of spendByGroup.entries()) {
    if (amt >= sessionCost) {
      group = grp;
      sessionCost = amt;
    }
  }
  if (!group || !(sessionCost > 0)) return { quota: null, nextCalibration: null };

  const pricingSig = pricingSignature(prices);
  const priceFor = new Map();
  const getPrice = (/** @type {string} */ rawModel) => {
    if (!priceFor.has(rawModel)) priceFor.set(rawModel, resolveModelPricing(rawModel, prices));
    return priceFor.get(rawModel);
  };

  let dirty = false;
  const nextCalibration = calibration && typeof calibration === 'object' ? structuredClone(calibration) : {};
  const calcWindow = (/** @type {'fiveHour' | 'weekly'} */ winKey, /** @type {number} */ durationMs) => {
    const reading = accountUsage?.groups?.[group]?.[winKey] || null;
    // A reading from before the window reset no longer says what is left, and
    // the current window opened no earlier than that reset.
    const expired = quotaWindowExpired(reading, nowMs);
    const bucket = expired ? null : reading;
    const windowStartMs = expired
      ? Math.max(reading.resetTimeMs, nowMs - durationMs)
      : (bucket?.windowStartMs ?? nowMs - durationMs);
    const fetchedAtMs = accountUsage?.fetchedAtMs ?? null;
    let windowSpend = 0;
    let windowTurns = 0;
    let calSpend = 0;
    let calTurns = 0;
    for (const t of turnUsages) {
      if (!t || !Number.isFinite(t.ms)) continue;
      if (quotaGroupForModel(t.model) !== group) continue;
      if (t.ms < windowStartMs || t.ms > nowMs + 60_000) continue;
      const p = getPrice(t.model);
      if (!p) continue;
      const c = ((t.newIn || 0) * p.input + (t.cacheRead || 0) * p.cachedInput + (t.out || 0) * p.output) / 1e6;
      windowSpend += c;
      windowTurns += 1;
      if (fetchedAtMs == null || t.ms <= fetchedAtMs + 60_000) {
        calSpend += c;
        calTurns += 1;
      }
    }

    const overrideBudget = positiveUsd(quotaOverrides?.[group]?.[winKey] ?? quotaOverrides?.['*']?.[winKey]);
    let budgetUsd = null;
    let source = 'uncalibrated';
    if (overrideBudget != null) {
      budgetUsd = overrideBudget;
      source = 'override';
    } else if (bucket && bucket.usedFraction >= 0.02 && calSpend >= 0.5 && calTurns >= 3) {
      const implied = calSpend / bucket.usedFraction;
      if (implied >= 5) {
        budgetUsd = Number(implied.toFixed(2));
        source = 'calibrated';
        if (learningPending === 0) {
          if (!nextCalibration[group]) nextCalibration[group] = {};
          const prev = nextCalibration[group][winKey];
          if (!prev || prev.budgetUsd !== budgetUsd || prev.pricingSig !== pricingSig) {
            nextCalibration[group][winKey] = { budgetUsd, pricingSig, updatedAtMs: fetchedAtMs || nowMs };
            dirty = true;
          }
        }
      }
    }
    if (budgetUsd == null) {
      const saved = calibration?.[group]?.[winKey];
      if (saved && saved.pricingSig === pricingSig && saved.budgetUsd >= 5) {
        budgetUsd = saved.budgetUsd;
        source = 'cached';
      }
    }

    const sessionShare = budgetUsd > 0 && sessionSpanMs <= durationMs ? sessionCost / budgetUsd : null;
    return {
      budgetUsd,
      sessionShare,
      source,
      windowSpend: Number(windowSpend.toFixed(2)),
      windowTurns,
      expired,
      remainingFraction: bucket?.remainingFraction ?? null,
      usedFraction: bucket?.usedFraction ?? null,
      resetTimeMs: bucket?.resetTimeMs ?? null,
      windowStartMs,
    };
  };

  const fiveHour = calcWindow('fiveHour', FIVE_HOUR_MS);
  const weekly = calcWindow('weekly', WEEKLY_MS);
  if (!accountUsage && fiveHour.budgetUsd == null && weekly.budgetUsd == null) {
    return { quota: null, nextCalibration: null };
  }

  return {
    quota: {
      group,
      groupName: accountUsage?.groups?.[group]?.name || QUOTA_GROUP_NAMES[group] || group,
      sessionCost,
      totalSessionCost: cost.total,
      fetchedAtMs: accountUsage?.fetchedAtMs ?? null,
      fiveHour,
      weekly,
    },
    nextCalibration: dirty ? nextCalibration : null,
  };
}

onClearParserCaches(() => {
  quotaFileCache = { path: '', sig: '', overrides: {} };
  quotaCalibrationCache.clear();
  accountUsageState = { data: null, fetchedAtMs: 0, sampledAtMs: 0, lastAttemptMs: 0, lastErrorMs: 0, inFlight: null };
});
