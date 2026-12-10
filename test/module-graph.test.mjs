import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodemodError } from '../scripts/lib/edits.mjs';
import { moveExport, renameExport, renameTypedef, structureProblems } from '../scripts/lib/module-codemods.mjs';
import { buildGraph } from '../scripts/lib/module-graph.mjs';
import { repoDir } from './helpers/zip.mjs';

// ESLint is a dev dependency; the jobs that run the suite without an install
// skip these (see test/ui-scripts.test.mjs).
const eslint = await import('eslint').catch(() => null);
const needsEslint = { skip: !eslint ? 'needs ESLint (npm install)' : false };

test("the repo's modules import only names and types that exist and never import each other in a loop", needsEslint, () => {
  // Also the parser's listed order, which test/repo-invariants.test.mjs checks without ESLint.
  assert.deepEqual(structureProblems(buildGraph(eslint, repoDir)), []);
});

// A small repo: lib/a.mjs declares double, lib/b.mjs imports it, index.mjs
// re-exports it, user.mjs takes it under an alias, as a JSDoc type, and
// from await import(). parser.mjs lists two parser modules in order.
const FILES = {
  'lib/a.mjs': `// a: helpers.
import { join } from 'node:path';

export const BASE = 'x';

/**
 * Doubles a number.
 * @param {number} n
 */
export function double(n) {
  return n * 2;
}

/** @typedef {ReturnType<typeof double>} Doubled */

export function pathOf(name) {
  return join(BASE, name, String(double(1)));
}
`,
  'lib/b.mjs': `// b: built on a.
import { double } from './a.mjs';

export function quad(n) {
  return double(double(n));
}
`,
  'index.mjs': `export { double, pathOf } from './lib/a.mjs';
export { quad } from './lib/b.mjs';
`,
  'user.mjs': `import { double as twice, pathOf } from './index.mjs';

/** @type {typeof import('./lib/a.mjs').double} */
export const fn = twice;

export async function late() {
  const { double } = await import('./lib/a.mjs');
  return double(pathOf('x').length);
}
`,
  'sidecars/context_monitor/parser.mjs': `// The parser's public API.
//
//   one.mjs  First.
//   two.mjs  Second.
export { A, B } from './parser/one.mjs';
export { C } from './parser/two.mjs';
`,
  'sidecars/context_monitor/parser/one.mjs': `export const A = 1;

export const B = A + 1;
`,
  'sidecars/context_monitor/parser/two.mjs': `import { A } from './one.mjs';

export const C = A + 2;
`,
};

/** Write the fixture (with overrides) to a temp dir. */
function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-modules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, code] of Object.entries({ ...FILES, ...overrides })) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), code);
  }
  return root;
}

test('the fixture has no structure problems', needsEslint, (t) => {
  assert.deepEqual(structureProblems(buildGraph(eslint, fixture(t))), []);
});

