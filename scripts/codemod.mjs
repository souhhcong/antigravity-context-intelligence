#!/usr/bin/env node
// Codemods that edit through the syntax tree, not the text: rename a name or
// move a declaration across files, with every use followed by scope
// analysis (ESLint's, a dev dependency).
//
// The Context pane's ui/ scripts share one scope, so nothing else can follow
// a name from one of them to the next (scripts/lib/ui-program.mjs):
//
//   npm run codemod -- rename <name> <newName>
//     Renames a top-level ui/ name where it is declared and everywhere it is
//     used. Locals and properties that share the name are left alone, and
//     `{ name }` shorthand keeps its key (`{ name: newName }`).
//
//   npm run codemod -- move <name> <file.js> [--before <other>]
//     Moves the top-level declaration of <name>, with the comment right
//     above it, to ui/<file.js>: at the end, or before <other>'s declaration.
//
// The repo's ES modules (.mjs) are followed through their imports
// (scripts/lib/module-graph.mjs), tests and scripts included:
//
//   npm run codemod -- rename <name> <newName> --in <module.mjs>
//     Renames an export of <module.mjs> there and wherever it is imported,
//     re-exported (parser.mjs), or read from a namespace or `await import()`;
//     or, if <name> is a JSDoc typedef there, renames the type wherever
//     `import('./module.mjs').<name>` takes it.
//
//   npm run codemod -- move <name> <to.mjs> --from <module.mjs> [--before <other>]
//     Moves an exported declaration to another module with the imports it
//     needs, and points every import of it at the new module.
//
// Each computes the new files in memory and re-runs the checks: for ui/,
// those from test/ui-scripts.test.mjs (every name declared once and used,
// nothing run while loading reaches a later file or a declaration below
// it); for modules, those from test/module-graph.test.mjs (imports name
// real exports, no import cycles, the parser's modules import only ones
// listed above them), and that no module reads a declaration before it has
// run. It writes nothing if the edit would add a problem or doesn't parse;
// --dry-run shows the files it would change. The load-time checks are a
// guard, not a proof (see scripts/lib/init-order.mjs): run the tests after
// a move. Paths are relative to the repo; --dir (the sidecar folder) and
// --root (the repo) point at another copy.
import { execFileSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodemodError, IDENT_RE, applyEdits, bindingsOf, declarationBlock, isShorthandValue, removeLines } from './lib/edits.mjs';
import { moveExport, renameInModule } from './lib/module-codemods.mjs';
import { joinUi, loadOrderProblems, nameProblems, parseUi, readUiScripts } from './lib/ui-program.mjs';

export { CodemodError };

const repoDir = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_DIR = join(repoDir, 'sidecars', 'context_monitor');

/** @typedef {{ file: string, code: string }[]} Scripts */
/** @typedef {import('./lib/edits.mjs').Edit} Edit offsets in the joined program */

/**
 * Apply edits (offsets in the joined program) to the files they fall in.
 * @param {import('./lib/ui-program.mjs').UiProgram} program
 * @param {Edit[]} edits
 * @returns {Scripts}
 */
function applyUiEdits(program, edits) {
  /** @type {Edit[][]} */
  const perFile = program.scripts.map(() => []);
  for (const e of edits) {
    const i = program.indexAt(e.start);
    const base = program.starts[i];
    perFile[i].push({ start: e.start - base, end: e.end - base, text: e.text });
  }
  return program.scripts.map(({ file, code }, i) => ({ file, code: applyEdits(code, perFile[i]) }));
}

/**
 * Throw unless `after` parses and has no problem `before` didn't have.
 * @param {any} eslint
 * @param {any} globals
 * @param {Scripts} before
 * @param {Scripts} after
 */
function checkUi(eslint, globals, before, after) {
  const problems = (/** @type {Scripts} */ scripts) => {
    const program = joinUi(scripts);
    return [...nameProblems(eslint, globals, program), ...loadOrderProblems(eslint, program)];
  };
  const old = new Set(problems(before));
  let added;
  try {
    added = problems(after).filter((p) => !old.has(p));
  } catch (err) {
    throw new CodemodError(`the result doesn't parse: ${err.message}`);
  }
  if (added.length) throw new CodemodError(`this would leave ui/ with problems, so nothing was changed:\n  ${added.join('\n  ')}`);
}

/**
 * Look up a top-level ui/ name, or refuse.
 * @param {any} top
 * @param {string} name
 */
function topLevel(top, name) {
  const v = top.set.get(name);
  if (!v || v.defs.length === 0) throw new CodemodError(`${name} is not a top-level name in ui/`);
  return v;
}

/**
 * Rename a top-level name across every ui/ script.
 * @param {any} eslint The `eslint` module.
 * @param {any} globals The `globals` module.
 * @param {Scripts} scripts
 * @param {string} name
 * @param {string} newName
 * @returns {{ scripts: Scripts, edits: number }}
 */
