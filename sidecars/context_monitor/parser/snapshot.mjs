// @ts-check
// The snapshots the pane, CLI and extension read: readContextSnapshot and readDirectTranscriptSnapshot.

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { hashString, PARSER_VERSION, setLruCache, snapshotCache } from './state.mjs';
import { readTranscriptSteps } from './transcript.mjs';
import { findSubagentLinks } from './tools.mjs';
import { appDataDirFromTranscriptPath, findAppDataDirs, findTranscriptFile } from './platform.mjs';
import { computeCostSummary, normalizePricingOverrides, pricingSignature, readPricingFile } from './pricing.mjs';
import { analyzeTranscriptSteps } from './analyze.mjs';
import { enrichSnapshotTtl, siblingRevision, warmSiblingLearning } from './learning.mjs';
import { computeQuotaSummary, getCachedAccountUsage, lastPassedQuotaReset, loadQuotaCalibration, loadQuotaOverrides, normalizeQuotaOverrides, quotaCalibrationPath, quotaOverridesSignature, saveQuotaCalibration } from './quota.mjs';
import { subagentSignature, summarizeSubagents } from './subagents.mjs';

/** @typedef {import('./types.mjs').ContextSnapshot} ContextSnapshot */
/** @typedef {import('./types.mjs').PricingOverrides} PricingOverrides */

/**
 * Time from the first dated turn to the last, or 0.
 * @param {{ createdAt?: string | null }[] | null | undefined} turns
 */
function turnSpanMs(turns) {
  let first = Infinity;
  let last = -Infinity;
  for (const t of turns || []) {
    const ms = Date.parse(t?.createdAt || '');
    if (!Number.isFinite(ms)) continue;
    first = Math.min(first, ms);
    last = Math.max(last, ms);
  }
  return last > first ? last - first : 0;
}

/**
 * Read and cache a conversation's context snapshot, returning `{ unchanged: true }`
 * when the client's `etag` matches the current file stat key (plus the stat of
 * every linked subagent transcript, the pricing in use, and a revision of the
 * sibling transcripts cross-session learning reads). An empty `etag` (forced
 * refresh) re-lists the siblings instead of trusting the cached scan.
 * `nowMs` is the clock for the sibling scan's freshness (for tests).
 *
 * `pricing`: $/MTok overrides (see `normalizePricingOverrides`); defaults to
 * the user's price file, and `pricingProblem` what in that file could not be used.
 *
 * `siblingBudgetMs`: how long one call may spend parsing other recent
 * transcripts for cross-session learning (TTL, survival, compaction priors).
 * By default every sibling is parsed before returning. With a budget, the
 * active session is served at once and siblings are learned a batch per call;
 * `learningPending` counts the ones still waiting, and the etag changes as
 * they land so a polling client picks up the refined numbers.
 * @param {string} conversationId
 * @param {{
 *   etag?: string, appDataDirs?: string[], pricing?: PricingOverrides, pricingProblem?: string, nowMs?: number,
 *   siblingBudgetMs?: number, accountUsage?: any, quotaOverrides?: object,
 * }} [options]
 */
