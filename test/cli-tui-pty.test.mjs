// Real-terminal tests for the CLI TUI: `node cli/tui.mjs` runs in a
// pseudo-terminal, its output goes through a headless xterm, and each test
// asserts on the visible screen. This covers the interactive loop that the
// unit tests can't reach: alternate screen, raw-mode keys, resize, signals,
// polling and saving settings.
//
// Needs the dev dependencies (`npm ci`); skipped without them and on Windows
// (ConPTY support can come later).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadPtyDeps, PtyScreen } from './helpers/pty-terminal.mjs';
import { makeSampleHome, plannerStep, SAMPLE_CONV_A, SAMPLE_CONV_B } from './helpers/tui-samples.mjs';
import { repoDir } from './helpers/zip.mjs';

const deps = process.platform === 'win32' ? null : await loadPtyDeps();
const skip = process.platform === 'win32' ? 'ConPTY is not covered yet' : deps ? false : 'run `npm ci` for @lydell/node-pty and @xterm/headless';
if (skip && process.env.TUI_E2E_REQUIRED === '1') {
  // The CI job for this suite must never pass by skipping it.
  throw new Error(`TUI e2e required but skipped: ${skip}`);
}
const TUI = join(repoDir, 'cli', 'tui.mjs');

/**
 * Starts the TUI in a fresh HOME holding two sessions: "Refactor the parser"
 * (newest, so Auto follows it, two turns) and "Older docs session".
 * @param {import('node:test').TestContext} t
 * @param {{ args?: string[], cols?: number, rows?: number }} [opts]
 */
async function startTui(t, { args = [], cols = 100, rows = 30 } = {}) {
  const sample = makeSampleHome();
  const now = Date.now();
  sample.writeSession(SAMPLE_CONV_B, 'Older docs session', [plannerStep(1, now - 600_000, { input: 8_000, cached: 0 })]);
  sample.writeSession(SAMPLE_CONV_A, 'Refactor the parser', [
    plannerStep(1, now - 60_000, { input: 15_000, cached: 5_000 }),
    plannerStep(2, now - 30_000, { input: 25_000, cached: 15_000 }),
  ]);

  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env, ...sample.env, TERM: 'xterm-256color' };
  // The TUI must read only the sample HOME, never config overrides from the
  // environment running the tests.
  for (const key of ['AGY_CTX_CLI_CONFIG', 'AGY_CTX_BETA_CONFIG', 'AGY_CTX_CLI_BEACON', 'NO_COLOR']) delete env[key];

  const screen = new PtyScreen(/** @type {NonNullable<typeof deps>} */ (deps), {
    file: process.execPath,
    args: [TUI, '--interval', '250', ...args],
    env,
    cwd: sample.home,
    cols,
    rows,
  });
  t.after(async () => {
    await screen.dispose();
    sample.cleanup();
  });
  // The first frame can reach the terminal in several chunks: wait for its
  // header and its footer (the last row), not just the first line.
  await screen.waitFor(() => screen.lines()[0].includes('Refactor the parser') && /1-4 tabs/.test(screen.lines().at(-1) ?? ''), {
    what: 'the first full frame',
  });
  return { screen, sample };
}

/** @param {PtyScreen} screen */
function assertRestored(screen) {
  assert.equal(screen.bufferType, 'normal', `expected the normal screen back\n${screen.describe()}`);
  assert.equal(screen.cursorHidden, false, 'expected the cursor to be shown again');
}

test('tui pty: starts on the alternate screen with the cursor hidden', { skip }, async (t) => {
  const { screen } = await startTui(t);
  assert.equal(screen.bufferType, 'alternate');
  assert.equal(screen.cursorHidden, true);
  const lines = screen.lines();
  assert.match(lines[0], /^Context Intelligence \[AUTO\] · Gemini 4 Hydrogen · Refactor the parser/);
  assert.match(lines[1], /\[1 Overview\]/);
  assert.match(lines.at(-1) ?? '', /q quit/);
});

test('tui pty: number keys, Tab and Shift-Tab switch tabs in raw mode', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('2');
  await screen.waitForText('[2 History (2)]');
  await screen.waitForText('Turn history');
  screen.write('3');
  await screen.waitForText('[3 Cache]');
  screen.write('4');
  await screen.waitForText('[4 Settings]');
  await screen.waitForText('Display settings');
  screen.write('\t'); // Tab wraps from Settings to Overview
  await screen.waitForText('[1 Overview]');
  screen.write('\x1b[Z'); // Shift-Tab wraps back to Settings
  await screen.waitForText('[4 Settings]');
  // Keys are not echoed: the raw byte never shows up on screen.
  assert.doesNotMatch(screen.text(), /\^\[|\[Z/);
});

test('tui pty: c reads the cost of all sessions and shows the total', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('c');
  await screen.waitForText('Last 14 days');
  screen.write('\x1b');
  await screen.waitForText('[1 Overview]');
});

