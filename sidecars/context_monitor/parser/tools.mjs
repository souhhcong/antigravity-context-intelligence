// @ts-check
// Tool calls: what each tool reads or edits, its arguments, and the subagents it starts.

import { basename, dirname } from 'node:path';
import { ID_RE, isMeasuredTurn } from './transcript.mjs';

/** @typedef {import('./types.mjs').ToolCall} ToolCall */
/** @typedef {import('./types.mjs').TranscriptStep} TranscriptStep */
/** @typedef {import('./types.mjs').LineRange} LineRange */

export const FILE_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
]);

export const SHELL_TOOLS = new Set([
  'run_command',
  'command_status',
  'send_command_input',
  'read_terminal',
  'manage_task',
]);

export const WEB_TOOLS = new Set([
  'search_web',
  'read_url_content',
  'browser',
]);

export const EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

// Whole-file / line-range reads whose result text sits in context verbatim.
export const CONTENT_READ_TOOLS = new Set(['read_file', 'view_file']);

/**
 * A comparable key for a file path: forward slashes, no file:// prefix, no
 * trailing slash. A POSIX path (rooted at / with no drive letter) keeps its
 * backslashes and surrounding whitespace, which are filename characters there,
 * so `/r/d\a.js` and `/r/d/a.js`, or `/r/a.js ` and `/r/a.js`, stay apart. A
 * Windows path folds backslashes to slashes and its drive letter to lower case.
 * The shape decides, not the platform parsing it, so a sidecar under WSL keys a
 * Windows-side session the way Windows would.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeFilePath(raw) {
  const given = unquoteArg(raw);
  const trimmed = given.trim().replace(/^file:\/\//i, '');
  if (!trimmed) return '';
  const posix = trimmed.startsWith('/') && !/^\/[a-z]:[\\/]/i.test(trimmed);
  let p = posix ? given.replace(/^file:\/\//i, '') : trimmed.replace(/\\/g, '/');
  if (/^\/[a-z]:\//i.test(p)) p = p.slice(1);
  p = p.replace(/\/{2,}/g, '/').replace(/\/\.(?=\/|$)/g, '');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  // Windows drive paths are case-insensitive.
  if (/^[a-z]:\//i.test(p)) p = p.toLowerCase();
  return p;
}

/**
 * @param {unknown} v
 * @returns {number | null}
 */
function lineArg(v) {
  const n = Number.parseInt(unquoteArg(v), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Line range a read covers: null for the whole file, else { start, end } (end null = to EOF).
 * @param {ToolCall['args']} [args]
 * @returns {LineRange}
 */
export function readLineRange(args = {}) {
  const start = lineArg(args?.StartLine ?? args?.startLine ?? args?.start_line);
  const end = lineArg(args?.EndLine ?? args?.endLine ?? args?.end_line);
  if (start == null && end == null) return null;
  if ((start == null || start <= 1) && end == null) return null;
  return { start: start ?? 1, end: end != null && end >= (start ?? 1) ? end : null };
}

/**
 * True when a later read of `outer` contains everything an earlier read of `inner` returned.
 * @param {LineRange} outer
 * @param {LineRange} inner
 */
export function rangeCovers(outer, inner) {
  if (outer == null) return true;
  if (inner == null) return false;
  if (outer.start > inner.start) return false;
  if (outer.end == null) return true;
  return inner.end != null && inner.end <= outer.end;
}

/**
 * @param {ToolCall['args']} args
 * @returns {unknown}
 */
export function readPathArg(args) {
  return args?.Path || args?.AbsolutePath || args?.File || args?.TargetFile;
}

/**
 * @param {ToolCall['args']} args
 * @returns {unknown}
 */
export function editPathArg(args) {
  return args?.TargetFile || args?.Path || args?.AbsolutePath || args?.File;
}

const SUBAGENT_ID_RE =/"conversationId"\s*:\s*"([0-9a-f][0-9a-f-]{7,})"/i;

/**
 * `invoke_subagent` calls in a transcript and the child conversation each one
 * created (read from the tool result), in order, one entry per child.
 * @param {TranscriptStep[]} [steps]
 */
export function findSubagentLinks(steps = []) {
  const links = [];
  const seen = new Set();
  /** @type {ToolCall[]} */
  let calls = [];
  let resultIdx = 0;
  let turns = 0;
  for (const s of steps) {
    if (!s || typeof s !== 'object') continue;
    if (s.type === 'PLANNER_RESPONSE') {
      if (isMeasuredTurn(s)) turns += 1;
      calls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      resultIdx = 0;
      continue;
    }
    if (
      s.type === 'USER_INPUT' ||
      s.source === 'USER_EXPLICIT' ||
      s.type === 'SYSTEM_MESSAGE' ||
      s.type === 'ERROR_MESSAGE' ||
      s.type === 'CHECKPOINT'
    ) {
      continue;
    }
    const tc = calls[resultIdx];
    resultIdx += 1;
    if (tc?.name !== 'invoke_subagent' || typeof s.content !== 'string') continue;
    const m = s.content.match(SUBAGENT_ID_RE);
    if (!m || !ID_RE.test(m[1]) || seen.has(m[1])) continue;
    seen.add(m[1]);
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    links.push({
      id: m[1],
      role: truncateText(unquoteArg(args.Role), 48),
      type: unquoteArg(args.TypeName),
      model: unquoteArg(args.Model),
      // The turn that called invoke_subagent (turns are numbered from 1).
      turn: Math.max(1, turns),
      createdAt: s.created_at || null,
    });
  }
  return links;
}

/**
 * Safely unwrap JSON-quoted string arguments stored in transcript tool_calls.
 * @param {unknown} val
 * @returns {string}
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
 * @param {string | undefined} toolName
 * @param {ToolCall['args']} [args]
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

/**
 * @param {unknown} str
 * @param {number} [maxLen]
 */
export function truncateText(str, maxLen = 36) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Produce a concise human-readable label and detail string for a transcript tool call.
 * @param {ToolCall | null | undefined} tc
 */
export function describeToolCall(tc) {
  const tool = tc?.name || 'tool';
  /** @type {{ [key: string]: any }} */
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
