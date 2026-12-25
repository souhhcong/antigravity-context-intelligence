// @ts-check
// The parser's public API. The code lives in ./parser/, one module per concern
// (each starts with a line saying what it covers); this file only re-exports.
// Modules import each other in one direction, top to bottom:
//
//   state.mjs         Parser-wide state: the version in every ETag and cache key, the shared LRU caches, and clearParserCaches.
//   transcript.mjs    Reading transcript JSONL: incremental reads, step validation, token counts.
//   tools.mjs         Tool calls: what each tool reads or edits, its arguments, and the subagents it starts.
//   models.mjs        Model names, context window sizes and auto-compact limits.
//   prompt-cache.mjs  Prompt cache: why a request missed, TTL estimates and survival curves.
//   platform.mjs      Where Antigravity keeps its data: app data dirs (WSL included), transcripts, the agy binary.
//   sessions.mjs      Finding sessions on disk: titles, subagent children, paging for the session picker.
//   failures.mjs      Failures that keep coming back across sessions: which tool calls failed the same way, how often, and a rule that prevents each.
//   trackers.mjs      Per-session trackers: files read but never used (dead weight) and what compaction paid back.
//   compaction.mjs    When to compact: learned parameters, the cost model and context growth.
//   pricing.mjs       Model prices, price overrides and the cost summary.
//   analyze.mjs       analyzeTranscriptSteps: one pass over a transcript that builds the snapshot.
//   spending.mjs      What every session together cost per day.
//   learning.mjs      Learning from the other sessions on disk (cache TTLs, compaction parameters).
//   beta.mjs          Opt-in beta flags, shared with the hooks and the VS Code extension.
//   quota.mjs         Quota and account usage: overrides, agy usage output, per-model balances.
//   subagents.mjs     Subagent sessions a conversation started, and what they cost.
//   snapshot.mjs      The snapshots the pane, CLI and extension read: readContextSnapshot and readDirectTranscriptSnapshot.
//
// Shared JSDoc types are in parser/types.mjs.

/** @typedef {import('./parser/types.mjs').TranscriptStep} TranscriptStep */
/** @typedef {import('./parser/types.mjs').ToolCall} ToolCall */
/** @typedef {import('./parser/types.mjs').Turn} Turn */
/** @typedef {import('./parser/types.mjs').LineRange} LineRange */
/** @typedef {import('./parser/types.mjs').AccountUsage} AccountUsage */
/** @typedef {import('./parser/types.mjs').ContextSnapshot} ContextSnapshot */
/** @typedef {import('./parser/types.mjs').ServedSnapshot} ServedSnapshot */

export { clearParserCaches } from './parser/state.mjs';
export { ID_RE, isMeasuredTurn, normalizeStep, parserCacheStats, readTranscriptSteps, stepFieldDrops } from './parser/transcript.mjs';
export { classifyTool, describeToolCall, findSubagentLinks, normalizeFilePath, rangeCovers, readLineRange, unquoteArg } from './parser/tools.mjs';
export { AUTO_COMPACT_SLACK, effectiveContextLimit, extractModelEffort, formatHeaderModelName, formatModelName, inferAutoCompactLimit, inferModelContextLimit, normalizeModelKey, parseAutoCompactOverride } from './parser/models.mjs';
export { CACHE_DROP_EVENTS, applyManualTtl, attributeCacheBreak, buildSurvivalSummary, classifyCacheMisses, classifyUnattributedMiss, describeSystemMessage, estimateTtlProfile, predictCacheWarmProbability } from './parser/prompt-cache.mjs';
export { appDataDirFromTranscriptPath, findAgyBinary, findAppDataDirs, findTranscriptFile, isWsl, wslWindowsGeminiRoots } from './parser/platform.mjs';
export { extractConversationTitle, iterateRecentConversations, listRecentConversations, listSessionChoices, pageSessionChoices } from './parser/sessions.mjs';
export { findRecurringFailures } from './parser/failures.mjs';
export { COMPACTION_ROI_WINDOW } from './parser/trackers.mjs';
export { BEHAVIORAL_MULTIPLIER, buildCompactionLearning, clampCompactionPlan, classifyTaskMix, computeContextGrowth, computeReadAmplification, cycleCost, estimateTurnsToTarget, learnCompactionParams, planCompaction } from './parser/compaction.mjs';
export { computeCostSummary, loadPricingOverrides, normalizePricingOverrides, readPricingFile, resolveModelPricing } from './parser/pricing.mjs';
export { analyzeTranscriptSteps, parseTranscript } from './parser/analyze.mjs';
export { readDailySpending } from './parser/spending.mjs';
export { selectLearningCandidates } from './parser/learning.mjs';
export { BETA_FLAGS, BETA_HOOK_FLAGS, betaConfigPath, loadBetaConfig, normalizeBetaConfig, saveBetaConfig } from './parser/beta.mjs';
export { computeQuotaSummary, getCachedAccountUsage, loadQuotaOverrides, parseAgyUsageOutput, quotaBalanceForModel, quotaGroupForModel, refreshAccountUsage, setCachedAccountUsage } from './parser/quota.mjs';
export { HEAVY_SUBAGENT_START, LONG_SUBAGENT_TURNS } from './parser/subagents.mjs';
export { readContextSnapshot, readDirectTranscriptSnapshot } from './parser/snapshot.mjs';
