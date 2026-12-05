import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ID_RE,
  analyzeTranscriptSteps,
  clampCompactionPlan,
  computeCostSummary,
  effectiveContextLimit,
  estimateTurnsToTarget,
  findAppDataDirs,
  findSubagentLinks,
  findTranscriptFile,
  listRecentConversations,
  loadBetaConfig,
  loadPricingOverrides,
  predictCacheWarmProbability,
  readContextSnapshot,
  readTranscriptSteps,
  summarizeSubagents,
} from '../../../sidecars/context_monitor/parser.mjs';

const DEFAULT_TTL_MS = 300_000;
const SECTIONS = new Set(['summary', 'hogs', 'waste', 'cache', 'compaction', 'subagents', 'cost', 'all']);

const CATEGORY_LABELS = {
  files: 'Files',
  skills: 'Skills',
  terminal: 'Terminal',
  web: 'Web',
  mcpTools: 'MCP tools',
  systemPrompt: 'System prompt',
  summary: 'Summary',
  thinking: 'Thinking',
  assistant: 'Assistant',
  userMessages: 'User messages',
};

export function fmtTok(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(Math.round(num));
}

export function fmtPct(frac) {
  const n = Number(frac);
  if (!Number.isFinite(n)) return '0%';
  const pct = n * 100;
  return `${pct >= 10 || pct === 0 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function fmtUsd(n, estimated = false) {
  const val = Number(n);
  if (!Number.isFinite(val)) return '$0.00';
  const prefix = estimated ? '≈$' : '$';
  if (val > 0 && val < 0.01) return `${prefix}${val.toFixed(4)}`;
  return `${prefix}${val.toFixed(2)}`;
}

export function fmtDuration(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m${String(remSec).padStart(2, '0')}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h${remMin}m` : `${hrs}h`;
}

function parseTokenCount(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '');
  const m = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(s);
  if (!m) return NaN;
  const mult = m[2] === 'm' ? 1_000_000 : m[2] === 'k' ? 1_000 : 1;
  return Math.round(Number(m[1]) * mult);
}