export function readContextSnapshot(
  conversationId,
  { etag = '', appDataDirs, pricing, pricingProblem = pricing === undefined ? readPricingFile().problem : '', nowMs = Date.now(), siblingBudgetMs = Infinity, accountUsage, quotaOverrides } = {},
) {
  // The sibling budget counts from the start of the call, so time spent
  // parsing the active transcript uses it up first.
  const deadline = performance.now() + Math.max(0, siblingBudgetMs);
  const dirs = appDataDirs || findAppDataDirs();
  const found = findTranscriptFile(conversationId, dirs);
  if (!found) {
    return { conversationId, etag: 'empty', hasData: false };
  }
  const prices = pricing === undefined ? readPricingFile().overrides : normalizePricingOverrides(pricing);
  const usage = accountUsage !== undefined ? accountUsage : getCachedAccountUsage();
  const qOverrides = quotaOverrides !== undefined ? normalizeQuotaOverrides(quotaOverrides) : loadQuotaOverrides();

  const { path, stat } = found;
  const key = `v${PARSER_VERSION}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = snapshotCache.get(path);
  let snapshot;
  if (cached && cached.key === key) {
    snapshotCache.delete(path);
    snapshotCache.set(path, cached);
    snapshot = cached.snapshot;
  }
  // An empty etag is a forced refresh: re-list sibling transcripts now rather
  // than trust a scan up to CROSS_SESSION_SCAN_TTL_MS old.
  const scanOpts = { nowMs, force: etag === '' };
  const budgeted = Number.isFinite(siblingBudgetMs);
  // A call that just parsed the active transcript returns without touching
  // siblings once over budget; otherwise it learns at least one, so polling
  // always makes progress.
  const warm = (/** @type {boolean} */ parsedActive) =>
    budgeted ? warmSiblingLearning(dirs, path, { deadline, minParses: parsedActive ? 0 : 1, scanOpts }) : 0;
  const qSig = quotaOverridesSignature(qOverrides);
  // A window reset changes the balance shown even without a new reading.
  const passedReset = lastPassedQuotaReset(usage, nowMs);
  const usageSig = [usage?.fetchedAtMs ? `u${usage.fetchedAtMs}` : '', passedReset ? `r${passedReset}` : '', qSig ? `q${qSig}` : '']
    .filter(Boolean)
    .join('|');
  /** @param {{ subagentLinks?: Array<{ id: string }> } | null | undefined} snap @param {number} pending */
  const fullEtag = (snap, pending) => {
    const extra = [
      pricingSignature(prices),
      pricingProblem ? `p${hashString(pricingProblem)}` : '',
      usageSig,
      snap?.subagentLinks?.length ? subagentSignature(snap.subagentLinks, dirs) : '',
      // Other sessions' learning (TTL, compactions) changes this one's numbers.
      `s${siblingRevision(dirs, path, scanOpts)}`,
      pending > 0 ? `learn${pending}` : '',
    ]
      .filter(Boolean)
      .join('|');
    return `${key}|${extra}`;
  };
  let pending;
  if (snapshot) {
    pending = warm(false);
    if (etag && etag === fullEtag(snapshot, pending)) {
      return { conversationId, unchanged: true, etag };
    }
  } else {
    snapshot = analyzeTranscriptSteps(readTranscriptSteps(path, stat), stat.size, stat.mtimeMs);
    setLruCache(snapshotCache, path, { key, snapshot });
    pending = warm(true);
  }
  const nextEtag = fullEtag(snapshot, pending);
  if (etag && etag === nextEtag) {
    return { conversationId, unchanged: true, etag: nextEtag };
  }

  const cost = Object.keys(prices).length
    ? computeCostSummary(snapshot.turns, { overrides: prices })
    : snapshot.cost;
  // The compaction plan is priced at the model that costs the most.
  const { subagentLinks, turnUsages, ...rest } = enrichSnapshotTtl(snapshot, path, key, dirs, {
    planPricing: cost?.models?.[0]?.pricing || null,
    scanOpts: { nowMs, parseMissing: !budgeted },
  });
  const calPath = quotaCalibrationPath(dirs);
  const { quota, nextCalibration } = computeQuotaSummary({
    cost,
    turnUsages,
    prices,
    accountUsage: usage,
    quotaOverrides: qOverrides,
    calibration: loadQuotaCalibration(calPath),
    nowMs,
    learningPending: pending,
    sessionSpanMs: turnSpanMs(snapshot.turns),
  });
  if (nextCalibration) saveQuotaCalibration(calPath, nextCalibration);
  const costWithQuota = cost && { ...cost, ...(quota ? { quota } : {}), ...(pricingProblem ? { pricingProblem } : {}) };
  const subagents = summarizeSubagents(subagentLinks, { appDataDirs: dirs, pricing: prices });
  return {
    conversationId,
    etag: nextEtag,
    learningPending: pending,
    ...rest,
    cost: costWithQuota,
    subagents,
  };
}

/**
 * Analyze a transcript file directly by path, applying pricing overrides and
 * linked subagent rollups. Returns null if the path does not exist or is not a file.
 * @param {string} filePath
 * @param {{ appDataDirs?: string[], env?: NodeJS.ProcessEnv, home?: string, etag?: string, stripInternal?: boolean }} [options]
 */
export function readDirectTranscriptSnapshot(
  filePath,
  { appDataDirs = [], env = process.env, home = homedir(), etag = '', stripInternal = false } = {},
) {
  const resolved = resolve(filePath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const directEtag = `direct:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  if (etag && etag === directEtag) {
    return { unchanged: true, etag: directEtag };
  }
  const steps = readTranscriptSteps(resolved, stat);
  const snap = analyzeTranscriptSteps(steps, stat.size, stat.mtimeMs);
  const { overrides: prices, problem: pricingProblem } = readPricingFile({ env, home });
  const priced = Object.keys(prices).length
    ? computeCostSummary(snap.turns, { overrides: prices })
    : snap.cost;
  const cost = priced && pricingProblem ? { ...priced, pricingProblem } : priced;
  const inferredDir = appDataDirFromTranscriptPath(resolved);
  const subDirs = inferredDir ? [inferredDir, ...appDataDirs.filter((d) => d !== inferredDir)] : appDataDirs;
  const subagents = summarizeSubagents(snap.subagentLinks || findSubagentLinks(steps), {
    appDataDirs: subDirs,
    pricing: prices,
  });
  /** @type {Partial<ContextSnapshot>} */
  let outSnap = snap;
  if (stripInternal) {
    const { compactionLearning, ttlObservations, survivalEvents, compactionCount, subagentLinks, liveReads, ...publicSnap } = snap;
    outSnap = publicSnap;
  }
  return { ...outSnap, etag: directEtag, cost, subagents };
}