export function renameTopLevel(eslint, globals, scripts, name, newName) {
  if (!IDENT_RE.test(newName)) throw new CodemodError(`${newName} is not a valid name`);
  if (newName === name) throw new CodemodError(`${name} already has that name`);
  const program = joinUi(scripts);
  const { sourceCode, top } = parseUi(eslint, program);
  const v = topLevel(top, name);
  const clash = top.set.get(newName);
  if (clash?.defs.length) throw new CodemodError(`${newName} is already declared at ${program.where(clash.defs[0].name.range[0])}`);
  // A browser global (or any undeclared name) the code reads: a top-level
  // declaration of the new name would hide it from every file.
  const global = sourceCode.scopeManager.globalScope.through.find((/** @type {any} */ r) => r.identifier.name === newName);
  if (global) throw new CodemodError(`${newName} is used as a global at ${program.where(global.identifier.range[0])}; a top-level ${newName} would hide it`);
  // A class declaration is also bound inside its own body.
  const bindings = bindingsOf(v);
  const refs = bindings.flatMap((b) => b.references);
  for (const ref of refs) {
    for (let s = ref.from; s && s !== top; s = s.upper) {
      if (s.set.has(newName)) {
        throw new CodemodError(`at ${program.where(ref.identifier.range[0])} a local ${newName} would capture the renamed ${name}`);
      }
    }
  }
  /** @type {Map<number, any>} start -> identifier (a declarator's name is also a write reference) */
  const ids = new Map();
  for (const d of v.defs) ids.set(d.name.range[0], d.name);
  for (const r of refs) ids.set(r.identifier.range[0], r.identifier);
  const edits = [...ids.values()].map((id) => ({
    start: id.range[0],
    end: id.range[1],
    text: isShorthandValue(id) ? `${name}: ${newName}` : newName,
  }));
  const after = applyUiEdits(program, edits);
  checkUi(eslint, globals, scripts, after);
  return { scripts: after, edits: edits.length };
}

/**
 * The top-level statement that declares only `v`, or refuse.
 * @param {any} v
 * @param {any} wrapper
 */
function declarationOf(v, wrapper) {
  const def = v.defs[0];
  const stmt = def.type === 'Variable' ? def.parent : def.node;
  if (v.defs.length > 1 || stmt?.parent !== wrapper.body) {
    throw new CodemodError(`${v.name} isn't declared by one top-level statement`);
  }
  if (stmt.type === 'VariableDeclaration' && stmt.declarations.length > 1) {
    throw new CodemodError(`${v.name} shares its declaration with ${stmt.declarations.length - 1} other name(s); split it first`);
  }
  return stmt;
}

/**
 * A top-level statement's block in its ui/ file.
 * @param {import('./lib/ui-program.mjs').UiProgram} program
 * @param {any} sourceCode
 * @param {any} stmt
 */
function uiBlock(program, sourceCode, stmt) {
  const i = program.indexAt(stmt.range[0]);
  const { code } = program.scripts[i];
  const { start, end } = declarationBlock(code, sourceCode, stmt, program.starts[i], program.where(stmt.range[0]));
  return { i, code, start, end };
}

/**
 * Move a top-level declaration (and its comment) to another ui/ script.
 * @param {any} eslint The `eslint` module.
 * @param {any} globals The `globals` module.
 * @param {Scripts} scripts
 * @param {string} name
 * @param {string} toFile `cache.js` or `ui/cache.js`
 * @param {{ before?: string }} [options] Insert before this name's declaration instead of at the end.
 * @returns {{ scripts: Scripts, from: string, to: string }}
 */
export function moveTopLevel(eslint, globals, scripts, name, toFile, { before } = {}) {
  const program = joinUi(scripts);
  const { sourceCode, wrapper, top } = parseUi(eslint, program);
  const to = toFile.startsWith('ui/') ? toFile : `ui/${toFile}`;
  const ti = scripts.findIndex(({ file }) => file === to);
  if (ti < 0) throw new CodemodError(`${toFile} is not one of the ui/ scripts index.html loads`);
  const stmt = declarationOf(topLevel(top, name), wrapper);
  const { i, code, start, end } = uiBlock(program, sourceCode, stmt);
  if (i === ti) throw new CodemodError(`${name} is already in ${to}`);
  let block = code.slice(start, end);
  if (!block.endsWith('\n')) block += '\n';

  const codes = scripts.map((s) => s.code);
  codes[i] = removeLines(code, start, end);
  if (before) {
    const anchor = declarationOf(topLevel(top, before), wrapper);
    const at = uiBlock(program, sourceCode, anchor);
    if (at.i !== ti) throw new CodemodError(`${before} is declared in ${scripts[at.i].file}, not ${to}`);
    codes[ti] = at.code.slice(0, at.start) + block + '\n' + at.code.slice(at.start);
  } else {
    codes[ti] = `${codes[ti].replace(/\n*$/, '')}\n\n${block}`;
  }
  const after = scripts.map(({ file }, k) => ({ file, code: codes[k] }));
  checkUi(eslint, globals, scripts, after);
  return { scripts: after, from: scripts[i].file, to };
}

