#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMMIT_SUBJECT_RE = /^(feat|fix)\(([a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?)\)(!)?: (\S.*)$/;
export const MERGE_SUBJECT_RE = /^Merge (?:pull request #\d+|branch |remote-tracking branch |tag |branches |commit )/;
const SCISSORS_RE = /^# -+ >8 -+$/;

export function extractSubject(rawMessage, { stripComments = true } = {}) {
  const normalized = String(rawMessage ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  if (!stripComments) {
    return lines[0] ?? '';
  }

  for (const line of lines) {
    if (SCISSORS_RE.test(line)) break;
    if (line.startsWith('#')) continue;
    if (line.trim() === '') continue;
    return line;
  }
  return '';
}

export function validateCommitMessage(rawMessage, { allowMerge = true, stripComments = true } = {}) {
  const subject = extractSubject(rawMessage, { stripComments });

  if (!subject || subject.trim() === '') {
    return {
      valid: false,
      subject: '',
      reason: 'Commit message is empty.',
    };
  }

  if (allowMerge && MERGE_SUBJECT_RE.test(subject)) {
    return {
      valid: true,
      skipped: 'merge',
      subject,
    };
  }

  const match = COMMIT_SUBJECT_RE.exec(subject);
  if (!match) {
    return {
      valid: false,
      subject,
      reason: 'Subject must match `feat(<scope>): <description>` or `fix(<scope>): <description>`.',
    };
  }

  const [, type, scope, bang, description] = match;
  return {
    valid: true,
    type,
    scope,
    breaking: Boolean(bang),
    description,
    subject,
  };
}

export function formatError(result, label = 'commit message') {
  const header = result.subject
    ? `Invalid ${label}: ${JSON.stringify(result.subject)}`
    : `Invalid ${label}: (empty)`;
  return [
    header,
    `  ${result.reason}`,
    'Expected: feat(<scope>): <description> or fix(<scope>): <description>',
    '  - type must be lowercase `feat` or `fix`',
    '  - scope is required: lowercase letters, digits, `.`, `_`, `/`, `-` (no leading/trailing punctuation)',
    '  - optional `!` before `:` for breaking changes',
    'Examples:',
    '  feat(parser): add cache survival curve',
    '  fix(hooks): prevent duplicate nudge per cycle',
    '  feat(sidecar)!: drop legacy snapshot format',
  ].join('\n');
}

function parseGitLog(output) {
  const entries = [];
  for (const line of output.split('\n')) {
    if (!line) continue;
    const sep = line.indexOf('\0');
    if (sep === -1) continue;
    entries.push({ hash: line.slice(0, sep), subject: line.slice(sep + 1) });
  }
  return entries;
}

function validateGitEntries(entries) {
  const failures = [];
  for (const { hash, subject } of entries) {
    const res = validateCommitMessage(subject, { allowMerge: false, stripComments: false });
    if (!res.valid) {
      failures.push({ hash, subject: res.subject, reason: res.reason });
    }
  }
  return {
    valid: failures.length === 0,
    checked: entries.length,
    failures,
  };
}

export function validateRange(range, { cwd } = {}) {
  const output = execFileSync('git', ['log', '--no-merges', '--format=%H%x00%s', range], {
    cwd,
    encoding: 'utf8',
  });
  return validateGitEntries(parseGitLog(output));
}

export function validateCommit(sha, { cwd } = {}) {
  const output = execFileSync('git', ['log', '--no-merges', '-n', '1', '--format=%H%x00%s', sha], {
    cwd,
    encoding: 'utf8',
  });
  return validateGitEntries(parseGitLog(output));
}

function usage() {
  return [
    'Usage:',
    '  node scripts/validate-commit-msg.mjs --file <path>',
    '  node scripts/validate-commit-msg.mjs --subject <text> [--no-merge]',
    '  node scripts/validate-commit-msg.mjs --range <base..head>',
    '  node scripts/validate-commit-msg.mjs --commit <sha>',
  ].join('\n');
}

function runCli(argv) {
  let mode = null;
  let value = null;
  let noMerge = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-merge') {
      noMerge = true;
    } else if (arg === '--file' || arg === '--subject' || arg === '--range' || arg === '--commit') {
      if (mode !== null || i + 1 >= argv.length) {
        console.error(usage());
        process.exit(1);
      }
      mode = arg;
      value = argv[i + 1];
      i += 1;
    } else {
      console.error(`Unknown argument: ${arg}\n${usage()}`);
      process.exit(1);
    }
  }

  if (!mode) {
    console.error(usage());
    process.exit(1);
  }

  if (mode === '--file') {
    const raw = readFileSync(value, 'utf8');
    const res = validateCommitMessage(raw, { allowMerge: !noMerge, stripComments: true });
    if (!res.valid) {
      console.error(formatError(res, 'commit message'));
      process.exit(1);
    }
    return;
  }

  if (mode === '--subject') {
    const res = validateCommitMessage(value, { allowMerge: !noMerge, stripComments: false });
    if (!res.valid) {
      console.error(formatError(res, noMerge ? 'title' : 'commit subject'));
      process.exit(1);
    }
    return;
  }

  const report = mode === '--range' ? validateRange(value) : validateCommit(value);
  if (!report.valid) {
    for (const fail of report.failures) {
      console.error(formatError(fail, `commit ${fail.hash.slice(0, 12)}`));
    }
    console.error(`\n${report.failures.length} of ${report.checked} commit(s) failed validation.`);
    process.exit(1);
  }
  console.log(`Checked ${report.checked} non-merge commit(s): OK`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2));
}
