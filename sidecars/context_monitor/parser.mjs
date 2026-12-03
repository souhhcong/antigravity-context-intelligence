import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const ID_RE = /^[0-9a-f-]{8,}$/i;

const snapshotCache = new Map();
const MAX_CACHE_ENTRIES = 64;

/**
 * Locate Antigravity app data directories containing a `brain/` folder.
 */
export function findAppDataDirs() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), '.gemini');
  try {
    return readdirSync(root)
      .sort()
      .map((name) => join(root, name))
      .filter((dir) => existsSync(join(dir, 'brain')));
  } catch {
    return [];
  }
}

/**
 * Locate the newest readable transcript file (`transcript_full.jsonl` preferred over
 * `transcript.jsonl`) for a conversation ID.
 */
export function findTranscriptFile(conversationId, appDataDirs = findAppDataDirs()) {
  if (!conversationId || !ID_RE.test(conversationId)) return null;
  for (const appData of appDataDirs) {
    const logsDir = join(appData, 'brain', conversationId, '.system_generated', 'logs');
    for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = join(logsDir, fileName);
      try {
        const stat = statSync(candidate);
        if (stat.isFile()) return { path: candidate, stat };
      } catch {
        // File absent or unreadable; check next candidate.
      }
    }
  }
  return null;
}

const UPPER_TOKENS = new Set(['gpt', 'o1', 'o3', 'o4', 'ai']);

/**
 * Convert a raw model identifier into a clean human-readable display string.
 */
export function formatModelName(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const stripped = rawModel.trim().replace(/-(high|medium|low|minimal|max)$/i, '');
  if (!stripped) return '';
  const rawParts = stripped.split(/[-_]+/).filter(Boolean);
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
 */
export function formatHeaderModelName(plannerModel, executorModel, fallbackModel = '') {
  const pName = formatModelName(plannerModel);
  const eName = formatModelName(executorModel);
  if (pName && eName && pName !== eName) {
    const pWords = pName.split(/\s+/);
    const eWords = eName.split(/\s+/);
    let prefixLen = 0;
    while (
      prefixLen < pWords.length &&
      prefixLen < eWords.length - 1 &&
      pWords[prefixLen].toLowerCase() === eWords[prefixLen].toLowerCase()
    ) {
      prefixLen += 1;
    }
    const shortExec = eWords.slice(prefixLen).join(' ');
    return `${pName} · ${shortExec}`;
  }
  return formatModelName(fallbackModel || plannerModel || executorModel);
}

/**
 * Infer a model's maximum context window size (in tokens) from its identifier.
 */
export function inferModelContextLimit(rawModel) {
  const m = String(rawModel || '').toLowerCase().trim();
  if (!m) return 200_000;
  if (/gemini-1\.5-pro/.test(m)) return 2_000_000;
  if (/gemini-(?:1\.5|2|2\.5|3|4)/.test(m)) return 1_000_000;
  if (/claude/.test(m)) return /-1m\b/.test(m) ? 1_000_000 : 200_000;
  if (/gpt-4\.1/.test(m)) return 1_000_000;
  if (/gpt-5/.test(m)) return 400_000;
  if (/\bo[134](?:-|$)/.test(m)) return 200_000;
  if (/gpt-4o/.test(m)) return 128_000;
  return 200_000;
}

function estimateModelStepTokens(step, fallbackOutput) {
  if (!step) return fallbackOutput;
  const thinkingLen = typeof step.thinking === 'string' ? step.thinking.length : 0;
  const contentLen = typeof step.content === 'string' ? step.content.length : 0;
  let toolCallsLen = 0;
  if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
    try {
      toolCallsLen = JSON.stringify(step.tool_calls).length;
    } catch {
      toolCallsLen = 0;
    }
  }
  return Math.max(fallbackOutput, Math.ceil((thinkingLen + contentLen + toolCallsLen) / 3.5));
}

/**
 * Parse a transcript JSONL string into context breakdown, cache metrics, and turn history.
 */