/**
 * Lines that still mention a name once the changes are made: comments,
 * strings, docs, the VS Code extension's copies, anything the codemod left
 * for the person to check. Reads tracked files, with the changed ones as
 * they would be.
 * @param {string} root
 * @param {string} name
 * @param {Map<string, string>} changed file (relative to root) -> new code
 */
function otherMentions(root, name, changed) {
  /** @type {string[]} */
  let hits = [];
  try {
    hits = execFileSync('git', ['grep', '-n', '-w', '-F', name], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch {
    // none (git grep exits 1), or not a git checkout
  }
  const word = new RegExp(`(^|[^\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
  const out = hits.filter((h) => !changed.has(h.slice(0, h.indexOf(':'))));
  for (const [file, code] of changed) {
    code.split('\n').forEach((line, k) => {
      if (word.test(line)) out.push(`${file}:${k + 1}:${line}`);
    });
  }
  return out.sort();
}

const USAGE = `Usage:
  npm run codemod -- rename <name> <newName> [--in <module.mjs>] [--dry-run]
  npm run codemod -- move <name> <file.js> [--before <other>] [--dry-run]
  npm run codemod -- move <name> <to.mjs> --from <module.mjs> [--before <other>] [--dry-run]`;

/** @param {string[]} argv */
async function main(argv) {
  const args = [];
  /** @type {{ dryRun: boolean, dir?: string, root: string, before?: string, in?: string, from?: string }} */
  const opts = { dryRun: false, root: repoDir };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--dir') opts.dir = resolve(argv[++k] || '');
    else if (a === '--root') opts.root = resolve(argv[++k] || '');
    else if (a === '--before') opts.before = argv[++k];
    else if (a === '--in') opts.in = argv[++k];
    else if (a === '--from') opts.from = argv[++k];
    else args.push(a);
  }
  const [command, name, target] = args;
  if (!['rename', 'move'].includes(command) || !name || !target || args.length > 3) {
    console.error(USAGE);
    return 2;
  }
  const modules = command === 'rename' ? Boolean(opts.in) : target.endsWith('.mjs');
  if (command === 'move' && modules && !opts.from) {
    console.error(`move to a module needs --from <module.mjs>\n${USAGE}`);
    return 2;
  }
  const eslint = await import('eslint').catch(() => null);
  const globals = (await import('globals').catch(() => null))?.default;
  if (!eslint || !globals) {
    console.error('The codemods use ESLint: run npm install first.');
    return 1;
  }
  const rel = (/** @type {string} */ p) => relative(opts.root, resolve(opts.root, p)).split(sep).join('/');

  /** @type {Map<string, string>} path relative to `base` -> new code */
  const files = new Map();
  // Paths are shown and written relative to the repo, or to --dir's sidecar
  // folder when that is another copy.
  let base = opts.root;
  try {
    if (modules) {
      if (command === 'rename') {
        const result = renameInModule(eslint, opts.root, rel(/** @type {string} */ (opts.in)), name, target);
        for (const [f, code] of result.files) files.set(f, code);
        console.log(`Renamed ${result.kind === 'type' ? 'type ' : ''}${name} to ${target}: ${result.edits} place(s).`);
      } else {
        const result = moveExport(eslint, opts.root, name, rel(/** @type {string} */ (opts.from)), rel(target), { before: opts.before });
        for (const [f, code] of result.files) files.set(f, code);
        console.log(`Moved ${name} from ${rel(/** @type {string} */ (opts.from))} to ${rel(target)}.`);
      }
    } else {
      const dir = opts.dir || (opts.root === repoDir ? DEFAULT_DIR : join(opts.root, 'sidecars', 'context_monitor'));
      if (relative(opts.root, dir).startsWith('..')) base = dir;
      const before = readUiScripts(dir);
      const result =
        command === 'rename'
          ? renameTopLevel(eslint, globals, before, name, target)
          : moveTopLevel(eslint, globals, before, name, target, { before: opts.before });
      if ('edits' in result) console.log(`Renamed ${name} to ${target}: ${result.edits} place(s).`);
      else console.log(`Moved ${name} from ${result.from} to ${result.to}.`);
      for (const [k, { file, code }] of result.scripts.entries()) {
        if (code !== before[k].code) files.set(relative(base, join(dir, file)).split(sep).join('/'), code);
      }
    }
  } catch (err) {
    if (!(err instanceof CodemodError)) throw err;
    console.error(`${command} ${name}: ${err.message}`);
    return 1;
  }
  for (const [file, code] of files) {
    console.log(`  ${opts.dryRun ? 'would change' : 'changed'} ${file}`);
    if (!opts.dryRun) writeFileSync(join(base, file), code);
  }
  if (command === 'rename' && base === opts.root) {
    const mentions = otherMentions(opts.root, name, files);
    if (mentions.length) console.log(`Still mentions ${name} (not code the rename follows; check them):\n  ${mentions.join('\n  ')}`);
  }
  if (opts.dryRun) console.log('Dry run: nothing written.');
  return 0;
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) process.exitCode = await main(process.argv.slice(2));
