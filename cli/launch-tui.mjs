#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ID_RE } from '../sidecars/context_monitor/parser.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TUI_PATH = join(__dirname, 'tui.mjs');
const VALID_TABS = new Set(['overview', 'history', 'cache', 'settings']);

export function shellQuote(str) {
  return `'${String(str ?? '').replace(/'/g, "'\\''")}'`;
}

export function winQuote(str) {
  const s = String(str ?? '');
  if (!/[\s"&|<>^%]/.test(s)) return s;
  return `"${s.replace(/"/g, '\\"')}"`;
}

export function psQuote(str) {
  return `'${String(str ?? '').replace(/'/g, "''")}'`;
}

export function formatPowerShellCommand(execArgs) {
  return `& ${execArgs.map(psQuote).join(' ')}`;
}

export function formatCmdCommand(execArgs) {
  return execArgs.map(winQuote).join(' ');
}

export function formatLaunchCommand(execArgs, platform = process.platform) {
  if (platform === 'win32') {
    return `PowerShell: ${formatPowerShellCommand(execArgs)}\ncmd.exe:    ${formatCmdCommand(execArgs)}`;
  }
  return execArgs.map(shellQuote).join(' ');
}

export function escapeAppleScript(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function buildTuiArgs({ conversationId = '', appDataDir = '', tab = '' } = {}) {
  const args = [];
  if (conversationId && ID_RE.test(conversationId)) {
    args.push('--conversation', conversationId);
  }
  if (appDataDir) {
    args.push('--app-data-dir', appDataDir);
  }
  const normTab = String(tab || '').trim().toLowerCase();
  if (VALID_TABS.has(normTab)) {
    args.push('--tab', normTab);
  }
  return args;
}

export function detectLauncher({
  env = process.env,
  platform = process.platform,
  isTty = false,
  split = false,
  nodePath = process.execPath,
  tuiPath = DEFAULT_TUI_PATH,
  tuiArgs = [],
} = {}) {
  const execArgs = [nodePath, tuiPath, ...tuiArgs];

  if (env?.TMUX) {
    if (split) {
      return {
        method: 'tmux-split',
        label: 'tmux split pane',
        cmd: 'tmux',
        args: ['split-window', '-h', '-p', '40', ...execArgs],
        mode: 'detached',
      };
    }
    return {
      method: 'tmux-popup',
      label: 'tmux popup',
      cmd: 'tmux',
      args: ['display-popup', '-E', '-w', '85%', '-h', '85%', ...execArgs],
      mode: 'detached',
    };
  }

  if (env?.ZELLIJ) {
    return {
      method: 'zellij',
      label: 'Zellij floating pane',
      cmd: 'zellij',
      args: ['run', '--floating', '--', ...execArgs],
      mode: 'detached',
    };
  }

  if (env?.WEZTERM_PANE) {
    return {
      method: 'wezterm',
      label: 'WezTerm split pane',
      cmd: 'wezterm',
      args: ['cli', 'split-pane', '--right', '--', ...execArgs],
      mode: 'detached',
    };
  }

  if (env?.KITTY_WINDOW_ID) {
    return {
      method: 'kitty',
      label: 'Kitty window',
      cmd: 'kitten',
      args: ['@', 'launch', '--type=window', ...execArgs],
      mode: 'detached',
    };
  }

  if (platform === 'darwin') {
    const shellCmd = execArgs.map(shellQuote).join(' ');
    const escaped = escapeAppleScript(shellCmd);
    if (env?.TERM_PROGRAM === 'iTerm.app') {
      return {
        method: 'iterm2',
        label: 'iTerm2 split pane',
        cmd: 'osascript',
        args: [
          '-e',
          `tell application "iTerm2" to tell current session of current window to split vertically with default profile command "${escaped}"`,
        ],
        mode: 'detached',
      };
    }
    if (env?.TERM_PROGRAM === 'ghostty') {
      return {
        method: 'ghostty',
        label: 'Ghostty window',
        cmd: 'open',
        args: ['-na', 'Ghostty', '--args', '-e', ...execArgs],
        mode: 'detached',
      };
    }
    if (env?.TERM_PROGRAM === 'Apple_Terminal' || env?.TERM_PROGRAM) {
      return {
        method: 'terminal-app',
        label: 'Terminal.app window',
        cmd: 'osascript',
        args: ['-e', `tell application "Terminal" to do script "${escaped}"`],
        mode: 'detached',
      };
    }
  }

  if (isTty) {
    return {
      method: 'tty',
      label: 'terminal',
      cmd: nodePath,
      args: [tuiPath, ...tuiArgs],
      mode: 'inherit',
    };
  }

  return null;
}

export function launchTui({
  conversationId = '',
  appDataDir = '',
  tab = '',
  split = false,
  env = process.env,
  platform = process.platform,
  isTty = Boolean(process.stdin?.isTTY && process.stdout?.isTTY),
  spawnImpl = spawn,
  spawnSyncImpl = spawnSync,
  nodePath = process.execPath,
  tuiPath = DEFAULT_TUI_PATH,
} = {}) {
  const tuiArgs = buildTuiArgs({ conversationId, appDataDir, tab });
  const command = formatLaunchCommand([nodePath, tuiPath, ...tuiArgs], platform);
  const target = detectLauncher({ env, platform, isTty, split, nodePath, tuiPath, tuiArgs });

  if (!target) {
    return { launched: false, method: 'none', label: '', command };
  }

  if (target.mode === 'inherit') {
    const res = spawnSyncImpl(target.cmd, target.args, { stdio: 'inherit', env });
    if (res?.error) return { launched: false, method: 'none', label: '', command };
    return { launched: true, method: target.method, label: target.label, command };
  }

  // tmux display-popup blocks until dismissed, so preflight both popup support
  // (tmux >= 3.2) and an attached target client synchronously before spawning.
  if (target.method === 'tmux-popup') {
    const cmdProbe = spawnSyncImpl('tmux', ['list-commands', 'display-popup'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      env,
    });
    if (cmdProbe?.error || cmdProbe?.status !== 0 || !/display-popup/.test(String(cmdProbe?.stdout || ''))) {
      return { launched: false, method: 'none', label: '', command };
    }
    const clientProbe = spawnSyncImpl('tmux', ['display-message', '-p', '#{client_tty}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      env,
    });
    const clientTty = String(clientProbe?.stdout || '').trim();
    if (clientProbe?.error || clientProbe?.status !== 0 || !clientTty) {
      return { launched: false, method: 'none', label: '', command };
    }
    const popupArgs = ['display-popup', '-c', clientTty, ...target.args.slice(1)];
    try {
      const child = spawnImpl(target.cmd, popupArgs, { detached: true, stdio: 'ignore', env });
      child.on?.('error', () => {});
      child.unref?.();
      return { launched: true, method: target.method, label: target.label, command };
    } catch {
      return { launched: false, method: 'none', label: '', command };
    }
  }

  // Other launchers (tmux split, zellij, wezterm, kitty, osascript, open) exit
  // immediately after creating the pane/window; verify exit status synchronously.
  const res = spawnSyncImpl(target.cmd, target.args, { stdio: 'ignore', timeout: 3000, env });
  if (res?.error || res?.status !== 0) {
    return { launched: false, method: 'none', label: '', command };
  }
  return { launched: true, method: target.method, label: target.label, command };
}

function parseArgs(argv = []) {
  const opts = { conversationId: '', appDataDir: '', tab: '', split: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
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
    if (flag === '-h' || flag === '--help') opts.help = true;
    else if (flag === '--split') opts.split = true;
    else if (flag === '-c' || flag === '--conversation') opts.conversationId = takeValue().trim();
    else if (flag === '-d' || flag === '--app-data-dir') opts.appDataDir = takeValue().trim();
    else if (flag === '--tab') opts.tab = takeValue().trim().toLowerCase();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(
      'Usage: launch-tui.mjs [--conversation <id>] [--app-data-dir <dir>] [--tab <overview|history|cache|settings>] [--split]\n',
    );
    process.exit(0);
  }
  const res = launchTui(opts);
  if (res.launched) {
    if (res.method !== 'tty') process.stdout.write(`Opened Context Intelligence TUI in ${res.label}.\n`);
  } else {
    process.stdout.write(`Run in another terminal pane:\n${res.command}\n`);
  }
}
