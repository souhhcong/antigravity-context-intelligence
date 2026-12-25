// Golden frames for the CLI TUI: every tab and overlay rendered at three
// terminal sizes and compared with a checked-in text file under
// test/golden/tui/. A layout change shows up as a plain-text diff in review.
//
// Update the files after an intended change with either of:
//   UPDATE_GOLDEN=1 node --test test/cli-tui-golden.test.mjs
//   node test/cli-tui-golden.test.mjs --update
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInitialState, renderFrame } from '../cli/tui.mjs';
import { stripAnsi, visibleLen } from '../cli/shared.mjs';
import { setCachedAccountUsage } from '../sidecars/context_monitor/parser/quota.mjs';
import { FIXED_NOW_MS, SAMPLE_CONV_C, sampleSessions, sampleSnapshot, sampleSpending } from './helpers/tui-samples.mjs';
import { repoDir } from './helpers/zip.mjs';

const GOLDEN_DIR = join(repoDir, 'test', 'golden', 'tui');
const UPDATE = process.env.UPDATE_GOLDEN === '1' || process.argv.includes('--update');
const SIZES = [
  [40, 12],
  [80, 24],
  [120, 40],
];

// The Overview's quota row reads a module-level account-usage cache; keep it
// empty so the frame only depends on the sample snapshot.
setCachedAccountUsage(null);

/**
 * @param {{ color?: boolean, tab?: string, withData?: boolean }} [opts]
 */
function sampleState({ color = false, tab = 'overview', withData = true } = {}) {
  const state = createInitialState({ color, tab });
  if (withData) {
    state.rawSnapshot = sampleSnapshot();
    state.snapshot = state.rawSnapshot;
    state.resolvedConvId = state.snapshot.conversationId;
    state.sessionTitle = 'Refactor CLI telemetry';
    state.followSource = 'beacon-cwd';
  }
  state.sessions = sampleSessions();
  return state;
}

/** Shows escape sequences as `⎋[…m` so a colored frame stays readable text. */
function visibleEscapes(line) {
  return line.replaceAll('\x1b', '⎋');
}

/**
 * Renders one frame, checks it fits the terminal, and compares it with
 * test/golden/tui/<name>.txt (written instead when updating).
 * @param {ReturnType<typeof sampleState>} state
 * @param {number} cols
 * @param {number} rows
 * @param {string} name
 * @param {{ color?: boolean }} [opts]
 */
function assertGolden(state, cols, rows, name, { color = false } = {}) {
  const lines = renderFrame(state, cols, rows, { nowMs: FIXED_NOW_MS });
  assert.equal(lines.length, rows, `${name}: expected ${rows} rows`);
  lines.forEach((line, i) => {
    assert.ok(visibleLen(line) <= cols, `${name}: row ${i + 1} is ${visibleLen(line)} cells wide, terminal is ${cols}`);
  });

  // Trailing padding is invisible and editors strip it, so it is dropped here;
  // the width check above still covers it.
  const text = lines.map((l) => (color ? visibleEscapes(l) : stripAnsi(l)).trimEnd()).join('\n') + '\n';
  const file = join(GOLDEN_DIR, `${name}.txt`);
  if (UPDATE || !existsSync(file)) {
    if (!UPDATE && process.env.CI) assert.fail(`missing golden file ${file}; run with UPDATE_GOLDEN=1 and commit it`);
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(file, text);
    return;
  }
  const expected = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(text, expected, `${name} differs from test/golden/tui/${name}.txt (UPDATE_GOLDEN=1 to accept)`);
}

/** Each case sets up one screen: a tab, an overlay, or a tab in a non-default state. */
const CASES = [
  { name: 'overview', setup: (s) => (s.tab = 'overview') },
  {
    name: 'overview-expanded',
    setup: (s) => {
      s.tab = 'overview';
      s.wasteExpanded = true;
      s.subagentsExpanded = true;
    },
  },
  { name: 'history', setup: (s) => (s.tab = 'history') },
  {
    name: 'history-orchestrator-first-turn',
    setup: (s) => {
      s.tab = 'history';
      s.historyModelFilter = 'Orchestrator';
      s.selectedTurnIdx = 0;
    },
  },
  { name: 'cache', setup: (s) => (s.tab = 'cache') },
  {
    name: 'cache-model2-bin1',
    setup: (s) => {
      s.tab = 'cache';
      s.cacheModelIdx = 1;
      s.selectedBinIdx = 1;
    },
  },
  { name: 'settings', setup: (s) => (s.tab = 'settings') },
  {
    name: 'settings-beta-cursor',
    setup: (s) => {
      s.tab = 'settings';
      s.settingsCursor = 4;
      s.cliConfig = { limit: '200000', compactAt: 'pct:80', ttl: '3600000' };
      s.betaConfig = { compactionNudge: true, duplicateReadGuard: true };
      s.statusFlash = 'Compact alert: 80%';
    },
  },
  {
    name: 'overlay-sessions',
    setup: (s) => {
      s.overlay = 'sessions';
      s.sessionCursor = 3;
      s.pinnedConvId = SAMPLE_CONV_C;
      s.followSource = 'pinned';
    },
  },
  {
    name: 'overlay-cost',
    setup: (s) => {
      s.overlay = 'cost';
      s.spending = sampleSpending();
    },
  },
  {
    name: 'overlay-cost-day',
    setup: (s) => {
      s.overlay = 'cost';
      s.spending = sampleSpending();
      s.costDay = 13;
      s.costCursor = 1;
    },
  },
  { name: 'overlay-help', setup: (s) => (s.overlay = 'help') },
];

for (const [cols, rows] of SIZES) {
  for (const { name, setup } of CASES) {
    test(`golden ${name} at ${cols}x${rows}`, () => {
      const state = sampleState();
      setup(state);
      assertGolden(state, cols, rows, `${name}.${cols}x${rows}`);
    });
  }
}

test('golden waiting screen when no session has data, at 80x24', () => {
  const state = sampleState({ withData: false });
  assertGolden(state, 80, 24, 'waiting.80x24');
});

test('golden compact fallback below the 30x12 minimum', () => {
  assertGolden(sampleState(), 28, 6, 'compact.28x6');
  assertGolden(sampleState({ withData: false }), 28, 6, 'compact-waiting.28x6');
});

for (const tab of ['overview', 'history', 'cache', 'settings']) {
  test(`golden colored ${tab} at 80x24`, () => {
    const state = sampleState({ color: true, tab });
    assertGolden(state, 80, 24, `color-${tab}.80x24`, { color: true });
  });
}
