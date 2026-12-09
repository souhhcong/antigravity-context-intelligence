// launch-tui.mjs against fake `tmux` and `osascript` binaries placed first on
// PATH: each fake records the arguments it receives, so the tests check the
// exact command lines without opening a real pane or window. Opening a real
// terminal app stays a manual check. POSIX only (the fakes are sh scripts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DEFAULT_TUI_PATH, launchTui } from '../cli/launch-tui.mjs';
import { SAMPLE_CONV_A } from './helpers/tui-samples.mjs';
import { repoDir } from './helpers/zip.mjs';

const skip = process.platform === 'win32' ? 'fake binaries are sh scripts' : false;
const LAUNCHER = join(repoDir, 'cli', 'launch-tui.mjs');
const ARG_SEP = '\x1f';
const CALL_SEP = '\x1e\n';
/** Terminal and multiplexer markers launch-tui reads; cleared so the host terminal can't leak in. */
const HOST_MARKERS = ['TMUX', 'TMUX_PANE', 'ZELLIJ', 'WEZTERM_PANE', 'KITTY_WINDOW_ID', 'TERM_PROGRAM'];

/**
 * A directory of fake binaries. Each one appends `name<US>arg1<US>arg2…<RS>\n`
 * to a shared log, prints `stdout` for matching subcommands and exits with
 * the given status.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, { status?: number, replies?: Record<string, string> }>} fakes
 *   replies: first argument -> text to print
 */
function makeFakeBin(t, fakes) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-fake-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls.log');
  for (const [name, { status = 0, replies = {} }] of Object.entries(fakes)) {
    const cases = Object.entries(replies)
      .map(([sub, text]) => `  ${sub}) printf '%s\\n' '${text}' ;;`)
      .join('\n');
    const script = [
      '#!/bin/sh',
      `{ printf '%s' '${name}'; for a in "$@"; do printf '${ARG_SEP}%s' "$a"; done; printf '${CALL_SEP.replace('\n', '\\n')}'; } >> '${log}'`,
      cases ? `case "$1" in\n${cases}\nesac` : '',
      `exit ${status}`,
      '',
    ].join('\n');
    const file = join(dir, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
  }
  return {
    dir,
    /** @returns {string[][]} each call as [name, ...args] */
    calls() {
      if (!existsSync(log)) return [];
      return readFileSync(log, 'utf8')
        .split(CALL_SEP)
        .filter(Boolean)
        .map((rec) => rec.split(ARG_SEP));
    },
  };
}

/** @param {string} fakeDir @param {Record<string, string>} [extra] */
function launcherEnv(fakeDir, extra = {}) {
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env, PATH: `${fakeDir}${delimiter}${process.env.PATH}` };
  for (const key of HOST_MARKERS) delete env[key];
  return { ...env, ...extra };
}

/**
 * Runs launch-tui.mjs with stdin and stdout as pipes, as the hook runs it.
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 */
function runLauncher(args, env) {
  return spawnSync(process.execPath, [LAUNCHER, ...args], { encoding: 'utf8', env, timeout: 10_000 });
}

/**
 * Waits for a condition on the fake log; the tmux popup is spawned detached,
 * so its call can land after the launcher has exited.
 * @param {() => boolean} check
 */
async function eventually(check, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the fake binary to be called');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const TMUX_OK = { replies: { 'list-commands': 'display-popup (popup) [-BCE] [-c target-client]', 'display-message': '/dev/ttys042' } };

test('launch-tui in tmux opens a popup on the attached client with the TUI command', { skip }, async (t) => {
  const fake = makeFakeBin(t, { tmux: TMUX_OK });
  const res = runLauncher(['--conversation', SAMPLE_CONV_A, '--tab', 'cache'], launcherEnv(fake.dir, { TMUX: '/tmp/tmux-1/default,1,0' }));
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'Opened Context Intelligence TUI in tmux popup.\n');

  await eventually(() => fake.calls().some((c) => c[1] === 'display-popup'));
  assert.deepEqual(fake.calls(), [
    ['tmux', 'list-commands', 'display-popup'],
    ['tmux', 'display-message', '-p', '#{client_tty}'],
    ['tmux', 'display-popup', '-c', '/dev/ttys042', '-E', '-w', '85%', '-h', '85%', process.execPath, DEFAULT_TUI_PATH, '--conversation', SAMPLE_CONV_A, '--tab', 'cache'],
  ]);
});

test('launch-tui --split in tmux opens a side pane instead of a popup', { skip }, (t) => {
  const fake = makeFakeBin(t, { tmux: TMUX_OK });
  const res = runLauncher(['--split', '--tab', 'history'], launcherEnv(fake.dir, { TMUX: '/tmp/tmux-1/default,1,0' }));
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'Opened Context Intelligence TUI in tmux split pane.\n');
  assert.deepEqual(fake.calls(), [['tmux', 'split-window', '-h', '-p', '40', process.execPath, DEFAULT_TUI_PATH, '--tab', 'history']]);
});

