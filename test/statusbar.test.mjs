import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extDir } from './helpers/zip.mjs';
import { bootApp } from './helpers/dom.mjs';
import { effectiveContextLimit } from '../sidecars/context_monitor/parser.mjs';

// Status bar text, tooltip and warning state of the VS Code extension: the
// pure builder directly, then through activate() with live config changes.

const require = createRequire(import.meta.url);
const originalLoad = Module._load;

class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}

function makeVscode(config) {
  const calls = { statusBar: null, configListeners: [], views: new Map() };
  const disposable = { dispose() {} };
  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeColor,
    MarkdownString: class {
      constructor() {
        this.value = '';
      }
      appendMarkdown(s) {
        this.value += s;
        return this;
      }
    },
    Uri: { joinPath: (base, ...parts) => ({ fsPath: join(base.fsPath, ...parts) }) },
    window: {
      createStatusBarItem() {
        calls.statusBar = { text: '', tooltip: '', visible: false, backgroundColor: undefined, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
        return calls.statusBar;
      },
      registerWebviewViewProvider: (id, provider) => {
        calls.views.set(id, provider);
        return disposable;
      },
      showQuickPick: async () => undefined,
    },
    commands: { registerCommand: () => disposable, executeCommand: async () => {} },
    workspace: {
      getConfiguration: () => ({ get: (key, fallback) => (key in config ? config[key] : fallback) }),
      onDidChangeConfiguration: (fn) => {
        calls.configListeners.push(fn);
        return disposable;
      },
    },
  };
  return { vscode, calls };
}

