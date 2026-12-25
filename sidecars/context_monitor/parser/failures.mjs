// @ts-check
// Failures that keep coming back across sessions: which tool calls failed the same way, how often, and a rule that prevents each.

import { readFileSync } from 'node:fs';
import { onClearParserCaches } from './state.mjs';
import { parseJsonLines } from './transcript.mjs';
import { unquoteArg } from './tools.mjs';
import { findAppDataDirs } from './platform.mjs';
import { collectTranscriptCandidates } from './sessions.mjs';

/** @typedef {import('./types.mjs').TranscriptStep} TranscriptStep */

/** One failed call: which pattern, the command it names (if any) and when. @typedef {{ kind: string, name: string, atMs: number }} Failure */

const DAY_MS = 86_400_000;

/** How far back failures count, so ones that stopped happening drop off. */
const FAILURE_WINDOW_DAYS = 30;

/** A failure is recurring from this many times, in this many sessions. */
const MIN_COUNT = 3;
const MIN_SESSIONS = 2;

/** How Antigravity reports a finished command, on a line of its own before the output. */
const EXIT_LINE = /^Command exited with code (-?\d+)/m;

/**
 * The failures looked for, first match wins. Each is worded so it can be
 * recognized from fixed text in the result: a guess would put a wrong rule in
 * front of the user. `command` limits a pattern to matching command lines.
 * What `result` captures fills in `{name}` in the texts.
 * @type {Array<{ kind: string, tools: string[], command?: RegExp, result: RegExp, title: string, detail: string, rule: string }>}
 */
