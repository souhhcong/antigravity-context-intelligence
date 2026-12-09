// @ts-check
// Learning from the other sessions on disk (cache TTLs, compaction parameters).

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PARSER_VERSION, crossSessionScanCache, hashString, setLruCache, snapshotCache, ttlObsCache } from './state.mjs';
import { parserStats } from './transcript.mjs';
import { normalizeModelKey } from './models.mjs';
import { buildSurvivalSummary, classifyCacheMisses, estimateTtlProfile } from './prompt-cache.mjs';
import { CROSS_SESSION_LIMIT, collectTranscriptCandidates } from './sessions.mjs';
import { learnCompactionParams, planCompaction } from './compaction.mjs';
import { parseTranscript } from './analyze.mjs';

/** @typedef {import('./types.mjs').ContextSnapshot} ContextSnapshot */
/** @typedef {import('./types.mjs').TranscriptCandidate} TranscriptCandidate */
/** @typedef {import('./types.mjs').CrossSessionScan} CrossSessionScan */
/** @typedef {import('./types.mjs').ScanOptions} ScanOptions */
/** @typedef {import('./types.mjs').ModelPricing} ModelPricing */
/** @typedef {import('./types.mjs').TurnUsage} TurnUsage */

// Transcripts at least this large are also learned from beyond the most recent
// CROSS_SESSION_LIMIT, up to that many of them. Compactions only happen in
// long sessions (well over this size), and without it a burst of short
// one-shot runs (`agy -p`) pushes every compaction out of the window.
const CROSS_SESSION_LARGE_BYTES = 256 * 1024;

const CROSS_SESSION_SCAN_TTL_MS = 60_000;

// Learning entries kept, one per transcript: every one selectLearningCandidates
// can pick (CROSS_SESSION_LIMIT recent plus as many older large ones) and the
// active session. A smaller cache evicts entries a pass over the selection is
// about to read, so every unchanged sibling is re-parsed on every new turn.
const MAX_LEARNING_ENTRIES = 2 * CROSS_SESSION_LIMIT + 1;

/**
 * The per-transcript facts cross-session learning keeps (TTL, survival, compaction, quota spend).
 * @param {string} key
 * @param {ContextSnapshot | null | undefined} snap
 * @param {string} [id]
 */
function learningEntry(key, snap, id = '') {
  /** @type {TurnUsage[]} */
  const turnUsage = [];
  for (const t of snap?.turns || []) {
    if (!t || t.isCheckpoint || !t.model || !t.createdAt) continue;
    const ms = Date.parse(t.createdAt);
    if (!Number.isFinite(ms)) continue;
    turnUsage.push({
      ms,
      model: t.model,
      newIn: t.newInputTokens || 0,
      cacheRead: t.cacheReadTokens || 0,
      out: t.outputTokens || 0,
    });
  }
  return {
    key,
    id,
    observations: snap?.ttlObservations || [],
    survivalEvents: snap?.survivalEvents || [],
    compactionCount: snap?.compactionCount || 0,
    compactionLearning: snap?.compactionLearning || null,
    childIds: (snap?.subagentLinks || []).map((l) => l.id),
    turnUsage,
  };
}

/**
 * The recent transcripts cross-session learning reads, re-listed when the scan
 * is older than CROSS_SESSION_SCAN_TTL_MS, a brain directory changed (a session
 * was added or removed), or `force` (a client's forced refresh).
 */
/**
 * The sibling transcripts cross-session learning reads, from candidates sorted
 * newest first: the CROSS_SESSION_LIMIT most recent of any size, plus older
 * ones of at least CROSS_SESSION_LARGE_BYTES until that many large ones are in.
 * @param {TranscriptCandidate[]} candidates
 * @param {{ limit?: number, largeBytes?: number }} [options]
 */
export function selectLearningCandidates(candidates, { limit = CROSS_SESSION_LIMIT, largeBytes = CROSS_SESSION_LARGE_BYTES } = {}) {
  const out = [];
  let large = 0;
  for (const c of candidates) {
    const isLarge = (Number(c.size) || 0) >= largeBytes;
    if (out.length < limit || (isLarge && large < limit)) {
      out.push(c);
      if (isLarge) large += 1;
    } else if (large >= limit) {
      break;
    }
  }
  return out;
}

/**
 * @param {string[]} dirs
 * @param {ScanOptions} [options]
 * @returns {CrossSessionScan}
 */
