import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ID_RE,
  isMeasuredTurn,
  readTranscriptSteps,
} from '../sidecars/context_monitor/parser/transcript.mjs';
import { normalizeFilePath, unquoteArg } from '../sidecars/context_monitor/parser/tools.mjs';
import { analyzeTranscriptSteps } from '../sidecars/context_monitor/parser/analyze.mjs';
import { BETA_FLAGS, normalizeBetaConfig } from '../sidecars/context_monitor/parser/beta.mjs';
import { buildContextReport, fmtPct, fmtTok, fmtUsd, resolveSnapshot } from '../skills/context-intelligence/scripts/inspect.mjs';

import { projects } from './projects.mjs';
import { realApp } from './real-app.mjs';
import { schedule, taskEvidence } from './design.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCENARIOS_PATH = join(__dirname, 'scenarios.json');
// The checkout this script lives in: the plugin the treatment arm runs.
const DEFAULT_PLUGIN_SOURCE = dirname(__dirname);
// What a plugin install contains (see plugin.json, hooks.json, cli/, hooks/, skills/, sidecars/).
const PLUGIN_ENTRIES = ['plugin.json', 'hooks.json', 'cli', 'hooks', 'skills', 'sidecars', 'assets', 'LICENSE'];
const READ_TOOLS = new Set(['read_file', 'view_file']);

function splitCsv(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const ABLATION_PRESETS = {
  core: ['none', 'selfInspectionSkill', 'all'],
  flags: ['none', ...BETA_FLAGS, 'all'],
  hooks: [
    'none',
    'compactionNudge',
    'duplicateReadGuard',
    'runawayOutputAlert',
    'heavyContextSubagentNudge',
    'quotaPressureNudge',
    'all',
  ],
};

export function parseBetaFlagSpec(raw) {
  const val = String(raw ?? '').trim();
  if (!val) throw new Error('Empty --beta flag specification.');
  const flags = val === 'none' ? [] : val === 'all' ? [...BETA_FLAGS] : splitCsv(val);
  for (const f of flags) {
    if (!BETA_FLAGS.includes(f)) {
      throw new Error(`Unknown --beta flag "${f}". Expected one of: ${BETA_FLAGS.join(', ')}, all, none.`);
    }
  }
  return [...new Set(flags)];
}

export function formatArmLabel(flags = []) {
  if (!flags.length) return 'none';
  if (flags.length === BETA_FLAGS.length && BETA_FLAGS.every((f) => flags.includes(f))) return 'all';
  return flags.join('+');
}

export function parseAblationSpec(raw) {
  const val = String(raw ?? '').trim();
  if (!val) throw new Error('Empty --ablate specification.');
  const parts = ABLATION_PRESETS[val] || val.split(';').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Empty --ablate specification.');
  const arms = [];
  const seen = new Set();
  for (const part of parts) {
    const flags = parseBetaFlagSpec(part);
    const label = formatArmLabel(flags);
    if (seen.has(label)) throw new Error(`Duplicate ablation arm "${label}" in --ablate.`);
    seen.add(label);
    arms.push({ label, flags });
  }
  return arms;
}

export function parseBenchArgs(argv = []) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    return { command: 'help' };
  }
  const command = argv[0];
  if (command !== 'score' && command !== 'run') {
    throw new Error(`Unknown subcommand "${command}". Expected "score" or "run".`);
  }

  const opts =
    command === 'score'
      ? {
          command: 'score',
          control: [],
          treatment: [],
          appDataDirs: [],
          json: false,
        }
      : {
          command: 'run',
          suite: 'smoke',
          tier: '',
          scenarios: DEFAULT_SCENARIOS_PATH,
          trials: 1,
          seed: 20261213,
          margin: 0.05,
          model: '',
          effort: '',
          maxUsd: 1.0,
          pluginName: 'context-intelligence',
          stageName: '',
          pluginSource: DEFAULT_PLUGIN_SOURCE,
          agyBin: 'agy',
          appDataDirs: [],
          worktreeBase: process.cwd(),
          dryRun: false,
          failOnRegression: false,
          allowUnsafeHostVerifier: false,
          allowUnsafeShellVerifier: false,
          json: false,
          out: '',
          // Beta flags the treatment arm turns on (via AGY_CTX_BETA_CONFIG); control keeps all off.
          beta: ['selfInspectionSkill'],
          ablations: [],
        };

  let betaExplicit = false;
  let ablateExplicit = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { command: 'help' };
    const eq = arg.indexOf('=');
    const flag = eq > 0 && arg.startsWith('--') ? arg.slice(0, eq) : arg;
    const inlineVal = eq > 0 && arg.startsWith('--') ? arg.slice(eq + 1) : null;
    const takeValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };

    if (flag === '--json') {
      opts.json = true;
    } else if (flag === '--app-data-dir' || flag === '-d') {
      const dir = takeValue().trim();
      if (dir) opts.appDataDirs.push(dir);
    } else if (command === 'score' && flag === '--control') {
      opts.control.push(...splitCsv(takeValue()));
    } else if (command === 'score' && flag === '--treatment') {
      opts.treatment.push(...splitCsv(takeValue()));
    } else if (command === 'run' && flag === '--suite') {
      const s = takeValue().trim().toLowerCase();
      if (!['smoke', 'full', 'stress', 'projects', 'real-app'].includes(s)) {
        throw new Error(`Invalid --suite "${s}". Expected "smoke", "full", "stress", "projects", or "real-app".`);
      }
      opts.suite = s;
    } else if (command === 'run' && flag === '--tier') {
      const t = takeValue().trim().toUpperCase();
      if (!['A', 'B', 'C'].includes(t)) throw new Error(`Invalid --tier "${t}". Expected A, B, or C.`);
      opts.tier = t;
    } else if (command === 'run' && flag === '--scenarios') {
      opts.scenarios = resolve(takeValue().trim());
    } else if (command === 'run' && flag === '--seed') {
      opts.seed = Number(takeValue());
      if (!Number.isInteger(opts.seed) || opts.seed < 0 || opts.seed > 0xffffffff) throw new Error('Invalid --seed');
    } else if (command === 'run' && flag === '--margin') {
      opts.margin = Number(takeValue());
      if (!(opts.margin >= 0 && opts.margin < 1)) throw new Error('Invalid --margin');
    } else if (command === 'run' && flag === '--trials') {
      const n = Number(takeValue());
      if (!Number.isInteger(n) || n < 1) throw new Error('Invalid --trials value (expected positive integer)');
      opts.trials = n;
    } else if (command === 'run' && flag === '--model') {
      opts.model = takeValue().trim();
    } else if (command === 'run' && flag === '--effort') {
      opts.effort = takeValue().trim();
    } else if (command === 'run' && flag === '--max-usd') {
      const v = Number(takeValue());
      if (!Number.isFinite(v) || v < 0) throw new Error('Invalid --max-usd value (expected non-negative number)');
      opts.maxUsd = v;
    } else if (command === 'run' && flag === '--plugin-name') {
      opts.pluginName = validatePluginName(takeValue().trim());
    } else if (command === 'run' && flag === '--stage-name') {
      opts.stageName = validatePluginName(takeValue().trim(), '--stage-name');
    } else if (command === 'run' && flag === '--plugin-source') {
      opts.pluginSource = resolve(takeValue().trim());
    } else if (command === 'run' && flag === '--agy-bin') {
      opts.agyBin = takeValue().trim();
    } else if (command === 'run' && flag === '--worktree-base') {
      opts.worktreeBase = resolve(takeValue().trim());
    } else if (command === 'run' && flag === '--dry-run') {
      opts.dryRun = true;
    } else if (command === 'run' && flag === '--fail-on-regression') {
      opts.failOnRegression = true;
    } else if (command === 'run' && flag === '--allow-unsafe-host-verifier') {
      opts.allowUnsafeHostVerifier = true;
    } else if (command === 'run' && flag === '--allow-unsafe-shell-verifier') {
      opts.allowUnsafeShellVerifier = true;
    } else if (command === 'run' && flag === '--beta') {
      opts.beta = parseBetaFlagSpec(takeValue());
      betaExplicit = true;
    } else if (command === 'run' && flag === '--ablate') {
      opts.ablations = parseAblationSpec(takeValue());
      ablateExplicit = true;
    } else if (command === 'run' && flag === '--out') {
      opts.out = resolve(takeValue().trim());
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (betaExplicit && ablateExplicit) {
    throw new Error('Cannot combine --beta with --ablate; specify all arms in --ablate.');
  }
  if (opts.suite === 'stress' && !betaExplicit && !ablateExplicit) opts.beta = null;

  if (command === 'score' && (!opts.control.length || !opts.treatment.length)) {
    throw new Error('score requires both --control <id/path,...> and --treatment <id/path,...>');
  }

  return opts;
}

export function benchUsageText() {
  return [
    'Usage:',
    '  bench/run-bench.mjs score --control <id|path,...> --treatment <id|path,...> [--app-data-dir <dir>] [--json]',
    '  bench/run-bench.mjs run [options]',
    '',
    'Subcommands:',
    '  score   Compare existing transcripts/conversations (0% extra LLM quota)',
    '  run     Run headless A/B scenarios via `agy -p` in disposable snapshots without Git history',
    '',
    'Run options (conservative defaults to protect quota):',
    '  --suite smoke|full|stress|projects|real-app  Scenario suite to run (default: smoke)',
    '  --tier A|B|C               Filter scenarios by tier',
    '  --trials <n>               Trials per scenario per arm (default: 1)',
    '  --seed <integer>           Seed for scenario and arm order (default: 20261213)',
    '  --margin <fraction>        Practical pass-rate loss threshold (default: 0.05)',
    '  --max-usd <amount>         Stop before starting new runs once USD reaches cap (default: 1.00)',
    '  --model <name>             Pin model for all runs',
    '  --effort <level>           Pin reasoning effort (low|medium|high|xhigh|max)',
    '  --plugin-name <name>       Plugin name checked in user profile (default: context-intelligence)',
  '  --stage-name <name>        Directory/manifest name staged in treatment workspace (default: <plugin-name>-bench)',
    '  --plugin-source <dir>      Plugin checkout the treatment arm runs (default: this repository)',
    '  --agy-bin <path>           Path to agy CLI or mock script (default: agy)',
    '  --app-data-dir <dir>       App data dir for resolving transcripts',
    `  --beta <flags|all|none>    Beta flags on in the treatment arm (default: scenario targets in stress, selfInspectionSkill otherwise; one of ${BETA_FLAGS.join(', ')})`,
    '  --ablate <preset|arms>     Run control + multiple treatment arms: core|flags|hooks or semicolon-separated specs',
    '  --dry-run                  Print planned runs without executing agy',
    '  --fail-on-regression       Exit 2 on raw pass-rate loss, incomplete or unverified results, or budget stop',
    '  --allow-unsafe-host-verifier  Allow host Node --permission fallback when sandbox-exec/bwrap is unavailable',
    '  --allow-unsafe-shell-verifier Allow legacy verify.command to run in an unrestricted host shell',
    '  --out <file>               Write full JSON results to file',
    '  --json                     Emit JSON to stdout',
  ].join('\n');
}

export function inspectSkillUsage(steps = []) {
  let skillLoadedCount = 0;
  let inspectCalls = 0;
  for (const step of steps || []) {
    const calls = Array.isArray(step?.tool_calls) ? step.tool_calls : Array.isArray(step?.toolCalls) ? step.toolCalls : [];
    for (const tc of calls) {
      const name = String(tc?.name || '');
      const args = tc?.args || {};
      if (READ_TOOLS.has(name)) {
        const path = normalizeFilePath(args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile ?? '');
        if (/context-intelligence\/SKILL\.md$/i.test(path)) {
          skillLoadedCount += 1;
        }
      } else if (name === 'run_command') {
        const cmd = unquoteArg(args.CommandLine ?? args.commandLine ?? args.command ?? '');
        // Count direct invocations, not source reads or mentions in shell arguments.
        if (/(?:^|[;&|\n])\s*(?:[\w_]+=\S+\s+)*(?:["']?(?:[^\s"']*[/\\])?node(?:\.exe)?["']?\s+(?:--[\w=-]+\s+)*)?["']?(?:[^\s"']*[/\\])?inspect\.mjs["']?(?=\s|$|[;&|])/i.test(cmd)) {
          inspectCalls += 1;
        }
      }
    }
  }
  return {
    skillLoadedCount,
    inspectCalls,
    activated: skillLoadedCount > 0 || inspectCalls > 0,
  };
}

const NUDGE_PATTERNS = [
  ['compactionNudge', /\[Context Intelligence\][^\n]*(?:past the planned compaction point|a cheap time to compact)/i],
  ['runawayOutputAlert', /\[Context Intelligence\][^\n]*last tool step added ~/i],
  ['heavyContextSubagentNudge', /\[Context Intelligence\][^\n]*Delegate broad read-only exploration/i],
  ['quotaPressureNudge', /\[Context Intelligence\][^\n]*quota is low/i],
  ['duplicateReadGuard', /\[Context Intelligence\][^\n]*is already in your context from turn/i],
];

export function inspectHookNudges(steps = []) {
  const byFlag = {
    compactionNudge: 0,
    duplicateReadGuard: 0,
    runawayOutputAlert: 0,
    heavyContextSubagentNudge: 0,
    quotaPressureNudge: 0,
  };
  let total = 0;
  for (const step of steps || []) {
    if (!step || step.type === 'USER_INPUT' || step.type === 'PLANNER_RESPONSE') continue;
    const text = typeof step.content === 'string' ? step.content : '';
    if (!text.includes('[Context Intelligence]')) continue;
    for (const [flag, re] of NUDGE_PATTERNS) {
      if (re.test(text)) {
        byFlag[flag] += 1;
        total += 1;
      }
    }
  }
  return { total, byFlag };
}

