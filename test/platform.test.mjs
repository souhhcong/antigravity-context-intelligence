import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  findAppDataDirs,
  findTranscriptFile,
  isWsl,
  wslWindowsGeminiRoots,
} from '../sidecars/context_monitor/parser/platform.mjs';
import {
  extractConversationTitle,
  listRecentConversations,
} from '../sidecars/context_monitor/parser/sessions.mjs';
import { parseTranscript } from '../sidecars/context_monitor/parser/analyze.mjs';
import { readContextSnapshot } from '../sidecars/context_monitor/parser/snapshot.mjs';
import { buildZip, listPackageFiles } from '../vscode-extension/scripts/package-vsix.mjs';
import { readZip } from './helpers/zip.mjs';

// Path and file-format behavior that differs between Windows, WSL, Linux and
// macOS. These run on every OS in CI; the fake directory trees use the host's
// own path separators, so on Windows they exercise real backslash paths.

const ID_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const ID_B = 'bbbbbbbb-1111-2222-3333-444444444444';

// A user name with a space and a non-ASCII character, common on Windows profiles.
const USER = 'Jöhn Doe';

function transcriptLines({ prompt = 'Fix the login bug', inputTokens = 18500, eol = '\n' } = {}) {
  return (
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T15:04:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: inputTokens,
        cache_read_tokens: 12000,
        output_tokens: 200,
      }),
    ].join(eol) + eol
  );
}

