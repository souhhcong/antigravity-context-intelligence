// @ts-check
// Types shared across the parser modules (JSDoc only; nothing runs).

/** @typedef {import('./compaction.mjs').CostWeights} CostWeights */

// Types are checked with `npm run typecheck` (tsc on JSDoc; nothing is
// compiled). Other modules can import them with
// `/** @typedef {import('./parser.mjs').Turn} Turn */`.

/**
 * A tool call as Antigravity records it. `args` holds whatever the agent sent,
 * unvalidated, so read it through the helpers (readPathArg, unquoteArg, ...).
 * @typedef {object} ToolCall
 * @property {string} [name]
 * @property {{ [key: string]: any }} [args]
 */

/**
 * One line of an Antigravity transcript (JSONL). The format is undocumented
 * and changes between releases: every field may be missing, and a field's
 * presence says nothing about the others. Token counts go through
 * tokenCount(), and `content` is checked with typeof before use.
 * @typedef {object} TranscriptStep
 * @property {string} [type] PLANNER_RESPONSE, USER_INPUT, SYSTEM_MESSAGE, CHECKPOINT, ...
 * @property {number} [step_index]
 * @property {string} [created_at] ISO timestamp.
 * @property {string} [model]
 * @property {string} [status] DONE once a model request completed.
 * @property {string} [source] USER_EXPLICIT for input the user typed.
 * @property {number} [input_tokens]
 * @property {number} [cache_read_tokens]
 * @property {number} [output_tokens]
 * @property {unknown} [content]
 * @property {unknown} [thinking] The model's reasoning text, when recorded.
 * @property {unknown} [media] Attached images and files (an array when well-formed; not validated).
 * @property {ToolCall[]} [tool_calls]
 */

/**
 * Why a turn's prompt cache was (or was not) reused. Set while parsing to
 * one of the first five; classifyCacheMisses() later replaces `cache_miss`
 * with a TTL-based cause (see UNATTRIBUTED_MISS_EVENTS). Null: a normal turn.
 * @typedef {'compacted' | 'model_switch' | 'effort_switch' | 'prefix_mutated' | 'cache_miss'
 *   | 'ttl_expired' | 'likely_ttl_expired' | 'cache_evicted'} CacheEvent
 */

/**
 * A turn's compaction: what it dropped and what was read again after it.
 * `pending` marks a checkpoint written after the last model turn.
 * @typedef {CompactionInfo & { pending?: boolean }} Compaction
 */

/**
 * @typedef {object} Contributor
 * @property {string} label
 * @property {string} category
 * @property {number} tokens
 */

/**
 * One measured model turn (or a trailing compaction checkpoint) in a snapshot.
 * @typedef {object} Turn
 * @property {number} turn 1-based.
 * @property {number} stepIndex
 * @property {string | null} createdAt
 * @property {string} model Raw model id, '' for a checkpoint.
 * @property {string} modelName
 * @property {number} contextTokens newInputTokens + cacheReadTokens.
 * @property {number} cacheReadTokens
 * @property {number} newInputTokens
 * @property {number} outputTokens
 * @property {number} deltaTokens
 * @property {number} cacheRate 0..1
 * @property {boolean} compacted
 * @property {CacheEvent | null} cacheEvent
 * @property {boolean} [missUnattributed]
 * @property {number} [missTtlMs] The TTL an unattributed miss was classified against.
 * @property {'manual' | 'learned' | 'prior'} [missTtlSource] Where that TTL came from.
 * @property {number | null} gapMs Null when either turn has no timestamp.
 * @property {number} missedCacheTokens
 * @property {number} [delegatedBy] Planner turn that delegated this executor turn.
 * @property {Contributor[]} [topContributors]
 * @property {Compaction} [compaction]
 * @property {ReturnType<typeof import('./prompt-cache.mjs').attributeCacheBreak> & { missedTokens: number }} [cacheBreak]
 * @property {boolean} [isCheckpoint]
 */

/** @typedef {ReturnType<typeof import('./analyze.mjs').analyzeTranscriptSteps>} ContextSnapshot */

/**
 * A full snapshot as readContextSnapshot serves it to the pane and the CLI:
 * the analysis with cross-session learning applied, cost, quota and subagents
 * (not the `unchanged` or no-data replies).
 * @typedef {Extract<ReturnType<typeof import('./snapshot.mjs').readContextSnapshot>, { subagents: unknown }>} ServedSnapshot
 */

/**
 * A transcript file found under an app data dir (collectTranscriptCandidates).
 * @typedef {object} TranscriptCandidate
 * @property {string} id
 * @property {string} path
 * @property {string} appName
 * @property {number} ino
 * @property {number} mtimeMs
 * @property {number} ctimeMs
 * @property {number} size
 * @property {boolean} [isSubagent]
 */

/** @typedef {'files' | 'skills' | 'terminal' | 'web' | 'mcpTools' | 'thinking' | 'assistant' | 'userMessages'} DynamicKey */

/**
 * Sibling transcripts listed for cross-session learning (getCrossSessionScan).
 * @typedef {{ scannedAtMs: number, brainSig: string, files: TranscriptCandidate[], filesSig: string[] }} CrossSessionScan
 */