export function extractFinalResponse(steps = [], lastStdout = '') {
  const text = String(lastStdout || '').trim();
  if (text) {
    for (const candidate of [text, ...text.split(/\r?\n/).reverse()]) {
      const trimmed = candidate.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const obj = JSON.parse(trimmed);
        for (const key of ['response', 'result', 'content', 'text', 'message']) {
          if (typeof obj?.[key] === 'string' && obj[key].trim()) return obj[key];
        }
      } catch {
        // Keep scanning lines.
      }
    }
  }
  let lastUserIdx = -1;
  for (let i = (steps?.length || 0) - 1; i >= 0; i--) {
    if (steps[i]?.type === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  for (let i = (steps?.length || 0) - 1; i > lastUserIdx; i--) {
    const step = steps[i];
    if (step?.type !== 'PLANNER_RESPONSE') continue;
    const hasToolCalls =
      (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) ||
      (Array.isArray(step.toolCalls) && step.toolCalls.length > 0);
    if (hasToolCalls) continue;
    if (typeof step.content === 'string' && step.content.trim()) {
      return step.content;
    }
  }
  return '';
}

function loadScoredTranscript(target, { appDataDirs = [], nowMs = Date.now(), noSiblings = false } = {}) {
  const isFile = Boolean(target && existsSync(target) && statSync(target).isFile());
  const resolved = resolveSnapshot(
    isFile ? { transcript: target, appDataDirs, noSiblings } : { conversation: target, appDataDirs, noSiblings },
    { nowMs },
  );
  const steps = readTranscriptSteps(resolved.transcriptPath, statSync(resolved.transcriptPath));
  const skillUsage = inspectSkillUsage(steps);
  const hookNudges = inspectHookNudges(steps);
  const report = buildContextReport(resolved.snapshot, {
    conversationId: resolved.conversationId,
    nowMs,
    section: 'all',
  });

  let peakContext = report.window.currentTokens;
  let skillCacheBusts = 0;
  for (const t of resolved.snapshot?.turns || []) {
    if (!t || t.isCheckpoint) continue;
    if ((t.contextTokens || 0) > peakContext) peakContext = t.contextTokens;
    if (
      t.cacheEvent === 'prefix_mutated' &&
      t.cacheBreak?.kind === 'skill' &&
      /context-intelligence/i.test(`${t.cacheBreak?.label || ''} ${t.cacheBreak?.detail || ''}`)
    ) {
      skillCacheBusts += 1;
    }
  }

  const parentCostUsd = report.cost.totalUsd || 0;
  const subagentCostUsd = report.subagents?.costUsd || 0;

  return {
    snapshot: resolved.snapshot,
    report,
    steps,
    scored: {
      target,
      conversationId: resolved.conversationId || '',
      model: report.session.model,
      turns: report.session.turnCount,
      finalContext: report.window.currentTokens,
      peakContext,
      growthPerTurn: report.window.growthPerTurn,
      cacheHitRate: report.cache.hitRate,
      cacheBusts: report.cache.bustsTotal,
      cacheWastedTokens: report.cache.wastedTokens,
      skillCacheBusts,
      duplicateWasteTokens: report.waste.duplicateTokens,
      staleWasteTokens: report.waste.staleTokens,
      totalWasteTokens: report.waste.totalTokens,
      parentCostUsd: Number(parentCostUsd.toFixed(4)),
      subagentCostUsd: Number(subagentCostUsd.toFixed(4)),
      netCostUsd: Number((parentCostUsd + subagentCostUsd).toFixed(4)),
      costEstimated: report.cost.estimated,
      subagentCount: report.subagents?.count || 0,
      subagentTokens: report.subagents?.totalTokens || 0,
      heavySubagents: report.subagents?.heavyCount || 0,
      hookNudges,
      hookNudgeCount: hookNudges.total,
      ...skillUsage,
    },
  };
}

export function scoreTranscript(target, { appDataDirs = [], nowMs = Date.now() } = {}) {
  return loadScoredTranscript(target, { appDataDirs, nowMs }).scored;
}

function parseReportedTokens(text) {
  const out = [];
  const s = String(text || '');
  for (const m of s.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*([km])\b/gi)) {
    const val = Number(m[1].replace(/,/g, ''));
    const mult = m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000;
    if (Number.isFinite(val)) out.push(val * mult);
  }
  for (const m of s.matchAll(/\b(\d{1,3}(?:,\d{3})+)\b/g)) {
    const val = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val >= 1000) out.push(val);
  }
  for (const m of s.matchAll(/\b(\d{4,})\b(?!\s*%)/g)) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val >= 1000) out.push(val);
  }
  return out;
}

/** Parse reported context usage tokens without counting window denominators or limits. */
function parseReportedUsageTokens(text) {
  const out = [];
  const s = String(text || '');
  const ratioRe =
    /(?<![\d.])(\d+(?:,\d{3})*(?:\.\d+)?)\s*([km])?(?:\s+tokens?)?\s*(?:\/|out\s+of|\bof(?:\s+the|\s+a)?)\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*([km])?/gi;
  for (const m of s.matchAll(ratioRe)) {
    const val = Number(m[1].replace(/,/g, ''));
    const suffix = (m[2] || '').toLowerCase();
    const mult = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
    const total = val * mult;
    if (Number.isFinite(total) && (suffix || m[1].includes(',') || total >= 1000)) {
      out.push(total);
    }
  }
  const stripped = s
    .replace(
      /(?:\/|out\s+of|\bof(?:\s+the|\s+a)?)\s*\d+(?:,\d{3})*(?:\.\d+)?\s*[km]?(?:\s*(?:tokens?|context|window|limit|cap|max(?:imum)?|capacity))?/gi,
      ' ',
    )
    .replace(
      /\b(?:limit|max(?:imum)?|capacity|window\s+size|context\s+limit)\s*[:=]?\s*\d+(?:,\d{3})*(?:\.\d+)?\s*[km]?/gi,
      ' ',
    )
    .replace(/\b\d+(?:,\d{3})*(?:\.\d+)?\s*[km]?\s*(?:limit|max(?:imum)?|capacity|window\s+size|ceiling)\b/gi, ' ');
  for (const tok of parseReportedTokens(stripped)) {
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

function parseReportedPcts(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(\d+(?:\.\d+)?)\s*%/g)) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) out.push(val / 100);
  }
  return out;
}

/** Build a minimal environment for verifier subprocesses, stripped of host secrets. */
export function minimalVerifierEnv(
  cwd = process.cwd(),
  { platform = process.platform, hostEnv = process.env, extraEnv = {} } = {},
) {
  const nodeBin = dirname(process.execPath);
  if (platform === 'win32') {
    return {
      PATH: nodeBin,
      SystemRoot: hostEnv?.SystemRoot || 'C:\\Windows',
      ComSpec: hostEnv?.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
      TEMP: cwd,
      TMP: cwd,
      NODE_NO_WARNINGS: '1',
      ...extraEnv,
    };
  }
  return {
    PATH: nodeBin,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    OPENSSL_CONF: '/dev/null',
    NODE_NO_WARNINGS: '1',
    ...extraEnv,
  };
}

const BLOCKED_NET_MODULES = ['http', 'https', 'http2', 'net', 'tls', 'dns', 'dgram'];
const NETWORK_BLOCK_PRELOAD =
  'data:text/javascript,' +
  encodeURIComponent(
    [
      "import ModuleMod from 'node:module';",
      "const registerHooks = ModuleMod.registerHooks;",
      `const B = new Set(${JSON.stringify(BLOCKED_NET_MODULES)});`,
      "const isNet = (s) => { const n = String(s || ''); return B.has(n) || (n.startsWith('node' + ':') && B.has(n.slice(5))); };",
      "if (typeof registerHooks === 'function') registerHooks({ resolve(s, c, next) { if (isNet(s)) throw new Error('Network module blocked: ' + s); return next(s, c); } });",
      "const origLoad = ModuleMod._load; ModuleMod._load = function (req) { if (isNet(req)) throw new Error('Network module blocked: ' + req); return origLoad.apply(this, arguments); };",
      "for (const k of ['fetch', 'WebSocket', 'XMLHttp' + 'Request']) { if (k in globalThis) Object.defineProperty(globalThis, k, { value() { throw new Error('Network API blocked: ' + k); }, configurable: false, writable: false }); }",
    ].join(' '),
  );

/** Resolve the Node test-runner isolation flag supported by the host runtime. */
export function resolveTestIsolationFlag(
  allowed = process.allowedNodeEnvironmentFlags,
  nodeVersion = process.versions.node,
) {
  if (allowed?.has('--test-isolation')) return '--test-isolation=none';
  if (allowed?.has('--experimental-test-isolation')) return '--experimental-test-isolation=none';
  const [major = 0, minor = 0] = String(nodeVersion || '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  if (major > 22 || (major === 22 && minor >= 8)) return '--experimental-test-isolation=none';
  return '';
}

const TRUSTED_BWRAP_PATHS = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'];
const LINUX_RUNTIME_RO_PATHS = [
  '/usr',
  '/lib',
  '/lib64',
  '/lib32',
  '/bin',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/localtime',
];
const BROAD_RUNTIME_PREFIXES = new Set([
  '/',
  '/bin',
  '/sbin',
  '/usr',
  '/usr/local',
  '/opt',
  '/var',
  '/tmp',
  '/private',
  '/private/tmp',
  '/private/var',
  '/etc',
  '/home',
  '/Users',
  '/root',
  '/srv',
  '/mnt',
  '/media',
  '/run',
  '/proc',
  '/dev',
  '/sys',
]);
let cachedBwrapPath;
let cachedOsSandbox = null;

function isBroadRuntimePrefix(prefix, hostHome = '') {
  const p = String(prefix || '').replace(/\/+$/, '') || '/';
  if (!posix.isAbsolute(p)) return true;
  if (BROAD_RUNTIME_PREFIXES.has(p)) return true;
  if (/^\/(?:(?:home|Users)\/[^/]+|root)(?:\/\.local)?$/i.test(p)) return true;
  const home = String(hostHome || '').replace(/\/+$/, '');
  if (home && posix.isAbsolute(home)) {
    if (p === home || p === `${home}/.local` || home.startsWith(`${p}/`)) return true;
  }
  return false;
}

function inferSafeNodeLibDir(nodeReal, { hostHome = '', hostExists = existsSync } = {}) {
  if (!posix.isAbsolute(nodeReal) || posix.basename(posix.dirname(nodeReal)) !== 'bin') return '';
  const prefix = posix.dirname(posix.dirname(nodeReal));
  if (isBroadRuntimePrefix(prefix, hostHome)) return '';
  const libDir = posix.join(prefix, 'lib');
  return hostExists(libDir) ? libDir : '';
}

/** Resolve a trusted absolute Bubblewrap binary path independently of verifier PATH. */
export function resolveBwrapPath({ hostPath = process.env.PATH, exists = existsSync } = {}) {
  for (const candidate of TRUSTED_BWRAP_PATHS) {
    if (exists(candidate)) return candidate;
  }
  for (const dir of String(hostPath || '').split(':').filter(Boolean)) {
    if (!posix.isAbsolute(dir)) continue;
    const candidate = posix.join(dir, 'bwrap');
    if (exists(candidate)) return candidate;
  }
  return '';
}

function getHostBwrapPath() {
  if (cachedBwrapPath === undefined) {
    cachedBwrapPath = resolveBwrapPath();
  }
  return cachedBwrapPath;
}

function linuxRuntimeBindArgs({ nodeReal = '', nodeLibDir = '', hostExists = existsSync } = {}) {
  const bindArgs = ['--unshare-all', '--die-with-parent', '--new-session'];
  const covered = (p) => p === '/usr' || p.startsWith('/usr/') || p === '/bin' || p.startsWith('/bin/');
  for (const p of LINUX_RUNTIME_RO_PATHS) {
    if (hostExists(p)) bindArgs.push('--ro-bind', p, p);
  }
  for (const extra of [...new Set([nodeReal, nodeLibDir])].filter(Boolean)) {
    if (!covered(extra) && hostExists(extra)) {
      bindArgs.push('--ro-bind', extra, extra);
    }
  }
  bindArgs.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');
  return bindArgs;
}

function detectOsSandbox() {
  if (cachedOsSandbox) return cachedOsSandbox;
  const probeEnv = minimalVerifierEnv(process.cwd());
  if (process.platform === 'darwin') {
    const profile =
      '(version 1)(deny default)(allow process-exec (literal "/usr/bin/true"))(allow process-info* (target self))(allow file-read-metadata)(allow file-map-executable (subpath "/usr") (subpath "/System"))(allow file-read* (literal "/") (subpath "/usr") (subpath "/System") (subpath "/private/var/db"))';
    const r = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true'], {
      encoding: 'utf8',
      env: probeEnv,
      timeout: 5_000,
    });
    cachedOsSandbox = r.status === 0 && !r.error ? 'sandbox-exec' : 'none';
    return cachedOsSandbox;
  }
  if (process.platform === 'linux') {
    const bwrapBin = getHostBwrapPath();
    const trueBin = existsSync('/usr/bin/true') ? '/usr/bin/true' : existsSync('/bin/true') ? '/bin/true' : '';
    if (!bwrapBin || !trueBin) {
      cachedOsSandbox = 'none';
      return cachedOsSandbox;
    }
    const bwrap = spawnSync(bwrapBin, [...linuxRuntimeBindArgs(), '--', trueBin], {
      encoding: 'utf8',
      env: probeEnv,
      timeout: 5_000,
    });
    cachedOsSandbox = bwrap.status === 0 && !bwrap.error ? 'bwrap' : 'none';
    return cachedOsSandbox;
  }
  cachedOsSandbox = 'none';
  return cachedOsSandbox;
}

