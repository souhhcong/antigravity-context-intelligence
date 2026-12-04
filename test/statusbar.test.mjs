import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extDir } from './helpers/zip.mjs';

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
  const calls = { statusBar: null, configListeners: [] };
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
      registerWebviewViewProvider: () => disposable,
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
      '**Antigravity Context & Cache Monitor** *(pinned)*',
      'Session: `Port it to Windows`',
      'Model: Gemini 4 Hydrogen',
      'Context: **240.0K / 1M** (24%)',
      'Cache: **92%** · Turns: **12**',
      'Cache TTL: ~5m learned (9 gaps) · warm · ~3:20 left',
      'Cache drops: **2×** · 180.0K re-prefilled · last: turn 7, TTL expired after 7m',
      '*Click to open Context Monitor*',
    ].join('\n\n'),
  );

  assert.match(view(snap({ cache: { ttl: { source: 'prior', sampleCount: 1 } } })).tooltip, /Cache TTL: default ~5m \(learning, 1 gap\) · warm/);
  assert.match(view(snap({ cache: { ttl: { source: 'lower-bound', ttlMs: 700_000, longestWarmMs: 600_000, sampleCount: 4 }, lastTurnMs: NOW - 800_000 } })).tooltip, /Cache TTL: ≥ 10m \(no cold miss yet\) · cold · 13m 20s idle/);
  assert.match(view(snap({ cache: { compacted: true } })).tooltip, /Cache TTL: .* · reset after compact/);
  assert.doesNotMatch(view(snap()).tooltip, /Cache drops/);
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
  const growth = { perTurn: 30_000, sampleTurns: 5, turnsSinceCompact: 6 };
  const fast = snap({ currentContext: 920_000, growth });
  const fastView = view(fast, { warnAtPercent: 99 });
  assert.equal(fastView.warning, true);
  assert.match(fastView.tooltip, /~3 turns to full at \+30\.0K\/turn/);

  // Further away: shown in the tooltip, no warning.
  const slow = view(snap({ growth }), {});
  assert.equal(slow.warning, false);
  assert.match(slow.tooltip, /\(24%\) · ~26 turns to full at \+30\.0K\/turn/);

  // Not enough turns since the last compaction → no estimate.
  assert.doesNotMatch(view(snap({ growth: { ...growth, turnsSinceCompact: 2 } })).tooltip, /turns to full/);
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
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  live.activate({ extensionPath: extDir, extensionUri: { fsPath: extDir }, subscriptions: [] });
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

  // Raise the threshold and opt in to the cache indicator.
  config.warnAtPercent = 95;
  config.showCacheIndicator = true;
  for (const fn of calls.configListeners) fn({ affectsConfiguration: (s) => s === 'antigravityContextMonitor' });
  await waitFor(() => calls.statusBar.text.includes('$(database)'), 'cache indicator');
  assert.match(calls.statusBar.text, /^\$\(pulse\) 87% · 870\.0K\/1M · \$\(database\) 4:\d\d$/);
  assert.equal(calls.statusBar.backgroundColor, undefined);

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