test('rename follows an export through imports, re-exports, JSDoc types and await import()', needsEslint, (t) => {
  const { files } = renameExport(eslint, fixture(t), 'lib/a.mjs', 'double', 'twofold');
  const a = files.get('lib/a.mjs');
  assert.match(a, /export function twofold\(n\)/);
  assert.match(a, /ReturnType<typeof twofold>/, 'JSDoc typeof');
  assert.match(a, /String\(twofold\(1\)\)/);
  assert.equal(files.get('lib/b.mjs'), FILES['lib/b.mjs'].replaceAll('double', 'twofold'));
  assert.equal(files.get('index.mjs'), FILES['index.mjs'].replace('double', 'twofold'), 'the re-export renames too');
  const user = files.get('user.mjs');
  assert.match(user, /import \{ twofold as twice, pathOf \} from '\.\/index\.mjs';/, 'an alias is kept');
  assert.match(user, /typeof import\('\.\/lib\/a\.mjs'\)\.twofold/, 'JSDoc import() type');
  assert.match(user, /const \{ twofold \} = await import\('\.\/lib\/a\.mjs'\);\n {2}return twofold\(/, 'await import() and its local');
  assert.deepEqual([...files.keys()].sort(), ['index.mjs', 'lib/a.mjs', 'lib/b.mjs', 'user.mjs']);
});

test('rename refuses clashes, captures, and names a module only re-exports', needsEslint, (t) => {
  const root = fixture(t);
  const graph = buildGraph(eslint, root);
  const refuses = (file, name, newName, re) =>
    assert.throws(() => renameExport(eslint, root, file, name, newName, { graph }), (err) => err instanceof CodemodError && re.test(err.message), `${file} ${name} -> ${newName}`);
  refuses('lib/a.mjs', 'double', 'BASE', /already exports BASE/);
  refuses('lib/a.mjs', 'double', 'join', /join is already declared at lib\/a\.mjs:2/);
  refuses('lib/a.mjs', 'double', 'n', /at lib\/b\.mjs:5 a local n would capture the renamed double/);
  refuses('index.mjs', 'double', 'x', /only re-exports double; rename it in lib\/a\.mjs/);
  refuses('lib/b.mjs', 'double', 'x', /doesn't export double/);
});

test('rename follows an await import() binding that a module exports again', needsEslint, (t) => {
  const root = fixture(t, {
    'lazy.mjs': `const { double } = await import('./lib/a.mjs');\nconst { double: dbl } = await import('./lib/a.mjs');\n\nexport { double, dbl };\n`,
    'lazy-user.mjs': `import { dbl, double } from './lazy.mjs';\n\nexport const eight = double(4) + dbl(0);\n`,
  });
  const { files } = renameExport(eslint, root, 'lib/a.mjs', 'double', 'twofold');
  assert.equal(files.get('lazy.mjs'), `const { twofold } = await import('./lib/a.mjs');\nconst { twofold: dbl } = await import('./lib/a.mjs');\n\nexport { twofold, dbl };\n`);
  assert.equal(files.get('lazy-user.mjs'), `import { dbl, twofold } from './lazy.mjs';\n\nexport const eight = twofold(4) + dbl(0);\n`, 'followed through lazy.mjs; the alias stays');

  const clash = fixture(t, { 'lazy.mjs': `const { double } = await import('./lib/a.mjs');\nconst other = 2;\n\nexport { double, other as twofold };\n` });
  assert.throws(() => renameExport(eslint, clash, 'lib/a.mjs', 'double', 'twofold'), (err) => err instanceof CodemodError && /lazy\.mjs exports double and already exports twofold/.test(err.message));
});

test('move takes the declaration and its comment, and repoints every import', needsEslint, (t) => {
  const { files } = moveExport(eslint, fixture(t), 'double', 'lib/a.mjs', 'lib/b.mjs');
  const a = files.get('lib/a.mjs');
  assert.doesNotMatch(a, /Doubles a number|function double/);
  assert.match(a, /^import \{ join \} from 'node:path';\nimport \{ double \} from '\.\/b\.mjs';\n/m, 'a still uses it, so it imports it back');
  assert.doesNotMatch(a, /\n\n\n/);
  assert.equal(
    files.get('lib/b.mjs'),
    `// b: built on a.

export function quad(n) {
  return double(double(n));
}

/**
 * Doubles a number.
 * @param {number} n
 */
export function double(n) {
  return n * 2;
}
`,
  );
  assert.equal(files.get('index.mjs'), `export { pathOf } from './lib/a.mjs';\nexport { double, quad } from './lib/b.mjs';\n`);
  const user = files.get('user.mjs');
  assert.match(user, /typeof import\('\.\/lib\/b\.mjs'\)\.double/);
  assert.match(user, /await import\('\.\/lib\/b\.mjs'\)/);
  assert.match(user, /import \{ double as twice, pathOf \} from '\.\/index\.mjs';/, 'imports through index.mjs stay as they are');
});

test('move refuses cycles, the parser order, namespaces, and names it would leave behind', needsEslint, (t) => {
  const refuses = (root, args, re) =>
    assert.throws(() => moveExport(eslint, root, ...args), (err) => err instanceof CodemodError && re.test(err.message), args.join(' '));
  const root = fixture(t);
  refuses(root, ['BASE', 'lib/a.mjs', 'lib/b.mjs'], /import cycle: lib\/a\.mjs -> lib\/b\.mjs -> lib\/a\.mjs/);
  refuses(root, ['A', 'sidecars/context_monitor/parser/one.mjs', 'sidecars/context_monitor/parser/two.mjs'], /parser\/one\.mjs imports sidecars\/context_monitor\/parser\/two\.mjs, which parser\.mjs lists after it/);
  refuses(root, ['double', 'lib/a.mjs', 'lib/a.mjs'], /already in lib\/a\.mjs/);
  refuses(root, ['quad', 'lib/b.mjs', 'nope.mjs'], /not an ES module in the repo/);

  const withSecret = fixture(t, {
    'lib/a.mjs': FILES['lib/a.mjs'].replace('return n * 2;', 'return n * secret();') + '\nfunction secret() {\n  return 2;\n}\n',
  });
  refuses(withSecret, ['double', 'lib/a.mjs', 'lib/b.mjs'], /double uses secret, which lib\/a\.mjs doesn't export; move or export it first/);

  const withNamespace = fixture(t, { 'ns.mjs': `import * as a from './lib/a.mjs';\n\nexport const four = a.double(2);\n` });
  refuses(withNamespace, ['double', 'lib/a.mjs', 'lib/b.mjs'], /ns\.mjs:1 reads double from a namespace of lib\/a\.mjs/);
});

/** Write a codemod's result over the fixture and run `code` as a module there. */
function runIn(root, files, code) {
  for (const [file, text] of files) writeFileSync(join(root, file), text);
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8' });
}

test('move refuses a const the new module reads while it loads, and names a --before that works', needsEslint, (t) => {
  const root = fixture(t, {
    'lib/c.mjs': `export const LIMIT = 10;\n`,
    'app/main.mjs': `// main: the app.\nimport { LIMIT } from '../lib/c.mjs';\n\nexport const ITEMS = [1].map((n) => n + LIMIT);\n\nexport function later() {\n  return LIMIT;\n}\n`,
  });
  assert.throws(
    () => moveExport(eslint, root, 'LIMIT', 'lib/c.mjs', 'app/main.mjs'),
    (err) => err instanceof CodemodError && /app\/main\.mjs:3 reads LIMIT while the module loads, before app\/main\.mjs:\d+ declares it; --before ITEMS puts it above that read/.test(err.message),
  );
  const { files } = moveExport(eslint, root, 'LIMIT', 'lib/c.mjs', 'app/main.mjs', { before: 'ITEMS' });
  assert.match(files.get('app/main.mjs'), /export const LIMIT = 10;\n\nexport const ITEMS/);
  const run = runIn(root, files, `const m = await import('./app/main.mjs'); console.log(m.ITEMS[0], m.later());`);
  assert.equal(run.stdout.trim(), '11 10', run.stderr);
});

test('rename follows a class into its own body, and checks captures there', needsEslint, (t) => {
  const widget = `export class Widget {\n  static create() {\n    return new Widget();\n  }\n\n  name() {\n    return Widget.name;\n  }\n}\n`;
  const root = fixture(t, {
    'lib/w.mjs': widget,
    'lib/u.mjs': `import { Widget } from './w.mjs';\n\nexport const made = Widget.create().name();\n`,
  });
  const { files } = renameExport(eslint, root, 'lib/w.mjs', 'Widget', 'Panel');
  assert.equal(files.get('lib/w.mjs'), widget.replaceAll('Widget', 'Panel'));
  const run = runIn(root, files, `const { made } = await import('./lib/u.mjs'); console.log(made);`);
  assert.equal(run.stdout.trim(), 'Panel', run.stderr);

  const captured = fixture(t, { 'lib/w.mjs': widget.replace('return new Widget();', 'const Panel = 1;\n    return new Widget(Panel);') });
  assert.throws(() => renameExport(eslint, captured, 'lib/w.mjs', 'Widget', 'Panel'), /at lib\/w\.mjs:4 a local Panel would capture the renamed Widget/);
});

test('move points relative import() paths, in code and JSDoc, from the new folder', needsEslint, (t) => {
  const source = `// source: loading.

/**
 * Loads the value.
 * @param {import('./settings.mjs').Settings} [s]
 */
export async function load(s) {
  const { value } = await import('./settings.mjs');
  return value + (s ? 0 : 1);
}
`;
  const root = fixture(t, {
    'lib/source.mjs': source,
    'lib/settings.mjs': `/** @typedef {{ a: number }} Settings */\n\nexport const value = 41;\n`,
    'app/dest.mjs': `export const NAME = 'dest';\n`,
  });
  const { files } = moveExport(eslint, root, 'load', 'lib/source.mjs', 'app/dest.mjs');
  const dest = files.get('app/dest.mjs');
  assert.match(dest, /await import\('\.\.\/lib\/settings\.mjs'\)/);
  assert.match(dest, /@param \{import\('\.\.\/lib\/settings\.mjs'\)\.Settings\} \[s\]/);
  const run = runIn(root, files, `const { load } = await import('./app/dest.mjs'); console.log(await load());`);
  assert.equal(run.stdout.trim(), '42', run.stderr);

  const refuses = (code, re) => assert.throws(() => moveExport(eslint, fixture(t, { 'lib/source.mjs': code, 'app/dest.mjs': `export const NAME = 'dest';\n` }), 'load', 'lib/source.mjs', 'app/dest.mjs'), re);
  refuses(source.replace("await import('./settings.mjs')", 'await import(`./${s}.mjs`)'), /lib\/source\.mjs:8 imports a computed path, which can't be pointed from app\/dest\.mjs/);
  refuses(source.replace('return value', 'return import.meta.url.length + value'), /lib\/source\.mjs:9 uses import\.meta, which differs in app\/dest\.mjs/);
  // import.meta names the module, so it changes even next door.
  assert.throws(
    () => moveExport(eslint, fixture(t, { 'lib/source.mjs': source.replace('return value', 'return import.meta.url.length + value') }), 'load', 'lib/source.mjs', 'lib/a.mjs'),
    /lib\/source\.mjs:9 uses import\.meta, which differs in lib\/a\.mjs/,
  );
  // In the same folder the paths still resolve, so they stay as they are.
  const fresh = fixture(t, { 'lib/source.mjs': source, 'lib/settings.mjs': `/** @typedef {{ a: number }} Settings */\n\nexport const value = 41;\n` });
  const same = moveExport(eslint, fresh, 'load', 'lib/source.mjs', 'lib/a.mjs').files.get('lib/a.mjs');
  assert.match(same, /await import\('\.\/settings\.mjs'\)/);
});

test('a top-level await import() counts toward import cycles; one inside a function does not', needsEslint, (t) => {
  const root = fixture(t, {
    'tla/dep.mjs': `export const helper = () => 1;\n`,
    'tla/consumer.mjs': `import { helper } from './dep.mjs';\n\nexport const value = helper();\n`,
    'tla/dest.mjs': `const { value } = await import('./consumer.mjs');\n\nexport const shown = value;\n`,
    'lib/lazy.mjs': `import { fn } from '../user.mjs';\n\nexport async function lazy() {\n  const { fn: again } = await import('../user.mjs');\n  return again === fn;\n}\n`,
  });
  assert.deepEqual(structureProblems(buildGraph(eslint, root)), []);
  assert.throws(
    () => moveExport(eslint, root, 'helper', 'tla/dep.mjs', 'tla/dest.mjs'),
    (err) => err instanceof CodemodError && /import cycle: tla\/consumer\.mjs -> tla\/dest\.mjs -> tla\/consumer\.mjs/.test(err.message),
  );
});

test('move sees reads in functions called where they are written and in classes built while loading', needsEslint, (t) => {
  const main = (body) => ({ 'lib/c.mjs': `export const LIMIT = 10;\n`, 'app/main.mjs': `// main: the app.\nimport { LIMIT } from '../lib/c.mjs';\n\n${body}` });
  const refuses = (body, re) => {
    const root = fixture(t, main(body));
    assert.equal(runIn(root, [], `const m = await import('./app/main.mjs'); console.log(m.INITIAL);`).stdout.trim(), '10', 'works before the move');
    assert.throws(() => moveExport(eslint, root, 'LIMIT', 'lib/c.mjs', 'app/main.mjs'), (err) => err instanceof CodemodError && re.test(err.message), body);
  };
  refuses(`export const INITIAL = (() => LIMIT)();\n`, /app\/main\.mjs:3 reads LIMIT while the module loads/);
  refuses(`export const INITIAL = function () {\n  return LIMIT;\n}.call(null);\n`, /app\/main\.mjs:4 reads LIMIT while the module loads/);
  refuses(`class Model {\n  limit = LIMIT;\n}\n\nexport const INITIAL = new Model().limit;\n`, /app\/main\.mjs:7 reads Model -> LIMIT while the module loads/);
  refuses(`class Model {\n  constructor() {\n    this.limit = LIMIT;\n  }\n}\n\nexport const INITIAL = new Model().limit;\n`, /reads Model -> LIMIT while the module loads/);
  refuses(`class Model {\n  static make() {\n    return LIMIT;\n  }\n}\n\nexport const INITIAL = Model.make();\n`, /reads Model -> LIMIT while the module loads/);

  // A class only built later, in a function nobody calls while loading, is fine.
  const later = fixture(t, main(`class Model {\n  limit = LIMIT;\n}\n\nexport function make() {\n  return new Model().limit;\n}\n`));
  const { files } = moveExport(eslint, later, 'LIMIT', 'lib/c.mjs', 'app/main.mjs');
  assert.equal(runIn(later, files, `const m = await import('./app/main.mjs'); console.log(m.make());`).stdout.trim(), '10');
});

test('a top-level await sees import() through a variable or a helper it calls, but not a function called later', needsEslint, (t) => {
  const base = {
    'tla/dep.mjs': `export const helper = () => 1;\n`,
    'tla/consumer.mjs': `import { helper } from './dep.mjs';\n\nexport const value = helper();\n`,
  };
  const refuses = (dest) => {
    const root = fixture(t, { ...base, 'tla/dest.mjs': dest });
    assert.deepEqual(structureProblems(buildGraph(eslint, root)), []);
    assert.throws(
      () => moveExport(eslint, root, 'helper', 'tla/dep.mjs', 'tla/dest.mjs'),
      (err) => err instanceof CodemodError && /import cycle: tla\/consumer\.mjs -> tla\/dest\.mjs -> tla\/consumer\.mjs/.test(err.message),
      dest,
    );
  };
  refuses(`const pending = import('./consumer.mjs');\n\nexport const shown = (await pending).value;\n`);
  refuses(`function loadConsumer() {\n  return import('./consumer.mjs');\n}\n\nconst { value } = await loadConsumer();\n\nexport const shown = value;\n`);
  refuses(`const loadConsumer = async () => (await import('./consumer.mjs')).value;\n\nexport const shown = await loadConsumer();\n`);

  const root = fixture(t, { ...base, 'tla/dest.mjs': `export async function later() {\n  return (await import('./consumer.mjs')).value;\n}\n\nawait Promise.resolve();\n` });
  const { files } = moveExport(eslint, root, 'helper', 'tla/dep.mjs', 'tla/dest.mjs');
  const run = runIn(root, files, `const { later } = await import('./tla/dest.mjs'); console.log(await later());`);
  assert.equal(run.stdout.trim(), '1', run.stderr);
});

test('rename and move work on the real modules, keeping multi-line imports', needsEslint, () => {
  const graph = buildGraph(eslint, repoDir);
  const P = 'sidecars/context_monitor/parser';
  const renamed = renameExport(eslint, repoDir, `${P}/compaction.mjs`, 'planCompaction', 'planCompactionFor', { graph });
  assert.deepEqual([...renamed.files.keys()].sort(), ['sidecars/context_monitor/parser.mjs', `${P}/analyze.mjs`, `${P}/compaction.mjs`, `${P}/learning.mjs`, 'test/compaction-plan.test.mjs']);
  assert.match(renamed.files.get(`${P}/compaction.mjs`), /ReturnType<typeof planCompactionFor>/);

  const moved = moveExport(eslint, repoDir, 'normalizeModelKey', `${P}/models.mjs`, `${P}/transcript.mjs`, { graph });
  const parserTest = moved.files.get('test/parser.test.mjs');
  assert.match(parserTest, /import \{\n {2}extractModelEffort,\n[\s\S]*?\n\} from '\.\.\/sidecars\/context_monitor\/parser\/models\.mjs';/, 'a multi-line import stays multi-line');
  assert.match(parserTest, /import \{ normalizeModelKey \} from '\.\.\/sidecars\/context_monitor\/parser\/transcript\.mjs';/);
  assert.match(moved.files.get(`${P}/transcript.mjs`), /export function normalizeModelKey\(rawModel\)/);

  assert.throws(() => moveExport(eslint, repoDir, 'cycleCost', `${P}/compaction.mjs`, `${P}/pricing.mjs`, { graph }), /uses cycleCostTerms, which .* doesn't export/);
});

test('the command line renames and moves modules under --root', needsEslint, (t) => {
  const root = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [join(repoDir, 'scripts', 'codemod.mjs'), ...args, '--root', root], { encoding: 'utf8' });
  const b = () => readFileSync(join(root, 'lib/b.mjs'), 'utf8');

  const dry = run('rename', 'double', 'twofold', '--in', 'lib/a.mjs', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would change lib\/b\.mjs/);
  assert.equal(b(), FILES['lib/b.mjs']);

  const moved = run('move', 'BASE', 'lib/b.mjs', '--from', 'lib/a.mjs');
  assert.equal(moved.status, 1, 'b imports a, and a would import BASE from b');
  assert.match(moved.stderr, /import cycle/);
  assert.equal(b(), FILES['lib/b.mjs']);

  const renamed = run('rename', 'double', 'twofold', '--in', 'lib/a.mjs');
  assert.equal(renamed.status, 0, renamed.stderr);
  assert.match(b(), /twofold\(twofold\(n\)\)/);
  assert.equal(run('move', 'x', 'lib/a.mjs').status, 2, '--from is required');
});

// JSDoc types: types.mjs declares Item, barrel.mjs re-exports it under the
// same name, consumer.mjs takes it under another name and inline.
const TYPE_FILES = {
  'types.mjs': `/**
 * @typedef {object} Item
 * @property {string} id
 * @property {Item[]} [children]
 */

/** @typedef {{ Item: number, list: Item[] }} Index */

/** @typedef {Item | null} MaybeItem */

/**
 * @template Item
 * @param {Item} x
 * @returns {Item}
 */
export function same(x) {
  return x;
}
`,
  'barrel.mjs': `/** @typedef {import('./types.mjs').Item} Item */

/** @param {Item} i */
export function idOf(i) {
  return i.id;
}
`,
  'consumer.mjs': `/** @typedef {import('./barrel.mjs').Item} Thing */

/** @type {import('./types.mjs').Item | undefined} */
export let last;

/** @type {'Item' | 'Other'} */
export const kind = 'Item';
`,
};

test('rename follows a typedef through import() types and same-named re-exports', needsEslint, (t) => {
  const root = fixture(t, TYPE_FILES);
  const { files } = renameTypedef(eslint, root, 'types.mjs', 'Item', 'Entry');
  const types = files.get('types.mjs');
  assert.match(types, /@typedef \{object\} Entry\n/);
  assert.match(types, /@property \{Entry\[\]\} \[children\]/);
  assert.match(types, /\{\{ Item: number, list: Entry\[\] \}\} Index/, 'an object key of the same name stays');
  assert.match(types, /\{Entry \| null\} MaybeItem/);
  assert.match(types, /@template Item\n \* @param \{Item\} x\n \* @returns \{Item\}/, 'a @template of the same name is its own type');
  assert.equal(files.get('barrel.mjs'), TYPE_FILES['barrel.mjs'].replaceAll('Item', 'Entry'));
  const consumer = files.get('consumer.mjs');
  assert.match(consumer, /import\('\.\/barrel\.mjs'\)\.Entry\} Thing/, 'its own name is kept');
  assert.match(consumer, /import\('\.\/types\.mjs'\)\.Entry \| undefined/);
  assert.match(consumer, /'Item' \| 'Other'/, 'strings stay');
  assert.deepEqual([...files.keys()].sort(), ['barrel.mjs', 'consumer.mjs', 'types.mjs']);
});

test('typedef rename refuses taken names, re-exports, and broken type imports', needsEslint, (t) => {
  const root = fixture(t, TYPE_FILES);
  const graph = buildGraph(eslint, root);
  const refuses = (file, name, newName, re) =>
    assert.throws(() => renameTypedef(eslint, root, file, name, newName, { graph }), (err) => err instanceof CodemodError && re.test(err.message), `${file} ${name} -> ${newName}`);
  refuses('types.mjs', 'Item', 'MaybeItem', /MaybeItem is already a typedef at types\.mjs:9/);
  refuses('types.mjs', 'Item', 'same', /same is already declared at types\.mjs:\d+/);
  refuses('types.mjs', 'Item', 'string', /types\.mjs:3 uses a type string, which Item renamed would hide/);
  refuses('barrel.mjs', 'Item', 'Entry', /only re-exports type Item; rename it in types\.mjs/);
  refuses('types.mjs', 'Nope', 'Entry', /doesn't declare a typedef Nope/);

  const broken = fixture(t, { ...TYPE_FILES, 'stale.mjs': `/** @type {import('./types.mjs').Gone} */\nexport let x;\n` });
  assert.deepEqual(structureProblems(buildGraph(eslint, broken)), ["stale.mjs:1 imports type Gone, which types.mjs doesn't declare"]);
});

test('typedef rename works on the real parser types, and from the command line', needsEslint, (t) => {
  const P = 'sidecars/context_monitor/parser';
  const { files } = renameTypedef(eslint, repoDir, `${P}/types.mjs`, 'Turn', 'TurnRecord');
  assert.ok(files.has('sidecars/context_monitor/parser.mjs') && files.has('hooks/context-hooks.mjs'), [...files.keys()].join(' '));
  assert.match(files.get(`${P}/types.mjs`), /@typedef \{object\} TurnRecord\n/);
  const code = [...files.values()].join('\n').split('\n').filter((l) => !l.startsWith('//'));
  assert.doesNotMatch(code.join('\n'), /\.mjs'\)\.Turn\b/, 'an example in a // comment is only listed');

  const root = fixture(t, TYPE_FILES);
  const r = spawnSync(process.execPath, [join(repoDir, 'scripts', 'codemod.mjs'), 'rename', 'Item', 'Entry', '--in', 'types.mjs', '--root', root], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Renamed type Item to Entry/);
  assert.match(readFileSync(join(root, 'barrel.mjs'), 'utf8'), /\{Entry\}/);
});