test('launch-tui falls back to printing the command when tmux has no display-popup', { skip }, (t) => {
  const fake = makeFakeBin(t, { tmux: { status: 1 } });
  const res = runLauncher([], launcherEnv(fake.dir, { TMUX: '/tmp/tmux-1/default,1,0' }));
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^Run in another terminal pane:\n.*tui\.mjs'\n$/);
  assert.deepEqual(fake.calls(), [['tmux', 'list-commands', 'display-popup']]);
});

test('launch-tui falls back to printing the command when no tmux client is attached', { skip }, (t) => {
  const fake = makeFakeBin(t, { tmux: { replies: { 'list-commands': 'display-popup' } } });
  const res = runLauncher([], launcherEnv(fake.dir, { TMUX: '/tmp/tmux-1/default,1,0' }));
  assert.match(res.stdout, /^Run in another terminal pane:/);
  assert.deepEqual(
    fake.calls().map((c) => c[1]),
    ['list-commands', 'display-message'],
    'never runs display-popup, which would block without a client',
  );
});

// On macOS too: without TERM_PROGRAM there is no terminal app to script.
test('launch-tui with no multiplexer, no terminal app and no TTY prints a command to copy', { skip }, (t) => {
  const fake = makeFakeBin(t, { tmux: TMUX_OK, osascript: {} });
  const res = runLauncher(['-c', SAMPLE_CONV_A, '-d', '/data/My Dir'], launcherEnv(fake.dir));
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    res.stdout,
    `Run in another terminal pane:\n'${process.execPath}' '${DEFAULT_TUI_PATH}' '--conversation' '${SAMPLE_CONV_A}' '--app-data-dir' '/data/My Dir'\n`,
  );
  assert.deepEqual(fake.calls(), []);
});

/**
 * Turns the string inside AppleScript's `do script "…"` back into the argv
 * the shell would run it with.
 * @param {string} appleScript
 * @param {RegExp} pattern captures the escaped command
 */
function argvFromAppleScript(appleScript, pattern) {
  const m = pattern.exec(appleScript);
  assert.ok(m, `unexpected AppleScript: ${appleScript}`);
  const shellCmd = m[1].replace(/\\(["\\])/g, '$1');
  const res = spawnSync('/bin/sh', ['-c', `set -- ${shellCmd}; printf '%s\\0' "$@"`], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.split('\0').slice(0, -1);
}

// Terminal.app and iTerm2 are only picked on macOS, so these call launchTui
// with platform 'darwin'; the real spawnSync still finds the fake osascript on PATH.
const TRICKY_DIR = `/tmp/It's a "data" dir\\x`;

test('launch-tui in Terminal.app runs osascript with a shell-safe do script', { skip }, (t) => {
  const fake = makeFakeBin(t, { osascript: {} });
  const res = launchTui({
    conversationId: SAMPLE_CONV_A,
    appDataDir: TRICKY_DIR,
    platform: 'darwin',
    isTty: false,
    env: launcherEnv(fake.dir, { TERM_PROGRAM: 'Apple_Terminal' }),
  });
  assert.equal(res.launched, true);
  assert.equal(res.method, 'terminal-app');
  const calls = fake.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['osascript', '-e']);
  const argv = argvFromAppleScript(calls[0][2], /^tell application "Terminal" to do script "(.*)"$/s);
  assert.deepEqual(argv, [process.execPath, DEFAULT_TUI_PATH, '--conversation', SAMPLE_CONV_A, '--app-data-dir', TRICKY_DIR]);
});

test('launch-tui in iTerm2 splits the current session with the same command', { skip }, (t) => {
  const fake = makeFakeBin(t, { osascript: {} });
  const res = launchTui({
    tab: 'settings',
    appDataDir: TRICKY_DIR,
    platform: 'darwin',
    isTty: false,
    env: launcherEnv(fake.dir, { TERM_PROGRAM: 'iTerm.app' }),
  });
  assert.equal(res.method, 'iterm2');
  const [call] = fake.calls();
  const argv = argvFromAppleScript(
    call[2],
    /^tell application "iTerm2" to tell current session of current window to split vertically with default profile command "(.*)"$/s,
  );
  assert.deepEqual(argv, [process.execPath, DEFAULT_TUI_PATH, '--app-data-dir', TRICKY_DIR, '--tab', 'settings']);
});

test('launch-tui reports not launched when osascript fails', { skip }, (t) => {
  const fake = makeFakeBin(t, { osascript: { status: 1 } });
  const res = launchTui({ platform: 'darwin', isTty: false, env: launcherEnv(fake.dir, { TERM_PROGRAM: 'Apple_Terminal' }) });
  assert.deepEqual({ launched: res.launched, method: res.method }, { launched: false, method: 'none' });
  assert.match(res.command, /tui\.mjs'$/);
  assert.equal(fake.calls().length, 1);
});

test('launch-tui --help prints usage and an unknown flag exits 2', { skip }, (t) => {
  const fake = makeFakeBin(t, {});
  const help = runLauncher(['--help'], launcherEnv(fake.dir));
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: launch-tui\.mjs/);
  const bad = runLauncher(['--bogus'], launcherEnv(fake.dir));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown argument: --bogus/);
});