function loadExtension(vscode) {
  Module._load = function load(request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  const path = join(extDir, 'extension.cjs');
  delete require.cache[require.resolve(path)];
  try {
    return require(path);
  } finally {
    Module._load = originalLoad;
  }
}

const NOW = Date.parse('2026-12-04T12:00:00Z');

function snap(over = {}) {
  const { cache, ...rest } = over;
  return {
    hasData: true,
    modelName: 'Gemini 4 Hydrogen',
    modelContextLimit: 1_000_000,
    currentContext: 240_000,
    turnCount: 12,
    turns: [],
    cache: {
      cacheRate: 0.92,
      lastTurnMs: NOW - 100_000,
      compacted: false,
      ttl: { ttlMs: 300_000, source: 'learned', regime: 'fixed', sharpness: 8, sampleCount: 9, longestWarmMs: 280_000 },
      busts: { ttlExpired: 0, prefixMutated: 0, wastedTokens: 0 },
      ...cache,
    },
    ...rest,
  };
}

const ext = loadExtension(makeVscode({}).vscode);
const view = (s, config = {}, opts = {}) => ext.buildStatusBarView(s, { nowMs: NOW, config, ...opts });

test('status bar measures against the auto-compact point like the panel', () => {
  assert.equal(view(snap({ autoCompactLimit: 512_000 })).text, '$(pulse) 47% · 240.0K/512K');
  // A turn past the point (the compaction lands next turn) still counts against it.
  assert.equal(view(snap({ autoCompactLimit: 512_000, currentContext: 520_000 })).text.split(' · ')[1], '520.0K/512K');
  // Well past it, the session did not compact there: the model's window applies.
  assert.equal(view(snap({ autoCompactLimit: 512_000, currentContext: 870_000 })).text, '$(warning) 87% · 870.0K/1M');
  // A custom limit still wins.
  assert.equal(view(snap({ autoCompactLimit: 512_000 }), {}, { uiSettings: { 'agy-ctx-limit': '1000000' } }).text, '$(pulse) 24% · 240.0K/1M');
});

test('status bar text: plain by default, cache indicator when opted in', () => {
  assert.equal(view(snap()).text, '$(pulse) 24% · 240.0K/1M');
  assert.equal(view(snap()).warning, false);
  assert.equal(view(snap(), { showCacheIndicator: true }).text, '$(pulse) 24% · 240.0K/1M · $(database) 3:20');

  // Expiring (inside the last minute) switches to the watch icon.
  const expiring = snap({ cache: { lastTurnMs: NOW - 270_000 } });
  assert.equal(view(expiring, { showCacheIndicator: true }).text, '$(pulse) 24% · 240.0K/1M · $(watch) 0:30');

  const cold = snap({ cache: { lastTurnMs: NOW - 900_000 } });
  assert.equal(view(cold, { showCacheIndicator: true }).text, '$(pulse) 24% · 240.0K/1M · $(database) cold');

  // Variable (LRU-like) caches show a warm probability instead of a countdown.
  const lru = snap({ cache: { ttl: { ttlMs: 300_000, source: 'learned', regime: 'variable', sharpness: 2, sampleCount: 20 }, lastTurnMs: NOW - 300_000 } });
  assert.equal(view(lru, { showCacheIndicator: true }).text, '$(pulse) 24% · 240.0K/1M · $(watch) ~50%');

  // After a compaction the cache is reset: no indicator.
  const reset = snap({ cache: { compacted: true } });
  assert.equal(view(reset, { showCacheIndicator: true }).text, '$(pulse) 24% · 240.0K/1M');

  assert.deepEqual(view(null), { text: '$(pulse) Context', tooltip: null, warning: false });
  assert.deepEqual(view({ hasData: false }), { text: '$(pulse) Context', tooltip: null, warning: false });
});

test('status bar tooltip: learned TTL, live warmth and recent cache drops', () => {
  const s = snap({
    turns: [
      { turn: 3, cacheEvent: 'prefix_mutated', gapMs: 12_000 },
      { turn: 7, cacheEvent: 'ttl_expired', gapMs: 420_000 },
      { turn: 8, cacheEvent: null },
    ],
    cache: { busts: { ttlExpired: 1, prefixMutated: 1, wastedTokens: 180_000 } },
  });
  const tip = view(s, {}, { title: 'Port `it` to Windows', pinned: true }).tooltip;
  assert.equal(
    tip,
    [
      '**Antigravity Context Intelligence** *(pinned)*',
      'Session: `Port it to Windows`',
      'Model: Gemini 4 Hydrogen',
      'Context: **240.0K / 1M** (24%)',
      'Cache: **92%** · Turns: **12**',
      'Cache TTL: ~5m learned (9 gaps) · warm · ~3:20 left',
      'Cache drops: **2×** · 180.0K re-prefilled · last: turn 7, TTL expired after 7m',
      '*Click to open Context Intelligence*',
    ].join('\n\n'),
  );

  assert.match(view(snap({ cache: { ttl: { source: 'prior', sampleCount: 1 } } })).tooltip, /Cache TTL: default ~5m \(learning, 1 gap\) · warm/);
  assert.match(view(snap({ cache: { ttl: { source: 'lower-bound', ttlMs: 700_000, longestWarmMs: 600_000, sampleCount: 4 }, lastTurnMs: NOW - 800_000 } })).tooltip, /Cache TTL: ≥ 10m \(no cold miss yet\) · cold · 13m 20s idle/);
  assert.match(view(snap({ cache: { compacted: true } })).tooltip, /Cache TTL: .* · reset after compact/);
  assert.doesNotMatch(view(snap()).tooltip, /Cache drops/);
});

test('status bar tooltip counts uncertain cache misses and says they are uncertain', () => {
  const s = snap({
    turns: [{ turn: 4, cacheEvent: 'cache_evicted', gapMs: 60_000 }],
    cache: { busts: { ttlExpired: 1, evicted: 1, unknown: 1, prefixMutated: 0, wastedTokens: 30_000 } },
  });
  assert.match(view(s).tooltip, /Cache drops: \*\*3×\*\* · 30\.0K re-prefilled · last: turn 4, evicted before the TTL \(cause uncertain\) after 1m/);
});

test('status bar warning state: threshold, growth rate and config', () => {
  const full = snap({ currentContext: 870_000 });
  const v = view(full);
  assert.equal(v.warning, true);
  assert.equal(v.text, '$(warning) 87% · 870.0K/1M');
  assert.match(v.tooltip, /\$\(warning\) Context: \*\*870\.0K \/ 1M\*\* \(87%\)/);

  assert.equal(view(full, { warnAtPercent: 90 }).warning, false);
  assert.equal(view(full, { statusBarWarnings: false }).warning, false);
  assert.equal(view(full, { statusBarWarnings: false }).text, '$(pulse) 87% · 870.0K/1M');

  // ~3 turns from full at the current rate warns even below the threshold.
  const rate = (contextTokens, perTurn = 30_000, turnsSinceCompact = 6) => ({
    turnsSinceCompact,
    models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens, perTurn, sampleTurns: 5 }],
  });
  const fast = snap({ currentContext: 920_000, growth: rate(920_000) });
  const fastView = view(fast, { warnAtPercent: 99 });
  assert.equal(fastView.warning, true);
  assert.match(fastView.tooltip, /~3 turns to full at \+30\.0K\/turn/);

  // Further away: shown in the tooltip, no warning.
  const slow = view(snap({ growth: rate(240_000) }), {});
  assert.equal(slow.warning, false);
  assert.match(slow.tooltip, /\(24%\) · ~26 turns to full at \+30\.0K\/turn/);

  // Not enough turns since the last compaction → no estimate.
  assert.doesNotMatch(view(snap({ growth: rate(240_000, 30_000, 2) })).tooltip, /turns to full/);
});

