import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodemodError, moveTopLevel, renameTopLevel } from '../scripts/codemod.mjs';
import { joinUi, loadOrderProblems, nameProblems, parseUi, readUiScripts } from '../scripts/lib/ui-program.mjs';
import { repoDir } from './helpers/zip.mjs';

// ESLint is a dev dependency; the jobs that run the suite without an install
// skip these (see test/ui-scripts.test.mjs).
const eslint = await import('eslint').catch(() => null);
const globals = (await import('globals').catch(() => null))?.default;
const needsEslint = { skip: !eslint || !globals ? 'needs ESLint (npm install)' : false };

const sidecarDir = join(repoDir, 'sidecars', 'context_monitor');

// Two scripts that share one scope, as ui/ does: b.js runs at load and uses
// a.js's names, a local LIMIT shadows the top-level one, and LIMIT is used
// in shorthand and as a destructured property key.
const A = `// First file.

const LIMIT = 10;

// Doubles a number.
function double(n) {
  return n * 2;
}

function show(value) {
  const shown = { LIMIT, value };
  const { LIMIT: l = 1 } = shown;
  return [shown, l, double(value)];
}

function local() {
  const LIMIT = 3;
  return LIMIT;
}
`;
const B = `// Second file.

const TITLE = 'Context';

document.title = String(show(LIMIT)) + local() + TITLE;
`;
const fixture = (a = A, b = B) => [
  { file: 'ui/a.js', code: a },
  { file: 'ui/b.js', code: b },
];
const problems = (scripts) => {
  const program = joinUi(scripts);
  return [...nameProblems(eslint, globals, program), ...loadOrderProblems(eslint, program)];
};

test('the fixture is a clean ui/ program', needsEslint, () => {
  assert.deepEqual(problems(fixture()), []);
});

test('rename changes the declaration and every use, in every file, and nothing else', needsEslint, () => {
  const { scripts, edits } = renameTopLevel(eslint, globals, fixture(), 'LIMIT', 'MAX');
  const [a, b] = scripts.map((s) => s.code);
  assert.equal(edits, 3);
  assert.match(a, /^const MAX = 10;$/m);
  assert.match(a, /const shown = \{ LIMIT: MAX, value \};/, 'shorthand keeps its key');
  assert.match(a, /const \{ LIMIT: l = 1 \} = shown;/, 'a property key is not the name');
  assert.match(a, /const LIMIT = 3;\n {2}return LIMIT;/, 'a local of the same name is left alone');
  assert.match(b, /String\(show\(MAX\)\)/);
  assert.deepEqual(problems(scripts), []);
});