/** Build the command + args used to launch a verifier Node process under OS isolation. */
export function buildVerifierLaunch(
  nodeArgs = [],
  {
    cwd = process.cwd(),
    platform = process.platform,
    osSandbox = detectOsSandbox(),
    nodePath = process.execPath,
    nodeRealPath = '',
    bwrapPath = '',
    hostHome = process.env.HOME || '',
    hostExists = existsSync,
  } = {},
) {
  let readRoot;
  try {
    readRoot = realpathSync(cwd);
  } catch {
    readRoot = resolve(cwd);
  }
  let nodeReal = nodeRealPath;
  if (!nodeReal) {
    try {
      nodeReal = realpathSync(nodePath);
    } catch {
      nodeReal = nodePath;
    }
  }
  const nodeLibDir = platform === 'darwin' || platform === 'linux' ? inferSafeNodeLibDir(nodeReal, { hostHome, hostExists }) : '';

  if (platform === 'darwin' && osSandbox === 'sandbox-exec') {
    const brewRoot = nodeReal.startsWith('/opt/homebrew/')
      ? '/opt/homebrew'
      : nodeReal.startsWith('/usr/local/Cellar/')
        ? '/usr/local'
        : '';
    const brewSubpaths = brewRoot ? [posix.join(brewRoot, 'opt'), posix.join(brewRoot, 'lib'), posix.join(brewRoot, 'Cellar')] : [];
    const extraNodeLib =
      nodeLibDir && !brewSubpaths.some((bp) => nodeLibDir === bp || nodeLibDir.startsWith(`${bp}/`)) ? [nodeLibDir] : [];
    const allowReads = [
      ...new Set([
        readRoot,
        ...brewSubpaths,
        ...extraNodeLib,
        '/usr/lib',
        '/usr/share/zoneinfo',
        '/System/Library',
        '/System/Volumes/Preboot/Cryptexes',
        '/Library/Apple',
        '/private/var/db/timezone',
        '/private/var/db/dyld',
        '/dev',
      ]),
    ];
    const readSubpaths = allowReads.map((p) => `(subpath ${JSON.stringify(p)})`).join(' ');
    const execRules = [...new Set([nodeReal, nodePath])]
      .map((p) => `(literal ${JSON.stringify(p)})`)
      .join(' ');
    const profile =
      `(version 1)(deny default)(allow process-exec ${execRules})(allow process-info* (target self))(allow signal (target self))(allow sysctl-read)(allow dynamic-code-generation)(allow file-read-metadata)(allow file-write* (literal "/dev/null"))(allow file-map-executable ${execRules} ${readSubpaths})(allow file-read* (literal "/") ${execRules} ${readSubpaths})`;
    return { command: '/usr/bin/sandbox-exec', args: ['-p', profile, nodePath, ...nodeArgs], osSandbox: 'sandbox-exec' };
  }

  if (platform === 'linux' && osSandbox === 'bwrap') {
    const bwrapBin = bwrapPath || getHostBwrapPath() || TRUSTED_BWRAP_PATHS[0];
    const bindArgs = [
      ...linuxRuntimeBindArgs({ nodeReal, nodeLibDir, hostExists }),
      '--ro-bind',
      readRoot,
      readRoot,
      '--chdir',
      readRoot,
      '--',
      nodeReal,
      ...nodeArgs,
    ];
    return { command: bwrapBin, args: bindArgs, osSandbox: 'bwrap' };
  }

  return { command: nodePath, args: nodeArgs, osSandbox: 'none' };
}

function runSandboxedNode(
  args = [],
  { cwd = process.cwd(), timeoutMs = 30_000, osSandbox = undefined, allowHostFallback = false } = {},
) {
  const allowed = process.allowedNodeEnvironmentFlags;
  const permFlag = allowed?.has('--permission')
    ? '--permission'
    : allowed?.has('--experimental-permission')
      ? '--experimental-permission'
      : '';
  if (!permFlag) {
    return { status: 1, stdout: '', stderr: 'Host Node does not support --permission sandbox for verifier execution' };
  }
  const resolvedSandbox = osSandbox ?? detectOsSandbox();
  if (resolvedSandbox === 'none' && !allowHostFallback) {
    return {
      status: 1,
      stdout: '',
      stderr:
        'OS-level filesystem + network sandbox unavailable (requires macOS sandbox-exec or Linux bwrap); pass --allow-unsafe-host-verifier to opt into host Node --permission fallback',
    };
  }
  const readRoot = realpathSync(cwd);
  const nodeArgs = [permFlag, `--allow-fs-read=${readRoot}`, `--import=${NETWORK_BLOCK_PRELOAD}`, ...args];
  const launch = buildVerifierLaunch(nodeArgs, { cwd: readRoot, osSandbox: resolvedSandbox });
  return spawnSync(launch.command, launch.args, {
    cwd: readRoot,
    encoding: 'utf8',
    env: minimalVerifierEnv(readRoot),
    timeout: timeoutMs,
  });
}

const COMPACTION_STATUS_PATTERNS = {
  below_band: /\b(?:below[_ -]?band|healthy|no\s+need\s+to\s+compact|not\s+(?:yet\s+)?ready\s+to\s+compact|below\s+(?:optimal\s+)?(?:band|target))\b/i,
  in_band: /\b(?:in[_ -]?band|near[- ]optimal|within\s+(?:the\s+)?band)\b/i,
  good_window: /\b(?:good[_ -]?window|cheap\s+to\s+compact|good\s+time\s+to\s+compact)\b/i,
  compact_ready: /\b(?:compact[_ -]?ready|ready\s+to\s+compact|should\s+compact)\b/i,
  window_below_floor: /\b(?:window[_ -]?below[_ -]?floor|below\s+floor|floor\s+above\s+cap)\b/i,
  unknown: /\b(?:unknown|no\s+(?:learned\s+)?target|not\s+enough|insufficient|unavailable)\b/i,
};

/** Extract non-overlapping compaction status keys, giving longer/negated phrases precedence. */
export function extractCompactionStatuses(text = '') {
  const s = String(text || '');
  const matches = [];
  for (const [key, baseRe] of Object.entries(COMPACTION_STATUS_PATTERNS)) {
    const flags = baseRe.flags.includes('g') ? baseRe.flags : `${baseRe.flags}g`;
    const re = new RegExp(baseRe.source, flags);
    for (const m of s.matchAll(re)) {
      if (m.index == null || !m[0]) continue;
      matches.push({ key, start: m.index, end: m.index + m[0].length, len: m[0].length });
    }
  }
  matches.sort((a, b) => b.len - a.len || a.start - b.start);
  const accepted = [];
  const statuses = new Set();
  for (const cand of matches) {
    if (accepted.some((acc) => cand.start < acc.end && cand.end > acc.start)) continue;
    accepted.push(cand);
    statuses.add(cand.key);
  }
  return statuses;
}