test('tui pty: q quits and restores the screen and cursor', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('q');
  const exit = await screen.waitForExit();
  assert.deepEqual({ code: exit.exitCode, signal: exit.signal || 0 }, { code: 0, signal: 0 }, 'expected a clean exit, not death by signal');
  assertRestored(screen);
});

test('tui pty: Ctrl-C quits and restores the screen and cursor', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('\x03');
  const exit = await screen.waitForExit();
  assert.deepEqual({ code: exit.exitCode, signal: exit.signal || 0 }, { code: 0, signal: 0 }, 'expected a clean exit, not death by signal');
  assertRestored(screen);
});

test('tui pty: Ctrl-C quits even with the help overlay open', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('?');
  await screen.waitForText('Keybindings');
  screen.write('\x03');
  const exit = await screen.waitForExit();
  assert.deepEqual({ code: exit.exitCode, signal: exit.signal || 0 }, { code: 0, signal: 0 }, 'expected a clean exit, not death by signal');
  assertRestored(screen);
});

test('tui pty: SIGTERM restores the screen and cursor', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.kill('SIGTERM');
  const exit = await screen.waitForExit();
  assert.deepEqual({ code: exit.exitCode, signal: exit.signal || 0 }, { code: 0, signal: 0 }, 'expected a clean exit, not death by signal');
  assertRestored(screen);
});

test('tui pty: SIGINT (Ctrl-C from outside raw mode) restores the screen and cursor', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.kill('SIGINT');
  const exit = await screen.waitForExit();
  assert.deepEqual({ code: exit.exitCode, signal: exit.signal || 0 }, { code: 0, signal: 0 }, 'expected a clean exit, not death by signal');
  assertRestored(screen);
});

/**
 * Waits for a full frame at the screen's current size: the divider under the
 * tabs spans exactly the width and the footer sits on the last row.
 * @param {PtyScreen} screen
 */
async function waitForFrameAtSize(screen) {
  const divider = '─'.repeat(screen.cols);
  await screen.waitFor(
    () => {
      const lines = screen.lines();
      return lines[2] === divider && lines[screen.rows - 2] === divider && /^(\S.*· )?1-4 tabs/.test(lines[screen.rows - 1]);
    },
    { what: `a ${screen.cols}x${screen.rows} frame` },
  );
  assert.deepEqual(screen.wrappedRows(), [], `a line was wider than ${screen.cols} columns\n${screen.describe()}`);
}

test('tui pty: redraws to fit after shrinking the terminal', { skip }, async (t) => {
  const { screen } = await startTui(t, { cols: 100, rows: 30 });
  await waitForFrameAtSize(screen);
  screen.resize(50, 14);
  await waitForFrameAtSize(screen);
  assert.match(screen.lines()[0], /^Context \[AUTO\]/, 'narrow header drops "Intelligence"');
});

test('tui pty: redraws to fill after growing the terminal', { skip }, async (t) => {
  const { screen } = await startTui(t, { cols: 60, rows: 16 });
  await waitForFrameAtSize(screen);
  screen.resize(140, 45);
  await waitForFrameAtSize(screen);
  assert.match(screen.lines()[0], /^Context Intelligence \[AUTO\]/);
});

test('tui pty: shows the compact view below 30x12 and the full frame again after', { skip }, async (t) => {
  const { screen } = await startTui(t, { cols: 80, rows: 24 });
  screen.resize(26, 8);
  await screen.waitForText('Resize >= 30x12');
  assert.deepEqual(screen.wrappedRows(), []);
  screen.resize(80, 24);
  await waitForFrameAtSize(screen);
});

test('tui pty: a turn appended to the transcript shows up on the next poll', { skip }, async (t) => {
  const { screen, sample } = await startTui(t);
  await screen.waitForText('2 History (2)');
  sample.appendSteps(SAMPLE_CONV_A, [plannerStep(3, Date.now(), { input: 90_000, cached: 40_000 })]);
  await screen.waitForText('2 History (3)');
  await screen.waitForText('130K /');
});

test('tui pty: the session picker pins another session', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('s');
  await screen.waitForText('Select Session');
  await screen.waitForText('Older docs session');
  // Rows: Auto, Refactor the parser (newest), Older docs session. Down, Down,
  // Enter in a single write, as a fast typist or a paste delivers them.
  screen.write('\x1b[B\x1b[B\r');
  await screen.waitFor(() => /^Context Intelligence \[PIN\].*Older docs session/.test(screen.lines()[0]), {
    what: 'the header to show the pinned session',
  });
  await screen.waitForText('Pinned Older docs session');
});

