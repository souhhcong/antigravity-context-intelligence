import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { repoDir } from './helpers/zip.mjs';
import {
  extractSubject,
  formatError,
  validateCommit,
  validateCommitMessage,
  validateRange,
} from '../scripts/validate-commit-msg.mjs';

const SCRIPT = join(repoDir, 'scripts', 'validate-commit-msg.mjs');
const HOOKS_DIR = join(repoDir, '.githooks');

test('validates well-formed feat(...) and fix(...) subjects', () => {
  const valid = [
    ['feat(parser): add cache survival curve', { type: 'feat', scope: 'parser', breaking: false }],
    ['fix(hooks): avoid duplicate nudge', { type: 'fix', scope: 'hooks', breaking: false }],
    ['feat(vscode-extension)!: drop legacy command', { type: 'feat', scope: 'vscode-extension', breaking: true }],
    ['fix(a): single-char scope', { type: 'fix', scope: 'a', breaking: false }],
    ['feat(sidecars/parser_v2.1): allow dots, slashes, underscores, hyphens', { type: 'feat', scope: 'sidecars/parser_v2.1', breaking: false }],
  ];
  for (const [msg, expected] of valid) {
    const res = validateCommitMessage(msg);
    assert.equal(res.valid, true, `expected valid: ${msg}`);
    assert.equal(res.type, expected.type);
    assert.equal(res.scope, expected.scope);
    assert.equal(res.breaking, expected.breaking);
  }
});

test('handles multiline commit bodies, # comments, BOM, CRLF, and git --verbose scissors', () => {
  const msg = [
    '\uFEFF# leading comment',
    '',
    'fix(parser): keep growth window on small cold dips',
    '',
    'Closes #30',
    'Co-Authored-By: Test <test@example.com>',
    '# Please enter the commit message for your changes.',
    '# ------------------------ >8 ------------------------',
    'diff --git a/foo.js b/foo.js',
    'not a valid commit subject',
  ].join('\r\n');

  const res = validateCommitMessage(msg);
  assert.equal(res.valid, true);
  assert.equal(res.type, 'fix');
  assert.equal(res.scope, 'parser');
  assert.equal(res.subject, 'fix(parser): keep growth window on small cold dips');

  // Everything after scissors is ignored, so a comment-only message before scissors is empty.
  const onlyAfterScissors = [
    '# comment',
    '# ------------------------ >8 ------------------------',
    'feat(parser): hidden below scissors',
  ].join('\n');
  assert.equal(extractSubject(onlyAfterScissors), '');
  assert.equal(validateCommitMessage(onlyAfterScissors).valid, false);
});

test('auto-generated merge commits are allowed by default and rejected with allowMerge: false', () => {
  const merges = [
    'Merge pull request #23 from souhhcong/feat/bench-task-success-ablations',
    "Merge branch 'main' into feat/foo",
    "Merge remote-tracking branch 'origin/main'",
    "Merge tag 'v1.4.0'",
    'Merge commit deadbeef into main',
  ];
  for (const msg of merges) {
    const allowed = validateCommitMessage(msg, { allowMerge: true });
    assert.equal(allowed.valid, true, `expected merge allowed: ${msg}`);
    assert.equal(allowed.skipped, 'merge');

    const rejected = validateCommitMessage(msg, { allowMerge: false, stripComments: false });
    assert.equal(rejected.valid, false, `expected merge rejected: ${msg}`);
  }

  // Non-standard "Merge ..." text is still rejected.
  assert.equal(validateCommitMessage('Merge my stuff', { allowMerge: true }).valid, false);
});

test('rejects invalid subjects', () => {
  const invalid = [
    '',
    '   ',
    '# only comments\n# nothing else',
    'feat: unscoped feature',
    'fix: unscoped fix',
    'feat!: unscoped breaking',
    'chore(ci): update workflow',
    'docs(manual): document hook',
    'refactor(parser): simplify loop',
    'test(bench): add test',
    'ci(workflows): add lint',
    'style(ui): format css',
    'Feat(parser): capitalized type',
    'FIX(hooks): uppercase type',
    'feat(Parser): uppercase scope',
    'Fix #30: Small context drops are misreported',
    'Revert "feat(parser): add feature"',
    'feat(): empty scope',
    'feat( ): whitespace scope',
    'feat(-bad): leading hyphen',
    'feat(bad/): trailing slash',
    'feat(bad space): space in scope',
    'feat(parser) missing colon',
    'feat(parser):missing space',
    'feat(parser):',
    'feat(parser):   ',
    ' feat(parser): leading whitespace',
  ];

  for (const msg of invalid) {
    const res = validateCommitMessage(msg);
    assert.equal(res.valid, false, `expected invalid: ${JSON.stringify(msg)}`);
    assert.ok(formatError(res).includes('Expected: feat(<scope>): <description>'));
  }

  // With stripComments: false (e.g. PR titles), leading '#' is NOT stripped as a comment.
  const hashTitle = validateCommitMessage('#123 feat(parser): something', {
    allowMerge: false,
    stripComments: false,
  });
  assert.equal(hashTitle.valid, false);
  assert.equal(hashTitle.subject, '#123 feat(parser): something');
});