test('rename follows a class into its own body', needsEslint, () => {
  const a = `${A}\nclass Box {\n  static of() {\n    return new Box();\n  }\n}\n`;
  const b = B.replace('+ TITLE;', '+ TITLE + Box.of();');
  assert.deepEqual(problems(fixture(a, b)), []);
  const { scripts } = renameTopLevel(eslint, globals, fixture(a, b), 'Box', 'Crate');
  assert.match(scripts[0].code, /class Crate \{\n {2}static of\(\) \{\n {4}return new Crate\(\);/);
  assert.match(scripts[1].code, /\+ Crate\.of\(\);/);
  assert.doesNotMatch(scripts.map((x) => x.code).join(''), /\bBox\b/);
  assert.throws(() => renameTopLevel(eslint, globals, fixture(a.replace('return new Box();', 'const Crate = 1;\n    return new Box(Crate);'), b), 'Box', 'Crate'), /a local Crate would capture the renamed Box/);
});

test('rename refuses names that would clash, hide a global or be captured', needsEslint, () => {
  const refuses = (name, newName, re) =>
    assert.throws(() => renameTopLevel(eslint, globals, fixture(), name, newName), (err) => err instanceof CodemodError && re.test(err.message), `${name} -> ${newName}`);
  refuses('LIMIT', 'show', /already declared at ui\/a\.js:10/);
  refuses('LIMIT', 'document', /used as a global at ui\/b\.js:5/);
  refuses('LIMIT', 'value', /at ui\/a\.js:11 a local value would capture the renamed LIMIT/);
  refuses('LIMIT', '1x', /not a valid name/);
  refuses('nope', 'x', /not a top-level name/);
});

test('move takes the declaration and its comment to the end of another file', needsEslint, () => {
  const { scripts, from, to } = moveTopLevel(eslint, globals, fixture(), 'double', 'b.js');
  const [a, b] = scripts.map((s) => s.code);
  assert.deepEqual([from, to], ['ui/a.js', 'ui/b.js']);
  assert.doesNotMatch(a, /double\(n\)|Doubles a number/);
  assert.doesNotMatch(a, /\n\n\n/, 'no doubled blank line where it was');
  assert.ok(b.endsWith('\n\n// Doubles a number.\nfunction double(n) {\n  return n * 2;\n}\n'), b);
  assert.deepEqual(problems(scripts), []);
});

test('move --before puts it above another declaration', needsEslint, () => {
  const { scripts } = moveTopLevel(eslint, globals, fixture(), 'double', 'b.js', { before: 'TITLE' });
  assert.equal(scripts[1].code, `// Second file.\n\n// Doubles a number.\nfunction double(n) {\n  return n * 2;\n}\n\nconst TITLE = 'Context';\n\ndocument.title = String(show(LIMIT)) + local() + TITLE;\n`);
});

test("move never takes a file's first line, which says what the file covers", needsEslint, () => {
  const { scripts } = moveTopLevel(eslint, globals, fixture(A.replace('// First file.\n\nconst LIMIT', '// First file.\nconst LIMIT')), 'LIMIT', 'b.js', { before: 'TITLE' });
  assert.ok(scripts[0].code.startsWith('// First file.\n\n// Doubles'), scripts[0].code);
  assert.match(scripts[1].code, /^\/\/ Second file\.\n\nconst LIMIT = 10;\n\nconst TITLE/);
});

test('move refuses what would break the load order, and changes nothing', needsEslint, () => {
  const a = A.replace('function local()', 'const START = double(2);\n\nfunction local()');
  const b = B.replace('+ TITLE;', '+ TITLE + START;');
  assert.deepEqual(problems(fixture(a, b)), []);
  assert.throws(
    () => moveTopLevel(eslint, globals, fixture(a, b), 'double', 'b.js'),
    (err) => err instanceof CodemodError && /ui\/a\.js uses double \(ui\/b\.js\) while loading/.test(err.message),
  );
  assert.throws(() => moveTopLevel(eslint, globals, fixture(), 'double', 'a.js'), /already in ui\/a\.js/);
  assert.throws(() => moveTopLevel(eslint, globals, fixture(), 'double', 'zzz.js'), /not one of the ui\/ scripts/);
});

test('move refuses a declaration that its new file reads before it, at the end or --before', needsEslint, () => {
  // b.js reads TAG while loading, so TAG can't go below that read; TITLE,
  // whose declaration reads LIMIT, can't go above LIMIT.
  const a = A.replace("function local()", "const TAG = LIMIT + 1;\n\nfunction local()");
  const b = B.replace('+ TITLE;', '+ TITLE + TAG;');
  assert.deepEqual(problems(fixture(a, b)), []);
  assert.throws(
    () => moveTopLevel(eslint, globals, fixture(a, b), 'TAG', 'b.js'),
    (err) => err instanceof CodemodError && /ui\/b\.js:5 uses TAG before ui\/b\.js:7 declares it, while loading/.test(err.message),
  );
  const c = B.replace("const TITLE = 'Context';", "const TITLE = 'Context' + LIMIT;");
  assert.deepEqual(problems(fixture(A, c)), []);
  assert.throws(
    () => moveTopLevel(eslint, globals, fixture(A, c), 'TITLE', 'a.js', { before: 'LIMIT' }),
    (err) => err instanceof CodemodError && /ui\/a\.js:3 uses LIMIT before ui\/a\.js:5 declares it, while loading/.test(err.message),
  );
  // Through a function it calls: show() reads LIMIT, so LIMIT must come first.
  assert.throws(
    () => moveTopLevel(eslint, globals, fixture(), 'LIMIT', 'b.js'),
    (err) => err instanceof CodemodError && /ui\/b\.js:5 uses (show -> )?LIMIT before ui\/b\.js:\d+ declares it, while loading/.test(err.message),
  );
  // A read in a callback that runs later (an event handler) is fine.
  const d = B.replace('document.title =', "document.addEventListener('click', () => {\n  document.title = String(TAG);\n});\ndocument.title =");
  const { scripts } = moveTopLevel(eslint, globals, fixture(a, d), 'TAG', 'b.js');
  assert.deepEqual(problems(scripts), []);
});

test('rename works across the real ui/ scripts and leaves them clean', needsEslint, () => {
  const before = readUiScripts(sidecarDir);
  const { scripts } = renameTopLevel(eslint, globals, before, 'fmtLimit', 'formatLimit');
  const { top } = parseUi(eslint, joinUi(scripts));
  assert.ok(top.set.has('formatLimit') && !top.set.has('fmtLimit'));
  assert.deepEqual(problems(scripts), []);
  const changed = scripts.filter((s, i) => s.code !== before[i].code).map((s) => s.file);
  assert.deepEqual(changed, ['ui/core.js', 'ui/compaction.js', 'ui/render.js']);
});

test('the command line writes only without --dry-run, and exits 1 on a refusal', needsEslint, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codemod-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(join(sidecarDir, 'index.html'), join(dir, 'index.html'));
  cpSync(join(sidecarDir, 'ui'), join(dir, 'ui'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(repoDir, 'scripts', 'codemod.mjs'), ...args, '--dir', dir], { encoding: 'utf8' });
  const core = () => readFileSync(join(dir, 'ui', 'core.js'), 'utf8');
  const original = core();

  const dry = run('rename', 'fmtLimit', 'formatLimit', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would change ui\/core\.js/);
  assert.equal(core(), original);

  const real = run('rename', 'fmtLimit', 'formatLimit');
  assert.equal(real.status, 0, real.stderr);
  assert.notEqual(core(), original);
  assert.match(core(), /function formatLimit\(n\)/);

  // sessions.js reads limitBtn while loading, and boot.js reads it before
  // the end of the file, where the move would put it.
  const refused = run('move', 'limitBtn', 'boot.js');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /ui\/sessions\.js uses limitBtn \(ui\/boot\.js\) while loading/);
  assert.match(refused.stderr, /ui\/boot\.js:\d+ uses .*limitBtn before ui\/boot\.js:\d+ declares it/);
  assert.equal(run().status, 2);
});