test('tui pty: an arrow key split across two reads still moves the session picker', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('s');
  await screen.waitForText('Select Session');
  await screen.waitForText('Older docs session');
  // A slow link can deliver Down as `ESC [` and then `B`. The pause makes the
  // TUI read them separately (it is well under the TUI's 500 ms wait for the
  // rest of a partial sequence); the `ESC` must not close the picker.
  for (let i = 0; i < 2; i += 1) {
    screen.write('\x1b[');
    await delay(100);
    screen.write('B');
  }
  await screen.waitFor(() => /▸.*Older docs session/.test(screen.text()), { what: 'the picker cursor on "Older docs session"' });
  screen.write('\r');
  await screen.waitFor(() => /^Context Intelligence \[PIN\].*Older docs session/.test(screen.lines()[0]), {
    what: 'the header to show the pinned session',
  });
});

test('tui pty: a lone Escape still closes the session picker', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('s');
  await screen.waitForText('Select Session');
  screen.write('\x1b');
  await screen.waitFor(() => !screen.text().includes('Select Session'), { what: 'the picker to close' });
});

test('tui pty: Meta+q (ESC q) is ignored instead of quitting', { skip }, async (t) => {
  const { screen } = await startTui(t);
  screen.write('\x1bq');
  // Keys are handled in order, so once '2' has switched tabs, Meta+q is done.
  screen.write('2');
  await screen.waitForText('[2 History (2)]');
  assert.equal(screen.exit, null, 'Meta+q must not quit the TUI');
  assert.equal(screen.bufferType, 'alternate');
});

test('tui pty: F13 sent as SS3 with a modifier (ESC O 2 P) does not switch tabs', { skip }, async (t) => {
  const { screen } = await startTui(t);
  // konsole and xterm-xf86-v44 terminfo send F13 as `ESC O 2 P`; the 2 is a
  // modifier, not the History key. Send it in one read, then split after the
  // digit, as a slow link can deliver it.
  screen.write('\x1bO2P');
  screen.write('\x1bO2');
  await delay(100);
  screen.write('P');
  // Keys are handled in order, so once the help overlay is up both F13s are done.
  screen.write('?');
  await screen.waitForText('Keybindings');
  assert.match(screen.lines()[1], /\[1 Overview\]/, `F13 must leave Overview active\n${screen.describe()}`);
  assert.doesNotMatch(screen.output, /Turn history/, 'History was never drawn');
});

test('tui pty: Meta+Space on a beta feature leaves it and the saved settings unchanged', { skip }, async (t) => {
  const { screen, sample } = await startTui(t);
  screen.write('4');
  await screen.waitForText('Display settings');
  screen.write('\x1b[B\x1b[B\x1b[B'); // Ceiling, Compact alert, Cache TTL, then Compaction nudge
  await screen.waitForText(/▸ \[ \] Compaction nudge/);
  screen.write('\x1b '); // Meta+Space
  screen.write('\x1b[B'); // Down, so the screen shows Meta+Space has been handled
  await screen.waitForText(/▸ \[ \] Duplicate read guard/);
  assert.match(screen.text(), /\[ \] Compaction nudge/);
  assert.equal(existsSync(sample.betaConfigFile), false, 'nothing may be saved');

  // The same row does toggle with a plain Space.
  screen.write('\x1b[A ');
  await screen.waitForText(/▸ \[x\] Compaction nudge/);
  assert.equal(JSON.parse(readFileSync(sample.betaConfigFile, 'utf8')).compactionNudge, true);
});

test('tui pty: settings changes are saved to the shared config files', { skip }, async (t) => {
  const { screen, sample } = await startTui(t);
  screen.write('4');
  await screen.waitForText('Display settings');

  screen.write('\x1b[C'); // Right on "Context ceiling": Auto -> 128K
  await screen.waitForText('Ceiling: 128K');
  assert.equal(JSON.parse(readFileSync(sample.cliConfigFile, 'utf8')).limit, '128000');

  screen.write('\x1b[B'); // Compact alert
  screen.write('\x1b[D'); // Left cycles backwards: Auto -> 85%
  await screen.waitForText('Compact alert: 85%');
  assert.equal(JSON.parse(readFileSync(sample.cliConfigFile, 'utf8')).compactAt, 'pct:85');

  screen.write('\x1b[B\x1b[B'); // Cache TTL, then the first beta feature, in one read
  screen.write(' ');
  await screen.waitForText(/Compaction nudge: ON/);
  assert.equal(JSON.parse(readFileSync(sample.betaConfigFile, 'utf8')).compactionNudge, true);
});
