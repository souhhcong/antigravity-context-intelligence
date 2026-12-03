import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const ID_RE = /^[0-9a-f-]{8,}$/i;

const PARSER_VERSION = 4;
const snapshotCache = new Map();
const MAX_CACHE_ENTRIES = 64;

const FILE_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
]);

const SHELL_TOOLS = new Set([
  'run_command',
  'command_status',
  'send_command_input',
  'read_terminal',
  'manage_task',
]);

const WEB_TOOLS = new Set([
  'search_web',
  'read_url_content',
  'browser',
]);

const EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const DYNAMIC_KEYS = [
  'files',
  'skills',
  'terminal',
  'web',
  'mcpTools',
  'thinking',
  'assistant',
  'userMessages',
];

const SCALABLE_KEYS = [...DYNAMIC_KEYS, 'summary'];

/**
 * True when running inside Windows Subsystem for Linux.
 */
export function isWsl({ env = process.env, platform = process.platform, procVersion } = {}) {
  if (platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  let version = procVersion;
  if (version === undefined) {
    try {
      version = readFileSync('/proc/version', 'utf-8');
    } catch {
      version = '';
    }
  }
  return /microsoft|wsl/i.test(version);
}

const WINDOWS_SYSTEM_PROFILES = new Set(['all users', 'default', 'default user', 'public', 'desktop.ini']);

/**
 * Windows `%USERPROFILE%\.gemini` folders as seen from WSL (`/mnt/<drive>/Users/<name>/.gemini`).
 * Antigravity runs on Windows, so from inside WSL its transcripts live on the Windows side.
 */
export function wslWindowsGeminiRoots({ mountRoot = '/mnt' } = {}) {
  const roots = [];
  let drives = [];
  try {
    drives = readdirSync(mountRoot).filter((d) => /^[a-z]$/i.test(d)).sort();
  } catch {
    return roots;
  }
  for (const drive of drives) {
    const usersDir = join(mountRoot, drive, 'Users');
    let users = [];
    try {
      users = readdirSync(usersDir).sort();
    } catch {
      continue;
    }
    for (const user of users) {
      if (WINDOWS_SYSTEM_PROFILES.has(user.toLowerCase())) continue;
      const root = join(usersDir, user, '.gemini');
      if (existsSync(root)) roots.push(root);
    }
  }
  return roots;
}

function appDataDirsUnder(root) {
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
 * Locate Antigravity app data directories containing a `brain/` folder.
 *
 * Looks in `~/.gemini/*` on every OS (macOS, Linux, Windows `%USERPROFILE%`).
 * Inside WSL it also looks in the Windows profiles under `/mnt/<drive>/Users`,
 * since Antigravity itself runs on the Windows side.
 */
export function findAppDataDirs({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  procVersion,
  wslMountRoot = '/mnt',
} = {}) {
  const dataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const dirs = appDataDirsUnder(join(home, '.gemini'));
  if (isWsl({ env, platform, procVersion })) {
    for (const root of wslWindowsGeminiRoots({ mountRoot: wslMountRoot })) {
      for (const dir of appDataDirsUnder(root)) {
        if (!dirs.includes(dir)) dirs.push(dir);
      }
    }
  }
  return dirs;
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

function cleanUserPromptTitle(raw) {
  let text = String(raw || '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/<\/?CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length > 56) text = `${text.slice(0, 55)}…`;
  return text;
}

/**
 * Extract a concise title from the first user prompt in a transcript file (reads at most 32KB).
 */
export function extractConversationTitle(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(32768);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return '';
    const chunk = buf.subarray(0, bytesRead).toString('utf-8');
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
      try {
        const obj = JSON.parse(trimmed);
        if ((obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') && typeof obj.content === 'string') {
          const title = cleanUserPromptTitle(obj.content);
          if (title) return title;
        }
      } catch {
        // Ignore truncated trailing line or malformed JSON.
      }
    }
  } catch {
    // Ignore unreadable file.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  return '';
}

/**
 * List recent Antigravity conversations across app data directories, newest first.
 */
export function listRecentConversations({ appDataDirs = findAppDataDirs(), limit = 20 } = {}) {
  const candidates = [];
  for (const appData of appDataDirs) {
    const brainDir = join(appData, 'brain');
    let entries = [];
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const appName = basename(appData);
    for (const ent of entries) {
      if (!ent.isDirectory() || !ID_RE.test(ent.name)) continue;
      const logsDir = join(brainDir, ent.name, '.system_generated', 'logs');
      for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const candidate = join(logsDir, fileName);
        try {
          const stat = statSync(candidate);
          if (stat.isFile()) {
            candidates.push({
              id: ent.name,
              path: candidate,
              appName,
              mtimeMs: stat.mtimeMs,
              size: stat.size,
            });
            break;
          }
        } catch {
          // Check next transcript file candidate.
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, Math.max(0, limit)).map((c) => ({
    ...c,
    title: extractConversationTitle(c.path),
  }));
}

const UPPER_TOKENS = new Set(['gpt', 'o1', 'o3', 'o4', 'ai']);

/**
 * Convert a raw model identifier into a clean human-readable display string.
 */
export function formatModelName(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const stripped = rawModel.trim().replace(/-(high|medium|low|minimal|max)$/i, '');
  if (!stripped) return '';
  if (/(?:^|[-_])neon(?:$|[-_])/i.test(stripped)) return 'Orchestrator';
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

/**
 * Safely unwrap JSON-quoted string arguments stored in transcript tool_calls.
 */
export function unquoteArg(val) {
  if (val == null) return '';
  if (typeof val !== 'string') return String(val);
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return val;
}

/**
 * Classify a tool name and its arguments into one of the clean tool-result buckets.
 */
export function classifyTool(toolName, args = {}) {
  if (FILE_READ_TOOLS.has(toolName)) {
    const rawPath = unquoteArg(
      args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile || args?.DirectoryPath || args?.SearchPath,
    );
    if (/\/skills\//i.test(rawPath) || /\\skills\\/i.test(rawPath) || /SKILL\.md$/i.test(rawPath)) {
      return 'skills';
    }
    return 'files';
  }
  if (SHELL_TOOLS.has(toolName)) return 'terminal';
  if (WEB_TOOLS.has(toolName)) return 'web';
  return 'mcpTools';
}

function truncateText(str, maxLen = 36) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Produce a concise human-readable label and detail string for a transcript tool call.
 */
export function describeToolCall(tc) {
  const tool = tc?.name || 'tool';
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};

  if (FILE_READ_TOOLS.has(tool)) {
    const rawPath = unquoteArg(
      args.Path || args.AbsolutePath || args.File || args.TargetFile || args.DirectoryPath || args.SearchPath,
    );
    if (rawPath) {
      let base = basename(rawPath) || rawPath;
      if (/^skill\.md$/i.test(base)) {
        const parent = basename(dirname(rawPath));
        if (parent && parent !== '.' && parent !== '/') {
          base = `${parent}/${base}`;
        }
      }
      const start = unquoteArg(args.StartLine);
      const end = unquoteArg(args.EndLine);
      const range = start && end ? `:${start}-${end}` : start ? `:${start}` : '';
      return { label: `${base}${range}`, detail: rawPath, tool };
    }
    const query = unquoteArg(args.Query || args.Pattern);
    if (query) {
      return { label: `${tool}: ${truncateText(query, 28)}`, detail: query, tool };
    }
    return { label: tool, detail: tool, tool };
  }

  if (tool === 'run_command') {
    const summary = unquoteArg(args.toolSummary);
    const cmd = unquoteArg(args.CommandLine);
    const label = summary ? truncateText(summary, 38) : truncateText(cmd, 38) || 'Command';
    return { label, detail: cmd || label, tool };
  }

  if (tool === 'search_web') {
    const query = unquoteArg(args.query);
    return {
      label: query ? `Web: ${truncateText(query, 32)}` : 'Web search',
      detail: query || 'search_web',
      tool,
    };
  }

  if (tool === 'read_url_content') {
    const url = unquoteArg(args.Url || args.url);
    return { label: truncateText(url, 36) || 'Read URL', detail: url || 'read_url_content', tool };
  }

  if (EDIT_TOOLS.has(tool)) {
    const rawPath = unquoteArg(args.Path || args.TargetFile || args.AbsolutePath);
    const base = rawPath ? basename(rawPath) || rawPath : '';
    const verb = tool === 'write_file' ? 'Write' : 'Edit';
    return {
      label: base ? `${verb} ${base}` : tool,
      detail: rawPath || tool,
      tool,
    };
  }

  if (tool === 'call_mcp_tool') {
    const srv = unquoteArg(args.ServerName);
    const fn = unquoteArg(args.ToolName);
    const combined = srv && fn ? `${srv}/${fn}` : fn || srv || 'MCP call';
    return { label: truncateText(combined, 38), detail: combined, tool };
  }

  if (tool === 'read_resource' || tool === 'list_resources') {
    const uri = unquoteArg(args.Uri || args.ServerName);
    return { label: uri ? truncateText(uri, 34) : tool, detail: uri || tool, tool };
  }

  if (tool === 'exit_plan_mode') {
    return { label: 'Execution plan', detail: 'exit_plan_mode plan', tool };
  }

  return { label: tool, detail: tool, tool };
}

function allocateProportionally(total, weights, fallbackKey, keys = DYNAMIC_KEYS) {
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
 */
export function parseTranscript(text, fileSizeBytes = 0, fallbackMtimeMs = 0) {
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
  let prevTurnIdx = -1;
  let totalOutput = 0;
  let peakContext = 0;
  let rawModel = '';
  let inExecutionPhase = false;
  let usedPlanExecute = false;
  let plannerModel = '';
  let executorModel = '';
  let pendingCheckpoint = null;

  const turns = [];
  const allHogs = [];
  const modelCaches = new Map();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      inExecutionPhase = false;
      continue;
    }
    if (step.type === 'CHECKPOINT') {
      const done =
        step.status === 'DONE' ||
        (typeof step.output_tokens === 'number' && step.output_tokens > 0) ||
        (typeof step.content === 'string' && step.content.length > 0);
      if (!done) continue;
      inExecutionPhase = false;
      const summaryTokens =
        typeof step.output_tokens === 'number' && step.output_tokens > 0
          ? Math.max(0, step.output_tokens)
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
        stepIndex: typeof step.step_index === 'number' ? step.step_index : i,
        createdAt: step.created_at || null,
        summaryTokens,
        preCompactCtx: pendingCheckpoint ? pendingCheckpoint.preCompactCtx : prevCtx,
        index: i,
      };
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
    const turnNumber = turns.length + 1;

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
    let toolCount = 0;
    let toolResultIdx = 0;

    for (const s of between) {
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
        toolCount += 1;
        const cat = classifyTool(tc?.name, tc?.args);
        const estTok = Math.ceil(contentLen / 3.2);
        est[cat] += estTok;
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
    let delta = prevTurnIdx === -1 ? ctx : ctx - prevCtx;

    if (pendingCheckpoint) {
      compacted = true;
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
      const sameModel = !prevModel || (step.model || rawModel) === prevModel;
      compacted = sameModel || ctx < prevCtx * 0.7;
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
    }

    const turnModel = step.model || rawModel;
    const turnModelName = formatModelName(turnModel);
    if (turnModelName) {
      const turnTs = step.created_at ? Date.parse(step.created_at) : NaN;
      const turnMs = Number.isFinite(turnTs) ? turnTs : fallbackMtimeMs || 0;
      const prevEntry = modelCaches.get(turnModelName);
      modelCaches.set(turnModelName, {
        model: turnModel,
        modelName: turnModelName,
        cachedPrefix: cacheRead,
        newInput,
        contextTokens: ctx,
        cacheRate: ctx > 0 ? cacheRead / ctx : 0,
        lastOutput: output,
        totalOutput: (prevEntry?.totalOutput || 0) + output,
        turnCount: (prevEntry?.turnCount || 0) + 1,
        lastTurnAt: step.created_at || null,
        lastTurnMs: turnMs,
        compacted: false,
      });
    }

    turns.push({
      turn: turnNumber,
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
      toolCount: 0,
      compacted: true,
      isCheckpoint: true,
    });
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

  const lastTurnAt = lastTurn?.createdAt || null;
  const parsedLastMs = lastTurnAt ? Date.parse(lastTurnAt) : NaN;
  const lastTurnMs = Number.isFinite(parsedLastMs) ? parsedLastMs : fallbackMtimeMs || 0;

  const topHogs = allHogs
    .filter((h) => h.tokens >= 50)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  const cacheModels = [];
  const seenCacheModels = new Set();
  const pushCacheModel = (name) => {
    if (!name || seenCacheModels.has(name)) return;
    const entry = modelCaches.get(name);
    if (!entry) return;
    seenCacheModels.add(name);
    cacheModels.push(entry);
  };
  pushCacheModel(plannerModelName);
  pushCacheModel(executorModelName);
  for (const name of modelCaches.keys()) {
    pushCacheModel(name);
  }

  return {
    hasData: turns.length > 0,
    rawModel,
    modelName,
    plannerModelName,
    executorModelName,
    modelContextLimit,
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
      transcriptBytes: fileSizeBytes,
      lastTurnAt,
      lastTurnMs,
      compacted: compactedPending,
      models: cacheModels,
    },
    topHogs,
    turnCount: realTurnCount,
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
  const key = `v${PARSER_VERSION}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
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
  const snapshot = parseTranscript(text, stat.size, stat.mtimeMs);

  if (snapshotCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(path, { key, snapshot });

  return { conversationId, etag: key, ...snapshot };
}