test('CLI validates --file and --subject --no-merge', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'commit-msg-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const okFile = join(dir, 'ok.txt');
  const badFile = join(dir, 'bad.txt');
  writeFileSync(okFile, 'feat(ci): enforce commit format\n');
  writeFileSync(badFile, 'chore(ci): enforce commit format\n');

  const okRes = spawnSync(process.execPath, [SCRIPT, '--file', okFile], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, okRes.stderr);

  const badRes = spawnSync(process.execPath, [SCRIPT, '--file', badFile], { encoding: 'utf8' });
  assert.equal(badRes.status, 1);
  assert.match(badRes.stderr, /Invalid commit message/);

  const okTitle = spawnSync(
    process.execPath,
    [SCRIPT, '--subject', 'fix(parser): clamp prefix retention', '--no-merge'],
    { encoding: 'utf8' },
  );
  assert.equal(okTitle.status, 0, okTitle.stderr);

  const badTitle = spawnSync(
    process.execPath,
    [SCRIPT, '--subject', "Merge branch 'main'", '--no-merge'],
    { encoding: 'utf8' },
  );
  assert.equal(badTitle.status, 1);
  assert.match(badTitle.stderr, /Invalid title/);
});

test('.githooks/commit-msg enforces commits in a real git repo and --range/--commit validate history', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'commit-msg-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH || ''}`,
  };
  const git = (args) =>
    spawnSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir, encoding: 'utf8', env },
    );

  assert.equal(git(['init', '-b', 'main']).status, 0);
  assert.equal(git(['config', 'core.hooksPath', HOOKS_DIR.replace(/\\/g, '/')]).status, 0);

  // Hook rejects invalid commit messages.
  for (const bad of ['chore(test): bad type', 'feat: missing scope']) {
    const r = git(['commit', '--allow-empty', '-m', bad]);
    assert.notEqual(r.status, 0, `expected hook to reject: ${bad}`);
    assert.match(r.stderr, /Invalid commit message/);
  }

  // Hook accepts valid commit messages.
  assert.equal(git(['commit', '--allow-empty', '-m', 'feat(test): initial commit']).status, 0);
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

  assert.equal(git(['commit', '--allow-empty', '-m', 'fix(test)!: breaking fix']).status, 0);
  const goodSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

  // validateRange and validateCommit pass on valid commits.
  const goodRange = validateRange(`${baseSha}..${goodSha}`, { cwd: dir });
  assert.equal(goodRange.valid, true);
  assert.equal(goodRange.checked, 1);

  const goodSingle = validateCommit(goodSha, { cwd: dir });
  assert.equal(goodSingle.valid, true);
  assert.equal(goodSingle.checked, 1);

  // Bypass hook with --no-verify to test --range and --commit failure detection.
  assert.equal(git(['commit', '--allow-empty', '--no-verify', '-m', 'Fix #99: bypassed hook']).status, 0);
  const badSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

  const badRange = validateRange(`${baseSha}..${badSha}`, { cwd: dir });
  assert.equal(badRange.valid, false);
  assert.equal(badRange.checked, 2);
  assert.equal(badRange.failures.length, 1);
  assert.equal(badRange.failures[0].hash, badSha);

  const badSingle = validateCommit(badSha, { cwd: dir });
  assert.equal(badSingle.valid, false);
  assert.equal(badSingle.failures.length, 1);
});

test('.githooks/commit-msg uses LF line endings and is executable on POSIX', (t) => {
  const raw = readFileSync(join(HOOKS_DIR, 'commit-msg'), 'utf8');
  assert.doesNotMatch(raw, /\r/, '.githooks/commit-msg must use LF line endings');
  if (process.platform === 'win32') {
    return;
  }
  const mode = statSync(join(HOOKS_DIR, 'commit-msg')).mode;
  assert.notEqual(mode & 0o111, 0, '.githooks/commit-msg must be executable');
});