const PATTERNS = [
  {
    kind: 'git-sandbox',
    tools: ['run_command'],
    // git or gh with something after it, bare, quoted or by path: not a folder of that name.
    command: /(?:^|[\s;&|(`"'])(?:[^\s;&|(`"']*[/\\])?(?:git|gh)(?:\.exe)?["']?(?=\s+[^\s;&|])/,
    result: /\.git\/.{0,160}(?:Operation not permitted|Permission denied)|Could not resolve host|error connecting to|config\/gh\/\S{1,200} operation not permitted/i,
    title: 'Git blocked by the sandbox',
    detail: 'The sandbox has no network and cannot write to .git. The rule lets these commands run outside it.',
    rule: 'Run `gh`, remote `git` commands (`fetch`, `pull`, `push`, `clone`) and `git` commands that write (`add`, `commit`, `checkout`, `merge`, `rebase`, `stash`) outside the sandbox (`BypassSandbox: true`) on the first try.',
  },
  {
    kind: 'python-quotes',
    tools: ['run_command'],
    command: /\bpython[\d.]*\b.*? -c\s/s,
    result: /unexpected character after line continuation character|f-string expression part cannot include a backslash/,
    title: 'Broken quotes in inline Python',
    detail: 'Escaped quotes inside an f-string in python -c are a syntax error.',
    rule: "Run multi-line Python from a quoted heredoc (`python3 - <<'EOF'`) or a script file, not `python3 -c '...'`: escaped quotes inside an f-string there are a syntax error.",
  },
  {
    kind: 'missing-command',
    tools: ['run_command'],
    // zsh: `zsh:1: command not found: rg`; bash: `bash: line 1: rg: command not found`.
    result: /command not found: ([\w.+-]{1,40})|\b([\w.+-]{1,40}): command not found(?!: )/,
    title: '{name} is not installed',
    detail: 'Install {name}, or copy the rule so the agent stops trying it.',
    rule: '`{name}` is not installed on this machine. Do not call it; use what is installed instead.',
  },
  {
    kind: 'edit-mismatch',
    tools: ['edit_file'],
    result: /target content not found in the file/i,
    title: 'Edits that did not match the file',
    detail: 'The text to replace was not in the file, usually because it had changed since it was read.',
    rule: 'Before editing a file that changed since you last read it, read the lines you are about to replace again.',
  },
  {
    kind: 'missing-file',
    tools: ['read_file', 'view_file'],
    result: /file does not exist/i,
    title: 'Reads of files that do not exist',
    detail: 'The agent guessed a path instead of looking it up.',
    rule: 'Do not guess file paths: list the folder or search for the file name before reading a file you have not seen listed.',
  },
];

/** Words that can stand before the command a line runs. */
const COMMAND_PREFIXES = new Set(['!', '{', 'if', 'elif', 'then', 'do', 'else', 'while', 'sudo', 'env', 'exec', 'command', 'time', 'nohup', 'xargs', 'timeout']);

/**
 * Whether a command line runs `name` itself. `npm run lint` failing on a
 * missing eslint is a project without its packages: a rule against eslint
 * would be wrong. Splits into words rather than matching one pattern, whose
 * time could explode on unusual commands.
 * @param {string} command
 * @param {string} name
 */
function runsCommand(command, name) {
  // A quote starts a new part too: `bash -c "rg x"`, `"rg" x`.
  return command.split(/[\n;&|(`"']/).some((part) => {
    let prefixed = false;
    for (const word of part.split(/[\s)<>]+/)) {
      if (!word) continue;
      if (word === name) return true;
      if (COMMAND_PREFIXES.has(word)) prefixed = true;
      // `LC_ALL=C rg`, and the options of a prefix: `xargs -n 1 rg`, `timeout 5s rg`.
      else if (!/^\w+=/.test(word) && !(prefixed && /^(?:-|\d+[smhd]?$)/.test(word))) return false;
    }
    return false;
  });
}

/**
 * The failures in one transcript. Results pair with calls by position: the
 * n-th result after a response answers its n-th call.
 * @param {TranscriptStep[]} steps
 * @returns {Failure[]}
 */
export function findFailures(steps) {
  /** @type {Failure[]} */
  const out = [];
  /** @type {import('./types.mjs').ToolCall[]} */
  let calls = [];
  let next = 0;
  for (const step of steps) {
    if (step.type === 'PLANNER_RESPONSE') {
      calls = step.tool_calls || [];
      next = 0;
      continue;
    }
    if (step.type !== 'GENERIC') continue;
    const call = calls[next];
    next += 1;
    if (!call?.name) continue;
    const text = typeof step.content === 'string' ? step.content : '';
    // Only the first exit line counts: anything after it is the command's own
    // output, which may quote an error without having failed.
    const exit = call.name === 'run_command' ? EXIT_LINE.exec(text)?.[1] : undefined;
    const failed = step.status === 'ERROR' || (exit !== undefined && Number(exit) !== 0);
    if (!failed) continue;
    const command = String(unquoteArg(call.args?.CommandLine) ?? '');
    for (const p of PATTERNS) {
      if (!p.tools.includes(call.name) || (p.command && !p.command.test(command))) continue;
      const m = p.result.exec(text);
      if (!m) continue;
      const name = m[1] || m[2] || '';
      if (name && !runsCommand(command, name)) continue;
      out.push({ kind: p.kind, name, atMs: Date.parse(step.created_at || '') });
      break;
    }
  }
  return out;
}

/** Failures by transcript path, while the file is unchanged. @type {Map<string, { key: string, failures: Failure[] }>} */
const failureCache = new Map();
onClearParserCaches(() => failureCache.clear());

/**
 * What keeps failing across the sessions of the last FAILURE_WINDOW_DAYS days,
 * most frequent first. Reads transcripts for up to `budgetMs` (at least one
 * per call) and remembers them, so a caller repeats the call until `pending`
 * is 0; `failures` covers the sessions read so far.
 * @param {{ appDataDirs?: string[], budgetMs?: number, nowMs?: number }} [options]
 */
export function findRecurringFailures({ appDataDirs = findAppDataDirs(), budgetMs = Infinity, nowMs = Date.now() } = {}) {
  const deadline = performance.now() + budgetMs;
  const sinceMs = nowMs - FAILURE_WINDOW_DAYS * DAY_MS;
  const files = collectTranscriptCandidates(appDataDirs).candidates.filter((c) => c.mtimeMs >= sinceMs);
  /** @type {Map<string, { kind: string, name: string, count: number, sessions: Set<string>, lastMs: number }>} */
  const groups = new Map();
  // Not an LRU cap: with more files than the cap, batches would evict each other's work and never finish.
  const listed = new Set(files.map((c) => c.path));
  for (const path of failureCache.keys()) if (!listed.has(path)) failureCache.delete(path);
  let pending = 0;
  let read = 0;
  for (const c of files) {
    const key = `${c.ino}:${c.size}:${c.mtimeMs}`;
    let entry = failureCache.get(c.path);
    if (entry?.key !== key) {
      if (read > 0 && performance.now() >= deadline) {
        pending += 1;
        continue;
      }
      let text = '';
      try {
        text = readFileSync(c.path, 'utf-8');
      } catch {
        // Deleted, or locked for a moment: not remembered, so the next call tries again.
        continue;
      }
      read += 1;
      entry = { key, failures: findFailures(parseJsonLines(text)) };
      failureCache.set(c.path, entry);
    }
    for (const f of entry.failures) {
      const atMs = Number.isFinite(f.atMs) ? f.atMs : c.mtimeMs;
      if (atMs < sinceMs) continue;
      const id = f.name ? `${f.kind}:${f.name}` : f.kind;
      const g = groups.get(id) || { kind: f.kind, name: f.name, count: 0, sessions: new Set(), lastMs: 0 };
      g.count += 1;
      g.sessions.add(c.id);
      g.lastMs = Math.max(g.lastMs, atMs);
      groups.set(id, g);
    }
  }
  const failures = [...groups.entries()]
    .filter(([, g]) => g.count >= MIN_COUNT && g.sessions.size >= MIN_SESSIONS)
    .sort(([a, x], [b, y]) => y.count - x.count || (a < b ? -1 : 1))
    .map(([id, g]) => {
      const p = /** @type {typeof PATTERNS[number]} */ (PATTERNS.find((q) => q.kind === g.kind));
      const fill = (/** @type {string} */ s) => s.replaceAll('{name}', g.name);
      return { id, title: fill(p.title), detail: fill(p.detail), rule: fill(p.rule), count: g.count, sessions: g.sessions.size, lastMs: g.lastMs };
    });
  return { days: FAILURE_WINDOW_DAYS, sessions: files.length, pending, failures };
}