test('activated extension applies the new settings and reacts to config changes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sb-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DATA: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR };
  const config = {};
  const { vscode, calls } = makeVscode(config);
  const live = loadExtension(vscode);
  t.after(() => {
    live.deactivate();
    for (const [k, v] of Object.entries({ HOME: saved.HOME, USERPROFILE: saved.USERPROFILE, ANTIGRAVITY_EXECUTABLE_DATA_DIR: saved.DATA })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const id = 'ffffffff-1111-2222-3333-444444444444';
  const logs = join(root, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const at = new Date(Date.now() - 30_000).toISOString();
  writeFileSync(
    join(logs, 'transcript.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at, model: 'gemini-4-hydrogen-high', input_tokens: 860_000, cache_read_tokens: 10_000, output_tokens: 20 },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  // Isolate from /mnt/<drive>/Users/*/.gemini when running inside WSL.
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, '.gemini', 'antigravity', 'sidecar_data', 'test');

  const store = new Map();
  const globalState = { get: (k) => store.get(k), update: async (k, v) => store.set(k, v) };
  live.activate({ extensionPath: extDir, extensionUri: { fsPath: extDir }, subscriptions: [], globalState });
  const waitFor = async (check, what) => {
    for (let i = 0; i < 250; i++) {
      if (check()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail(`timed out waiting for ${what}`);
  };

  // 870K of 1M is past the default 85% → warning colour.
  await waitFor(() => calls.statusBar.text.includes('%'), 'first status');
  assert.equal(calls.statusBar.text, '$(warning) 87% · 870.0K/1M');
  assert.equal(calls.statusBar.backgroundColor?.id, 'statusBarItem.warningBackground');
  assert.equal(calls.statusBar.tooltip.supportThemeIcons, true);
  assert.match(calls.statusBar.tooltip.value, /Cache TTL: default ~5m \(learning, 0 gaps\) · warm · ~4:\d\d left/);

  // The panel mirrors its compact alert (default is Auto): opt off to verify warnAtPercent alone, then test junk & custom threshold.
  const view = calls.views.get('antigravityContextMonitor.view');
  let onMessage = null;
  view.resolveWebviewView({
    visible: true,
    webview: { options: {}, html: '', cspSource: 'x', asWebviewUri: (u) => u.fsPath, postMessage: async () => true, onDidReceiveMessage: (fn) => ((onMessage = fn), { dispose() {} }) },
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeVisibility: () => ({ dispose() {} }),
  });

  // Compact alert defaults to Auto, so at 870K/1M (past the ~257K auto target) it warns even at warnAtPercent: 95.
  assert.match(calls.statusBar.tooltip.value, /Compact alert: .*Auto .* — \*\*reached\*\*/);

  // Raise the threshold, turn compact alert Off, and opt in to the cache indicator.
  config.warnAtPercent = 95;
  config.showCacheIndicator = true;
  await onMessage({ type: 'uiSetting', key: 'agy-ctx-compact-at', value: 'off' });
  for (const fn of calls.configListeners) fn({ affectsConfiguration: (s) => s === 'antigravityContextMonitor' });
  await waitFor(() => calls.statusBar.text.includes('$(database)'), 'cache indicator');
  assert.match(calls.statusBar.text, /^\$\(pulse\) 87% · 870\.0K\/1M · \$\(database\) 4:\d\d$/);
  assert.equal(calls.statusBar.backgroundColor, undefined);

  await onMessage({ type: 'uiSetting', key: 'agy-ctx-compact-at', value: 'javascript:alert(1)' });
  await onMessage({ type: 'uiSetting', key: 'agy-ctx-evil', value: '1' });
  assert.deepEqual(globalState.get('uiSettings'), { 'agy-ctx-compact-at': 'off' });
  await onMessage({ type: 'uiSetting', key: 'agy-ctx-compact-at', value: '512000' });
  assert.deepEqual(globalState.get('uiSettings'), { 'agy-ctx-compact-at': '512000' });
  assert.equal(calls.statusBar.backgroundColor?.id, 'statusBarItem.warningBackground', '870K is past the 512K alert');
  assert.match(calls.statusBar.tooltip.value, /Compact alert: 512\.0K — \*\*reached\*\*/);

  // Hiding the status bar entirely still wins.
  config.showStatusBar = false;
  for (const fn of calls.configListeners) fn({ affectsConfiguration: () => true });
  await waitFor(() => !calls.statusBar.visible, 'hidden');
});

test('package.json declares the status bar settings the extension reads', () => {
  const pkg = JSON.parse(readFileSync(join(extDir, 'package.json'), 'utf-8'));
  const props = pkg.contributes.configuration.properties;
  assert.deepEqual(props['antigravityContextMonitor.showCacheIndicator'].default, false);
  assert.deepEqual(props['antigravityContextMonitor.statusBarWarnings'].default, true);
  const warn = props['antigravityContextMonitor.warnAtPercent'];
  assert.equal(warn.default, 85);
  assert.equal(warn.minimum, 50);
  assert.equal(warn.maximum, 100);
  const src = readFileSync(join(extDir, 'extension.cjs'), 'utf-8');
  for (const key of Object.keys(props)) {
    const short = key.replace('antigravityContextMonitor.', '');
    assert.ok(src.includes(`'${short}'`), `extension.cjs reads ${short}`);
  }
});

test('status bar follows the panel\'s window limit and compact alert', () => {
  const growth = { turnsSinceCompact: 6, models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 240_000, perTurn: 30_000, sampleTurns: 5 }] };
  const s = snap({ growth });

  // Custom 400K limit: percentage and "to full" follow it.
  const custom = view(s, {}, { uiSettings: { 'agy-ctx-limit': '400000' } });
  assert.equal(custom.text, '$(pulse) 60% · 240.0K/400K');
  assert.match(custom.tooltip, /~6 turns to full at \+30\.0K\/turn/);

  // Compact alert at 512K: measured against the alert, named in the tooltip.
  const alert = view(s, {}, { uiSettings: { 'agy-ctx-compact-at': '512000' } });
  assert.equal(alert.warning, false);
  assert.match(alert.tooltip, /\(24%\) · ~10 turns to compact at \+30\.0K\/turn\n\n/);
  assert.match(alert.tooltip, /Compact alert: 512\.0K\n/);

  // Percentage alerts resolve against the effective limit.
  assert.match(view(s, {}, { uiSettings: { 'agy-ctx-limit': '400000', 'agy-ctx-compact-at': 'pct:75' } }).tooltip, /~2 turns to compact/);
  assert.equal(view(s, {}, { uiSettings: { 'agy-ctx-limit': '400000', 'agy-ctx-compact-at': 'pct:75' } }).warning, true, '≤ 3 turns to the alert');

  // Past the alert: warn even below warnAtPercent.
  const reached = view(snap(), {}, { uiSettings: { 'agy-ctx-compact-at': '200000' } });
  assert.equal(reached.warning, true);
  assert.match(reached.tooltip, /Compact alert: 200\.0K — \*\*reached\*\*/);
  assert.equal(view(snap(), { statusBarWarnings: false }, { uiSettings: { 'agy-ctx-compact-at': '200000' } }).warning, false);

  // Multi-model sessions name the model that gets there first.
  const multi = {
    turnsSinceCompact: 9,
    models: [
      { modelName: 'Gemini 4 Hydrogen', contextTokens: 60_000, perTurn: 2_000, sampleTurns: 6 },
      { modelName: 'Orchestrator', contextTokens: 240_000, perTurn: 1_000, sampleTurns: 4 },
    ],
  };
  assert.match(view(snap({ growth: multi }), {}, { uiSettings: { 'agy-ctx-compact-at': '400000' } }).tooltip, /~160 turns to compact at \+1\.0K\/turn \(Orchestrator\)/);
});

test('the extension\'s turnsToTarget matches the parser\'s estimateTurnsToTarget', async () => {
  const { estimateTurnsToTarget } = await import('../sidecars/context_monitor/parser.mjs');
  const m = (contextTokens, perTurn, sampleTurns = 4, modelName = 'A') => ({ modelName, contextTokens, perTurn, sampleTurns });
  for (const [g, target] of [
    [{ turnsSinceCompact: 5, models: [m(100_000, 10_000)] }, 150_000],
    [{ turnsSinceCompact: 5, models: [m(100_000, 10_000), m(50_000, 30_000, 3, 'B')] }, 150_000],
    [{ turnsSinceCompact: 2, models: [m(100_000, 10_000)] }, 150_000],
    [{ turnsSinceCompact: 5, models: [m(160_000, 10_000)] }, 150_000],
    [{ turnsSinceCompact: 5, models: [m(100_000, 100)] }, 150_000],
  ]) {
    const want = estimateTurnsToTarget(g, target);
    const got = ext.turnsToTarget(g, target);
    assert.deepEqual(got && { turns: got.turns, perTurn: got.perTurn, modelName: got.modelName, multiModel: got.multiModel }, want && { turns: want.turns, perTurn: want.perTurn, modelName: want.modelName, multiModel: want.multiModel });
  }
});

test('the webview bridge mirrors only the limit, compact alert and TTL override to the extension', () => {
  const src = ext.buildBridgeScript();
  assert.match(src, /const MIRRORED = \["agy-ctx-limit","agy-ctx-compact-at","agy-ctx-ttl"\];/);
  // Run the bridge against a fake webview: existing state is mirrored on load,
  // later writes as they happen, other keys never.
  const posted = [];
  const fakeWindow = { addEventListener() {} };
  const run = new Function('window', 'acquireVsCodeApi', 'URL', src); // test-only: executes the generated bridge
  run(fakeWindow, () => ({ getState: () => ({ 'agy-ctx-limit': '400000', 'agy-ctx-ttl': '600000', 'agy-ctx-other': 'x' }), setState() {}, postMessage: (m) => posted.push(m) }), URL);
  assert.deepEqual(posted, [
    { type: 'uiSetting', key: 'agy-ctx-limit', value: '400000' },
    { type: 'uiSetting', key: 'agy-ctx-ttl', value: '600000' },
  ]);
  fakeWindow.sidecar.storage.setItem('agy-ctx-compact-at', 'pct:80');
  fakeWindow.sidecar.storage.setItem('agy-ctx-other', 'y');
  assert.deepEqual(posted.slice(2), [{ type: 'uiSetting', key: 'agy-ctx-compact-at', value: 'pct:80' }]);
});

test('the status bar follows the panel\'s manual TTL override', () => {
  const s = snap({
    turns: [{ turn: 4, model: 'gemini-4-hydrogen-high', cacheEvent: 'cache_evicted', missUnattributed: true, missTtlMs: 600_000, missTtlSource: 'learned', gapMs: 400_000 }],
    cache: { busts: { ttlExpired: 0, evicted: 1, prefixMutated: 0, wastedTokens: 30_000 } },
  });
  assert.match(view(s).tooltip, /last: turn 4, evicted before the TTL \(cause uncertain\) after 6m 40s/);
  const manual = view(s, {}, { uiSettings: { 'agy-ctx-ttl': '300000' } }).tooltip;
  assert.match(manual, /Cache drops: \*\*1×\*\* · 30\.0K re-prefilled · last: turn 4, TTL expired after 6m 40s/);
});

// ---- Chart export bridge ----------------------------------------------------

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDRrest')]);
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300"></svg>');
const pngReq = (over = {}) => ({ filename: 'context-turn-history-20261204-1200.png', mime: 'image/png', data: PNG_BYTES.toString('base64'), ...over });

test('saveExport validation accepts plain PNG/SVG names and rejects anything else', () => {
  const { validateExportRequest } = loadExtension(makeVscode({}).vscode);
  const ok = validateExportRequest(pngReq());
  assert.equal(ok.error, undefined);
  assert.equal(ok.ext, 'png');
  assert.deepEqual(ok.bytes, PNG_BYTES);
  assert.equal(
    validateExportRequest({ filename: 'card.svg', mime: 'image/svg+xml', data: SVG_BYTES.toString('base64') }).ext,
    'svg',
  );

  for (const [label, req] of [
    ['null', null],
    ['traversal', pngReq({ filename: '../../.bashrc.png' })],
    ['absolute', pngReq({ filename: '/etc/passwd.png' })],
    ['windows path', pngReq({ filename: 'C:\\x\\card.png' })],
    ['hidden file', pngReq({ filename: '.card.png' })],
    ['dotdot inside', pngReq({ filename: 'a..png' })],
    ['other extension', pngReq({ filename: 'card.html' })],
    ['mime mismatch', pngReq({ mime: 'text/html' })],
    ['empty data', pngReq({ data: '' })],
    ['non-string data', pngReq({ data: 42 })],
    ['bad base64', pngReq({ data: 'not base64!!' })],
    ['not a png', pngReq({ data: Buffer.from('hello world!').toString('base64') })],
    ['svg that is html', { filename: 'card.svg', mime: 'image/svg+xml', data: Buffer.from('<html><script>x</script>').toString('base64') }],
    ['too large', pngReq({ data: 'A'.repeat(12 * 1024 * 1024) })],
  ]) {
    assert.ok(validateExportRequest(req).error, `${label} is rejected`);
  }
});

test('saveExport asks where to save, writes the bytes, and reports cancel and errors', async () => {
  const { saveExportFile } = loadExtension(makeVscode({}).vscode);
  const dir = mkdtempSync(join(tmpdir(), 'agy-export-'));
  try {
    const Uri = { file: (p) => ({ fsPath: p }) };
    const dialogs = [];
    const target = join(dir, 'chosen.png');
    const win = { showSaveDialog: async (opts) => (dialogs.push(opts), { fsPath: target }) };

    const res = await saveExportFile(pngReq(), { window: win, Uri, defaultDir: dir });
    assert.deepEqual(res, { ok: true, path: target });
    assert.deepEqual(readFileSync(target), PNG_BYTES);
    assert.equal(dialogs[0].defaultUri.fsPath, join(dir, 'context-turn-history-20261204-1200.png'));
    assert.deepEqual(dialogs[0].filters, { 'PNG image': ['png'] });

    const canceled = await saveExportFile(pngReq(), { window: { showSaveDialog: async () => undefined }, Uri, defaultDir: dir });
    assert.deepEqual(canceled, { canceled: true });

    let asked = false;
    const invalid = await saveExportFile(pngReq({ filename: '../x.png' }), {
      window: { showSaveDialog: async () => ((asked = true), { fsPath: target }) },
      Uri,
    });
    assert.equal(invalid.error, 'Invalid filename');
    assert.equal(asked, false, 'no dialog for an invalid request');

    const failed = await saveExportFile(pngReq(), {
      window: win,
      Uri,
      defaultDir: dir,
      writeFile: () => {
        throw new Error('disk full');
      },
    });
    assert.deepEqual(failed, { error: 'disk full' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('webview saveExport messages round-trip through the save dialog', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-export-'));
  const { vscode, calls } = makeVscode({ showStatusBar: false });
  const target = join(dir, 'out.png');
  vscode.Uri.file = (p) => ({ fsPath: p });
  vscode.window.showSaveDialog = async () => ({ fsPath: target });
  const live = loadExtension(vscode);
  t.after(() => {
    live.deactivate();
    rmSync(dir, { recursive: true, force: true });
  });
  live.activate({ extensionPath: extDir, extensionUri: { fsPath: extDir }, subscriptions: [], globalState: { get() {}, update: async () => {} } });

  const posted = [];
  let onMessage = null;
  const webview = {
    options: {},
    html: '',
    cspSource: 'x',
    asWebviewUri: (u) => u.fsPath,
    postMessage: async (m) => (posted.push(m), true),
    onDidReceiveMessage: (fn) => ((onMessage = fn), { dispose() {} }),
  };
  calls.views.get('antigravityContextMonitor.view').resolveWebviewView({
    visible: true,
    webview,
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeVisibility: () => ({ dispose() {} }),
  });
  // The page may rasterize data: SVGs and the bridge exposes saveExport.
  assert.match(webview.html, /img-src x data: blob:;/);
  assert.match(webview.html, /saveExport\(payload\)/);

  await onMessage({ type: 'saveExport', reqId: 7, ...pngReq() });
  assert.deepEqual(posted.at(-1), { type: 'saveExportResult', reqId: 7, result: { ok: true, path: target } });
  assert.deepEqual(readFileSync(target), PNG_BYTES);

  await onMessage({ type: 'saveExport', reqId: 8, ...pngReq({ filename: 'x.exe' }) });
  assert.deepEqual(posted.at(-1), { type: 'saveExportResult', reqId: 8, result: { error: 'Invalid filename' } });
});

test('status bar Auto compact alert follows the learned plan, capped at 85% of the window', () => {
  const plan = { target: 300_000, optimum: 300_000, floor: 140_000, lo: 228_000, hi: 434_000 };
  const s = { ...snap(), compactionPlan: plan };
  const auto = view(s, {}, { uiSettings: { 'agy-ctx-compact-at': 'auto' } });
  assert.match(auto.tooltip, /Compact alert: 300\.0K \(Auto · band 228\.0K–434\.0K · estimated, token-weighted\)/);

  // Capped: the band shown is the clamped one, so the target never sits outside it.
  const params = { S: 30_000, D: 2_000, SUMM: 3_000, P: 58 };
  const capped = view({ ...s, compactionPlan: { ...plan, floor: 146_000, params } }, {}, { uiSettings: { 'agy-ctx-limit': '200000', 'agy-ctx-compact-at': 'auto' } });
  const m = capped.tooltip.match(/Compact alert: 170\.0K \(Auto · band (\d+\.\dK)–170\.0K · estimated, token-weighted\)/);
  assert.ok(m, capped.tooltip);
  assert.ok(parseFloat(m[1]) > 146 && parseFloat(m[1]) < 170, m[1]);

  // No plan yet → no alert.
  assert.doesNotMatch(view(snap(), {}, { uiSettings: { 'agy-ctx-compact-at': 'auto' } }).tooltip, /Compact alert/);
});

test('status bar never says a below-floor window is ready to compact', () => {
  // 128K window: the 85% cap (108.8K) sits below a 113K floor.
  const plan = { target: 243_000, optimum: 243_000, floor: 113_000, lo: 184_000, hi: 351_000, params: { S: 30_000, D: 1_500, SUMM: 3_000, P: 55, source: 'prior' } };
  const s = { ...snap({ currentContext: 110_000 }), compactionPlan: plan };
  const v = view(s, { warnAtPercent: 95 }, { uiSettings: { 'agy-ctx-limit': '128000', 'agy-ctx-compact-at': 'auto' } });
  assert.doesNotMatch(v.tooltip, /reached/);
  assert.match(v.tooltip, /Compact alert: 108\.8K \(Auto · safety cap: window below the ~113\.0K floor, compacting costs more than it saves\) — \*\*at cap\*\*/);
  assert.equal(v.warning, false, 'reaching the safety cap is not a compact warning');

  // Growing toward the cap: count down to full, and don't warn about compacting.
  const growth = { turnsSinceCompact: 6, models: [{ modelName: 'Gemini 4 Hydrogen', contextTokens: 100_000, perTurn: 5_000, sampleTurns: 5 }] };
  const near = view({ ...snap({ currentContext: 100_000, growth }), compactionPlan: plan }, { warnAtPercent: 95 }, { uiSettings: { 'agy-ctx-limit': '128000', 'agy-ctx-compact-at': 'auto' } });
  assert.match(near.tooltip, /~6 turns to full at \+5\.0K\/turn/);
  assert.doesNotMatch(near.tooltip, /turns to compact/);
  assert.equal(near.warning, false);
});

test('the extension\'s clampCompactionPlan matches the parser\'s', async () => {
  const { clampCompactionPlan: parserClamp, planCompaction } = await import('../sidecars/context_monitor/parser.mjs');
  const { clampCompactionPlan } = ext;
  const plan = planCompaction({ S: 30_000, D: 2_000, SUMM: 3_000, P: 58 });
  for (const limit of [0, 128_000, 150_000, 200_000, 360_000, 1_000_000]) {
    assert.deepEqual(clampCompactionPlan(plan, limit), parserClamp(plan, limit), String(limit));
  }
  const priced = planCompaction({ S: 30_000, D: 2_000, SUMM: 3_000, P: 58 }, { pricing: { input: 4, cachedInput: 0.4, output: 20 } });
  for (const limit of [128_000, 200_000, 360_000, 420_000, 1_000_000]) {
    assert.deepEqual(clampCompactionPlan(priced, limit), parserClamp(priced, limit), `priced ${limit}`);
  }
  const edge = planCompaction({ S: 30_000, D: 1_496, SUMM: 3_000, P: 55 });
  const bare = { target: 243_000, lo: 184_000, hi: 351_000, floor: 113_000 };
  for (const [p, limit] of [[edge, 132_000], [bare, 200_000]]) {
    assert.deepEqual(clampCompactionPlan(p, limit), parserClamp(p, limit));
  }
});

test('panel, status bar, hooks and CLI resolve the same Auto limit', async () => {
  const { hooks } = await bootApp();
  const cases = [
    { modelContextLimit: 1_000_000, autoCompactLimit: 512_000, currentContext: 240_000 },
    { modelContextLimit: 1_000_000, autoCompactLimit: 512_000, currentContext: 520_000 },
    { modelContextLimit: 1_000_000, autoCompactLimit: 512_000, currentContext: 563_000 },
    { modelContextLimit: 1_000_000, autoCompactLimit: 512_000, currentContext: 600_000 },
    { modelContextLimit: 1_000_000, autoCompactLimit: 512_000, currentContext: 100_000, cache: { peakContext: 700_000 } },
    { modelContextLimit: 200_000, autoCompactLimit: null, currentContext: 150_000 },
    { modelContextLimit: 200_000, autoCompactLimit: null, currentContext: 230_000 },
    { modelContextLimit: 1_000_000, autoCompactLimit: null, currentContext: 1_500_000 },
    {},
  ];
  const expected = [512_000, 512_000, 512_000, 1_000_000, 1_000_000, 200_000, 256_000, 2_000_000, 200_000];
  cases.forEach((snap, i) => {
    const label = JSON.stringify(snap);
    assert.equal(effectiveContextLimit(snap), expected[i], `parser (hooks, CLI): ${label}`);
    assert.equal(hooks.resolveAutoLimit(snap), expected[i], `panel: ${label}`);
    assert.equal(ext.resolveAutoLimit(snap), expected[i], `status bar: ${label}`);
  });
});
