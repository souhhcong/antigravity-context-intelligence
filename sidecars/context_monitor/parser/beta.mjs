// @ts-check
// Opt-in beta flags, shared with the hooks and the VS Code extension.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Opt-in beta features. Every flag defaults to off: until one is turned on the
 * plugin's hooks inject nothing and return before reading any transcript.
 */
export const BETA_FLAGS = Object.freeze([
  'compactionNudge',
  'duplicateReadGuard',
  'runawayOutputAlert',
  'heavyContextSubagentNudge',
  'quotaPressureNudge',
  'selfInspectionSkill',
]);

/** Which beta flags each lifecycle hook event serves. */
export const BETA_HOOK_FLAGS = Object.freeze({
  PreInvocation: Object.freeze(['compactionNudge', 'runawayOutputAlert', 'heavyContextSubagentNudge', 'quotaPressureNudge']),
  PreToolUse: Object.freeze(['duplicateReadGuard']),
});

/** `$AGY_CTX_BETA_CONFIG`, else `~/.gemini/context-monitor-beta.json`. */
export function betaConfigPath({ env = process.env, home = homedir() } = {}) {
  return env.AGY_CTX_BETA_CONFIG || join(home, '.gemini', 'context-monitor-beta.json');
}

/**
 * Keeps only known flags, as booleans; anything missing or malformed is off.
 * @param {unknown} raw
 * @returns {Record<string, boolean>}
 */
export function normalizeBetaConfig(raw) {
  const src = /** @type {{ [key: string]: unknown }} */ (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  /** @type {Record<string, boolean>} */
  const out = {};
  for (const flag of BETA_FLAGS) out[flag] = src[flag] === true;
  return out;
}

/** The saved beta flags (all off when the file is absent or unreadable). */
export function loadBetaConfig({ env = process.env, home = homedir() } = {}) {
  try {
    return normalizeBetaConfig(JSON.parse(readFileSync(betaConfigPath({ env, home }), 'utf-8')));
  } catch {
    return normalizeBetaConfig(null);
  }
}

/**
 * Merges `patch` (known boolean flags only) into the saved config and writes it atomically.
 * @param {{ [key: string]: unknown } | null | undefined} patch
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 */
export function saveBetaConfig(patch, { env = process.env, home = homedir() } = {}) {
  const next = loadBetaConfig({ env, home });
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const flag of BETA_FLAGS) {
      const v = patch[flag];
      if (typeof v === 'boolean') next[flag] = v;
    }
  }
  const path = betaConfigPath({ env, home });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, path);
  return next;
}
