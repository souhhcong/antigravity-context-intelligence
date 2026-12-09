// @ts-check
// analyzeTranscriptSteps: one pass over a transcript that builds the snapshot.

import { COMPACTION_SHRINK, DYNAMIC_KEYS, SCALABLE_KEYS, isMeasuredTurn, parseJsonLines, tokenCount } from './transcript.mjs';
import { CONTENT_READ_TOOLS, EDIT_TOOLS, classifyTool, describeToolCall, editPathArg, findSubagentLinks, normalizeFilePath, readPathArg } from './tools.mjs';
import { extractModelEffort, formatHeaderModelName, formatModelName, inferAutoCompactLimit, inferModelContextLimit, normalizeModelKey } from './models.mjs';
import { PREFIX_BREAK_KINDS, attributeCacheBreak, buildSurvivalSummary, classifyCacheMisses, estimateTtlProfile } from './prompt-cache.mjs';
import { COMPACTION_ROI_WINDOW, createCompactionRoiTracker, createDeadWeightTracker } from './trackers.mjs';
import { MAX_REPEAT_DISTANCES, buildCompactionLearning, classifyTaskMix, computeContextGrowth, computeReadAmplification, countTaskTool, emptyTaskMix, learnCompactionParams, planCompaction } from './compaction.mjs';
import { computeCostSummary } from './pricing.mjs';

/** @typedef {import('./types.mjs').Turn} Turn */
/** @typedef {import('./types.mjs').ToolCall} ToolCall */
/** @typedef {import('./types.mjs').TranscriptStep} TranscriptStep */
/** @typedef {import('./types.mjs').CacheEvent} CacheEvent */
/** @typedef {import('./types.mjs').Compaction} Compaction */
/** @typedef {import('./types.mjs').Contributor} Contributor */
/** @typedef {import('./types.mjs').ModelCacheEntry} ModelCacheEntry */
/** @typedef {import('./types.mjs').TtlProfile} TtlProfile */
/** @typedef {import('./types.mjs').SurvivalSummary} SurvivalSummary */

// The harness notice that makes the executor hand back to the planner: on a
// review cadence, or when the user writes while it is working.
const PLAN_REVIEW_DUE_RE = /\[plan review due\]/i;

/**
 * @param {number} total
 * @param {Record<string, number>} weights
 * @param {string} fallbackKey
 * @param {readonly string[]} [keys]
 * @returns {Record<string, number>}
 */