function getCrossSessionScan(dirs, { nowMs = Date.now(), force = false } = {}) {
  const dirKey = dirs.join('\0');
  let scanEntry = force ? null : crossSessionScanCache.get(dirKey);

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
    const files = selectLearningCandidates(candidates);
    scanEntry = {
      scannedAtMs: nowMs,
      brainSig,
      files,
      // Stat signature of every listed transcript: changes when a sibling grows.
      filesSig: files.map((f) => `${f.path}:${f.ino}:${f.size}:${f.mtimeMs}`),
    };
    setLruCache(crossSessionScanCache, dirKey, scanEntry);
  }
  return scanEntry;
}

/**
 * A short revision of the sibling transcripts cross-session learning reads (for the ETag).
 * @param {string[]} dirs
 * @param {string} activePath
 * @param {ScanOptions} [opts]
 */
export function siblingRevision(dirs, activePath, opts) {
  const scan = getCrossSessionScan(dirs, opts);
  // Order-insensitive: the active session moving to the top is not a change.
  return hashString(scan.filesSig.filter((_, i) => scan.files[i].path !== activePath).sort().join('|'));
}

/**
 * A sibling transcript's entry in the learning cache (marked recently used), else null.
 * @param {TranscriptCandidate} file
 */
function cachedSiblingEntry(file) {
  const fileKey = `v${PARSER_VERSION}:${file.ino}:${file.size}:${file.mtimeMs}`;
  const obsEntry = ttlObsCache.get(file.path);
  if (!obsEntry || obsEntry.key !== fileKey) return null;
  ttlObsCache.delete(file.path);
  ttlObsCache.set(file.path, obsEntry);
  return obsEntry;
}

/**
 * A sibling transcript's learning entry taken from its cached snapshot (and cached), else null (it needs a parse).
 * @param {TranscriptCandidate} file
 */
function snapshotSiblingEntry(file) {
  const fileKey = `v${PARSER_VERSION}:${file.ino}:${file.size}:${file.mtimeMs}`;
  const snapCached = snapshotCache.get(file.path);
  if (!snapCached || snapCached.key !== fileKey) return null;
  const entry = learningEntry(fileKey, snapCached.snapshot, file.id);
  setLruCache(ttlObsCache, file.path, entry, MAX_LEARNING_ENTRIES);
  return entry;
}

/**
 * Read and parse a sibling transcript for its learning entry (the slow path).
 * @param {TranscriptCandidate} file
 */
function parseSiblingEntry(file) {
  const fileKey = `v${PARSER_VERSION}:${file.ino}:${file.size}:${file.mtimeMs}`;
  let entry;
  try {
    const text = readFileSync(file.path, 'utf-8');
    parserStats.siblingParses += 1;
    entry = learningEntry(fileKey, parseTranscript(text, file.size, file.mtimeMs), file.id);
  } catch {
    entry = learningEntry(fileKey, null, file.id);
  }
  setLruCache(ttlObsCache, file.path, entry, MAX_LEARNING_ENTRIES);
  return entry;
}

/**
 * Learning entries for the sibling transcripts in `files` (all but
 * `activePath`), by path. Every entry already in the learning cache is looked
 * up (and so marked recently used) before any is added, so adding one only
 * evicts transcripts outside this selection. Missing entries come from cached
 * snapshots where possible, else from parsing until `deadline` (a
 * `performance.now()` value) passes, after at least `minParses` parses;
 * `pending` counts the ones still waiting.
 * @param {TranscriptCandidate[]} files
 * @param {string} activePath
 * @param {{ deadline?: number, minParses?: number }} [options]
 */
function learnSiblings(files, activePath, { deadline = Infinity, minParses = 0 } = {}) {
  const entries = new Map();
  const missing = [];
  for (const file of files) {
    if (file.path === activePath) continue;
    const entry = cachedSiblingEntry(file);
    if (entry) entries.set(file.path, entry);
    else missing.push(file);
  }
  const unparsed = [];
  for (const file of missing) {
    const entry = snapshotSiblingEntry(file);
    if (entry) entries.set(file.path, entry);
    else unparsed.push(file);
  }
  let parsed = 0;
  for (const file of unparsed) {
    if (parsed >= minParses && performance.now() >= deadline) break;
    entries.set(file.path, parseSiblingEntry(file));
    parsed += 1;
  }
  return { entries, pending: unparsed.length - parsed };
}

/**
 * Parse a batch of the siblings cross-session learning has not seen yet (see `learnSiblings`); returns how many are still waiting.
 * @param {string[]} dirs
 * @param {string} activePath
 * @param {{ deadline?: number, minParses?: number, scanOpts?: ScanOptions }} [options]
 */
export function warmSiblingLearning(dirs, activePath, { deadline = Infinity, minParses = 0, scanOpts = {} } = {}) {
  return learnSiblings(getCrossSessionScan(dirs, scanOpts).files, activePath, { deadline, minParses }).pending;
}

