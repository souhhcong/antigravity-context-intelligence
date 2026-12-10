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