function writeTranscript(appDataDir, id, text, { file = 'transcript_full.jsonl', mtime } = {}) {
  const logs = join(appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const path = join(logs, file);
  writeFileSync(path, text);
  if (mtime) utimesSync(path, mtime, mtime);
  return path;
}

function withTempDir(fn) {
  const root = mkdtempSync(join(tmpdir(), 'agy-platform-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('findAppDataDirs finds ~/.gemini/* app dirs under a home path with spaces and non-ASCII characters', () => {
  withTempDir((root) => {
    const home = join(root, 'Users', USER);
    const appData = join(home, '.gemini', 'antigravity');
    writeTranscript(appData, ID_A, transcriptLines());
    mkdirSync(join(home, '.gemini', 'not-an-app'), { recursive: true });

    const dirs = findAppDataDirs({ env: {}, home, platform: process.platform, procVersion: '' });
    assert.deepEqual(dirs, [appData]);
    assert.ok(dirs[0].includes(sep), 'uses the host path separator');
  });
});

test('findAppDataDirs returns nothing when ~/.gemini is missing', () => {
  withTempDir((root) => {
    assert.deepEqual(findAppDataDirs({ env: {}, home: join(root, 'nobody'), platform: 'linux', procVersion: '' }), []);
  });
});

test('findAppDataDirs honors ANTIGRAVITY_EXECUTABLE_DATA_DIR with native separators', () => {
  withTempDir((root) => {
    const appData = join(root, 'Program Data', 'antigravity');
    writeTranscript(appData, ID_A, transcriptLines());
    const dataDir = join(appData, 'sidecar_data', 'context-monitor', 'state');
    mkdirSync(dataDir, { recursive: true });

    const env = { ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir };
    assert.deepEqual(findAppDataDirs({ env, home: join(root, 'ignored'), platform: process.platform }), [appData]);

    const noBrain = { ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(root, 'elsewhere', 'sidecar_data') };
    assert.deepEqual(findAppDataDirs({ env: noBrain, home: root, platform: process.platform }), []);
    assert.deepEqual(findAppDataDirs({ env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: root }, home: root }), []);
  });
});

test('isWsl detects WSL 1 and 2 only on Linux', () => {
  assert.equal(isWsl({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, procVersion: '' }), true);
  assert.equal(isWsl({ platform: 'linux', env: { WSL_INTEROP: '/run/WSL/1_interop' }, procVersion: '' }), true);
  assert.equal(
    isWsl({ platform: 'linux', env: {}, procVersion: 'Linux version 5.15.153.1-microsoft-standard-WSL2 (gcc 11.2.0)' }),
    true,
  );
  assert.equal(isWsl({ platform: 'linux', env: {}, procVersion: 'Linux version 4.4.0-19041-Microsoft' }), true);
  assert.equal(isWsl({ platform: 'linux', env: {}, procVersion: 'Linux version 6.8.0-45-generic (buildd@ubuntu)' }), false);
  assert.equal(isWsl({ platform: 'win32', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), false);
  assert.equal(isWsl({ platform: 'darwin', env: {}, procVersion: 'microsoft' }), false);
});

test('inside WSL, findAppDataDirs also finds Antigravity data in Windows profiles under /mnt/<drive>/Users', () => {
  withTempDir((root) => {
    const mnt = join(root, 'mnt');
    const linuxHome = join(root, 'home', 'john');
    const linuxApp = join(linuxHome, '.gemini', 'antigravity');
    writeTranscript(linuxApp, ID_B, transcriptLines());

    const winApp = join(mnt, 'c', 'Users', USER, '.gemini', 'antigravity');
    const otherDriveApp = join(mnt, 'd', 'Users', 'alice', '.gemini', 'antigravity-ide');
    writeTranscript(winApp, ID_A, transcriptLines({ prompt: 'From Windows' }));
    writeTranscript(otherDriveApp, ID_A, transcriptLines());
    // System profiles and non-drive mounts are ignored.
    writeTranscript(join(mnt, 'c', 'Users', 'Public', '.gemini', 'antigravity'), ID_A, transcriptLines());
    writeTranscript(join(mnt, 'c', 'Users', 'Default', '.gemini', 'antigravity'), ID_A, transcriptLines());
    writeTranscript(join(mnt, 'wslg', 'Users', 'x', '.gemini', 'antigravity'), ID_A, transcriptLines());

    const wsl = { env: { WSL_DISTRO_NAME: 'Ubuntu' }, home: linuxHome, platform: 'linux', wslMountRoot: mnt };
    assert.deepEqual(findAppDataDirs(wsl), [linuxApp, winApp, otherDriveApp]);
    assert.deepEqual(wslWindowsGeminiRoots({ mountRoot: mnt }), [
      join(mnt, 'c', 'Users', USER, '.gemini'),
      join(mnt, 'd', 'Users', 'alice', '.gemini'),
    ]);

    // Plain Linux (not WSL) never scans /mnt.
    const linux = { env: {}, home: linuxHome, platform: 'linux', procVersion: 'Linux 6.8.0-generic', wslMountRoot: mnt };
    assert.deepEqual(findAppDataDirs(linux), [linuxApp]);

    // The Windows-side session is listed and readable from WSL.
    const sessions = listRecentConversations({ appDataDirs: findAppDataDirs(wsl) });
    assert.ok(sessions.some((s) => s.appName === 'antigravity' && s.title === 'From Windows'));
  });
});

test('wslWindowsGeminiRoots tolerates a missing or unreadable mount root', () => {
  withTempDir((root) => {
    assert.deepEqual(wslWindowsGeminiRoots({ mountRoot: join(root, 'no-mnt') }), []);
    mkdirSync(join(root, 'mnt', 'c'), { recursive: true }); // drive without Users/
    assert.deepEqual(wslWindowsGeminiRoots({ mountRoot: join(root, 'mnt') }), []);
  });
});

test('Windows CRLF transcripts parse the same as LF transcripts', () => {
  const lf = parseTranscript(transcriptLines({ eol: '\n' }));
  const crlf = parseTranscript(transcriptLines({ eol: '\r\n' }));
  assert.equal(crlf.hasData, true);
  assert.equal(crlf.currentContext, lf.currentContext);
  assert.equal(crlf.turnCount, lf.turnCount);
  assert.deepEqual(crlf.breakdown, lf.breakdown);
  assert.deepEqual(crlf.cache, lf.cache);

  withTempDir((root) => {
    const file = writeTranscript(join(root, 'app'), ID_A, transcriptLines({ prompt: 'CRLF prompt', eol: '\r\n' }));
    assert.equal(extractConversationTitle(file), 'CRLF prompt');
  });
});

test('sessions are found, listed newest-first and read end to end from a Windows-style profile path', () => {
  withTempDir((root) => {
    const appData = join(root, 'Users', USER, '.gemini', 'antigravity');
    const older = new Date('2026-12-01T10:00:00Z');
    const newer = new Date('2026-12-02T10:00:00Z');
    writeTranscript(appData, ID_A, transcriptLines({ prompt: 'Older', eol: '\r\n' }), { mtime: older });
    writeTranscript(appData, ID_B, transcriptLines({ prompt: 'Newer', inputTokens: 42000 }), {
      file: 'transcript.jsonl',
      mtime: newer,
    });

    const dirs = [appData];
    assert.deepEqual(
      listRecentConversations({ appDataDirs: dirs }).map((s) => [s.id, s.title]),
      [
        [ID_B, 'Newer'],
        [ID_A, 'Older'],
      ],
    );

    const found = findTranscriptFile(ID_B, dirs);
    assert.ok(found.path.endsWith(join('logs', 'transcript.jsonl')));

    const snap = readContextSnapshot(ID_B, { appDataDirs: dirs });
    assert.equal(snap.hasData, true);
    assert.equal(snap.currentContext, 42000 + 12000); // input + cache reads
    assert.notEqual(snap.etag, 'empty');
    assert.deepEqual(readContextSnapshot(ID_B, { appDataDirs: dirs, etag: snap.etag }), {
      conversationId: ID_B,
      unchanged: true,
      etag: snap.etag,
    });

    // Path traversal or malformed IDs never touch the filesystem.
    assert.equal(findTranscriptFile(`..${sep}..${sep}${ID_A}`, dirs), null);
    assert.equal(readContextSnapshot('not-a-uuid', { appDataDirs: dirs }).hasData, false);
  });
});

test('packager lists files with forward slashes and skips scripts, hidden folders and built packages', () => {
  withTempDir((root) => {
    const files = [
      'package.json',
      'extension.cjs',
      join('media', 'ui', 'core.js'),
      join('media', 'deep', 'nested file.css'),
      join('shared', 'parser.mjs'),
      join('scripts', 'package-vsix.mjs'),
      join('.impeccable', 'hook.cache.json'),
      join('media', '.DS_Store'),
      'old-1.0.0.vsix',
    ];
    for (const f of files) {
      mkdirSync(join(root, f, '..'), { recursive: true });
      writeFileSync(join(root, f), 'x');
    }
    assert.deepEqual(listPackageFiles(root), [
      'extension.cjs',
      'media/deep/nested file.css',
      'media/ui/core.js',
      'package.json',
      'shared/parser.mjs',
    ]);
  });
});

test('zip writer round-trips content, UTF-8 names and CRLF bytes, and is deterministic', () => {
  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
    { name: 'extension/media/Jöhn Doe.txt', data: Buffer.from('line 1\r\nline 2\r\n') },
    { name: 'extension/big.js', data: Buffer.from('const x = 1;\n'.repeat(5000)) },
    { name: 'extension/empty.txt', data: Buffer.alloc(0) },
  ];
  const zip = buildZip(entries);
  assert.ok(buildZip(entries).equals(zip), 'same input gives identical bytes');

  const read = readZip(zip);
  assert.deepEqual(
    read.map((e) => e.name),
    entries.map((e) => e.name),
  );
  for (const [i, e] of read.entries()) {
    assert.ok(e.data().equals(entries[i].data), `${e.name} content`);
    assert.equal(e.flags & 0x0800, 0x0800, `${e.name} is flagged UTF-8`);
    assert.equal(e.centralExtraLen + e.localExtraLen, 0);
  }
  assert.equal(read.find((e) => e.name === 'extension/big.js').method, 8, 'compressible files are deflated');
});

// Real WSL, real Windows profile: CI writes a session into %USERPROFILE%\.gemini
// from Windows, then runs this inside WSL. Skipped everywhere else.
test(
  'WSL end to end: finds and reads a session Antigravity wrote on the Windows side',
  { skip: !process.env.AGY_WSL_E2E_ID && 'only runs in the WSL CI job' },
  () => {
    const id = process.env.AGY_WSL_E2E_ID;
    assert.equal(isWsl(), true, 'running inside WSL');
    const dirs = findAppDataDirs();
    const session = listRecentConversations({ appDataDirs: dirs, limit: 100 }).find((s) => s.id === id);
    assert.ok(session, `session ${id} found in ${JSON.stringify(dirs)}`);
    assert.match(session.path, /^\/mnt\/[a-z]\/Users\//i);
    assert.equal(session.title, 'Written on Windows');
    const snap = readContextSnapshot(id, { appDataDirs: dirs });
    assert.equal(snap.hasData, true);
    assert.equal(snap.currentContext, 18500 + 12000);
  },
);