/**
 * How cross-session learning may scan: `nowMs` also ages TTL observations,
 * `force` rescans, `parseMissing: false` skips siblings not parsed yet.
 * @typedef {{ nowMs?: number, force?: boolean, parseMissing?: boolean }} ScanOptions
 */

/**
 * The prompt cache of one model in a session, as of its latest turn.
 * @typedef {object} ModelCacheEntry
 * @property {string} model
 * @property {string} modelKey
 * @property {string} modelName
 * @property {number} cachedPrefix
 * @property {number} newInput
 * @property {number} contextTokens
 * @property {number} cacheRate
 * @property {number} lastOutput
 * @property {number} totalOutput
 * @property {number} turnCount
 * @property {number | null} lastTurnMs
 * @property {boolean} compacted
 */

/** @typedef {ReturnType<typeof import('./prompt-cache.mjs').estimateTtlProfile>} TtlProfile */
/** @typedef {ReturnType<typeof import('./prompt-cache.mjs').buildSurvivalSummary>} SurvivalSummary */

/** A session as the picker lists it. @typedef {{ id: string, mtimeMs: number, isSubagent?: boolean, title?: string, path?: string }} SessionLike */

/**
 * One gap between two turns of a model, and whether its cache survived it.
 * @typedef {object} SurvivalEvent
 * @property {string} modelKey
 * @property {boolean} effortSwitch
 * @property {string} [fromEffort]
 * @property {string} [toEffort]
 * @property {number} gapMs
 * @property {number | null} idleMs
 * @property {number} prevRunMs
 * @property {boolean} warm
 * @property {number} retention Share of the earlier context read back from cache.
 * @property {number} missedTokens
 * @property {boolean} [selfEviction]
 * @property {number} observedAtMs
 */

/**
 * A gap of at least 15s and whether the cache was still warm after it.
 * @typedef {object} TtlObservation
 * @property {string} modelKey
 * @property {string} modelName
 * @property {number} gapMs
 * @property {boolean} warm
 * @property {number} observedAtMs
 */

/** Lines a read covered: null for the whole file; `end` null reads to the end. @typedef {{ start: number, end: number | null } | null} LineRange */

/**
 * A model's prices in $ per million tokens (resolveModelPricing).
 * @typedef {object} ModelPricing
 * @property {number} input
 * @property {number} cachedInput
 * @property {number} output
 * @property {boolean} [estimated] A guess from a similar model, not a published price.
 * @property {string} [source]
 */

/**
 * One model turn's token use and time, kept for quota windows (learningEntry).
 * @typedef {{ ms: number, model: string, newIn: number, cacheRead: number, out: number }} TurnUsage
 */

/** User price overrides by normalized model key (normalizePricingOverrides). @typedef {Record<string, { input: number, cachedInput: number, output: number }>} PricingOverrides */

/** Manual quota budgets in $ per group key ('*' for all). @typedef {Record<string, { fiveHour?: number, weekly?: number }>} QuotaOverrides */

/**
 * One quota window from `agy usage`.
 * @typedef {object} QuotaWindowUsage
 * @property {number | null} remainingFraction Null once the window has reset since the reading.
 * @property {number | null} usedFraction
 * @property {number | null} resetTimeMs
 * @property {number | null} windowStartMs
 * @property {string} description
 * @property {boolean} [expired]
 */

/** @typedef {{ name: string, fiveHour?: QuotaWindowUsage, weekly?: QuotaWindowUsage }} QuotaGroupUsage */

/**
 * An `agy usage` reading (parseAgyUsageOutput), per quota group.
 * @typedef {{ fetchedAtMs: number, sampledAtMs?: number, groups: Record<string, QuotaGroupUsage> }} AccountUsage
 */

/**
 * Cycle-cost model parameters (see planCompaction): post-compaction base S,
 * growth per turn D, summary size SUMM, recovery turns P, output per turn O,
 * and, once priced, per-turn cost g and per-compaction overhead K.
 * @typedef {object} CycleParams
 * @property {number} S
 * @property {number} D
 * @property {number} SUMM
 * @property {number} P
 * @property {number} [O]
 * @property {CostWeights | null} [weights]
 * @property {number} [g]
 * @property {number} [K]
 */

/**
 * What a compaction dropped and how much of it the next turns read again.
 * @typedef {object} CompactionInfo
 * @property {number} beforeTokens
 * @property {number} afterTokens
 * @property {number} reReadFiles
 * @property {number} reReadTokens
 * @property {string[]} files
 * @property {number} windowTurns
 * @property {number} windowSize
 * @property {number | null} [summaryTokens] Null when the summary's size is unknown.
 * @property {number} [recoveryTurns] Turns spent re-reading after it (buildCompactionLearning).
 * @property {number} [recoveryWindow] Turns that recovery was measured over.
 */

/**
 * A session transcript found on disk (listRecentConversations), newest first.
 * @typedef {object} ConversationEntry
 * @property {string} id The conversation id (not `conversationId`).
 * @property {string} path
 * @property {string} appName
 * @property {number} mtimeMs
 * @property {number} size
 * @property {string} title
 * @property {boolean} isSubagent
 */

export {};