function allocateProportionally(total, weights, fallbackKey, keys = DYNAMIC_KEYS) {
  /** @type {Record<string, number>} */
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
 * @param {unknown} text
 * @param {number} [fileSizeBytes]
 * @param {number} [fallbackMtimeMs]
 */
export function parseTranscript(text, fileSizeBytes = 0, fallbackMtimeMs = 0) {
  return analyzeTranscriptSteps(parseJsonLines(String(text ?? '')), fileSizeBytes, fallbackMtimeMs);
}

/**
 * Analyze already-parsed transcript steps (see `readTranscriptSteps`) into a snapshot.
 * @param {TranscriptStep[]} steps
 * @param {number} [_fileSizeBytes]
 * @param {number} [fallbackMtimeMs]
 */
export function analyzeTranscriptSteps(steps, _fileSizeBytes = 0, fallbackMtimeMs = 0) {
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
  // Turn number of the planner turn whose exit_plan_mode started the current execution phase.
  let delegatorTurn = 0;
  // User input arrived mid-execution, and the executor has not yet handed back.
  let executionInterrupted = false;
  let plannerModel = '';
  let executorModel = '';
  let pendingCheckpoint = null;

  /** @type {Turn[]} */
  const turns = [];
  const allHogs = [];
  /** @type {Map<string, ModelCacheEntry>} */
  const modelCaches = new Map();
  const lastByModelPhase = new Map();
  const lastCtxByModel = new Map();
  const ttlObservations = [];
  const survivalEvents = [];
  let compactionCount = 0;
  const busts = {
    ttlExpired: 0,
    likelyTtlExpired: 0,
    evicted: 0,
    unknown: 0,
    prefixMutated: 0,
    wastedTokens: 0,
  };
  const deadWeight = createDeadWeightTracker();
  const roi = createCompactionRoiTracker();
  /** @type {Record<string, number>} */
  const breakCauses = {};
  // Context size when each file was last read or edited since the last compaction.
  let lastTouchCtx = new Map();
  /** @type {number[]} */
  const repeatDistances = [];
  let taskMix = emptyTaskMix();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      // The planning model handles user messages. One that lands while the
      // executor is working first makes the executor hand back with
      // enter_plan_mode; that turn still belongs to the delegation.
      if (inExecutionPhase) executionInterrupted = true;
      inExecutionPhase = false;
      continue;
    }
    if (executionInterrupted && step.type === 'SYSTEM_MESSAGE' && PLAN_REVIEW_DUE_RE.test(String(step.content || ''))) {
      inExecutionPhase = true;
      executionInterrupted = false;
    }
    if (step.type === 'CHECKPOINT') {
      const done =
        step.status === 'DONE' ||
        (Number.isFinite(step.output_tokens) && step.output_tokens > 0) ||
        (typeof step.content === 'string' && step.content.length > 0);
      if (!done) continue;
      // Compaction is not a mode change: when it lands mid-execution the
      // executor resumes the same plan, so the phase and its delegator carry
      // over. User input (after the executor hands back) or enter_plan_mode
      // ends the phase.
      compactionCount += 1;
      lastByModelPhase.clear();
      lastCtxByModel.clear();
      deadWeight.reset();
      roi.checkpoint();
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
    if (!isMeasuredTurn(step)) continue;

    const newInput = tokenCount(step.input_tokens);
    const cacheRead = tokenCount(step.cache_read_tokens);
    const output = tokenCount(step.output_tokens);
    const ctx = newInput + cacheRead;
    const turnNumber = turns.length + 1;

    totalOutput += output;
    if (ctx > peakContext) peakContext = ctx;
    // Only execution mode hands back, so after user input mid-execution a turn
    // calling enter_plan_mode is the executor's, even without the harness notice.
    if (executionInterrupted && Array.isArray(step.tool_calls) && step.tool_calls.some((tc) => tc?.name === 'enter_plan_mode')) {
      inExecutionPhase = true;
    }
    executionInterrupted = false;
    if (typeof step.model === 'string' && step.model) {
      rawModel = step.model;
      if (inExecutionPhase) {
        executorModel = step.model;
      } else {
        plannerModel = step.model;
      }
    }
    // A turn with no usable model ran its phase's last model, or one not known
    // yet: in plan/execute sessions the last model overall may be the other
    // phase's, and borrowing it would bill the turn at that model's rate and
    // read the hand-off's smaller context as a compaction. Outside plan/execute
    // every turn is the planner's, so this is simply the last model.
    const turnModel = inExecutionPhase ? executorModel : plannerModel;
    // What model comparisons (compaction, model_switch) go by: the model, or
    // "this phase's unknown model", which is never the other phase's, nor a
    // named model.
    const unknownModel = `?${inExecutionPhase ? 'exec' : 'plan'}`;
    const modelIdentity = turnModel || unknownModel;
    // Which last context a turn is measured against when the previous turn ran
    // another model: its model's, or its phase's unknown model's.
    const ctxKey = turnModel ? normalizeModelKey(turnModel) : unknownModel;
    // The latest turn's model is the session's active one (cache profile, header).
    if (turnModel) rawModel = turnModel;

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
    let toolResultIdx = 0;

    for (let k = 0; k < between.length; k++) {
      const s = between[k];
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
        const cat = classifyTool(tc?.name, tc?.args);
        const estTok = Math.ceil(contentLen / 3.2);
        est[cat] += estTok;
        if (cat === 'files' && CONTENT_READ_TOOLS.has(tc?.name)) {
          readEst.set(toolResultIdx - 1, { tokens: estTok, step: betweenStart + k });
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
    let compactBefore = 0;
    let fromCheckpoint = false;
    let checkpointSummary = null;
    let delta = prevTurnIdx === -1 ? ctx : ctx - prevCtx;
    let topContributors = null;
    // Scale from estimated read sizes to tokens actually in context (0 = drop).
    let readScale = 0;

    if (pendingCheckpoint) {
      compacted = true;
      fromCheckpoint = true;
      checkpointSummary = pendingCheckpoint.summaryTokens;
      compactBefore = pendingCheckpoint.preCompactCtx;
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
      // A turn after this phase's unknown model may be that model named, as
      // main read a missing one; only a hand-off makes it another model.
      const sameModel = !prevModel || modelIdentity === prevModel || prevModel === unknownModel;
      // Without a checkpoint only a large shrink of the model's own context
      // means compaction. A small drop is the same conversation (a cold cache
      // on it is an ordinary cache miss, attributed below), and a drop on a
      // hand-off to another model is just that model's smaller context.
      const before = sameModel ? prevCtx : lastCtxByModel.get(ctxKey);
      compacted = before != null && ctx < before * COMPACTION_SHRINK;
      if (compacted) compactBefore = before;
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

    if (compacted) {
      lastTouchCtx = new Map();
      taskMix = emptyTaskMix();
    }
    /** @param {ToolCall} tc @param {(args: ToolCall['args']) => unknown} pathOf */
    const touch = (tc, pathOf) => {
      const key = normalizeFilePath(pathOf(tc?.args));
      if (!key) return;
      const last = lastTouchCtx.get(key);
      if (last != null && ctx > last && repeatDistances.length < MAX_REPEAT_DISTANCES) repeatDistances.push(ctx - last);
      lastTouchCtx.set(key, ctx);
    };
    const compaction = compacted
      ? roi.compacted(turnNumber, compactBefore, ctx, { fromCheckpoint, summaryTokens: checkpointSummary })
      : null;

    // Replay the previous turn's calls in order: a read joins the context,
    // an edit supersedes every earlier read of that file.
    for (let j = 0; j < prevToolCalls.length; j++) {
      const tc = prevToolCalls[j];
      const readOut = readEst.get(j);
      if (readOut) {
        if (readScale > 0) deadWeight.read(tc, Math.round(readOut.tokens * readScale), turnNumber, readOut.step);
        roi.read(tc, Math.round(readOut.tokens * (readScale > 0 ? readScale : 1)), turnNumber);
        touch(tc, readPathArg);
      } else if (EDIT_TOOLS.has(tc?.name)) {
        deadWeight.edit(tc, turnNumber);
        roi.edit(tc, turnNumber);
        touch(tc, editPathArg);
      }
    }
    roi.endTurn(turnNumber);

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
      const prevOwnCtx = lastCtxByModel.get(ctxKey);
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
    const prevSameStep = prevSame && prevSame.stepIdx != null ? steps[prevSame.stepIdx] : null;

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

    const isIncompleteTurn = typeof step.status === 'string' && step.status !== 'DONE';
    const hasHarnessMessage = between.some(
      (s) => s.type === 'SYSTEM_MESSAGE' || s.type === 'ERROR_MESSAGE',
    );
    const isConsecutiveSameModelPhase =
      prevTurnIdx >= 0 && turnModelKey === prevModelKey && phase === prevPhase;

    const retention = prevSame && prevSame.ctx > 0 ? Math.min(1, Math.max(0, cacheRead / prevSame.ctx)) : 0;
    // Tokens a lost cache made this request pay full price for again: the part
    // of the previous prompt it re-sent uncached. When the context shrank,
    // whatever was dropped from the prompt was never processed again.
    const rebilledTokens = prevSame ? Math.max(0, Math.min(prevSame.ctx, ctx) - cacheRead) : 0;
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
    // What visibly changed the prefix since this model's previous turn (computed once, on demand).
    let visibleBreak = null;
    const findBreak = () =>
      (visibleBreak ??= attributeCacheBreak({
        between,
        prevToolCalls: prevSameStep && Array.isArray(prevSameStep.tool_calls) ? prevSameStep.tool_calls : prevToolCalls,
        prevStepIndex: prevSameStep && Number.isFinite(prevSameStep.step_index) ? prevSameStep.step_index : null,
      }));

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
          missedTokens: rebilledTokens,
          observedAtMs: turnMs,
        });
      } else if ((retention >= 0.5 || retention < 0.1) && !(retention < 0.1 && PREFIX_BREAK_KINDS.has(findBreak().kind))) {
        // A miss with a visible prefix change says nothing about how long the
        // cache lives: keep it out of TTL learning and the survival curve.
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
          missedTokens: warm ? 0 : rebilledTokens,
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
    /** @type {CacheEvent | null} */
    let cacheEvent = null;
    let missUnattributed = false;
    let missedCacheTokens = 0;
    let cacheBreak = null;
    const explainBreak = (/** @type {number} */ missedTokens) => ({ ...findBreak(), missedTokens });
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
      missedCacheTokens = rebilledTokens;
      busts.wastedTokens += missedCacheTokens;
      // Look for a visible prefix change whatever the gap: a skill load or a
      // rewind after a minute is still a mutation, not an expiry.
      if (PREFIX_BREAK_KINDS.has(findBreak().kind)) {
        cacheBreak = explainBreak(missedCacheTokens);
        cacheEvent = 'prefix_mutated';
        busts.prefixMutated += 1;
        breakCauses[cacheBreak.kind] = (breakCauses[cacheBreak.kind] || 0) + 1;
      } else {
        // Classified against the model's TTL once it is known (classifyCacheMisses).
        cacheEvent = 'cache_miss';
        missUnattributed = true;
      }
    } else if (
      !compacted &&
      !isIncompleteTurn &&
      hasHarnessMessage &&
      isConsecutiveSameModelPhase &&
      prevSame &&
      prevSame.ctx >= 4096 &&
      retention < 0.25 &&
      turnGapMs !== null &&
      turnGapMs < 30_000
    ) {
      // Not a bust (the harness rewrote the prompt on purpose), but say why the cache reset.
      cacheBreak = explainBreak(rebilledTokens);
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
        lastTurnMs: turnMs,
        compacted: false,
      });
    }

    if (!isIncompleteTurn) {
      lastCtxByModel.set(ctxKey, ctx);
      lastByModelPhase.set(modelPhaseKey, {
        stepIdx: i,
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
      compacted,
      cacheEvent,
      ...(missUnattributed ? { missUnattributed } : {}),
      gapMs: turnGapMs,
      missedCacheTokens,
      ...(phase === 'exec' && delegatorTurn ? { delegatedBy: delegatorTurn } : {}),
      ...(topContributors ? { topContributors } : {}),
      ...(compaction ? { compaction } : {}),
      ...(cacheBreak ? { cacheBreak } : {}),
    });

    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) countTaskTool(taskMix, tc);
      for (const tc of step.tool_calls) {
        if (tc?.name === 'exit_plan_mode') {
          if (phase === 'plan') delegatorTurn = turnNumber;
          inExecutionPhase = true;
          usedPlanExecute = true;
        } else if (tc?.name === 'enter_plan_mode') {
          inExecutionPhase = false;
        }
      }
    }

    prevCtx = ctx;
    prevOutput = output;
    prevModel = modelIdentity;
    if (!isIncompleteTurn) {
      prevModelKey = turnModelKey;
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
      compacted: true,
      isCheckpoint: true,
      cacheEvent: 'compacted',
      gapMs: null,
      missedCacheTokens: 0,
      compaction: {
        beforeTokens: Math.max(0, Math.round(pendingCheckpoint.preCompactCtx || 0)),
        afterTokens: compactedCtx,
        reReadFiles: 0,
        reReadTokens: 0,
        files: [],
        windowTurns: 0,
        windowSize: COMPACTION_ROI_WINDOW,
        pending: true,
      },
    });
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const currentContext = lastTurn ? lastTurn.contextTokens : 0;
  const rawPlannerName = formatModelName(plannerModel);
  const rawExecutorName = usedPlanExecute ? formatModelName(executorModel) : '';
  const isOrchestrated = Boolean(usedPlanExecute && rawPlannerName && rawExecutorName && rawPlannerName !== rawExecutorName);
  const plannerModelName = isOrchestrated ? `Orchestrator (${rawPlannerName})` : rawPlannerName;
  const executorModelName = rawExecutorName;
  if (isOrchestrated) {
    for (const t of turns) {
      if (t.modelName === rawPlannerName) t.modelName = plannerModelName;
    }
    const orchEntry = modelCaches.get(rawPlannerName);
    if (orchEntry) {
      modelCaches.delete(rawPlannerName);
      orchEntry.modelName = plannerModelName;
      modelCaches.set(plannerModelName, orchEntry);
    }
  }
  const modelName = usedPlanExecute
    ? formatHeaderModelName(plannerModel, executorModel, rawModel)
    : formatModelName(rawModel);
  const modelContextLimit =
    usedPlanExecute && plannerModel && executorModel
      ? Math.min(inferModelContextLimit(plannerModel), inferModelContextLimit(executorModel))
      : inferModelContextLimit(rawModel);
  const autoCompactModels = usedPlanExecute && plannerModel && executorModel ? [plannerModel, executorModel] : [rawModel];
  const autoCompacts = autoCompactModels.map((m) => inferAutoCompactLimit(m)).filter(Boolean);
  const autoCompact = autoCompacts.length ? autoCompacts.reduce((a, b) => (b.tokens < a.tokens ? b : a)) : null;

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
  const ttlProfileForKey = (/** @type {string} */ k) => estimateTtlProfile(obsByModel.get(k) || [], { nowMs: refNowMs });
  const survivalForKey = (/** @type {string} */ k) =>
    buildSurvivalSummary(survByModel.get(k) || [], { excludedCompactions: compactionCount });

  const topHogs = allHogs
    .filter((h) => h.tokens >= 50)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  /** @type {Array<ModelCacheEntry & { ttl: TtlProfile, survival: SurvivalSummary }>} */
  const cacheModels = [];
  const seenCacheModels = new Set();
  const pushCacheModel = (/** @type {string} */ name) => {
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

  // This session's own TTL profile for now; readContextSnapshot re-classifies
  // with the cross-session profile, and the UI with a manual TTL override.
  const classified = classifyCacheMisses(turns, busts, ttlProfileForKey);
  classified.turns.forEach((t, i) => {
    turns[i] = t;
  });
  Object.assign(busts, classified.busts);

  const cost = computeCostSummary(turns);
  const compactionLearning = buildCompactionLearning(turns, {
    model: cost.models[0]?.modelName || '',
    repeatDistances,
  });
  const taskProfile = classifyTaskMix(taskMix);
  const readAmplification = computeReadAmplification(turns);
  const compactionPlan = planCompaction(learnCompactionParams([compactionLearning]), {
    pricing: cost.models[0]?.pricing || null,
    task: taskProfile.kind,
    repeatDistances,
  });

  return {
    hasData: turns.length > 0,
    rawModel,
    modelName,
    plannerModelName,
    executorModelName,
    modelContextLimit,
    autoCompactLimit: autoCompact ? Math.min(autoCompact.tokens, modelContextLimit) : null,
    autoCompactSource: autoCompact?.source || null,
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
      busts: { ...busts, causes: breakCauses },
      ttl: activeTtl,
      survival: activeSurvival,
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
    liveReads: deadWeight.live(),
    cost,
    subagentLinks: findSubagentLinks(steps),
    compactionLearning,
    compactionPlan: { ...compactionPlan, taskProfile, readAmplification },
  };
}

/**
 * @param {Array<{ label: string, category: string, estTokens: number }>} hogs
 * @param {number} scale
 * @returns {Contributor[] | null}
 */
function rankContributors(hogs, scale) {
  const ranked = [];
  for (const h of hogs) {
    const tokens = Math.round(h.estTokens * scale);
    if (Number.isFinite(tokens) && tokens >= 50) ranked.push({ label: h.label, category: h.category, tokens });
  }
  if (ranked.length === 0) return null;
  return ranked.sort((a, b) => b.tokens - a.tokens).slice(0, 2);
}
