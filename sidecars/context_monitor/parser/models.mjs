// @ts-check
// Model names, context window sizes and auto-compact limits.

const UPPER_TOKENS = new Set(['gpt', 'o1', 'o3', 'o4', 'ai']);

/**
 * Normalize a raw model identifier by lowercasing and stripping effort-level suffixes.
 * @param {unknown} rawModel
 */
export function normalizeModelKey(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  return rawModel.trim().toLowerCase().replace(/-(xhigh|high|medium|low|xlow|minimal|max)$/i, '');
}

/**
 * Extract trailing effort suffix (xhigh, high, medium, low, xlow, minimal, max) from a raw model identifier.
 * @param {unknown} rawModel
 */
export function extractModelEffort(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const m = rawModel.trim().toLowerCase().match(/-(xhigh|high|medium|low|xlow|minimal|max)$/i);
  return m ? m[1] : '';
}

/**
 * Convert a raw model identifier into a clean human-readable display string.
 * @param {unknown} rawModel
 */
export function formatModelName(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const stripped = rawModel.trim().replace(/-(xhigh|high|medium|low|xlow|minimal|max)$/i, '');
  if (!stripped) return '';
  const rawParts = stripped.split(/[-_]+/).filter(Boolean);
  /** @type {string[]} */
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
 * @param {string} plannerModel
 * @param {string} executorModel
 * @param {string} [fallbackModel]
 */
export function formatHeaderModelName(plannerModel, executorModel, fallbackModel = '') {
  const pName = formatModelName(plannerModel);
  const eName = formatModelName(executorModel);
  if (pName && eName && pName !== eName) {
    return `Orchestrator (${pName}) · ${eName}`;
  }
  return formatModelName(fallbackModel || plannerModel || executorModel);
}

const GEMINI_ELEMENT_RE = /(?:^|[-_])(?:neon|carbon|helium|hydrogen|argon)(?:[-_]|$)/;

/**
 * Infer a model's maximum context window size (in tokens) from its identifier.
 * @param {unknown} rawModel
 */
export function inferModelContextLimit(rawModel) {
  const m = String(rawModel || '').toLowerCase().trim();
  if (!m) return 200_000;
  if (/gemini-1\.5-pro/.test(m)) return 2_000_000;
  if (/gemini-(?:1\.5|2|2\.5|3|4)/.test(m) || GEMINI_ELEMENT_RE.test(m)) return 1_000_000;
  if (/claude|(?:^|[-_])(?:opus|sonnet|haiku)(?:[-_]|$)/.test(m)) return /-1m\b/.test(m) ? 1_000_000 : 200_000;
  if (/gpt-4\.1/.test(m)) return 1_000_000;
  if (/gpt-5/.test(m)) return 400_000;
  if (/\bo[134](?:-|$)/.test(m)) return 200_000;
  if (/gpt-4o/.test(m)) return 128_000;
  return 200_000;
}

/**
 * Antigravity compacts a conversation on its own once context passes a
 * per-model threshold, well before some models' full window: Gemini 4 and
 * element-named Gemini models have a 1M window but compact at 512K. First
 * match wins; models not listed compact only near their window.
 */
/** @type {Array<[RegExp, number]>} */
const AUTO_COMPACT_DEFAULTS = [[/gemini-4|(?:^|[-_])(?:neon|carbon|helium|hydrogen|argon)(?:[-_]|$)/, 512_000]];

/**
 * `AGY_CLI_AUTO_COMPACT_OVERRIDE` as Antigravity reads it: a token count
 * (`700000`), `K`/`M` shorthand (`800K`, `0.5M`) or a percentage of the
 * model's window (`80%`), capped at the window. Null when unset or invalid.
 * @param {unknown} raw
 * @param {number} [windowTokens]
 * @returns {number | null}
 */
export function parseAutoCompactOverride(raw, windowTokens = 0) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM%]?)$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  let tokens;
  if (unit === '%') tokens = windowTokens > 0 ? (windowTokens * n) / 100 : 0;
  else tokens = n * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1);
  tokens = Math.round(tokens);
  if (!(tokens > 0)) return null;
  return windowTokens > 0 ? Math.min(tokens, windowTokens) : tokens;
}

/**
 * The context size at which Antigravity compacts `rawModel` on its own:
 * `{ tokens, source }` with source `override` or `default`, or null when it
 * only compacts near the full window.
 * @param {unknown} rawModel
 * @param {{ env?: { [key: string]: string | undefined } }} [options]
 */
export function inferAutoCompactLimit(rawModel, { env = typeof process !== 'undefined' ? process.env : {} } = {}) {
  const windowTokens = inferModelContextLimit(rawModel);
  const override = parseAutoCompactOverride(env?.AGY_CLI_AUTO_COMPACT_OVERRIDE, windowTokens);
  if (override) return { tokens: override, source: 'override' };
  const m = String(rawModel || '').toLowerCase();
  const hit = m ? AUTO_COMPACT_DEFAULTS.find(([re]) => re.test(m)) : null;
  return hit && hit[1] < windowTokens ? { tokens: hit[1], source: 'default' } : null;
}

/**
 * How far past the auto-compact point context may run before that point is
 * taken not to apply to the session (an override set elsewhere, an older
 * transcript). Observed compactions land within ~2% of it.
 */
export const AUTO_COMPACT_SLACK = 1.1;

const AUTO_LIMIT_TIERS = [128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000];

/**
 * The window context is measured against (the panel's and status bar's
 * `Auto`): the auto-compact point while context stays near it, else the
 * model's window, rounded up to a standard tier if context ran past even that.
 * ui/core.js and extension.cjs carry copies of this rule; a test keeps them equal.
 * @param {{ autoCompactLimit?: number, currentContext?: number, modelContextLimit?: number, cache?: { peakContext?: number } } | null | undefined} snapshot
 * @returns {number}
 */
export function effectiveContextLimit(snapshot) {
  const autoCompact = Number(snapshot?.autoCompactLimit) || 0;
  const peak = Number(snapshot?.cache?.peakContext) || Number(snapshot?.currentContext) || 0;
  if (autoCompact > 0 && peak <= autoCompact * AUTO_COMPACT_SLACK) return autoCompact;
  const base = Number(snapshot?.modelContextLimit) || 200_000;
  if (peak <= base) return base;
  return AUTO_LIMIT_TIERS.find((tier) => peak <= tier) || AUTO_LIMIT_TIERS[AUTO_LIMIT_TIERS.length - 1];
}