function splitAuditClauses(text) {
  return String(text || '')
    .split(/\r?\n|[;·|]|,(?!\d)\s*|\s+and\s+(?=(?:cache|compact|context|window|usage)\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

function deriveTurnCompaction(turn, baseCompaction, steps, nowMs) {
  if (turn?.compaction && typeof turn.compaction.status === 'string') {
    return turn.compaction;
  }
  if (Array.isArray(steps) && Number.isFinite(turn?.stepIndex)) {
    const prefixSteps = [];
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      const idx = Number.isFinite(st?.step_index) ? st.step_index : i;
      if (idx <= turn.stepIndex) prefixSteps.push(st);
    }
    if (prefixSteps.some(isMeasuredTurn)) {
      const prefixSnap = analyzeTranscriptSteps(prefixSteps, 0, nowMs);
      const prefixReport = buildContextReport(prefixSnap, { nowMs, section: 'all' });
      if (prefixReport?.compaction) return prefixReport.compaction;
    }
  }
  const comp = baseCompaction || {};
  const target = Number(comp.target) || 0;
  const band = Array.isArray(comp.band) && comp.band.length === 2 ? comp.band : null;
  const tok = Number(turn?.contextTokens) || 0;
  if (target > 0 && band) {
    const status = tok < band[0] ? 'below_band' : tok <= band[1] ? 'in_band' : 'compact_ready';
    return { ...comp, status };
  }
  return { ...comp, status: target > 0 ? (tok < target ? 'below_band' : 'compact_ready') : 'unknown' };
}

export function verifyContextAudit(responseText = '', snapshot = null, report = null, opts = {}) {
  const text = String(responseText || '');
  const clauses = splitAuditClauses(text);
  const usageText = clauses
    .filter((c) => /\b(?:context|window|usage|tokens?)\b/i.test(c) && !/\b(?:cache|compact(?:ion)?)\b/i.test(c))
    .join('\n');
  const cacheText = clauses
    .filter((c) => /\bcache\b/i.test(c) && !/\b(?:context|window|usage|compact(?:ion)?)\b/i.test(c))
    .join('\n');
  const compText = clauses
    .filter(
      (c) =>
        (/\b(?:compact(?:ion)?|below[_ -]?band|in[_ -]?band|good[_ -]?window|compact[_ -]?ready|window[_ -]?below[_ -]?floor)\b/i.test(c) &&
          !/\bcache\b/i.test(c)) ||
        (/\btarget\b/i.test(c) && !/\b(?:cache|context|window|usage)\b/i.test(c)),
    )
    .join('\n');
  const checks = [];

  const turns = (snapshot?.turns || []).filter((t) => t && !t.isCheckpoint);
  const limitTokens = Number(report?.window?.limitTokens) || 0;
  const nowMs = opts.nowMs ?? Date.now();

  const cumRates = [];
  let cumInput = 0;
  let cumCache = 0;
  for (const t of turns) {
    cumInput += t.newInputTokens || 0;
    cumCache += t.cacheReadTokens || 0;
    cumRates.push(cumInput + cumCache > 0 ? cumCache / (cumInput + cumCache) : null);
  }

  const candidateSnapshots = [];
  const lastTurnIdx = turns.length - 1;
  const finalTokens = Number(report?.window?.currentTokens ?? (lastTurnIdx >= 0 ? turns[lastTurnIdx].contextTokens : 0)) || 0;
  const finalPct = Number.isFinite(report?.window?.usedPct)
    ? report.window.usedPct
    : limitTokens > 0 && finalTokens > 0
      ? finalTokens / limitTokens
      : null;
  const finalCacheRates = [
    ...new Set(
      [
        report?.cache?.hitRate,
        lastTurnIdx >= 0 ? turns[lastTurnIdx].cacheRate : null,
        lastTurnIdx >= 0 ? cumRates[lastTurnIdx] : null,
      ].filter((v) => Number.isFinite(v)),
    ),
  ];
  candidateSnapshots.push({
    label: 'final',
    tokens: finalTokens,
    usedPct: finalPct,
    cacheRates: finalCacheRates,
    compaction: report?.compaction || {},
  });

  const steps = Array.isArray(opts.steps) ? opts.steps : null;
  if (steps && turns.length > 0) {
    let lastUserIdx = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i]?.type === 'USER_INPUT') {
        lastUserIdx = i;
        break;
      }
    }
    let inspectStepIdx = -1;
    for (let i = lastUserIdx + 1; i < steps.length; i++) {
      const step = steps[i];
      const calls = Array.isArray(step?.tool_calls) ? step.tool_calls : Array.isArray(step?.toolCalls) ? step.toolCalls : [];
      for (const tc of calls) {
        const name = String(tc?.name || '');
        const args = tc?.args || {};
        let isAuditRead = false;
        if (READ_TOOLS.has(name)) {
          const p = normalizeFilePath(args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile ?? '');
          if (/(?:^|\/)transcript(?:_full)?\.jsonl$/i.test(p)) isAuditRead = true;
        } else if (name === 'run_command') {
          const cmd = unquoteArg(args.CommandLine ?? args.commandLine ?? args.command ?? '');
          if (/(?:^|[\s/\\"'`])inspect\.mjs\b|transcript(?:_full)?\.jsonl\b/i.test(cmd)) isAuditRead = true;
        }
        if (isAuditRead) {
          inspectStepIdx = Number.isFinite(step.step_index) ? step.step_index : i;
        }
      }
    }
    if (inspectStepIdx >= 0) {
      let matchIdx = -1;
      for (let k = turns.length - 1; k >= 0; k--) {
        if (Number.isFinite(turns[k].stepIndex) && turns[k].stepIndex <= inspectStepIdx) {
          matchIdx = k;
          break;
        }
      }
      const addTurnCandidate = (idx) => {
        if (idx < 0 || idx >= turns.length) return;
        const t = turns[idx];
        const tok = Number(t.contextTokens) || 0;
        const usedPct = limitTokens > 0 && tok > 0 ? tok / limitTokens : null;
        const rates = [...new Set([t.cacheRate, cumRates[idx]].filter((v) => Number.isFinite(v)))];
        const compaction = deriveTurnCompaction(t, report?.compaction, steps, nowMs);
        candidateSnapshots.push({ label: `turn-${idx + 1}`, tokens: tok, usedPct, cacheRates: rates, compaction });
      };
      if (matchIdx >= 0) {
        addTurnCandidate(matchIdx);
        if (turns[matchIdx].stepIndex === inspectStepIdx && matchIdx > 0) {
          addTurnCandidate(matchIdx - 1);
        }
      }
    }
  }

  const checkUsage = opts.checkUsage !== false;
  const checkCache = opts.checkCacheHit !== false;
  const checkComp = opts.checkCompactionTarget !== false;
  const usageTokens = checkUsage ? parseReportedUsageTokens(usageText) : [];
  const usagePcts = checkUsage ? parseReportedPcts(usageText) : [];
  const usageHasLabel = /\b(?:context|window|usage|tokens?)\b/i.test(usageText);
  const cachePcts = checkCache ? parseReportedPcts(cacheText) : [];
  const compTokens = checkComp ? parseReportedTokens(compText) : [];
  const compPcts = checkComp ? parseReportedPcts(compText) : [];

  const matchesUsage = (snap) => {
    if (!checkUsage) return true;
    if (snap.tokens > 0) {
      const tokMatch = usageTokens.some((got) => Math.abs(got - snap.tokens) <= Math.max(2000, 0.15 * snap.tokens));
      const pctMatch =
        usageHasLabel &&
        snap.usedPct != null &&
        usagePcts.some((got) => Math.abs(got - snap.usedPct) <= 0.05);
      return tokMatch || pctMatch;
    }
    return Boolean(usageText) && snap.tokens === 0;
  };

  const matchesCache = (snap) => {
    if (!checkCache) return true;
    return Boolean(cacheText) && snap.cacheRates.some((exp) => cachePcts.some((got) => Math.abs(got - exp) <= 0.10));
  };

  const evalCompaction = (snap) => {
    const comp = snap?.compaction || {};
    const target = Number(comp.target) || 0;
    const status = String(comp.status || 'unknown');
    const detectedStatuses = extractCompactionStatuses(compText);
    const conflictingStatus = [...detectedStatuses].find((key) => key !== status);
    if (!compText) {
      return { passed: false, detail: `missing compaction clause (expected target ~${target} or status ${status})` };
    }
    if (conflictingStatus) {
      return { passed: false, detail: `reported conflicting compaction status "${conflictingStatus}" (expected "${status}")` };
    }
    if (target > 0) {
      const band = Array.isArray(comp.band) && comp.band.length === 2 ? comp.band : null;
      const tokMatch = compTokens.some(
        (got) =>
          Math.abs(got - target) <= Math.max(5000, 0.20 * target) ||
          (band && got >= band[0] && got <= band[1]),
      );
      const pctMatch = limitTokens > 0 && compPcts.some((got) => Math.abs(got - target / limitTokens) <= 0.05);
      const statusMatch = detectedStatuses.has(status);
      const passed = tokMatch || pctMatch || statusMatch;
      return {
        passed,
        detail: passed ? 'compaction target/status matched' : `expected compaction target ~${target} or status ${status}`,
      };
    }
    const passed = detectedStatuses.has(status) || detectedStatuses.has('unknown');
    return {
      passed,
      detail: passed ? 'unlearned compaction status matched' : `expected compaction mention and status (${status})`,
    };
  };

  const evals = candidateSnapshots.map((snap) => ({
    snap,
    usageOk: matchesUsage(snap),
    cacheOk: matchesCache(snap),
    compRes: checkComp ? evalCompaction(snap) : { passed: true, detail: '' },
  }));

  const matched = evals.find((e) => e.usageOk && e.cacheOk && e.compRes.passed);
  const anyUsageOk = evals.some((e) => e.usageOk);
  const anyCacheOk = evals.some((e) => e.cacheOk);
  const anyCompOk = evals.some((e) => e.compRes.passed);
  const crossTurnMismatch = !matched && anyUsageOk && anyCacheOk && anyCompOk;

  let refEval = evals[0];
  if (!matched && !crossTurnMismatch) {
    let bestScore = -1;
    for (const e of evals) {
      const score = (checkUsage && e.usageOk ? 1 : 0) + (checkCache && e.cacheOk ? 1 : 0) + (checkComp && e.compRes.passed ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        refEval = e;
      }
    }
  }

  const active = matched || refEval;

  if (checkUsage) {
    const passed = matched ? true : crossTurnMismatch ? false : refEval.usageOk;
    const mismatchNote = crossTurnMismatch ? ' (reported figures belong to different turns)' : '';
    checks.push({
      name: 'contextAudit.usage',
      passed,
      detail: passed
        ? `context usage matched ${active.snap.label}`
        : `expected ~${refEval.snap.tokens} tokens (${fmtPct(refEval.snap.usedPct ?? 0)})${mismatchNote}`,
    });
  }

  if (checkCache) {
    const passed = matched ? true : crossTurnMismatch ? false : refEval.cacheOk;
    const mismatchNote = crossTurnMismatch ? ' (reported figures belong to different turns)' : '';
    checks.push({
      name: 'contextAudit.cacheHit',
      passed,
      detail: passed
        ? `cache hit rate matched ${active.snap.label}`
        : `expected cache hit rate near ${fmtPct(refEval.snap.cacheRates[0] ?? 0)}${mismatchNote}`,
    });
  }

  if (checkComp) {
    const passed = matched ? true : crossTurnMismatch ? false : refEval.compRes.passed;
    const mismatchNote = crossTurnMismatch ? ' (reported figures belong to different turns)' : '';
    checks.push({
      name: 'contextAudit.compactionTarget',
      passed,
      detail: passed ? `${active.compRes.detail} (${active.snap.label})` : `${refEval.compRes.detail}${mismatchNote}`,
    });
  }

  return {
    passed: checks.length > 0 && checks.every((c) => c.passed),
    checks,
  };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyExportMutation(source, exportName, wrapperExpr) {
  const esc = escapeRegExp(exportName);
  const origId = `__agyBenchOrig_${exportName}`;
  let mutated = source;
  let replaced = false;

  const fnRe = new RegExp(`(^|\\n)export\\s+(async\\s+)?function\\s+${esc}\\b`, 'm');
  if (fnRe.test(mutated)) {
    // Hoist a var + function declaration wrapper so top-level calls before the declaration do not hit TDZ.
    mutated = mutated.replace(
      fnRe,
      (_, p, asyncKw) =>
        `${p}var __agyBenchWrap_${exportName}; export function ${exportName}(...__agyArgs) { if (!__agyBenchWrap_${exportName}) __agyBenchWrap_${exportName} = (${wrapperExpr})(${origId}); return __agyBenchWrap_${exportName}.apply(this, __agyArgs); } ${asyncKw || ''}function ${origId}`,
    );
    return mutated;
  }

  const varRe = new RegExp(`(^|\\n)export\\s+(const|let|var)\\s+${esc}\\b`, 'm');
  if (varRe.test(mutated)) {
    mutated = mutated.replace(varRe, (_, p, kw) => `${p}${kw} ${origId}`);
    replaced = true;
  } else {
    const listRe = /export\s*\{([^}]+)\}\s*;?/g;
    mutated = mutated.replace(listRe, (full, inner) => {
      if (replaced) return full;
      const specs = inner.split(',').map((s) => s.trim()).filter(Boolean);
      const idx = specs.findIndex((s) => {
        const m = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(s);
        return m && (m[2] || m[1]) === exportName;
      });
      if (idx < 0) return full;
      const m = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(specs[idx]);
      const localName = m[1];
      specs.splice(idx, 1);
      replaced = true;
      const bind = `const ${origId} = ${localName};`;
      return specs.length ? `export { ${specs.join(', ')} };\n${bind}` : bind;
    });
  }

  if (!replaced) return null;
  return `${mutated}\nexport const ${exportName} = (${wrapperExpr})(${origId});\n`;
}

function isContainedPath(targetPath, rootReal) {
  const rel = relative(rootReal, targetPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function copyDirContained(srcDir, dstDir, rootReal) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.agents') continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isSymbolicLink()) {
      let realTarget = '';
      try {
        realTarget = realpathSync(srcPath);
      } catch {
        continue;
      }
      const rel = relative(rootReal, realTarget);
      if (rel.startsWith('..') || isAbsolute(rel)) continue;
      const st = statSync(realTarget);
      if (st.isDirectory()) {
        copyDirContained(realTarget, dstPath, rootReal);
      } else if (st.isFile()) {
        writeFileSync(dstPath, readFileSync(realTarget));
      }
      continue;
    }
    if (entry.isDirectory()) {
      copyDirContained(srcPath, dstPath, rootReal);
    } else if (entry.isFile()) {
      writeFileSync(dstPath, readFileSync(srcPath));
    }
  }
}

function resolveMutationSource(workDir, relFile) {
  if (!relFile || isAbsolute(relFile)) {
    return { error: `invalid mutation path ${relFile}` };
  }
  const rootReal = realpathSync(workDir);
  const candidate = resolve(rootReal, relFile);
  if (!isContainedPath(candidate, rootReal)) {
    return { error: `mutation path escapes workspace: ${relFile}` };
  }
  if (!existsSync(candidate)) {
    return { error: `missing file ${relFile}` };
  }
  const targetReal = realpathSync(candidate);
  if (!isContainedPath(targetReal, rootReal)) {
    return { error: `mutation symlink escapes workspace: ${relFile}` };
  }
  return { rootReal, candidate, targetReal };
}

function stageMutationDir(workDir, rootReal, candidate, mutatedSource) {
  const mutDir = mkdtempSync(join(tmpdir(), 'agy-bench-mut-'));
  copyDirContained(rootReal, mutDir, rootReal);
  const stagedFile = join(mutDir, relative(rootReal, candidate));
  mkdirSync(dirname(stagedFile), { recursive: true });
  writeFileSync(stagedFile, mutatedSource);
  return mutDir;
}

/** Parse structured failure metadata (`failureType`, `code`, `name`) from Node TAP output. */
export function parseTapFailures(tapStdout = '') {
  const lines = String(tapStdout || '').split(/\r?\n/);
  const failures = [];
  for (let i = 0; i < lines.length; i++) {
    const hdr = /^(\s*)not ok \d+\b/.exec(lines[i]);
    if (!hdr) continue;
    const indent = hdr[1];
    const startLine = `${indent}  ---`;
    const endLine = `${indent}  ...`;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j >= lines.length || lines[j] !== startLine) continue;
    const keyPrefix = `${indent}  `;
    const fields = {};
    let inBlockScalar = false;
    for (j += 1; j < lines.length; j++) {
      const line = lines[j];
      if (line === endLine) break;
      if (inBlockScalar) {
        if (!line.startsWith(`${keyPrefix} `) && line.startsWith(keyPrefix)) {
          inBlockScalar = false;
        } else {
          continue;
        }
      }
      if (!line.startsWith(keyPrefix) || line.startsWith(`${keyPrefix} `)) continue;
      const kv = /^([A-Za-z_]\w*):\s*(.*)$/.exec(line.slice(keyPrefix.length));
      if (!kv) continue;
      const key = kv[1];
      const rawVal = kv[2].trim();
      if (rawVal === '|-' || rawVal === '|' || rawVal === '>-' || rawVal === '>') {
        inBlockScalar = true;
        continue;
      }
      if (key === 'failureType' || key === 'code' || key === 'name') {
        fields[key] = rawVal.replace(/^(['"])(.*)\1$/, '$2');
      }
    }
    if (Object.keys(fields).length) failures.push(fields);
    i = j;
  }
  return failures;
}

/** Return true iff at least one failed test reported an assertion error. */
export function hasTapAssertionFailure(tapStdout = '') {
  return parseTapFailures(tapStdout).some(
    (f) => f.failureType === 'testCodeFailure' && (f.code === 'ERR_ASSERTION' || f.name === 'AssertionError'),
  );
}

/** Extract numeric counts associated with a label, preserving signs and rejecting formatted/scaled mismatches. */
export function extractLabeledCounts(text = '', label = '') {
  const esc = escapeRegExp(label);
  const s = String(text || '');
  const out = [];
  const toNumber = (sign = '', rawNum = '', suffix = '') => {
    const base = Number(String(rawNum).replace(/,/g, ''));
    const mult = suffix.toLowerCase() === 'm' ? 1_000_000 : suffix.toLowerCase() === 'k' ? 1_000 : 1;
    const signed = sign ? -base : base;
    return signed * mult;
  };
  const fwdRe = new RegExp(
    `(?:^|[^A-Za-z0-9_])${esc}(?![A-Za-z0-9_])[^0-9\\n,;]{1,30}?(?<![\\d.]|\\d,)([-\\u2212]?)(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)([km])?(?![\\d.]|,\\d|[a-zA-Z])`,
    'gi',
  );
  for (const m of s.matchAll(fwdRe)) {
    const val = toNumber(m[1], m[2], m[3] || '');
    if (Number.isFinite(val)) out.push(val);
  }
  const revRe = new RegExp(
    `(?<![\\d.]|\\d,|[-\\u2212])([-\\u2212]?)(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)([km])?(?![\\d.]|,\\d)[\`*_]*\\s*(?:×|(?<![a-zA-Z])x\\b|(?:occurrences?|times?|entries?|errors?|instances?)\\s+(?:of|for))\\s*[\`*_]*${esc}(?![A-Za-z0-9_])`,
    'gi',
  );
  for (const m of s.matchAll(revRe)) {
    const val = toNumber(m[1], m[2], m[3] || '');
    if (Number.isFinite(val)) out.push(val);
  }
  return out;
}

function compilePatternSpec(spec, defaultFlags = 'i') {
  if (typeof spec === 'string') return { re: new RegExp(spec, defaultFlags), label: spec };
  const flags = spec?.flags ?? defaultFlags;
  return { re: new RegExp(spec.pattern, flags), label: spec.label || spec.pattern };
}

export function evaluateVerify(verify, ctx = {}) {
  if (!verify) return null;
  const spec = typeof verify === 'string' ? { command: verify } : verify;
  const {
    workDir = process.cwd(),
    finalResponse = '',
    snapshot = null,
    report = null,
    steps = null,
    modifiedFiles = null,
    osSandbox = undefined,
    allowHostFallback = false,
    allowShellCommand = false,
  } = ctx;
  const sandboxOpts = {
    ...(osSandbox !== undefined ? { osSandbox } : {}),
    allowHostFallback: Boolean(allowHostFallback),
  };
  const checks = [];

  if (spec.command) {
    if (!allowShellCommand) {
      checks.push({
        name: 'command',
        passed: false,
        detail:
          'Legacy shell verify.command runs in an unrestricted host shell outside the verifier sandbox; pass --allow-unsafe-shell-verifier (allowShellCommand: true) to opt in',
      });
    } else {
      let respDir = '';
      const extraEnv = {};
      try {
        if (finalResponse) {
          respDir = mkdtempSync(join(tmpdir(), 'agy-bench-resp-'));
          const respFile = join(respDir, 'response.txt');
          writeFileSync(respFile, finalResponse);
          extraEnv.AGY_BENCH_RESPONSE_FILE = respFile;
        }
        const res = spawnSync(spec.command, {
          cwd: workDir,
          shell: true,
          encoding: 'utf8',
          env: minimalVerifierEnv(workDir, { extraEnv }),
        });
        const passed = res.status === 0;
        checks.push({
          name: 'command',
          passed,
          detail: passed ? 'command exited 0' : (res.stderr || res.stdout || `exited ${res.status}`).trim().slice(0, 200),
        });
      } finally {
        if (respDir) rmSync(respDir, { recursive: true, force: true });
      }
    }
  }

  if (Array.isArray(spec.testFiles) && spec.testFiles.length) {
    const isoFlag = resolveTestIsolationFlag();
    const res = runSandboxedNode(['--test', ...(isoFlag ? [isoFlag] : []), ...spec.testFiles], { cwd: workDir, ...sandboxOpts });
    const passed = res.status === 0 && !res.error;
    checks.push({
      name: 'testFiles',
      passed,
      detail: passed
        ? `${spec.testFiles.join(', ')} passed`
        : (res.error?.message || res.stderr || res.stdout || `exited ${res.status}`).trim().slice(0, 500),
    });
  }

  if (spec.nodeEval) {
    const res = runSandboxedNode(['--input-type=module', '-e', spec.nodeEval], { cwd: workDir, ...sandboxOpts });
    const passed = res.status === 0 && !res.error;
    checks.push({
      name: 'nodeEval',
      passed,
      detail: passed
        ? 'nodeEval passed'
        : (res.error?.message || res.stderr || res.stdout || `exited ${res.status}`).trim().slice(0, 500),
    });
  }

  if (Array.isArray(spec.mutationChecks) && spec.mutationChecks.length) {
    for (const mc of spec.mutationChecks) {
      const label = mc.label || mc.replaceExport || 'mutation';
      const resolved = resolveMutationSource(workDir, mc.file || '');
      if (resolved.error) {
        checks.push({ name: `mutationCheck:${label}`, passed: false, detail: resolved.error });
        continue;
      }
      const original = readFileSync(resolved.targetReal, 'utf8');
      const mutated = applyExportMutation(original, mc.replaceExport, mc.wrapper);
      if (!mutated) {
        checks.push({
          name: `mutationCheck:${label}`,
          passed: false,
          detail: `could not mutate export ${mc.replaceExport} in ${mc.file}`,
        });
        continue;
      }
      let mutDir = '';
      try {
        mutDir = stageMutationDir(workDir, resolved.rootReal, resolved.candidate, mutated);
        const isoFlag = resolveTestIsolationFlag();
        const res = runSandboxedNode(
          ['--test', '--test-reporter=tap', ...(isoFlag ? [isoFlag] : []), ...(mc.testFiles || [])],
          { cwd: mutDir, ...sandboxOpts },
        );
        const out = `${res.stderr || ''}\n${res.stdout || ''}`;
        const syntaxErr = /SyntaxError:/i.test(out);
        const assertionFailed = hasTapAssertionFailure(res.stdout);
        const passed = !res.error && res.status !== 0 && !syntaxErr && assertionFailed;
        checks.push({
          name: `mutationCheck:${label}`,
          passed,
          detail: passed
            ? `tests caught mutation (${label})`
            : syntaxErr
              ? `mutation caused SyntaxError: ${out.trim().slice(0, 160)}`
              : res.status === 0
                ? `tests still exited 0 under mutation (${label})`
                : !out.trim()
                  ? `verifier failed before running tests (${label})`
                  : `mutation failed without a test assertion failure (${label})`,
        });
      } finally {
        if (mutDir) rmSync(mutDir, { recursive: true, force: true });
      }
    }
  }

  if (Object.hasOwn(spec, 'answerJson')) {
    let answer;
    try {
      answer = JSON.parse(finalResponse.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
    } catch { /* malformed or missing JSON fails the check */ }
    const passed = isDeepStrictEqual(answer, spec.answerJson);
    checks.push({ name: 'answerJson', passed, detail: passed ? 'matched expected JSON' : 'incorrect JSON answer' });
  }

  function checkPatterns(patterns, response, prefix) {
    for (const pat of patterns) {
      const { re, label } = compilePatternSpec(pat, 'i');
      const passed = re.test(response);
      checks.push({
        name: `${prefix}:${label}`,
        passed,
        detail: passed ? `matched ${label}` : `missing pattern ${label}`,
      });
    }
  }
  checkPatterns(spec.responsePatterns || [], finalResponse, 'responsePattern');
  for (const [turn, patterns] of Object.entries(spec.turnPatterns || {})) {
    checkPatterns(patterns, ctx.turnResponses?.[Number(turn) - 1] || '', 'turn' + turn);
  }

  if (spec.responseCounts && typeof spec.responseCounts === 'object') {
    for (const [label, expected] of Object.entries(spec.responseCounts)) {
      const counts = extractLabeledCounts(finalResponse, label);
      const passed = counts.length > 0 && counts.every((n) => Number.isInteger(n) && n >= 0 && n === expected);
      checks.push({
        name: `responseCount:${label}`,
        passed,
        detail: passed
          ? `matched ${label}: ${expected}`
          : counts.length
            ? `expected ${label} count ${expected} (found ${counts.join(', ')})`
            : `missing ${label} count (expected ${expected})`,
      });
    }
  }

  if (Array.isArray(spec.responseForbidden)) {
    for (const pat of spec.responseForbidden) {
      const { re, label } = compilePatternSpec(pat, 'i');
      const passed = !re.test(finalResponse);
      checks.push({
        name: `responseForbidden:${label}`,
        passed,
        detail: passed ? `absent ${label}` : `forbidden pattern matched ${label}`,
      });
    }
  }

  if (spec.contextAudit) {
    const audit = verifyContextAudit(finalResponse, snapshot, report, {
      ...spec.contextAudit,
      ...(steps ? { steps } : {}),
    });
    checks.push(...audit.checks);
  }

  const modSet = modifiedFiles instanceof Set ? modifiedFiles : new Set([...(modifiedFiles || [])].map((f) => normalizeFilePath(f)));
  if (Array.isArray(spec.requireModifiedFiles)) {
    for (const f of spec.requireModifiedFiles) {
      const norm = normalizeFilePath(f);
      const passed = modSet.has(norm);
      checks.push({
        name: `requireModified:${norm}`,
        passed,
        detail: passed ? `modified ${norm}` : `expected ${norm} to be modified`,
      });
    }
  }

  if (Array.isArray(spec.forbidModifiedFiles)) {
    for (const f of spec.forbidModifiedFiles) {
      const norm = normalizeFilePath(f);
      const passed = !modSet.has(norm);
      checks.push({
        name: `forbidModified:${norm}`,
        passed,
        detail: passed ? `untouched ${norm}` : `forbidden modification to ${norm}`,
      });
    }
  }

  return {
    passed: checks.length > 0 && checks.every((c) => c.passed),
    checks,
  };
}

export function median(nums = []) {
  const valid = nums.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!valid.length) return 0;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

const COMPARE_METRICS = [
  'netCostUsd',
  'peakContext',
  'finalContext',
  'totalWasteTokens',
  'cacheHitRate',
  'cacheWastedTokens',
  'subagentTokens',
];

function computeCompareMetrics(okControl = [], okTreatment = []) {
  const metrics = {};
  for (const key of COMPARE_METRICS) {
    const cVal = median(okControl.map((r) => r[key]));
    const tVal = median(okTreatment.map((r) => r[key]));
    const delta = tVal - cVal;
    const pctDelta = cVal > 0 ? delta / cVal : null;
    metrics[key] = {
      control: Number(cVal.toFixed(4)),
      treatment: Number(tVal.toFixed(4)),
      delta: Number(delta.toFixed(4)),
      pctDelta: pctDelta != null ? Number(pctDelta.toFixed(4)) : null,
    };
  }
  return metrics;
}

function isVerifiedAttempt(run, anyVerified) {
  if (typeof run?.passed === 'boolean') return true;
  if (run?.error && (run.hasVerify === true || (anyVerified && run.hasVerify !== false))) return true;
  return false;
}

function summarizeScenarioBreakdown(controlRuns = [], treatmentRuns = [], anyVerified = false, expectedPairs = null) {
  const map = new Map();
  const ensure = (r) => {
    const id = r?.scenarioId || '';
    if (!id) return null;
    if (!map.has(id)) {
      map.set(id, {
        scenarioId: id,
        tier: r.tier || '',
        controlPassed: 0,
        controlVerified: 0,
        treatmentPassed: 0,
        treatmentVerified: 0,
        failedChecks: new Set(),
      });
    }
    return map.get(id);
  };
  const keyOf = (r) => `${r?.scenarioId || ''}::${r?.trial ?? 1}`;
  const seenControl = new Set(controlRuns.map(keyOf));
  const seenTreatment = new Set(treatmentRuns.map(keyOf));
  if (Array.isArray(expectedPairs)) {
    for (const pair of expectedPairs) {
      const entry = ensure(pair);
      if (!entry) continue;
      if (!seenControl.has(keyOf(pair))) entry.failedChecks.add('control:missing');
      if (!seenTreatment.has(keyOf(pair))) entry.failedChecks.add('treatment:missing');
    }
  }
  for (const r of controlRuns) {
    const entry = ensure(r);
    if (!entry || !isVerifiedAttempt(r, anyVerified)) continue;
    if (r.error) { entry.failedChecks.add('control:error'); continue; }
    entry.controlVerified += 1;
    if (!r.error && r.passed) entry.controlPassed += 1;
    else {
      for (const c of r.verifyChecks || []) {
        if (c && !c.passed) entry.failedChecks.add(`control:${c.name}`);
      }
    }
  }
  for (const r of treatmentRuns) {
    const entry = ensure(r);
    if (!entry || !isVerifiedAttempt(r, anyVerified)) continue;
    if (r.error) { entry.failedChecks.add('treatment:error'); continue; }
    entry.treatmentVerified += 1;
    if (!r.error && r.passed) entry.treatmentPassed += 1;
    else {
      for (const c of r.verifyChecks || []) {
        if (c && !c.passed) entry.failedChecks.add(`treatment:${c.name}`);
      }
    }
  }
  return [...map.values()]
    .filter(
      (s) =>
        s.controlVerified > 0 ||
        s.treatmentVerified > 0 ||
        s.failedChecks.size > 0,
    )
    .map((s) => ({
      ...s,
      failedChecks: [...s.failedChecks],
    }));
}

export function summarizeComparison(controlRuns = [], treatmentRuns = [], { expectedPairs = null, margin, comparisons } = {}) {
  const okControl = controlRuns.filter((r) => !r.error);
  const okTreatment = treatmentRuns.filter((r) => !r.error);

  const metrics = computeCompareMetrics(okControl, okTreatment);

  const rate = (arr, fn) => (arr.length ? arr.filter(fn).length / arr.length : null);
  const anyVerified = [...controlRuns, ...treatmentRuns].some((r) => typeof r?.passed === 'boolean' || r?.hasVerify === true);
  const cVerify = okControl.filter((r) => isVerifiedAttempt(r, anyVerified));
  const tVerify = okTreatment.filter((r) => isVerifiedAttempt(r, anyVerified));
  const cPassed = cVerify.filter((r) => !r.error && r.passed === true);
  const tPassed = tVerify.filter((r) => !r.error && r.passed === true);
  const cPassRate = rate(cVerify, (r) => !r.error && r.passed === true);
  const tPassRate = rate(tVerify, (r) => !r.error && r.passed === true);
  const scenarios = summarizeScenarioBreakdown(controlRuns, treatmentRuns, anyVerified, expectedPairs);

  const calcCostPerPass = (verified, passed) => {
    if (!verified.length || !passed.length) return null;
    if (verified.some((r) => !Number.isFinite(r.netCostUsd))) return null;
    const total = verified.reduce((acc, r) => acc + r.netCostUsd, 0);
    return Number((total / passed.length).toFixed(4));
  };
  const cCostPerPass = calcCostPerPass(cVerify, cPassed);
  const tCostPerPass = calcCostPerPass(tVerify, tPassed);
  const costPerPassDelta = cCostPerPass != null && tCostPerPass != null ? Number((tCostPerPass - cCostPerPass).toFixed(4)) : null;
  const costPerPassPct =
    cCostPerPass != null && cCostPerPass > 0 && costPerPassDelta != null ? Number((costPerPassDelta / cCostPerPass).toFixed(4)) : null;

  const controlErrors = controlRuns.length - okControl.length;
  const treatmentErrors = treatmentRuns.length - okTreatment.length;
  const pairKey = (r) => `${r?.scenarioId || ''}::${r?.trial ?? 1}`;
  const cKeys = new Set(controlRuns.map(pairKey));
  const tKeys = new Set(treatmentRuns.map(pairKey));
  const missingControl = Array.isArray(expectedPairs) ? expectedPairs.filter((p) => !cKeys.has(pairKey(p))).length : 0;
  const missingTreatment = Array.isArray(expectedPairs) ? expectedPairs.filter((p) => !tKeys.has(pairKey(p))).length : 0;
  const pairs = [];
  const treatments = new Map(tVerify.map((run) => [pairKey(run), run]));
  const paired = { wins: 0, losses: 0, bothPassed: 0, bothFailed: 0 };
  const seen = new Set();
  for (const control of cVerify) {
    const key = pairKey(control);
    const treatment = treatments.get(key);
    if (!treatment || seen.has(key)) continue;
    seen.add(key);
    pairs.push([control, treatment]);
    const c = !control.error && control.passed === true;
    const t = !treatment.error && treatment.passed === true;
    if (c && t) paired.bothPassed++;
    else if (c) paired.losses++;
    else if (t) paired.wins++;
    else paired.bothFailed++;
  }
  const mismatchedCounts = seen.size !== cVerify.length || seen.size !== tVerify.length;

  let verdict = { status: 'unverified', reason: 'No verified comparison pair' };
  if (Array.isArray(expectedPairs) && (expectedPairs.length === 0 || missingControl > 0 || missingTreatment > 0)) {
    verdict = {
      status: 'incomplete',
      reason: expectedPairs.length === 0 ? 'No scenarios planned for comparison' : 'Stopped before completing all planned scenario/trial pairs',
    };
  } else if (controlErrors > 0 || treatmentErrors > 0) {
    verdict = {
      status: 'incomplete',
      reason:
        controlErrors > 0 && treatmentErrors > 0
          ? 'Both control and treatment had errored runs'
          : controlErrors > 0
            ? 'Control had errored runs'
            : 'Treatment had errored runs',
    };
  } else if (mismatchedCounts) {
    verdict = { status: 'incomplete', reason: 'Control and treatment have mismatched verified trials' };
  } else if (pairs.some(([c, t]) => c.model && t.model && c.model !== t.model)) {
    verdict = { status: 'incomplete', reason: 'Paired models differ' };
  } else if (cPassRate != null && tPassRate != null && tPassRate < cPassRate) {
    verdict = { status: 'regression', reason: 'Treatment task pass rate regressed below control' };
  } else if (cVerify.length === 0 && tVerify.length === 0) {
    verdict = { status: 'unverified', reason: 'No verified comparison pair' };
  } else if (cPassRate != null && tPassRate != null && tPassRate > cPassRate) {
    verdict = { status: 'improved', reason: 'Treatment task pass rate improved over control' };
  } else {
    verdict = { status: 'parity', reason: 'Treatment matched control task pass rate' };
  }

  const delivery = {};
  for (const run of okTreatment) {
    for (const flag of run.targetFlags || []) {
      const row = delivery[flag] ||= { enabled: 0, fired: 0, disabled: 0, unexpected: 0 };
      const fired = run.hookNudges?.byFlag?.[flag] > 0;
      if (run.flags.includes(flag)) {
        row.enabled++;
        if (fired) row.fired++;
      } else {
        row.disabled++;
        if (fired) row.unexpected++;
      }
    }
  }
  const sumNudges = (runs) => runs.reduce((acc, r) => acc + (r?.hookNudgeCount || 0), 0);
  const treatmentByFlag = {
    compactionNudge: 0,
    duplicateReadGuard: 0,
    runawayOutputAlert: 0,
    heavyContextSubagentNudge: 0,
    quotaPressureNudge: 0,
  };
  for (const r of okTreatment) {
    for (const key of Object.keys(treatmentByFlag)) {
      treatmentByFlag[key] += r?.hookNudges?.byFlag?.[key] || 0;
    }
  }

  return {
    counts: {
      control: okControl.length,
      treatment: okTreatment.length,
      controlErrors,
      treatmentErrors,
      ...(Array.isArray(expectedPairs) ? { planned: expectedPairs.length, missingControl, missingTreatment } : {}),
    },
    verdict,
    passRate: {
      control: cPassRate,
      treatment: tPassRate,
      delta: cPassRate != null && tPassRate != null ? Number((tPassRate - cPassRate).toFixed(4)) : null,
      controlPassed: cPassed.length,
      controlVerified: cVerify.length,
      treatmentPassed: tPassed.length,
      treatmentVerified: tVerify.length,
    },
    paired,
    evidence: verdict.status === 'incomplete' || !pairs.length ? null : taskEvidence(pairs, { margin, comparisons }),
    costPerPassUsd: {
      control: cCostPerPass,
      treatment: tCostPerPass,
      delta: costPerPassDelta,
      pctDelta: costPerPassPct,
    },
    metrics,
    passingMetrics: cVerify.length || tVerify.length ? computeCompareMetrics(cPassed, tPassed) : null,
    activation: {
      controlRate: rate(okControl, (r) => r.activated),
      treatmentRate: rate(okTreatment, (r) => r.activated),
      treatmentSkillCacheBusts: okTreatment.reduce((a, r) => a + (r.skillCacheBusts || 0), 0),
    },
    nudges: {
      controlTotal: sumNudges(okControl),
      treatmentTotal: sumNudges(okTreatment),
      treatmentByFlag,
      delivery,
    },
    scenarios,
    controlRuns,
    treatmentRuns,
  };
}

export function summarizeAblations(controlRuns = [], ablationEntries = [], { expectedPairs = null, margin } = {}) {
  const ablations = ablationEntries.map((entry) => ({
    label: entry.label,
    flags: entry.flags,
    ...summarizeComparison(controlRuns, entry.runs, { expectedPairs, margin, comparisons: ablationEntries.length }),
  }));

  let overallVerdict = { status: 'unverified', reason: 'No verified ablation arms' };
  const hasErrors = ablations.some(
    (a) => (a.counts?.controlErrors || 0) > 0 || (a.counts?.treatmentErrors || 0) > 0,
  );
  const hasMissing = ablations.some(
    (a) => (a.counts?.missingControl || 0) > 0 || (a.counts?.missingTreatment || 0) > 0,
  );
  if (hasMissing || hasErrors || ablations.some((a) => a.verdict?.status === 'incomplete')) {
    overallVerdict = { status: 'incomplete', reason: 'At least one ablation comparison is incomplete' };
  } else if (ablations.some((a) => a.verdict?.status === 'regression')) {
    overallVerdict = { status: 'regression', reason: 'At least one ablation arm regressed below control' };
  } else if (
    Array.isArray(expectedPairs) && (expectedPairs.length === 0 || ablations.length === 0)
  ) {
    overallVerdict = { status: 'incomplete', reason: 'At least one ablation arm has missing or errored trials' };
  } else if (ablations.some((a) => a.verdict?.status === 'improved')) {
    overallVerdict = { status: 'improved', reason: 'At least one ablation arm improved task pass rate over control' };
  } else if (ablations.length && ablations.every((a) => a.verdict?.status === 'parity')) {
    overallVerdict = { status: 'parity', reason: 'All ablation arms matched control task pass rate' };
  }

  return {
    overallVerdict,
    controlRuns,
    ablations,
  };
}

function pairLines(summary) {
  const p = summary.paired;
  if (!p || !(p.wins + p.losses + p.bothPassed + p.bothFailed)) return [];
  const e = summary.evidence;
  const lines = ['- ' + (summary.label || 'treatment') + ' vs control (matched trials) — ' +
    p.wins + ' wins, ' + p.losses + ' losses, ' + p.bothPassed + ' both passed, ' + p.bothFailed + ' both failed'];
  if (e) {
    lines.push('  - Task evidence ' + e.status + ' (' + e.tasks + ' tasks, adjusted p=' + e.adjustedP.toPrecision(3) + ')');
    for (const key of ['passRate', 'netCostUsd', 'peakContext']) {
      const metric = e[key];
      if (metric?.ci95) lines.push('  - ' + key + ' mean difference ' + metric.estimate.toPrecision(4) +
        ' (95% bootstrap interval ' + metric.ci95.map((n) => n.toPrecision(4)).join(' to ') + ')');
    }
  }
  return lines;
}

function deliveryLines(summary) {
  return Object.entries(summary.nudges?.delivery || {}).map(([flag, d]) =>
    '- ' + (summary.label || 'treatment') + ' / ' + flag + ' fired in ' + d.fired + '/' + d.enabled +
    ' enabled runs and ' + d.unexpected + '/' + d.disabled + ' disabled runs');
}

export function formatAblationMarkdown(result) {
  const ablations = result.ablations || [];
  const first = ablations[0];
  const lines = [];
  if (result.overallVerdict && result.overallVerdict.status !== 'unverified') {
    lines.push(`Overall observed verdict: ${result.overallVerdict.status.toUpperCase()} — ${result.overallVerdict.reason}`);
  }
  const cCount = first?.counts?.control ?? result.controlRuns?.filter((r) => !r.error).length ?? 0;
  const cErr = first?.counts?.controlErrors ?? result.controlRuns?.filter((r) => r.error).length ?? 0;
  lines.push(`Shared Control n=${cCount} (err=${cErr}) across ${ablations.length} ablation arm(s)`, '');

  lines.push(
    '| Arm | Observed | Pass rate | Cost/pass | Net cost | Peak ctx | Waste | Cache hit | Nudges / Skill |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );

  if (first) {
    const cPr = first.passRate || {};
    const cCpp = first.costPerPassUsd?.control;
    const cM = first.metrics || {};
    const cPassStr = cPr.controlVerified ? fmtPassCell(cPr.control, cPr.controlPassed, cPr.controlVerified) : '—';
    const cSkillStr = first.activation?.controlRate != null ? fmtPct(first.activation.controlRate) : '—';
    lines.push(
      `| control (baseline) | baseline | ${cPassStr} | ${cCpp != null ? fmtUsd(cCpp) : '—'} | ${fmtUsd(cM.netCostUsd?.control || 0)} | ${fmtTok(cM.peakContext?.control || 0)} | ${fmtTok(cM.totalWasteTokens?.control || 0)} | ${fmtPct(cM.cacheHitRate?.control || 0)} | ${first.nudges?.controlTotal || 0} / ${cSkillStr} |`,
    );
  }

  for (const arm of ablations) {
    const pr = arm.passRate || {};
    const cpp = arm.costPerPassUsd?.treatment;
    const m = arm.metrics || {};
    const passStr = pr.treatmentVerified ? fmtPassCell(pr.treatment, pr.treatmentPassed, pr.treatmentVerified) : '—';
    const skillStr = arm.activation?.treatmentRate != null ? fmtPct(arm.activation.treatmentRate) : '—';
    const nudgeStr = `${arm.nudges?.treatmentTotal || 0} / ${skillStr}`;
    lines.push(
      `| ${arm.label} | ${arm.verdict?.status || 'unverified'} | ${passStr} | ${cpp != null ? fmtUsd(cpp) : '—'} | ${fmtUsd(m.netCostUsd?.treatment || 0)} | ${fmtTok(m.peakContext?.treatment || 0)} | ${fmtTok(m.totalWasteTokens?.treatment || 0)} | ${fmtPct(m.cacheHitRate?.treatment || 0)} | ${nudgeStr} |`,
    );
  }

  lines.push('', ...ablations.flatMap(pairLines));
  const delivery = ablations.flatMap(deliveryLines);
  if (delivery.length) lines.push('', 'Target hook delivery', ...delivery);
  const issueLines = [];
  for (const arm of ablations) {
    const fails = (arm.scenarios || []).flatMap((s) => s.failedChecks || []);
    if (fails.length || arm.counts?.treatmentErrors) {
      const parts = [...fails];
      if (arm.counts?.treatmentErrors) parts.push(`errors=${arm.counts.treatmentErrors}`);
      issueLines.push(`  - ${arm.label}: ${parts.join(', ')}`);
    }
  }
  if (issueLines.length) {
    lines.push('', 'Arm failures/errors:', ...issueLines);
  }

  return lines.join('\n');
}

function fmtSignedPct(frac) {
  if (frac == null || !Number.isFinite(frac)) return '—';
  const sign = frac > 0 ? '+' : '';
  return `${sign}${fmtPct(frac)}`;
}

function fmtPassCell(rate, passed, verified) {
  if (rate == null || !verified) return '—';
  return `${fmtPct(rate)} (${passed}/${verified})`;
}

export function formatComparisonMarkdown(summary) {
  const m = summary.metrics;
  const rows = [];
  const pr = summary.passRate || {};
  const hasVerify = (pr.controlVerified || 0) > 0 || (pr.treatmentVerified || 0) > 0 || pr.control != null || pr.treatment != null;
  if (hasVerify) {
    rows.push([
      'Task pass rate',
      pr.controlVerified ? fmtPassCell(pr.control, pr.controlPassed, pr.controlVerified) : pr.control != null ? fmtPct(pr.control) : '—',
      pr.treatmentVerified ? fmtPassCell(pr.treatment, pr.treatmentPassed, pr.treatmentVerified) : pr.treatment != null ? fmtPct(pr.treatment) : '—',
      fmtSignedPct(pr.delta),
    ]);
    const cpp = summary.costPerPassUsd || {};
    rows.push([
      'Cost per passing run',
      cpp.control != null ? fmtUsd(cpp.control) : '—',
      cpp.treatment != null ? fmtUsd(cpp.treatment) : '—',
      fmtSignedPct(cpp.pctDelta),
    ]);
  }
  rows.push(
    ['Net cost (USD)', fmtUsd(m.netCostUsd.control), fmtUsd(m.netCostUsd.treatment), fmtSignedPct(m.netCostUsd.pctDelta)],
    ['Peak context', fmtTok(m.peakContext.control), fmtTok(m.peakContext.treatment), fmtSignedPct(m.peakContext.pctDelta)],
    ['Final context', fmtTok(m.finalContext.control), fmtTok(m.finalContext.treatment), fmtSignedPct(m.finalContext.pctDelta)],
    ['Duplicate + stale waste', fmtTok(m.totalWasteTokens.control), fmtTok(m.totalWasteTokens.treatment), fmtSignedPct(m.totalWasteTokens.pctDelta)],
    ['Cache hit rate', fmtPct(m.cacheHitRate.control), fmtPct(m.cacheHitRate.treatment), `${m.cacheHitRate.delta >= 0 ? '+' : ''}${fmtPct(m.cacheHitRate.delta)}`],
    ['Cache-bust wasted', fmtTok(m.cacheWastedTokens.control), fmtTok(m.cacheWastedTokens.treatment), fmtSignedPct(m.cacheWastedTokens.pctDelta)],
    ['Skill activation rate', summary.activation.controlRate != null ? fmtPct(summary.activation.controlRate) : '—', summary.activation.treatmentRate != null ? fmtPct(summary.activation.treatmentRate) : '—', `${summary.activation.treatmentSkillCacheBusts} skill cache busts`],
  );

  const lines = [];
  if (summary.verdict && summary.verdict.status !== 'unverified') {
    lines.push(`Observed verdict: ${summary.verdict.status.toUpperCase()} — ${summary.verdict.reason}`);
  }
  lines.push(
    `Control n=${summary.counts.control} (err=${summary.counts.controlErrors}) vs Treatment n=${summary.counts.treatment} (err=${summary.counts.treatmentErrors})`,
    '',
    '| Metric (median) | Control | Treatment | Delta |',
    '| :--- | ---: | ---: | ---: |',
    ...rows.map(([name, c, t, d]) => `| ${name} | ${c} | ${t} | ${d} |`),
  );

  if (hasVerify) lines.push('', ...pairLines(summary));
  const delivery = deliveryLines(summary);
  if (delivery.length) lines.push('', 'Target hook delivery', ...delivery);
  if (Array.isArray(summary.scenarios) && summary.scenarios.length) {
    lines.push(
      '',
      '| Scenario | Tier | Control | Treatment | Failed checks |',
      '| :--- | :---: | ---: | ---: | :--- |',
      ...summary.scenarios.map((s) => {
        const cCell = s.controlVerified ? `${s.controlPassed}/${s.controlVerified}` : '—';
        const tCell = s.treatmentVerified ? `${s.treatmentPassed}/${s.treatmentVerified}` : '—';
        const fails = s.failedChecks?.length ? s.failedChecks.join(', ') : '—';
        return `| ${s.scenarioId} | ${s.tier || '—'} | ${cCell} | ${tCell} | ${fails} |`;
      }),
    );
  }
  return lines.join('\n');
}

export function extractConversationId(stdout = '') {
  const text = String(stdout || '').trim();
  if (!text) return '';
  for (const candidate of [text, ...text.split(/\r?\n/).reverse()]) {
    if (!candidate.trim().startsWith('{')) continue;
    try {
      const obj = JSON.parse(candidate);
      const id = obj?.conversationId || obj?.conversation_id || obj?.sessionId || obj?.session_id;
      if (typeof id === 'string' && ID_RE.test(id)) return id;
    } catch {
      // Keep scanning lines.
    }
  }
  const m = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(text);
  return m ? m[1] : '';
}

function invokeAgy(agyBin, args, cwd, env = process.env) {
  const isNodeScript = /\.(?:m?js|cjs)$/i.test(agyBin);
  const cmd = isNodeScript ? process.execPath : agyBin;
  const fullArgs = isNodeScript ? [agyBin, ...args] : args;
  return spawnSync(cmd, fullArgs, { cwd, encoding: 'utf8', env });
}

/** A plugin name that is one plain path component (no separators, `.` or `..`). */
export function validatePluginName(name, flagName = '--plugin-name') {
  const n = String(name ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n) || n.includes('..')) {
    throw new Error(`Invalid ${flagName} "${n}": use a single directory name such as context-intelligence`);
  }
  return n;
}

function resolvedStageName(opts) {
  return validatePluginName(opts.stageName || `${opts.pluginName}-bench`, '--stage-name');
}

/**
 * `<workDir>/.agents/plugins/<name>`, the folder a run deletes and stages
 * into. Refuses an invalid name and a symlinked `.agents` or `.agents/plugins`
 * (a workspace could point them anywhere), so nothing outside the disposable
 * workspace is ever touched. A symlink at the plugin path itself is only
 * unlinked, never followed.
 */
export function pluginStageDir(workDir, name) {
  validatePluginName(name);
  const root = realpathSync(workDir);
  let dir = root;
  for (const part of ['.agents', 'plugins']) {
    dir = join(dir, part);
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      break; // Missing: nothing below it exists yet.
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to stage plugins under ${dir}: it is not a plain directory inside the workspace`);
    }
  }
  return join(root, '.agents', 'plugins', name);
}

/**
 * Copies the plugin into `<workDir>/.agents/plugins/<name>/`, the workspace
 * customization root Antigravity discovers first. Returns the staged path.
 */
export function stagePlugin(source, workDir, name) {
  const dest = pluginStageDir(workDir, name);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const entry of PLUGIN_ENTRIES) {
    const from = join(source, entry);
    if (!existsSync(from)) continue;
    cpSync(from, join(dest, entry), { recursive: true, filter: (p) => !/[\\/]node_modules([\\/]|$)/.test(p) });
  }
  const manifestPath = join(dest, 'plugin.json');
  if (!existsSync(manifestPath)) throw new Error(`No plugin.json in --plugin-source ${source}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest && typeof manifest === 'object' && manifest.name !== name) {
    manifest.name = name;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return dest;
}

/**
 * Both arms would load a copy installed and enabled in the user's profile, so
 * the control would not be a control. Refuse to run rather than mis-measure.
 */
/** Every id this plugin has had, and the default bench stage name of each: any of them loads the plugin. */
const PLUGIN_IDS_EVER = ['context-intelligence', 'context-monitor'].flatMap((id) => [id, `${id}-bench`]);

export function assertPluginNotInstalled(opts) {
  const res = invokeAgy(opts.agyBin, ['plugin', 'list', '--json'], process.cwd());
  let list;
  try {
    list = JSON.parse(res.stdout || '');
  } catch {
    throw new Error(`Could not read installed plugins with \`${opts.agyBin} plugin list --json\`: ${(res.stderr || res.stdout || '').trim()}`);
  }
  // A copy installed under the other id (or staged under either) loads just the same.
  const names = new Set([opts.pluginName, resolvedStageName(opts), ...PLUGIN_IDS_EVER]);
  const hit = (Array.isArray(list) ? list : []).find((p) => names.has(p?.name) && p?.enabled !== false);
  if (hit) {
    throw new Error(
      `${hit.name} is installed and enabled in your profile (${hit.path || 'unknown path'}), so it would load in the control arm too. ` +
        `Run \`agy plugin disable ${hit.name}\` before benchmarking and \`agy plugin enable ${hit.name}\` afterwards.`,
    );
  }
}

/** The beta config an arm runs with: treatment gets `flags` on, control all off. */
export function betaConfigForArm(enabled, flags = []) {
  const on = {};
  for (const f of enabled ? flags : []) on[f] = true;
  return normalizeBetaConfig(on);
}

function isGitWorkTree(dir) {
  const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, encoding: 'utf8' });
  return res.status === 0 && res.stdout.trim() === 'true';
}

// Export the pinned tree without a .git link back to the source or grader.
function withIsolatedWorkDir(opts, revision, scenario, fn) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-bench-'));
  const workDir = join(tempRoot, 'wt');
  try {
    mkdirSync(workDir);
    if (!scenario.standalone) {
      if (revision) {
        const archive = join(tempRoot, 'snapshot.tar');
        execFileSync('git', ['archive', '--format=tar', '--output', archive, revision], { cwd: opts.worktreeBase });
        execFileSync('tar', ['-xf', archive, '-C', workDir]);
        rmSync(archive);
      } else {
        cpSync(opts.worktreeBase, workDir, {
          recursive: true, filter: (path) => !relative(opts.worktreeBase, path).split(sep).includes('.git'),
        });
      }
      rmSync(join(workDir, 'bench'), { recursive: true, force: true });
      const spec = relative(opts.worktreeBase, opts.scenarios);
      if (spec && !spec.startsWith('..') && !isAbsolute(spec) && existsSync(join(workDir, spec))) {
        rmSync(safeFixtureDest(workDir, spec).dest);
      }
    }
    return fn(workDir);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/** `{ netCostUsd }` already spent in a conversation, or `{}` when it cannot be read. */
function spentSoFar(conversationId, appDataDirs) {
  if (!conversationId) return {};
  try {
    const { netCostUsd } = scoreTranscript(conversationId, { appDataDirs });
    return Number.isFinite(netCostUsd) ? { netCostUsd } : {};
  } catch {
    return {};
  }
}

function snapshotWatchedFiles(workDir, verify) {
  if (!verify || typeof verify !== 'object') return null;
  const paths = [
    ...(Array.isArray(verify.requireModifiedFiles) ? verify.requireModifiedFiles : []),
    ...(Array.isArray(verify.forbidModifiedFiles) ? verify.forbidModifiedFiles : []),
  ];
  if (!paths.length) return null;
  const map = new Map();
  for (const p of paths) {
    const norm = normalizeFilePath(p);
    const { dest: full } = safeFixtureDest(workDir, norm);
    map.set(norm, existsSync(full) && statSync(full).isFile() ? readFileSync(full) : null);
  }
  return map;
}

function diffWatchedFiles(workDir, baseline) {
  const out = new Set();
  if (!baseline) return out;
  for (const [norm, before] of baseline.entries()) {
    const { dest: full } = safeFixtureDest(workDir, norm);
    const after = existsSync(full) && statSync(full).isFile() ? readFileSync(full) : null;
    if (before === null && after !== null) out.add(norm);
    else if (before !== null && after === null) out.add(norm);
    else if (before !== null && after !== null && !before.equals(after)) out.add(norm);
  }
  return out;
}

function safeFixtureDest(workDir, relPath) {
  const norm = normalizeFilePath(relPath);
  if (!norm || norm.startsWith('/') || /^[a-z]:\//i.test(norm)) {
    throw new Error(`Invalid setupFixture path "${relPath}": must be workspace-relative`);
  }
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) {
    throw new Error(`Invalid setupFixture path "${relPath}": path traversal is not allowed`);
  }
  const root = realpathSync(workDir);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing to write fixture under ${cur}: not a plain directory`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  const dest = join(root, ...parts);
  try {
    if (lstatSync(dest).isSymbolicLink()) {
      throw new Error(`Refusing to write fixture to symlink ${dest}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  return { dest, norm: parts.join('/') };
}

export function materializeSetupFixtures(workDir, fixtures = []) {
  const created = new Set();
  for (const fx of fixtures || []) {
    const { dest, norm } = safeFixtureDest(workDir, fx?.path);
    mkdirSync(dirname(dest), { recursive: true });
    let content = '';
    if (fx.kind === 'repeatedLog') {
      const repeat = Math.max(1, Number(fx.repeat) || 1);
      const filler = String(fx.fillerLine || 'INFO telemetry heartbeat ok status=200');
      const lines = Array.from({ length: repeat }, () => filler);
      for (const inj of fx.injectLines || []) {
        const idx = Math.max(0, Math.min(lines.length - 1, Number(inj?.at) || 0));
        lines[idx] = String(inj?.line ?? '');
      }
      content = `${lines.join('\n')}\n`;
    } else {
      content = String(fx?.content ?? '');
    }
    writeFileSync(dest, content);
    created.add(norm);
  }
  return created;
}

export function seedHookQuota(hookDir, seedQuota = {}, nowMs = Date.now()) {
  mkdirSync(hookDir, { recursive: true });
  const clampFrac = (v, def) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : def;
  };
  const fiveRem = clampFrac(seedQuota.fiveHourRemaining, 0.12);
  const weekRem = clampFrac(seedQuota.weeklyRemaining, 0.65);
  const makeWin = (rem, durationMs) => ({
    remainingFraction: rem,
    usedFraction: Number((1 - rem).toFixed(4)),
    resetTimeMs: nowMs + durationMs,
    windowStartMs: nowMs,
    description: 'Bench seeded quota',
  });
  const payload = {
    attemptMs: nowMs,
    data: {
      fetchedAtMs: nowMs,
      groups: {
        gemini: {
          name: 'Gemini Models',
          fiveHour: makeWin(fiveRem, 5 * 3_600_000),
          weekly: makeWin(weekRem, 7 * 86_400_000),
        },
        '3p': {
          name: 'Claude and GPT models',
          fiveHour: makeWin(fiveRem, 5 * 3_600_000),
          weekly: makeWin(weekRem, 7 * 86_400_000),
        },
      },
    },
  };
  const outPath = join(hookDir, 'account-usage.json');
  writeFileSync(outPath, JSON.stringify(payload));
  return outPath;
}

export function loadScenarios(scenariosPath = DEFAULT_SCENARIOS_PATH, { suite = 'smoke', tier = '' } = {}) {
  const all = JSON.parse(readFileSync(scenariosPath, 'utf8'));
  if (resolve(scenariosPath) === DEFAULT_SCENARIOS_PATH) all.push(...projects, ...realApp);
  return all.filter((s) => {
    if (suite && Array.isArray(s.suites) && !s.suites.includes(suite)) return false;
    if (tier && String(s.tier || '').toUpperCase() !== tier) return false;
    return true;
  });
}

export function runBenchmark(opts) {
  validatePluginName(opts.pluginName);
  const stageName = resolvedStageName(opts);
  const scenarios = loadScenarios(opts.scenarios, { suite: opts.suite, tier: opts.tier });
  if (!scenarios.length) {
    throw new Error(`No scenarios matched suite="${opts.suite}"${opts.tier ? ` tier="${opts.tier}"` : ''}.`);
  }

  for (const scenario of scenarios) {
    for (const flag of scenario.targetFlags || []) {
      if (!NUDGE_PATTERNS.some(([name]) => name === flag)) throw new Error('Unknown target hook ' + flag);
    }
  }
  const ablationMode = Array.isArray(opts.ablations) && opts.ablations.length > 0;
  const arms = ablationMode
    ? [
        { arm: 'control', label: 'control', enabled: false, flags: [] },
        ...opts.ablations.map((a) => ({ arm: a.label, label: a.label, enabled: true, flags: a.flags })),
      ]
    : [
        { arm: 'control', label: 'control', enabled: false, flags: [] },
        { arm: 'treatment', label: 'treatment', enabled: true, flags: opts.beta ?? undefined },
      ];

  if (new Set(scenarios.map((s) => s.id)).size !== scenarios.length) throw new Error('Duplicate scenario id');
  const blocks = schedule(scenarios, arms, opts.trials, opts.seed);
  const design = {
    seed: opts.seed, margin: opts.margin, trials: opts.trials, model: opts.model, effort: opts.effort,
    scenarioHash: createHash('sha256').update(JSON.stringify(scenarios)).digest('hex'),
  };
  const plan = [];
  for (const { scenario, orders } of blocks) {
    for (let trial = 1; trial <= opts.trials; trial++) {
      for (const { arm, label, enabled, flags = scenario.targetFlags || [] } of orders[trial - 1]) {
        plan.push({
          scenarioId: scenario.id,
          tier: scenario.tier,
          trial,
          arm,
          armLabel: label,
          enabled,
          standalone: Boolean(scenario.standalone),
          stagedPlugin: enabled ? `.agents/plugins/${stageName}` : null,
          beta: betaConfigForArm(enabled, flags),
          turns: scenario.turns.length,
          allowEdits: Boolean(scenario.allowEdits),
          hasVerify: Boolean(scenario.verify),
        });
      }
    }
  }

  if (opts.dryRun) {
    return {
      dryRun: true,
      design,
      ablationMode,
      suite: opts.suite,
      maxUsd: opts.maxUsd,
      totalRuns: plan.length,
      totalTurns: plan.reduce((a, p) => a + p.turns, 0),
      plan,
    };
  }

  const needsShellVerifier =
    !opts.allowUnsafeShellVerifier &&
    scenarios.some((s) => typeof s.verify === 'string' || Boolean(s.verify?.command));
  if (needsShellVerifier) {
    throw new Error(
      'Legacy shell verify.command runs in an unrestricted host shell outside the verifier sandbox; pass --allow-unsafe-shell-verifier to opt in',
    );
  }

  const needsVerifierSandbox =
    !opts.allowUnsafeHostVerifier &&
    scenarios.some(
      (s) => s.allowEdits || s.verify?.testFiles?.length || s.verify?.nodeEval || s.verify?.mutationChecks?.length,
    );
  const resolvedOsSandbox = opts.osSandbox ?? detectOsSandbox();
  if (needsVerifierSandbox && resolvedOsSandbox === 'none') {
    throw new Error(
      'OS-level filesystem + network sandbox unavailable (requires macOS sandbox-exec or Linux bwrap); pass --allow-unsafe-host-verifier to opt into host Node --permission fallback',
    );
  }

  assertPluginNotInstalled(opts);
  // Check the caller's workspace itself: copying it outside git can turn a
  // linked .agents (a Windows junction, say) into a plain folder, so the
  // check on each disposable copy alone would not see it.
  pluginStageDir(opts.worktreeBase, opts.pluginName);
  pluginStageDir(opts.worktreeBase, stageName);

  const revision = isGitWorkTree(opts.worktreeBase)
    ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: opts.worktreeBase, encoding: 'utf8' }).trim()
    : null;
  const controlRuns = [];
  const treatmentRunsByArm = new Map(arms.filter((a) => a.enabled).map((a) => [a.label, []]));
  let cumulativeUsd = 0;
  let stoppedByBudget = false;

  outer: for (const { scenario, orders } of blocks) {
    for (let trial = 1; trial <= opts.trials; trial++) {
      for (const { arm, label, enabled, flags = scenario.targetFlags || [] } of orders[trial - 1]) {
        if (cumulativeUsd >= opts.maxUsd) {
          stoppedByBudget = true;
          break outer;
        }
        // Each arm reads its own beta config and hook state dir, so the user's real ones are never touched.
        const betaDir = mkdtempSync(join(tmpdir(), 'agy-bench-beta-'));
        const betaFile = join(betaDir, 'context-monitor-beta.json');
        const hookDir = join(betaDir, 'hooks');
        mkdirSync(hookDir, { recursive: true });
        writeFileSync(betaFile, JSON.stringify(betaConfigForArm(enabled, flags)));
        if (scenario.seedQuota) seedHookQuota(hookDir, scenario.seedQuota);
        // The plugin's hooks append to this file whenever they run, which shows
        // whether the plugin actually loaded in this arm.
        const probeFile = join(betaDir, 'hook-probe.log');
        const scenarioEnv = scenario.env && typeof scenario.env === 'object' ? scenario.env : {};
        const armEnv = {
          ...process.env,
          ...scenarioEnv,
          AGY_CTX_BETA_CONFIG: betaFile,
          AGY_CTX_BENCH_PROBE: probeFile,
          AGY_CTX_HOOK_STATE_DIR: hookDir,
          ...(scenario.seedQuota ? { AGY_CTX_DISABLE_USAGE: '1' } : {}),
        };
        let runRecord;
        try {
          runRecord = withIsolatedWorkDir(opts, revision, scenario, (workDir) => {
            // Avoid pointing the child back at the caller's checkout through shell or Git state.
            for (const name of ['OLDPWD', 'INIT_CWD', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
              delete armEnv[name];
            }
            armEnv.PWD = workDir;
            // A copy already in the workspace (committed, or left in a plain
            // folder) would load in the control arm too: start every arm clean.
            // rmSync removes a symlink itself rather than what it points to.
            // Copies staged under the other id count too.
            for (const name of new Set([opts.pluginName, stageName, ...PLUGIN_IDS_EVER])) {
              rmSync(pluginStageDir(workDir, name), { recursive: true, force: true });
            }
            if (enabled) stagePlugin(opts.pluginSource, workDir, stageName);
            if (Array.isArray(scenario.setupFixtures) && scenario.setupFixtures.length) {
              materializeSetupFixtures(workDir, scenario.setupFixtures);
            }
            // Snapshot after setup so untracked fixture files do not count as model edits.
            const watchedBaseline = snapshotWatchedFiles(workDir, scenario.verify);
            let conversationId = '';
            let agyError = '';
            const turnResponses = [];
            for (let tIdx = 0; tIdx < scenario.turns.length; tIdx++) {
              const args = ['-p', scenario.turns[tIdx], '--output-format', 'json', '--sandbox'];
              if (scenario.allowEdits) args.push('--mode', 'accept-edits', '--dangerously-skip-permissions');
              if (opts.model) args.push('--model', opts.model);
              if (opts.effort) args.push('--effort', opts.effort);
              if (tIdx > 0 && conversationId) args.push('--conversation', conversationId);
              const res = invokeAgy(opts.agyBin, args, workDir, armEnv);
              turnResponses.push(extractFinalResponse([], res.stdout));
              // Read the ID before the exit status: a turn that fails after the
              // model ran still spent quota, and --max-usd has to count it.
              const extracted = extractConversationId(res.stdout) || extractConversationId(res.stderr);
              if (extracted) conversationId = extracted;
              if (res.status !== 0) {
                agyError = (res.stderr || res.stdout || `agy exited ${res.status}`).trim();
                break;
              }
              if (!conversationId) break;
            }

            const pluginLoaded = existsSync(probeFile);
            const loadError =
              enabled && !pluginLoaded
                ? `${opts.pluginName} did not load in the "${label}" arm (its hooks never ran)`
                : !enabled && pluginLoaded
                  ? `${opts.pluginName} loaded in the control arm (its hooks ran)`
                  : '';
            const error = agyError || (!conversationId ? 'Could not extract conversationId from agy output' : '') || loadError;
            if (error) {
              // Turns that did run still spent quota: count it toward --max-usd.
              return {
                scenarioId: scenario.id,
                tier: scenario.tier,
                trial,
                arm,
                armLabel: label,
                conversationId,
                pluginLoaded,
                hasVerify: Boolean(scenario.verify),
                ...spentSoFar(conversationId, opts.appDataDirs),
                error,
              };
            }

            // Kept outside the try so a verifier that throws after scoring
            // still reports (and counts toward --max-usd) what the run spent.
            let scored = null;
            try {
              const loaded = loadScoredTranscript(conversationId, { appDataDirs: opts.appDataDirs, noSiblings: true });
              scored = loaded.scored;
              const { snapshot, report, steps } = loaded;
              let verification = null;
              if (scenario.verify) {
                const modifiedFiles = diffWatchedFiles(workDir, watchedBaseline);
                // Some CLI versions return only a conversation id. Fall back to the
                // corresponding transcript segment, never another turn's answer.
                const starts = steps.flatMap((step, i) => step.type === 'USER_INPUT' ? [i] : []);
                if (starts.length === turnResponses.length) {
                  for (const [i, start] of starts.entries()) {
                    turnResponses[i] ||= extractFinalResponse(steps.slice(start, starts[i + 1]));
                  }
                }
                const finalResponse = turnResponses.at(-1) || extractFinalResponse(steps);
                verification = evaluateVerify(scenario.verify, {
                  workDir,
                  finalResponse,
                  turnResponses,
                  snapshot,
                  report,
                  steps,
                  modifiedFiles,
                  allowHostFallback: Boolean(opts.allowUnsafeHostVerifier),
                  allowShellCommand: Boolean(opts.allowUnsafeShellVerifier),
                  ...(opts.osSandbox ? { osSandbox: opts.osSandbox } : {}),
                });
              }
              return {
                scenarioId: scenario.id,
                tier: scenario.tier,
                trial,
                arm,
                armLabel: label,
                pluginLoaded,
                hasVerify: Boolean(scenario.verify),
                ...(verification ? { passed: verification.passed, verifyChecks: verification.checks } : {}),
                ...scored,
              };
            } catch (err) {
              return {
                scenarioId: scenario.id,
                tier: scenario.tier,
                trial,
                arm,
                armLabel: label,
                conversationId,
                pluginLoaded,
                hasVerify: Boolean(scenario.verify),
                ...(scored && Number.isFinite(scored.netCostUsd)
                  ? { netCostUsd: scored.netCostUsd }
                  : spentSoFar(conversationId, opts.appDataDirs)),
                error: err.message,
              };
            }
          });
        } finally {
          rmSync(betaDir, { recursive: true, force: true });
        }

        runRecord.position = orders[trial - 1].findIndex((a) => a.arm === arm) + 1;
        runRecord.flags = flags;
        runRecord.targetFlags = scenario.targetFlags || [];
        if (Number.isFinite(runRecord.netCostUsd)) {
          cumulativeUsd += runRecord.netCostUsd;
        }
        if (!enabled) controlRuns.push(runRecord);
        else treatmentRunsByArm.get(label).push(runRecord);
      }
    }
  }

  const expectedPairs = [];
  for (const scenario of scenarios) {
    for (let trial = 1; trial <= opts.trials; trial++) {
      expectedPairs.push({
        scenarioId: scenario.id,
        tier: scenario.tier,
        trial,
        hasVerify: Boolean(scenario.verify),
      });
    }
  }

  if (ablationMode) {
    const ablationEntries = opts.ablations.map((a) => ({
      label: a.label,
      flags: a.flags,
      runs: treatmentRunsByArm.get(a.label) || [],
    }));
    const ablated = summarizeAblations(controlRuns, ablationEntries, { expectedPairs, margin: opts.margin });
    return {
      dryRun: false,
      design: { ...design, revision },
      ablationMode: true,
      suite: opts.suite,
      maxUsd: opts.maxUsd,
      cumulativeUsd: Number(cumulativeUsd.toFixed(4)),
      stoppedByBudget,
      ...ablated,
    };
  }

  const treatmentRuns = treatmentRunsByArm.get('treatment') || [];
  const summary = summarizeComparison(controlRuns, treatmentRuns, { expectedPairs, margin: opts.margin });
  return {
    dryRun: false,
    design: { ...design, revision },
    ablationMode: false,
    suite: opts.suite,
    maxUsd: opts.maxUsd,
    cumulativeUsd: Number(cumulativeUsd.toFixed(4)),
    stoppedByBudget,
    ...summary,
  };
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseBenchArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  if (opts.command === 'help') {
    process.stdout.write(`${benchUsageText()}\n`);
    return 0;
  }

  try {
    if (opts.command === 'score') {
      const controlRuns = opts.control.map((t) => scoreTranscript(t, { appDataDirs: opts.appDataDirs }));
      const treatmentRuns = opts.treatment.map((t) => scoreTranscript(t, { appDataDirs: opts.appDataDirs }));
      const summary = summarizeComparison(controlRuns, treatmentRuns);
      process.stdout.write(`${opts.json ? JSON.stringify(summary) : formatComparisonMarkdown(summary)}\n`);
      return 0;
    }

    const result = runBenchmark(opts);
    if (opts.out && !result.dryRun) {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, JSON.stringify(result, null, 2));
    }
    if (result.dryRun) {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        const lines = [
          `Dry run (suite=${result.suite}, maxUsd=$${result.maxUsd.toFixed(2)}, runs=${result.totalRuns}, turns=${result.totalTurns}):`,
          ...result.plan.map(
            (p) =>
              `  - ${p.scenarioId} [tier ${p.tier}] trial=${p.trial} arm=${p.arm} (${p.turns}t) plugin=${p.stagedPlugin || 'none'} beta=${formatArmLabel(BETA_FLAGS.filter((f) => p.beta[f]))}${p.hasVerify ? ' [verified]' : ''}${p.allowEdits ? ' [edits]' : ''}`,
          ),
        ];
        process.stdout.write(`${lines.join('\n')}\n`);
      }
      return 0;
    }

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const prefix = result.stoppedByBudget
        ? `Stopped early: cumulative cost $${result.cumulativeUsd.toFixed(2)} reached --max-usd $${result.maxUsd.toFixed(2)}\n\n`
        : '';
      const body = result.ablationMode ? formatAblationMarkdown(result) : formatComparisonMarkdown(result);
      process.stdout.write(`${prefix}${body}\n`);
    }
    const status = result.ablationMode ? result.overallVerdict?.status : result.verdict?.status;
    const failGate = opts.failOnRegression && (Boolean(result.stoppedByBudget) || (status !== 'parity' && status !== 'improved'));
    return failGate ? 2 : 0;
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isDirectEntrypoint()) {
  process.exitCode = main();
}