export function parseArgs(argv = []) {
  const opts = {
    conversation: '',
    appDataDirs: [],
    transcript: '',
    section: 'summary',
    limit: null,
    json: false,
    turns: 0,
    noSiblings: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq > 0 && arg.startsWith('--') ? arg.slice(0, eq) : arg;
    const inlineVal = eq > 0 && arg.startsWith('--') ? arg.slice(eq + 1) : null;
    const takeValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };

    if (flag === '--help' || flag === '-h') {
      opts.help = true;
    } else if (flag === '--json') {
      opts.json = true;
    } else if (flag === '--no-siblings') {
      opts.noSiblings = true;
    } else if (flag === '--conversation' || flag === '-c') {
      opts.conversation = takeValue().trim();
    } else if (flag === '--app-data-dir' || flag === '-d') {
      const dir = takeValue().trim();
      if (dir) opts.appDataDirs.push(dir);
    } else if (flag === '--transcript' || flag === '-t') {
      opts.transcript = takeValue().trim();
    } else if (flag === '--section' || flag === '-s') {
      const sec = takeValue().trim().toLowerCase();
      if (!SECTIONS.has(sec)) {
        throw new Error(`Invalid section "${sec}". Expected one of: ${[...SECTIONS].join(', ')}`);
      }
      opts.section = sec;
    } else if (flag === '--limit') {
      const n = parseTokenCount(takeValue());
      if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid --limit value (expected positive token count like 200k)');
      opts.limit = n;
    } else if (flag === '--turns') {
      const n = Number(takeValue());
      if (!Number.isInteger(n) || n < 0) throw new Error('Invalid --turns value (expected non-negative integer)');
      opts.turns = n;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function usageText() {
  return [
    'Usage: inspect.mjs [options]',
    '',
    'Inspect live Antigravity session context, cache, compaction timing, waste, cost, and subagents.',
    '',
    'Options:',
    '  -c, --conversation <id>     Conversation UUID (recommended inside sandbox)',
    '  -d, --app-data-dir <dir>    Antigravity app data dir (e.g. ~/.gemini/antigravity)',
    '  -t, --transcript <path>     Direct path to transcript_full.jsonl or transcript.jsonl',
    '  -s, --section <name>        summary (default), hogs, waste, cache, compaction, subagents, cost, all',
    '      --limit <tokens>        Override context window ceiling (e.g. 200k, 1m)',
    '      --turns <n>             Include last N turns (with --json or --section all)',
    '      --json                  Output compact JSON',
    '      --no-siblings           Skip cross-session sibling learning',
    '  -h, --help                  Show this help',
  ].join('\n');
}

function defaultCandidateAppDataDirs(home = homedir()) {
  return [
    join(home, '.gemini', 'antigravity'),
    join(home, '.gemini', 'antigravity-ide'),
    join(home, '.gemini', 'antigravity-cli'),
  ];
}

function canListBrainDir(appDataDir) {
  if (!appDataDir) return false;
  try {
    readdirSync(join(appDataDir, 'brain'));
    return true;
  } catch {
    return false;
  }
}

function appDataDirFromTranscriptPath(transcriptPath) {
  // Expected: <appDataDir>/brain/<conversationId>/.system_generated/logs/<file>
  const logsDir = dirname(transcriptPath);
  const sysGenDir = dirname(logsDir);
  const convDir = dirname(sysGenDir);
  const brainDir = dirname(convDir);
  if (brainDir.endsWith(`${join('', 'brain')}`) || brainDir === 'brain') {
    return dirname(brainDir);
  }
  return '';
}

export function resolveSnapshot(opts = {}, { env = process.env, home = homedir(), nowMs = Date.now() } = {}) {
  const candidateDirs = [];
  const pushDir = (d) => {
    if (d && !candidateDirs.includes(d)) candidateDirs.push(d);
  };

  for (const d of opts.appDataDirs || []) pushDir(d);
  try {
    for (const d of findAppDataDirs({ env, home })) pushDir(d);
  } catch {
    // Ignore parent directory listing errors in restricted sandboxes.
  }
  for (const d of defaultCandidateAppDataDirs(home)) pushDir(d);

  if (opts.transcript) {
    const filePath = resolve(opts.transcript);
    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      throw new Error(`Transcript file not found or unreadable: ${filePath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Transcript path is not a file: ${filePath}`);
    }
    const steps = readTranscriptSteps(filePath, stat);
    const snap = analyzeTranscriptSteps(steps, stat.size, stat.mtimeMs);
    const prices = loadPricingOverrides({ env, home });
    const cost = Object.keys(prices).length
      ? computeCostSummary(snap.turns, {
          overrides: prices,
          plannerModelName: snap.plannerModelName,
          usedPlanExecute: Boolean(snap.executorModelName),
        })
      : snap.cost;
    const inferredAppDir = appDataDirFromTranscriptPath(filePath);
    const subDirs = inferredAppDir ? [inferredAppDir, ...candidateDirs] : candidateDirs;
    const subagents = summarizeSubagents(snap.subagentLinks || findSubagentLinks(steps), {
      appDataDirs: subDirs,
      pricing: prices,
    });
    const { compactionLearning, ttlObservations, survivalEvents, compactionCount, subagentLinks, liveReads, ...publicSnap } = snap;
    return {
      snapshot: { ...publicSnap, cost, subagents },
      source: 'transcript',
      conversationId: opts.conversation || '',
      appDataDir: inferredAppDir || '',
      transcriptPath: filePath,
    };
  }

  let conversationId = opts.conversation || '';
  if (!conversationId) {
    let recent = [];
    try {
      recent = listRecentConversations({ appDataDirs: candidateDirs, limit: 1, budgetMs: 1500 });
    } catch {
      recent = [];
    }
    if (!recent.length) {
      throw new Error(
        'No active conversation found automatically. Pass --conversation <id> [--app-data-dir <dir>] or --transcript <path>.',
      );
    }
    conversationId = recent[0].conversationId;
  }

  if (!ID_RE.test(conversationId)) {
    throw new Error(`Invalid conversation ID: "${conversationId}"`);
  }

  const found = findTranscriptFile(conversationId, candidateDirs);
  if (!found) {
    throw new Error(
      `Transcript not found for conversation ${conversationId}. Checked: ${candidateDirs.join(', ') || '(none)'}`,
    );
  }

  const resolvedAppDataDir = appDataDirFromTranscriptPath(found.path) || candidateDirs[0] || '';
  const siblingBudgetMs = !opts.noSiblings && canListBrainDir(resolvedAppDataDir) ? 1500 : 0;
  // Learn from every app's sessions, as the side pane does (IDE and CLI
  // sessions share models), so both suggest the same compaction point. The
  // active transcript's own folder always stays: in a sandbox it may be
  // readable without being listable, and siblings are optional, it is not.
  const otherDirs = candidateDirs.filter((d) => d && d !== resolvedAppDataDir && canListBrainDir(d));
  const appDataDirs = resolvedAppDataDir ? [resolvedAppDataDir, ...otherDirs] : candidateDirs;
  const snapshot = readContextSnapshot(conversationId, {
    etag: '',
    appDataDirs,
    siblingBudgetMs,
    nowMs,
  });

  if (!snapshot || !snapshot.hasData) {
    throw new Error(`Transcript for conversation ${conversationId} has no recorded model turns yet.`);
  }

  return {
    snapshot,
    source: opts.conversation ? 'conversation' : 'latest',
    conversationId,
    appDataDir: resolvedAppDataDir,
    transcriptPath: found.path,
  };
}

export function evaluateCacheState(cache, turnCount = 0, nowMs = Date.now()) {
  const ttlProfile = cache?.ttl || null;
  const regime = ttlProfile?.regime === 'variable' ? 'variable' : 'fixed';
  const ttlMs = Math.max(1, Number(ttlProfile?.ttlMs) || DEFAULT_TTL_MS);

  if (cache?.compacted) {
    return { state: 'reset', label: 'Reset', warmProbability: 0, ttlMs, regime };
  }
  if ((turnCount || 0) <= 1 && (cache?.cachedPrefix || 0) === 0) {
    return { state: 'warming', label: 'Warming', warmProbability: 1, ttlMs, regime };
  }
  const ts = Number(cache?.lastTurnMs || 0);
  if (!ts) {
    return { state: 'unknown', label: 'Unknown', warmProbability: null, ttlMs, regime };
  }
  const elapsedMs = Math.max(0, nowMs - ts);

  if (regime === 'variable') {
    const prob = predictCacheWarmProbability(elapsedMs, ttlProfile);
    const pct = Math.round(prob * 100);
    if (pct >= 70) return { state: 'warm', label: `~${pct}% warm`, warmProbability: prob, ttlMs, regime };
    if (pct >= 35) return { state: 'expiring', label: `~${pct}% warm`, warmProbability: prob, ttlMs, regime };
    if (elapsedMs < 60_000) return { state: 'cold', label: 'Likely cold', warmProbability: prob, ttlMs, regime };
    const agoMin = Math.max(1, Math.floor(elapsedMs / 60_000));
    return { state: 'cold', label: `Cold (${agoMin}m ago)`, warmProbability: prob, ttlMs, regime };
  }

  const remMs = ttlMs - elapsedMs;
  if (remMs > 0) {
    const warnMs = Math.min(60_000, ttlMs * 0.2);
    return {
      state: remMs <= warnMs ? 'expiring' : 'warm',
      label: `${fmtDuration(remMs)} left`,
      warmProbability: remMs <= warnMs ? 0.5 : 1,
      ttlMs,
      regime,
    };
  }
  const pastMs = elapsedMs - ttlMs;
  if (pastMs < 60_000) return { state: 'cold', label: 'Expired', warmProbability: 0, ttlMs, regime };
  const agoMin = Math.max(1, Math.floor(pastMs / 60_000));
  return { state: 'cold', label: `Cold (${agoMin}m past TTL)`, warmProbability: 0, ttlMs, regime };
}

export function evaluateCompactionStatus(snapshot, limit, nowMs = Date.now()) {
  const plan = clampCompactionPlan(snapshot?.compactionPlan, limit);
  if (!plan) {
    return { status: 'unknown', reasons: [], plan: null };
  }
  const ctx = Number(snapshot?.currentContext) || 0;
  const cacheState = evaluateCacheState(snapshot?.cache, snapshot?.turnCount, nowMs);
  const belowFloor = Boolean(plan.floorAboveCap);
  const reached = ctx >= plan.target && !belowFloor;
  const inBand = !belowFloor && ctx >= plan.lo;
  const reasons = [];
  if (!reached && inBand && !snapshot?.compactedPending) {
    if (Number(snapshot?.cache?.lastTurnMs) > 0 && cacheState.state === 'cold') {
      reasons.push('cache is already cold');
    }
    const dead = Number(snapshot?.deadWeight?.totalTokens) || 0;
    if (ctx > 0 && dead / ctx >= 0.15) {
      reasons.push(`~${fmtTok(dead)} reclaimable`);
    }
  }

  let status = 'below_band';
  if (belowFloor && ctx >= plan.target) status = 'window_below_floor';
  else if (reached) status = 'compact_ready';
  else if (inBand && !snapshot?.compactedPending && reasons.length > 0) status = 'good_window';
  else if (inBand) status = 'in_band';

  return { status, reasons, plan };
}

export function buildContextReport(
  snapshot,
  { conversationId = '', nowMs = Date.now(), limitOverride = null, section = 'summary', recentTurns = 0 } = {},
) {
  const currentTokens = Number(snapshot?.currentContext) || 0;
  const limitTokens = Number(limitOverride) > 0 ? Number(limitOverride) : effectiveContextLimit(snapshot);
  const usedPct = limitTokens > 0 ? currentTokens / limitTokens : 0;
  const freeTokens = Math.max(0, limitTokens - currentTokens);

  const compEval = evaluateCompactionStatus(snapshot, limitTokens, nowMs);
  const plan = compEval.plan;
  const cacheEval = evaluateCacheState(snapshot?.cache, snapshot?.turnCount, nowMs);

  const growthModels = snapshot?.growth?.models || [];
  const activeGrowth = growthModels[0] || null;
  const targetForEta = plan?.target || limitTokens;
  const eta = estimateTurnsToTarget(snapshot?.growth, targetForEta);

  const breakdown = Object.entries(snapshot?.breakdown || {})
    .filter(([, tokens]) => Number(tokens) > 0)
    .map(([category, tokens]) => ({
      category,
      label: CATEGORY_LABELS[category] || category,
      tokens,
      pct: currentTokens > 0 ? tokens / currentTokens : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const busts = snapshot?.cache?.busts || {};
  const bustsTotal =
    (busts.ttlExpired || 0) +
    (busts.likelyTtlExpired || 0) +
    (busts.evicted || 0) +
    (busts.unknown || 0) +
    (busts.prefixMutated || 0);
  const topCauses = Object.entries(busts.causes || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([cause, count]) => ({ cause, count }));

  const dw = snapshot?.deadWeight || {};
  const deadTotal = Number(dw.totalTokens) || 0;

  const hogLimit = section === 'hogs' || section === 'all' ? 8 : 5;
  const topHogs = (snapshot?.topHogs || []).slice(0, hogLimit).map((h) => ({
    label: h.label,
    category: CATEGORY_LABELS[h.category] || h.category,
    tokens: h.tokens,
    detail: h.detail || '',
  }));

  const costObj = snapshot?.cost || {};
  const quotaRaw = costObj.quota || null;
  const quota = quotaRaw
    ? {
        groupName: quotaRaw.groupName,
        fiveHourRemaining: quotaRaw.fiveHour?.remainingFraction ?? null,
        fiveHourSessionShare: quotaRaw.fiveHour?.sessionShare ?? null,
        weeklyRemaining: quotaRaw.weekly?.remainingFraction ?? null,
        weeklySessionShare: quotaRaw.weekly?.sessionShare ?? null,
      }
    : null;

  const subRaw = snapshot?.subagents || null;
  const subagents = subRaw
    ? {
        count: subRaw.count,
        shown: subRaw.shown,
        truncated: Boolean(subRaw.truncated),
        totalTokens: subRaw.totalTokens,
        cacheRate: subRaw.cacheRate,
        costUsd: Number((subRaw.cost || 0).toFixed(4)),
        costEstimated: Boolean(subRaw.costEstimated),
        heavyCount: subRaw.heavy || 0,
        items: (section === 'subagents' || section === 'all'
          ? subRaw.items || []
          : (subRaw.items || []).filter((it) => it.heavyStart || it.longRun)
        ).map((it) => ({
          id: it.id,
          role: it.role || it.type || 'subagent',
          model: it.modelName || '',
          turns: it.turns,
          startContext: it.startContext || 0,
          peakContext: it.peakContext || 0,
          heavyStart: Boolean(it.heavyStart),
          longRun: Boolean(it.longRun),
        })),
      }
    : null;

  const report = {
    session: {
      conversationId: conversationId || snapshot?.conversationId || '',
      model: snapshot?.modelName || '',
      plannerModel: snapshot?.plannerModelName || '',
      executorModel: snapshot?.executorModelName || '',
      turnCount: snapshot?.turnCount || 0,
      compactedPending: Boolean(snapshot?.compactedPending),
    },
    window: {
      currentTokens,
      limitTokens,
      // The model's full window; limitTokens is lower when Antigravity
      // compacts on its own before it (Gemini 4: 512K of 1M).
      modelWindowTokens: Number(snapshot?.modelContextLimit) || limitTokens,
      autoCompactTokens: Number(snapshot?.autoCompactLimit) || null,
      usedPct: Number(usedPct.toFixed(4)),
      freeTokens,
      growthPerTurn: activeGrowth ? activeGrowth.perTurn : 0,
      turnsSinceCompact: snapshot?.growth?.turnsSinceCompact || 0,
      turnsToTarget: eta ? eta.turns : null,
      taskKind: snapshot?.compactionPlan?.taskProfile?.kind || 'mixed',
    },
    compaction: {
      status: compEval.status,
      reasons: compEval.reasons,
      target: plan?.target ?? null,
      band: plan ? [plan.lo, plan.hi] : null,
      floor: plan?.floor ?? null,
      capped: Boolean(plan?.capped),
      basis: plan?.params?.source || 'prior',
      weighting: plan?.params?.weighting || 'token',
      compactionsLearned: plan?.params?.compactions || 0,
      readAmplification: snapshot?.compactionPlan?.readAmplification ?? null,
    },
    cache: {
      hitRate: Number((snapshot?.cache?.cacheRate || 0).toFixed(4)),
      cachedPrefix: snapshot?.cache?.cachedPrefix || 0,
      newInput: snapshot?.cache?.newInput || 0,
      state: cacheEval.state,
      stateLabel: cacheEval.label,
      ttlMs: cacheEval.ttlMs,
      regime: cacheEval.regime,
      bustsTotal,
      wastedTokens: busts.wastedTokens || 0,
      savedTokens: snapshot?.cache?.totalCacheRead || 0,
      topCauses,
    },
    breakdown,
    waste: {
      totalTokens: deadTotal,
      sharePct: currentTokens > 0 ? Number((deadTotal / currentTokens).toFixed(4)) : 0,
      staleTokens: dw.staleTokens || 0,
      staleCount: dw.staleCount || 0,
      duplicateTokens: dw.duplicateTokens || 0,
      duplicateCount: dw.duplicateCount || 0,
      topItems: (dw.topItems || []).slice(0, 5).map((it) => ({
        label: it.label,
        reason: it.reason,
        tokens: it.tokens,
        count: it.count,
        turns: it.turns || [],
        supersededTurn: it.supersededTurn ?? null,
      })),
    },
    topHogs,
    cost: {
      totalUsd: Number((costObj.total || 0).toFixed(4)),
      savedUsd: Number((costObj.saved || 0).toFixed(4)),
      lostUsd: Number((costObj.lost || 0).toFixed(4)),
      estimated: Boolean(costObj.estimated),
      delegationSavedUsd: costObj.delegation ? Number((costObj.delegation.saved || 0).toFixed(4)) : null,
      quota,
    },
    subagents,
  };

  if (recentTurns > 0) {
    report.turns = (snapshot?.turns || [])
      .filter((t) => !t.isCheckpoint)
      .slice(-recentTurns)
      .map((t) => ({
        turn: t.turn,
        model: t.modelName || t.model,
        contextTokens: t.contextTokens,
        newInputTokens: t.newInputTokens,
        cacheReadTokens: t.cacheReadTokens,
        outputTokens: t.outputTokens,
        cacheEvent: t.cacheEvent || null,
      }));
  }

  return report;
}

function formatSummaryLines(r) {
  const lines = [];
  const s = r.session;
  const w = r.window;
  const c = r.compaction;
  const ca = r.cache;

  const modelPart = s.model || 'Unknown model';
  const idPart = s.conversationId ? ` [${s.conversationId.slice(0, 8)}]` : '';
  const growthPart = w.growthPerTurn > 0 ? ` · +${fmtTok(w.growthPerTurn)}/turn` : '';
  const etaPart = w.turnsToTarget != null ? ` · ~${w.turnsToTarget}t to target` : '';
  const autoPart = w.autoCompactTokens && w.autoCompactTokens === w.limitTokens ? ', Antigravity auto-compacts here' : '';
  lines.push(
    `Context${idPart}: ${fmtTok(w.currentTokens)} / ${fmtTok(w.limitTokens)} (${fmtPct(w.usedPct)}${autoPart}) · ${s.turnCount} turns${growthPart}${etaPart} · ${modelPart} (${w.taskKind})`,
  );

  if (c.status !== 'unknown') {
    const bandStr = c.band ? `${fmtTok(c.band[0])}–${fmtTok(c.band[1])}` : '—';
    const reasonStr = c.reasons.length ? ` (${c.reasons.join(', ')})` : '';
    const basisStr = `${c.basis}, ${c.weighting}`;
    const ampStr = c.readAmplification != null ? ` · re-read amp ${c.readAmplification}x` : '';
    lines.push(
      `Compaction: ${c.status}${reasonStr} · target ${fmtTok(c.target)} (band ${bandStr}, floor ${fmtTok(c.floor)}, ${basisStr})${ampStr}`,
    );
  }

  const ttlStr = `${fmtDuration(ca.ttlMs)} ${ca.regime}`;
  const bustStr = ca.bustsTotal > 0 ? ` · ${ca.bustsTotal} drops (${fmtTok(ca.wastedTokens)} wasted)` : '';
  lines.push(
    `Cache: ${fmtPct(ca.hitRate)} hit · ${fmtTok(ca.cachedPrefix)} cached · ${ca.stateLabel} (TTL ${ttlStr})${bustStr}`,
  );

  if (r.breakdown.length > 0) {
    const topCats = r.breakdown.slice(0, 5).map((b) => `${b.label} ${fmtTok(b.tokens)}`).join(', ');
    lines.push(`Breakdown: ${topCats}`);
  }

  if (r.waste.totalTokens > 0) {
    const topW = r.waste.topItems
      .slice(0, 3)
      .map((it) => `${it.label} (${it.reason} ${fmtTok(it.tokens)})`)
      .join(', ');
    lines.push(
      `Waste: ${fmtTok(r.waste.totalTokens)} (${fmtPct(r.waste.sharePct)}) — ${r.waste.staleCount} stale, ${r.waste.duplicateCount} dup${topW ? ` · ${topW}` : ''}`,
    );
  }

  if (r.topHogs.length > 0) {
    const hogsStr = r.topHogs
      .slice(0, 4)
      .map((h) => `${h.label} ${fmtTok(h.tokens)}`)
      .join(', ');
    lines.push(`Top hogs: ${hogsStr}`);
  }

  const deliv = r.cost.delegationSavedUsd != null ? ` · orch saved ${fmtUsd(r.cost.delegationSavedUsd, r.cost.estimated)}` : '';
  const q = r.cost.quota;
  let quotaStr = '';
  if (q) {
    const parts = [];
    if (q.fiveHourRemaining != null) parts.push(`5h ${fmtPct(q.fiveHourRemaining)} left`);
    if (q.weeklyRemaining != null) parts.push(`7d ${fmtPct(q.weeklyRemaining)} left`);
    if (parts.length) quotaStr = ` · quota(${q.groupName}): ${parts.join(', ')}`;
  }
  lines.push(
    `Cost: ${fmtUsd(r.cost.totalUsd, r.cost.estimated)} (saved ${fmtUsd(r.cost.savedUsd, r.cost.estimated)})${deliv}${quotaStr}`,
  );

  if (r.subagents) {
    const sub = r.subagents;
    const heavyStr = sub.heavyCount > 0 ? ` · ${sub.heavyCount} heavy/long` : '';
    const truncStr = sub.truncated ? ` (showing ${sub.shown}/${sub.count})` : '';
    lines.push(
      `Subagents: ${sub.count}${truncStr} · ${fmtTok(sub.totalTokens)} tok · ${fmtPct(sub.cacheRate)} hit · ${fmtUsd(sub.costUsd, sub.costEstimated)}${heavyStr}`,
    );
  }

  return lines;
}

export function formatReportText(report, { section = 'summary' } = {}) {
  if (section === 'summary') return formatSummaryLines(report).join('\n');

  const blocks = [];
  if (section === 'all') {
    blocks.push(...formatSummaryLines(report), '');
  }

  if (section === 'hogs' || section === 'all') {
    blocks.push('Top context hogs:');
    if (!report.topHogs.length) {
      blocks.push('  (none)');
    } else {
      for (const h of report.topHogs) {
        const det = h.detail && h.detail !== h.label ? ` — ${h.detail}` : '';
        blocks.push(`  - ${h.label} [${h.category}]: ${fmtTok(h.tokens)}${det}`);
      }
    }
  }

  if (section === 'waste' || section === 'all') {
    const w = report.waste;
    blocks.push(
      `Reclaimable waste: ${fmtTok(w.totalTokens)} (${fmtPct(w.sharePct)}) · stale ${w.staleCount} (${fmtTok(w.staleTokens)}) · duplicate ${w.duplicateCount} (${fmtTok(w.duplicateTokens)})`,
    );
    for (const it of w.topItems) {
      const turns = it.turns.length ? `T${it.turns.join(',T')}` : '';
      const sup = it.supersededTurn != null ? ` -> superseded T${it.supersededTurn}` : '';
      blocks.push(`  - ${it.label} [${it.reason} x${it.count}]: ${fmtTok(it.tokens)} ${turns}${sup}`);
    }
  }

  if (section === 'cache' || section === 'all') {
    const ca = report.cache;
    blocks.push(
      `Cache: ${fmtPct(ca.hitRate)} hit · ${fmtTok(ca.cachedPrefix)} cached · ${fmtTok(ca.newInput)} new · ${ca.stateLabel} (TTL ${fmtDuration(ca.ttlMs)} ${ca.regime})`,
    );
    blocks.push(`Drops: ${ca.bustsTotal} · wasted ${fmtTok(ca.wastedTokens)} · saved ${fmtTok(ca.savedTokens)}`);
    if (ca.topCauses.length) {
      blocks.push(`Causes: ${ca.topCauses.map((x) => `${x.cause} (${x.count})`).join(', ')}`);
    }
  }

  if (section === 'compaction' || section === 'all') {
    const c = report.compaction;
    const bandStr = c.band ? `${fmtTok(c.band[0])}–${fmtTok(c.band[1])}` : '—';
    blocks.push(
      `Compaction: ${c.status}${c.reasons.length ? ` (${c.reasons.join(', ')})` : ''} · target ${fmtTok(c.target)} · band ${bandStr} · floor ${fmtTok(c.floor)} · capped=${c.capped}`,
    );
    blocks.push(
      `Plan basis: ${c.basis} (${c.weighting} weighted, ${c.compactionsLearned} compactions learned, task=${report.window.taskKind})`,
    );
  }

  if (section === 'cost' || section === 'all') {
    const co = report.cost;
    blocks.push(
      `Cost: total ${fmtUsd(co.totalUsd, co.estimated)} · cache saved ${fmtUsd(co.savedUsd, co.estimated)} · drops lost ${fmtUsd(co.lostUsd, co.estimated)}`,
    );
    if (co.delegationSavedUsd != null) {
      blocks.push(`Orchestrator delegation saved: ${fmtUsd(co.delegationSavedUsd, co.estimated)}`);
    }
    if (co.quota) {
      blocks.push(
        `Quota (${co.quota.groupName}): 5h remaining=${co.quota.fiveHourRemaining != null ? fmtPct(co.quota.fiveHourRemaining) : '—'} · 7d remaining=${co.quota.weeklyRemaining != null ? fmtPct(co.quota.weeklyRemaining) : '—'}`,
      );
    }
  }

  if (section === 'subagents' || section === 'all') {
    if (!report.subagents) {
      blocks.push('Subagents: none');
    } else {
      const sub = report.subagents;
      blocks.push(
        `Subagents: ${sub.count} (${fmtTok(sub.totalTokens)} tok, ${fmtPct(sub.cacheRate)} hit, ${fmtUsd(sub.costUsd, sub.costEstimated)}, ${sub.heavyCount} heavy/long)`,
      );
      for (const it of sub.items) {
        const flags = [it.heavyStart ? 'heavy-start' : '', it.longRun ? 'long-run' : ''].filter(Boolean).join(',');
        blocks.push(
          `  - ${it.role} (${it.model || '?'}): ${it.turns}t · start ${fmtTok(it.startContext)} · peak ${fmtTok(it.peakContext)}${flags ? ` [${flags}]` : ''}`,
        );
      }
    }
  }

  return blocks.join('\n');
}

export const DISABLED_MESSAGE =
  'Context Intelligence self-inspection is a beta feature and is turned off. ' +
  'To use it, open the Context side pane (Context Intelligence), go to the Settings tab and check "Self-inspection CLI" under Beta.';

export function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  if (opts.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }

  if (!loadBetaConfig({ env }).selfInspectionSkill) {
    process.stdout.write(opts.json ? `${JSON.stringify({ disabled: true, message: DISABLED_MESSAGE })}\n` : `${DISABLED_MESSAGE}\n`);
    return 0;
  }

  try {
    const { snapshot, conversationId } = resolveSnapshot(opts, { env });
    const report = buildContextReport(snapshot, {
      conversationId,
      limitOverride: opts.limit,
      section: opts.section,
      recentTurns: opts.turns,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      process.stdout.write(`${formatReportText(report, { section: opts.section })}\n`);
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