export function parseTranscript(text, fileSizeBytes = 0) {
  const steps = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') steps.push(obj);
    } catch {
      // Ignore a torn trailing line while a write is in flight.
    }
  }

  let systemTokens = 0;
  let toolTokens = 0;
  let modelTokens = 0;
  let userTokens = 0;

  let prevCtx = 0;
  let prevOutput = 0;
  let prevModel = '';
  let prevTurnIdx = -1;
  let totalOutput = 0;
  let peakContext = 0;
  let rawModel = '';
  let inExecutionPhase = false;
  let usedPlanExecute = false;
  let plannerModel = '';
  let executorModel = '';

  const turns = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      inExecutionPhase = false;
      continue;
    }
    if (
      step.type !== 'PLANNER_RESPONSE' ||
      (typeof step.input_tokens !== 'number' && typeof step.cache_read_tokens !== 'number')
    ) {
      continue;
    }

    const newInput = typeof step.input_tokens === 'number' ? Math.max(0, step.input_tokens) : 0;
    const cacheRead = typeof step.cache_read_tokens === 'number' ? Math.max(0, step.cache_read_tokens) : 0;
    const output = typeof step.output_tokens === 'number' ? Math.max(0, step.output_tokens) : 0;
    const ctx = newInput + cacheRead;

    totalOutput += output;
    if (ctx > peakContext) peakContext = ctx;
    if (typeof step.model === 'string' && step.model) {
      rawModel = step.model;
      if (inExecutionPhase) {
        executorModel = step.model;
      } else {
        plannerModel = step.model;
      }
    }

    const between = steps.slice(prevTurnIdx + 1, i);
    let estUser = 0;
    let estTool = 0;
    let toolCount = 0;

    for (const s of between) {
      const isUser = s.type === 'USER_INPUT' || s.source === 'USER_EXPLICIT';
      const contentLen = typeof s.content === 'string' ? s.content.length : 0;
      if (isUser) {
        const mediaCount = Array.isArray(s.media) ? s.media.length : 0;
        estUser += Math.ceil(contentLen / 3.5) + mediaCount * 258;
      } else if (s.type !== 'PLANNER_RESPONSE') {
        toolCount += 1;
        estTool += Math.ceil(contentLen / 3.2);
      }
    }

    let compacted = false;
    const delta = prevTurnIdx === -1 ? ctx : ctx - prevCtx;

    if (prevTurnIdx === -1) {
      userTokens = Math.min(ctx, estUser);
      systemTokens = Math.max(0, ctx - userTokens);
      toolTokens = 0;
      modelTokens = 0;
    } else if (delta >= 0) {
      if (estUser === 0 && estTool === 0) {
        modelTokens += delta;
      } else {
        const estModel = estimateModelStepTokens(steps[prevTurnIdx], prevOutput);
        const totalEst = estUser + estTool + estModel;
        if (totalEst <= 0) {
          modelTokens += delta;
        } else {
          const addUser = Math.floor((delta * estUser) / totalEst);
          const addTool = Math.floor((delta * estTool) / totalEst);
          const addModel = delta - addUser - addTool;
          userTokens += addUser;
          toolTokens += addTool;
          modelTokens += addModel;
        }
      }
    } else {
      const sameModel = !prevModel || (step.model || rawModel) === prevModel;
      compacted = sameModel || ctx < prevCtx * 0.7;
      systemTokens = Math.min(systemTokens, ctx);
      const rem = Math.max(0, ctx - systemTokens);
      const priorNonSys = toolTokens + userTokens + modelTokens;
      if (priorNonSys <= 0) {
        toolTokens = 0;
        userTokens = 0;
        modelTokens = rem;
      } else {
        const nextTool = Math.floor((rem * toolTokens) / priorNonSys);
        const nextUser = Math.floor((rem * userTokens) / priorNonSys);
        const nextModel = rem - nextTool - nextUser;
        toolTokens = nextTool;
        userTokens = nextUser;
        modelTokens = nextModel;
      }
    }

    const turnModel = step.model || rawModel;
    const turnModelName = formatModelName(turnModel);

    turns.push({
      turn: turns.length + 1,
      stepIndex: typeof step.step_index === 'number' ? step.step_index : i,
      createdAt: step.created_at || null,
      model: turnModel,
      modelName: turnModelName,
      contextTokens: ctx,
      cacheReadTokens: cacheRead,
      newInputTokens: newInput,
      outputTokens: output,
      deltaTokens: delta,
      cacheRate: ctx > 0 ? cacheRead / ctx : 0,
      toolCount,
      compacted,
    });

    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        if (tc?.name === 'exit_plan_mode') {
          inExecutionPhase = true;
          usedPlanExecute = true;
        } else if (tc?.name === 'enter_plan_mode') {
          inExecutionPhase = false;
        }
      }
    }

    prevCtx = ctx;
    prevOutput = output;
    prevModel = turnModel || prevModel;
    prevTurnIdx = i;
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const currentContext = lastTurn ? lastTurn.contextTokens : 0;
  const plannerModelName = formatModelName(plannerModel);
  const executorModelName = usedPlanExecute ? formatModelName(executorModel) : '';
  const modelName = usedPlanExecute
    ? formatHeaderModelName(plannerModel, executorModel, rawModel)
    : formatModelName(rawModel);
  const modelContextLimit =
    usedPlanExecute && plannerModel && executorModel
      ? Math.min(inferModelContextLimit(plannerModel), inferModelContextLimit(executorModel))
      : inferModelContextLimit(rawModel);

  return {
    hasData: turns.length > 0,
    rawModel,
    modelName,
    plannerModelName,
    executorModelName,
    modelContextLimit,
    currentContext,
    breakdown: {
      toolResults: toolTokens,
      systemAndTools: systemTokens,
      modelAndThinking: modelTokens,
      userMessages: userTokens,
    },
    cache: {
      cachedPrefix: lastTurn ? lastTurn.cacheReadTokens : 0,
      newInput: lastTurn ? lastTurn.newInputTokens : 0,
      cacheRate: lastTurn ? lastTurn.cacheRate : 0,
      lastOutput: lastTurn ? lastTurn.outputTokens : 0,
      peakContext,
      totalOutput,
      transcriptBytes: fileSizeBytes,
    },
    turnCount: turns.length,
    turns,
  };
}

/**
 * Read and cache a conversation's context snapshot, returning `{ unchanged: true }`
 * when the client's `etag` matches the current file stat key.
 */
export function readContextSnapshot(conversationId, { etag = '', appDataDirs } = {}) {
  const dirs = appDataDirs || findAppDataDirs();
  const found = findTranscriptFile(conversationId, dirs);
  if (!found) {
    return { conversationId, etag: 'empty', hasData: false };
  }

  const { path, stat } = found;
  const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  if (etag && etag === key) {
    return { conversationId, unchanged: true, etag: key };
  }

  const cached = snapshotCache.get(path);
  if (cached && cached.key === key) {
    snapshotCache.delete(path);
    snapshotCache.set(path, cached);
    return { conversationId, etag: key, ...cached.snapshot };
  }

  const text = readFileSync(path, 'utf-8');
  const snapshot = parseTranscript(text, stat.size);

  if (snapshotCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(path, { key, snapshot });

  return { conversationId, etag: key, ...snapshot };
}
