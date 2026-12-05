import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BETA_FLAGS, ID_RE, normalizeBetaConfig, normalizeFilePath, readTranscriptSteps, unquoteArg } from '../sidecars/context_monitor/parser.mjs';
import { buildContextReport, fmtPct, fmtTok, fmtUsd, resolveSnapshot } from '../skills/context-intelligence/scripts/inspect.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCENARIOS_PATH = join(__dirname, 'scenarios.json');
// The checkout this script lives in: the plugin the treatment arm runs.
const DEFAULT_PLUGIN_SOURCE = dirname(__dirname);
// What a plugin install contains (see plugin.json, hooks.json, skills/, sidecars/).
const PLUGIN_ENTRIES = ['plugin.json', 'hooks.json', 'hooks', 'skills', 'sidecars', 'assets', 'LICENSE'];
const READ_TOOLS = new Set(['read_file', 'view_file']);

function splitCsv(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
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
          model: '',
          effort: '',
          maxUsd: 1.0,
          pluginName: 'context-monitor',
          pluginSource: DEFAULT_PLUGIN_SOURCE,
          agyBin: 'agy',
          appDataDirs: [],
          worktreeBase: process.cwd(),
          dryRun: false,
          json: false,
          out: '',
          // Beta flags the treatment arm turns on (via AGY_CTX_BETA_CONFIG); control keeps all off.
          beta: ['selfInspectionSkill'],
        };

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
      if (s !== 'smoke' && s !== 'full') throw new Error(`Invalid --suite "${s}". Expected "smoke" or "full".`);
      opts.suite = s;
    } else if (command === 'run' && flag === '--tier') {
      const t = takeValue().trim().toUpperCase();
      if (!['A', 'B', 'C'].includes(t)) throw new Error(`Invalid --tier "${t}". Expected A, B, or C.`);
      opts.tier = t;
    } else if (command === 'run' && flag === '--scenarios') {
      opts.scenarios = resolve(takeValue().trim());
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
    } else if (command === 'run' && flag === '--plugin-source') {
      opts.pluginSource = resolve(takeValue().trim());
    } else if (command === 'run' && flag === '--agy-bin') {
      opts.agyBin = takeValue().trim();
    } else if (command === 'run' && flag === '--worktree-base') {
      opts.worktreeBase = resolve(takeValue().trim());
    } else if (command === 'run' && flag === '--dry-run') {
      opts.dryRun = true;
    } else if (command === 'run' && flag === '--beta') {
      const raw = takeValue().trim();
      const flags = raw === 'none' ? [] : raw === 'all' ? [...BETA_FLAGS] : splitCsv(raw);
      for (const f of flags) {
        if (!BETA_FLAGS.includes(f)) throw new Error(`Unknown --beta flag "${f}". Expected one of: ${BETA_FLAGS.join(', ')}, all, none.`);
      }
      opts.beta = flags;
    } else if (command === 'run' && flag === '--out') {
      opts.out = resolve(takeValue().trim());
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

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
    '  run     Run headless A/B scenarios via `agy -p` in isolated git worktrees (temp copies outside git)',
    '',
    'Run options (conservative defaults to protect quota):',
    '  --suite smoke|full         Scenario suite to run (default: smoke)',
    '  --tier A|B|C               Filter scenarios by tier',
    '  --trials <n>               Trials per scenario per arm (default: 1)',
    '  --max-usd <amount>         Stop before starting new runs once USD reaches cap (default: 1.00)',
    '  --model <name>             Pin model for all runs',
    '  --effort <level>           Pin reasoning effort (low|medium|high|xhigh|max)',
    '  --plugin-name <name>       Plugin directory name staged in the treatment workspace (default: context-monitor)',
    '  --plugin-source <dir>      Plugin checkout the treatment arm runs (default: this repository)',
    '  --agy-bin <path>           Path to agy CLI or mock script (default: agy)',
    '  --app-data-dir <dir>       App data dir for resolving transcripts',
    `  --beta <flags|all|none>    Beta flags on in the treatment arm (default: selfInspectionSkill; one of ${BETA_FLAGS.join(', ')})`,
    '  --dry-run                  Print planned runs without executing agy',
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
        if (/(?:^|[\s/\\"'`])inspect\.mjs\b/i.test(cmd)) {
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

export function scoreTranscript(target, { appDataDirs = [], nowMs = Date.now() } = {}) {
  const isFile = Boolean(target && existsSync(target) && statSync(target).isFile());
  const resolved = resolveSnapshot(
    isFile ? { transcript: target, appDataDirs } : { conversation: target, appDataDirs },
    { nowMs },
  );
  const steps = readTranscriptSteps(resolved.transcriptPath, statSync(resolved.transcriptPath));
  const skillUsage = inspectSkillUsage(steps);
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
    ...skillUsage,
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

export function summarizeComparison(controlRuns = [], treatmentRuns = []) {
  const okControl = controlRuns.filter((r) => !r.error);
  const okTreatment = treatmentRuns.filter((r) => !r.error);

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

  const rate = (arr, fn) => (arr.length ? arr.filter(fn).length / arr.length : null);
  const withVerify = (arr) => arr.filter((r) => typeof r.passed === 'boolean');
  const cVerify = withVerify(okControl);
  const tVerify = withVerify(okTreatment);

  return {
    counts: {
      control: okControl.length,
      treatment: okTreatment.length,
      controlErrors: controlRuns.length - okControl.length,
      treatmentErrors: treatmentRuns.length - okTreatment.length,
    },
    metrics,
    activation: {
      controlRate: rate(okControl, (r) => r.activated),
      treatmentRate: rate(okTreatment, (r) => r.activated),
      treatmentSkillCacheBusts: okTreatment.reduce((a, r) => a + (r.skillCacheBusts || 0), 0),
    },
    passRate: {
      control: rate(cVerify, (r) => r.passed),
      treatment: rate(tVerify, (r) => r.passed),
    },
    controlRuns,
    treatmentRuns,
  };
}

function fmtSignedPct(frac) {
  if (frac == null || !Number.isFinite(frac)) return '—';
  const sign = frac > 0 ? '+' : '';
  return `${sign}${fmtPct(frac)}`;
}

export function formatComparisonMarkdown(summary) {
  const m = summary.metrics;
  const rows = [
    ['Net cost (USD)', fmtUsd(m.netCostUsd.control), fmtUsd(m.netCostUsd.treatment), fmtSignedPct(m.netCostUsd.pctDelta)],
    ['Peak context', fmtTok(m.peakContext.control), fmtTok(m.peakContext.treatment), fmtSignedPct(m.peakContext.pctDelta)],
    ['Final context', fmtTok(m.finalContext.control), fmtTok(m.finalContext.treatment), fmtSignedPct(m.finalContext.pctDelta)],
    ['Duplicate + stale waste', fmtTok(m.totalWasteTokens.control), fmtTok(m.totalWasteTokens.treatment), fmtSignedPct(m.totalWasteTokens.pctDelta)],
    ['Cache hit rate', fmtPct(m.cacheHitRate.control), fmtPct(m.cacheHitRate.treatment), `${m.cacheHitRate.delta >= 0 ? '+' : ''}${fmtPct(m.cacheHitRate.delta)}`],
    ['Cache-bust wasted', fmtTok(m.cacheWastedTokens.control), fmtTok(m.cacheWastedTokens.treatment), fmtSignedPct(m.cacheWastedTokens.pctDelta)],
    ['Skill activation rate', summary.activation.controlRate != null ? fmtPct(summary.activation.controlRate) : '—', summary.activation.treatmentRate != null ? fmtPct(summary.activation.treatmentRate) : '—', `${summary.activation.treatmentSkillCacheBusts} skill cache busts`],
  ];
  if (summary.passRate.control != null || summary.passRate.treatment != null) {
    rows.push([
      'Task pass rate',
      summary.passRate.control != null ? fmtPct(summary.passRate.control) : '—',
      summary.passRate.treatment != null ? fmtPct(summary.passRate.treatment) : '—',
      '—',
    ]);
  }

  const lines = [
    `Control n=${summary.counts.control} (err=${summary.counts.controlErrors}) vs Treatment n=${summary.counts.treatment} (err=${summary.counts.treatmentErrors})`,
    '',
    '| Metric (median) | Control | Treatment | Delta |',
    '| :--- | ---: | ---: | ---: |',
    ...rows.map(([name, c, t, d]) => `| ${name} | ${c} | ${t} | ${d} |`),
  ];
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
export function validatePluginName(name) {
  const n = String(name ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n) || n.includes('..')) {
    throw new Error(`Invalid --plugin-name "${n}": use a single directory name such as context-monitor`);
  }
  return n;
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
  if (!existsSync(join(dest, 'plugin.json'))) throw new Error(`No plugin.json in --plugin-source ${source}`);
  return dest;
}

/**
 * Both arms would load a copy installed and enabled in the user's profile, so
 * the control would not be a control. Refuse to run rather than mis-measure.
 */
export function assertPluginNotInstalled(opts) {
  const res = invokeAgy(opts.agyBin, ['plugin', 'list', '--json'], process.cwd());
  let list;
  try {
    list = JSON.parse(res.stdout || '');
  } catch {
    throw new Error(`Could not read installed plugins with \`${opts.agyBin} plugin list --json\`: ${(res.stderr || res.stdout || '').trim()}`);
  }
  const hit = (Array.isArray(list) ? list : []).find((p) => p?.name === opts.pluginName && p?.enabled !== false);
  if (hit) {
    throw new Error(
      `${opts.pluginName} is installed and enabled in your profile (${hit.path || 'unknown path'}), so it would load in the control arm too. ` +
        `Run \`agy plugin disable ${opts.pluginName}\` before benchmarking and \`agy plugin enable ${opts.pluginName}\` afterwards.`,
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

/**
 * Runs `fn` in a throwaway copy of `baseDir`: a detached git worktree when it
 * is a repo, otherwise a plain copy. Every run starts from the same files, and
 * nothing staged or written by one arm reaches the next.
 */
function withIsolatedWorkDir(baseDir, fn) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-bench-'));
  const useWorktree = isGitWorkTree(baseDir);
  const workDir = join(tempRoot, 'wt');
  try {
    if (useWorktree) {
      execFileSync('git', ['worktree', 'add', '--detach', workDir, 'HEAD'], { cwd: baseDir, stdio: 'pipe' });
    } else {
      cpSync(baseDir, workDir, { recursive: true });
    }
    return fn(workDir);
  } finally {
    if (useWorktree) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', workDir], { cwd: baseDir, stdio: 'pipe' });
      } catch {
        // Ignore cleanup failure if worktree was never registered.
      }
    }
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

export function loadScenarios(scenariosPath = DEFAULT_SCENARIOS_PATH, { suite = 'smoke', tier = '' } = {}) {
  const all = JSON.parse(readFileSync(scenariosPath, 'utf8'));
  return all.filter((s) => {
    if (suite && Array.isArray(s.suites) && !s.suites.includes(suite)) return false;
    if (tier && String(s.tier || '').toUpperCase() !== tier) return false;
    return true;
  });
}

export function runBenchmark(opts) {
  validatePluginName(opts.pluginName);
  const scenarios = loadScenarios(opts.scenarios, { suite: opts.suite, tier: opts.tier });
  if (!scenarios.length) {
    throw new Error(`No scenarios matched suite="${opts.suite}"${opts.tier ? ` tier="${opts.tier}"` : ''}.`);
  }

  const arms = [
    { arm: 'control', enabled: false },
    { arm: 'treatment', enabled: true },
  ];

  const plan = [];
  for (const scenario of scenarios) {
    for (let trial = 1; trial <= opts.trials; trial++) {
      for (const { arm, enabled } of arms) {
        plan.push({
          scenarioId: scenario.id,
          tier: scenario.tier,
          trial,
          arm,
          enabled,
          stagedPlugin: enabled ? `.agents/plugins/${opts.pluginName}` : null,
          beta: betaConfigForArm(enabled, opts.beta || []),
          turns: scenario.turns.length,
        });
      }
    }
  }

  if (opts.dryRun) {
    return {
      dryRun: true,
      suite: opts.suite,
      maxUsd: opts.maxUsd,
      totalRuns: plan.length,
      totalTurns: plan.reduce((a, p) => a + p.turns, 0),
      plan,
    };
  }

  assertPluginNotInstalled(opts);
  // Check the caller's workspace itself: copying it outside git can turn a
  // linked .agents (a Windows junction, say) into a plain folder, so the
  // check on each disposable copy alone would not see it.
  pluginStageDir(opts.worktreeBase, opts.pluginName);

  const controlRuns = [];
  const treatmentRuns = [];
  let cumulativeUsd = 0;
  let stoppedByBudget = false;

  outer: for (const scenario of scenarios) {
    for (let trial = 1; trial <= opts.trials; trial++) {
      for (const { arm, enabled } of arms) {
        if (cumulativeUsd >= opts.maxUsd) {
          stoppedByBudget = true;
          break outer;
        }
        // Each arm reads its own beta config, so the user's real one is never touched.
        const betaDir = mkdtempSync(join(tmpdir(), 'agy-bench-beta-'));
        const betaFile = join(betaDir, 'context-monitor-beta.json');
        writeFileSync(betaFile, JSON.stringify(betaConfigForArm(enabled, opts.beta || [])));
        // The plugin's hooks append to this file whenever they run, which shows
        // whether the plugin actually loaded in this arm.
        const probeFile = join(betaDir, 'hook-probe.log');
        const armEnv = { ...process.env, AGY_CTX_BETA_CONFIG: betaFile, AGY_CTX_BENCH_PROBE: probeFile };
        let runRecord;
        try {
          runRecord = withIsolatedWorkDir(opts.worktreeBase, (workDir) => {
            // A copy already in the workspace (committed, or left in a plain
            // folder) would load in the control arm too: start every arm clean.
            // rmSync removes a symlink itself rather than what it points to.
            rmSync(pluginStageDir(workDir, opts.pluginName), { recursive: true, force: true });
            if (enabled) stagePlugin(opts.pluginSource, workDir, opts.pluginName);
            let conversationId = '';
            let agyError = '';
            for (let tIdx = 0; tIdx < scenario.turns.length; tIdx++) {
              const args = ['-p', scenario.turns[tIdx], '--output-format', 'json', '--sandbox'];
              if (opts.model) args.push('--model', opts.model);
              if (opts.effort) args.push('--effort', opts.effort);
              if (tIdx > 0 && conversationId) args.push('--conversation', conversationId);
              const res = invokeAgy(opts.agyBin, args, workDir, armEnv);
              // Read the ID before the exit status: a turn that fails after the
              // model ran still spent quota, and --max-usd has to count it.
              const extracted = extractConversationId(res.stdout) || extractConversationId(res.stderr);
              if (extracted) conversationId = extracted;
              if (res.status !== 0) {
                agyError = (res.stderr || res.stdout || `agy exited ${res.status}`).trim();
                break;
              }
            }

            const pluginLoaded = existsSync(probeFile);
            const loadError =
              enabled && !pluginLoaded
                ? `${opts.pluginName} did not load in the treatment arm (its hooks never ran)`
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
                conversationId,
                pluginLoaded,
                ...spentSoFar(conversationId, opts.appDataDirs),
                error,
              };
            }

            let passed;
            if (scenario.verify) {
              const vRes = spawnSync(scenario.verify, { cwd: workDir, shell: true, encoding: 'utf8' });
              passed = vRes.status === 0;
            }

            try {
              const scored = scoreTranscript(conversationId, { appDataDirs: opts.appDataDirs });
              return {
                scenarioId: scenario.id,
                tier: scenario.tier,
                trial,
                arm,
                pluginLoaded,
                ...(passed !== undefined ? { passed } : {}),
                ...scored,
              };
            } catch (err) {
              return {
                scenarioId: scenario.id,
                tier: scenario.tier,
                trial,
                arm,
                conversationId,
                ...(passed !== undefined ? { passed } : {}),
                error: err.message,
              };
            }
          });
        } finally {
          rmSync(betaDir, { recursive: true, force: true });
        }

        if (Number.isFinite(runRecord.netCostUsd)) {
          cumulativeUsd += runRecord.netCostUsd;
        }
        if (arm === 'control') controlRuns.push(runRecord);
        else treatmentRuns.push(runRecord);
      }
    }
  }

  const summary = summarizeComparison(controlRuns, treatmentRuns);
  return {
    dryRun: false,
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
          ...result.plan.map((p) => `  - ${p.scenarioId} [tier ${p.tier}] trial=${p.trial} arm=${p.arm} (${p.turns}t) plugin=${p.stagedPlugin || 'none'}`),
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
      process.stdout.write(`${prefix}${formatComparisonMarkdown(result)}\n`);
    }
    return 0;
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