/**
 * `scanOpts.parseMissing: false` leaves out siblings not parsed yet (budgeted
 * callers warm them separately with `warmSiblingLearning`).
 * @param {string[]} dirs
 * @param {string} activePath
 * @param {string} activeKey
 * @param {ContextSnapshot} activeSnapshot
 * @param {ScanOptions} [scanOpts]
 */
function getCrossSessionCacheLearning(dirs, activePath, activeKey, activeSnapshot, scanOpts = {}) {
  const activeEntry = learningEntry(activeKey, activeSnapshot);
  const activeObservations = activeEntry.observations;
  const activeSurvivalEvents = activeEntry.survivalEvents;
  const activeCompactions = activeEntry.compactionCount;

  // The caller's clock (readContextSnapshot's nowMs) also ages TTL observations.
  const nowMs = Number.isFinite(scanOpts.nowMs) ? scanOpts.nowMs : Date.now();
  const scanEntry = getCrossSessionScan(dirs, scanOpts);

  const obsByModel = new Map();
  const survByModel = new Map();
  let totalCompactions = activeCompactions || 0;

  /**
   * @template {{ modelKey?: string }} T
   * @param {Map<string, T[]>} map
   * @param {T[] | undefined} items
   */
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
  const siblings = [];

  const parseMissing = scanOpts.parseMissing !== false;
  const { entries } = learnSiblings(scanEntry.files, activePath, parseMissing ? {} : { deadline: -Infinity });
  // Cached after the siblings were looked up, so it only evicts a transcript outside the selection.
  setLruCache(ttlObsCache, activePath, activeEntry, MAX_LEARNING_ENTRIES);
  for (const file of scanEntry.files) {
    const obsEntry = entries.get(file.path);
    if (!obsEntry) continue;
    pushGrouped(obsByModel, obsEntry.observations);
    pushGrouped(survByModel, obsEntry.survivalEvents);
    totalCompactions += obsEntry.compactionCount || 0;
    siblings.push({ ...obsEntry, id: file.id });
  }

  // Subagent transcripts run their own harness (smaller windows, early
  // compactions): keep them out of the main-session compaction model.
  const childIds = new Set([...activeEntry.childIds, ...siblings.flatMap((e) => e.childIds || [])]);
  const learnings = [
    activeEntry.compactionLearning,
    ...siblings.filter((e) => !childIds.has(e.id)).map((e) => e.compactionLearning),
  ];

  return {
    compactionParams: learnCompactionParams(learnings),
    turnUsages: [...(activeEntry.turnUsage || []), ...siblings.flatMap((e) => e.turnUsage || [])],
    profileForKey: (/** @type {string} */ modelKey) => estimateTtlProfile(obsByModel.get(modelKey) || [], { nowMs }),
    survivalForKey: (/** @type {string} */ modelKey) =>
      buildSurvivalSummary(survByModel.get(modelKey) || [], { excludedCompactions: totalCompactions }),
  };
}

/**
 * @param {ContextSnapshot} snapshot
 * @param {string} activePath
 * @param {string} activeKey
 * @param {string[]} dirs
 * @param {{ planPricing?: Partial<ModelPricing> | null, scanOpts?: ScanOptions }} [options]
 */
export function enrichSnapshotTtl(snapshot, activePath, activeKey, dirs, { planPricing = null, scanOpts = {} } = {}) {
  const { ttlObservations, survivalEvents, compactionCount, compactionLearning, liveReads, ...publicSnap } = snapshot;
  const { profileForKey, survivalForKey, compactionParams, turnUsages } = getCrossSessionCacheLearning(dirs, activePath, activeKey, snapshot, scanOpts);
  const ownPlan = publicSnap.compactionPlan || /** @type {Partial<ContextSnapshot['compactionPlan']>} */ ({});
  const compactionPlan = {
    ...planCompaction(compactionParams, { task: ownPlan.taskProfile?.kind || 'mixed', pricing: planPricing }),
    taskProfile: ownPlan.taskProfile,
    readAmplification: ownPlan.readAmplification ?? null,
  };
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

  const classified = classifyCacheMisses(
    publicSnap.turns || [],
    publicSnap.cache?.busts || /** @type {Partial<ContextSnapshot['cache']['busts']>} */ ({}),
    profileForKey,
  );

  return {
    ...publicSnap,
    turns: classified.turns,
    compactionPlan,
    turnUsages,
    cache: {
      ...publicSnap.cache,
      busts: classified.busts,
      ttl: activeTtl,
      survival: activeSurvival,
      models,
    },
  };
}
