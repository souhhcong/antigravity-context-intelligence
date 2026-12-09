// @ts-check
// Parser-wide state: the version in every ETag and cache key, the shared LRU caches, and clearParserCaches.

/** @typedef {import('./types.mjs').CrossSessionScan} CrossSessionScan */

export const PARSER_VERSION = 23;

export const snapshotCache = new Map();

export const ttlObsCache = new Map();

/** @type {Map<string, CrossSessionScan>} */
export const crossSessionScanCache = new Map();

export const subagentCache = new Map();

export const childIdCache = new Map();

const MAX_CACHE_ENTRIES = 64;

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} [maxEntries]
 */
export function setLruCache(map, key, value, maxEntries = MAX_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

/**
 * @param {string} str
 */
export function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** @type {Array<() => void>} */
const cacheResets = [];

/** Registers how a parser module clears its caches; clearParserCaches() runs them all. @param {() => void} reset */
export function onClearParserCaches(reset) {
  cacheResets.push(reset);
}

/**
 * Clear in-memory parser caches (primarily for isolated test runs).
 */
export function clearParserCaches() {
  for (const reset of cacheResets) reset();
}

onClearParserCaches(() => {
  snapshotCache.clear();
  ttlObsCache.clear();
  crossSessionScanCache.clear();
  subagentCache.clear();
  childIdCache.clear();
});
