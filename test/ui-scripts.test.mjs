import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { joinUi, loadOrderProblems, nameProblems, readUiScripts } from '../scripts/lib/ui-program.mjs';
import { repoDir } from './helpers/zip.mjs';

// The pane's code is plain scripts (sidecars/context_monitor/ui/) that
// index.html loads in order and that share one page scope. These checks keep
// what one script gave for free: every name declared once and used, and no
// code that runs while loading reaching a file that hasn't loaded yet, or a
// `const` of its own file above its declaration.

// ESLint is a dev dependency. The macOS, Windows and WSL jobs run the suite
// with no install, so the two checks below that use it skip there; they only
// read source, and the Ubuntu job (which installs it) runs them.
const eslint = await import('eslint').catch(() => null);
const globals = (await import('globals').catch(() => null))?.default;
const needsEslint = { skip: !eslint || !globals ? 'needs ESLint (npm install)' : false };

const sidecarDir = join(repoDir, 'sidecars', 'context_monitor');
const html = readFileSync(join(sidecarDir, 'index.html'), 'utf8');
const scripts = readUiScripts(sidecarDir);

// All of ui/ as the one program it makes (scripts/lib/ui-program.mjs).
const program = joinUi(scripts);

test('index.html loads every ui/ script once, and its map says what each covers', () => {
  const onDisk = readdirSync(join(sidecarDir, 'ui')).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(scripts.map(({ file }) => file.slice(3)).sort(), onDisk, 'script tags match ui/');
  // The comment above the tags: "<name>.js  <what it covers>", in load order.
  const map = [...html.matchAll(/^ {9}([\w-]+\.js) +(\S.*)$/gm)].map(([, file, what]) => [`ui/${file}`, what]);
  assert.deepEqual(map.map(([file]) => file), scripts.map(({ file }) => file), 'the map lists the scripts in load order');
  for (const [i, { file, code }] of scripts.entries()) {
    const header = code.split(/\r?\n/)[0];
    assert.match(header, /^\/\/ \S/, `${file} starts with a line saying what it covers`);
    assert.equal(map[i][1], header.slice(3).replace(/ Loads last\.$/, ''), `index.html's map and ${file}'s first line agree`);
  }
});

test('ui/ scripts, joined in load order, declare each name once and use every one', needsEslint, () => {
  assert.deepEqual(nameProblems(eslint, globals, program), []);
});

test('ui/ scripts run no code while loading that needs a later script or declaration', needsEslint, () => {
  assert.deepEqual(loadOrderProblems(eslint, program), []);
});

test("only boot.js subscribes to the host's events", () => {
  for (const { file, code } of scripts) {
    if (file === 'ui/boot.js') assert.match(code, /window\.sidecar\??\.on[A-Z]/, 'boot.js subscribes');
    else assert.doesNotMatch(code, /\bsidecar\??\.on[A-Z]\w*\??\.?\(/, `${file} subscribes to a host event before every script has loaded`);
  }
});
