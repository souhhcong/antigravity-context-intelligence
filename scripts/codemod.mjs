#!/usr/bin/env node
// Codemods for the Context pane's ui/ scripts that edit through the syntax
// tree, not the text. The scripts share one scope, so an editor's rename
// can't follow a name from one file to the next; these find a top-level
// name's declaration and every use with ESLint's scope analysis (see
// scripts/lib/ui-program.mjs), across all of ui/:
//
//   npm run codemod -- rename <name> <newName> [--dry-run]
//     Renames a top-level name where it is declared and everywhere it is
//     used. Locals and properties that share the name are left alone, and
//     `{ name }` shorthand keeps its key (`{ name: newName }`).
//
//   npm run codemod -- move <name> <file.js> [--before <other>] [--dry-run]
//     Moves the top-level declaration of <name>, with the comment right
//     above it, to ui/<file.js>: at the end, or before <other>'s declaration.
//
// Each computes the new files in memory and re-runs the checks from
// test/ui-scripts.test.mjs (every name declared once and used, nothing run
// while loading reaches a later file). It writes nothing if the edit would
// add a problem or doesn't parse. `--dir <sidecar folder>` edits another copy.
import { execFileSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { joinUi, loadOrderProblems, nameProblems, parseUi, readUiScripts } from './lib/ui-program.mjs';

const repoDir = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_DIR = join(repoDir, 'sidecars', 'context_monitor');
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

/** A refusal with a reason meant for the person running the codemod. */
export class CodemodError extends Error {}

/**
 * @typedef {{ file: string, code: string }[]} Scripts
 * @typedef {{ start: number, end: number, text: string }} Edit offsets in the joined program
 */

/**
 * Apply edits (offsets in the joined program) to the files they fall in.
 * @param {import('./lib/ui-program.mjs').UiProgram} program
 * @param {Edit[]} edits
 * @returns {Scripts}
 */
function applyEdits(program, edits) {
  const codes = program.scripts.map(({ code }) => code);
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    const i = program.indexAt(e.start);
    const base = program.starts[i];
    codes[i] = codes[i].slice(0, e.start - base) + e.text + codes[i].slice(e.end - base);
  }
  return program.scripts.map(({ file }, i) => ({ file, code: codes[i] }));
}

/**
 * Throw unless `after` parses and has no problem `before` didn't have.
 * @param {any} eslint
 * @param {any} globals
 * @param {Scripts} before
 * @param {Scripts} after
 */
function check(eslint, globals, before, after) {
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
 * Is this identifier the value of a `{ name }` shorthand property (or
 * `{ name = x }` in a pattern)? Renaming it alone would change the key.
 * @param {any} id
 */
function isShorthandValue(id) {
  const node = id.parent?.type === 'AssignmentPattern' && id.parent.left === id ? id.parent : id;
  const p = node.parent;
  return p?.type === 'Property' && p.shorthand && p.value === node;
}

/**
 * Look up a top-level name, or refuse.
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
  for (const ref of v.references) {
    for (let s = ref.from; s && s !== top; s = s.upper) {
      if (s.set.has(newName)) {
        throw new CodemodError(`at ${program.where(ref.identifier.range[0])} a local ${newName} would capture the renamed ${name}`);
      }
    }
  }
  /** @type {Map<number, any>} start -> identifier (a declarator's name is also a write reference) */
  const ids = new Map();
  for (const d of v.defs) ids.set(d.name.range[0], d.name);
  for (const r of v.references) ids.set(r.identifier.range[0], r.identifier);
  const edits = [...ids.values()].map((id) => ({
    start: id.range[0],
    end: id.range[1],
    text: isShorthandValue(id) ? `${name}: ${newName}` : newName,
  }));
  const after = applyEdits(program, edits);
  check(eslint, globals, scripts, after);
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
 * Where a top-level statement's block starts in its file: the start of its
 * line, or of the comment lines right above it (not the file's first line,
 * which says what the file covers).
 * @param {import('./lib/ui-program.mjs').UiProgram} program
 * @param {any} sourceCode
 * @param {any} stmt
 */
function blockStart(program, sourceCode, stmt) {
  const i = program.indexAt(stmt.range[0]);
  const { code } = program.scripts[i];
  const base = program.starts[i];
  let start = stmt.range[0] - base;
  const comments = sourceCode.getCommentsBefore(stmt);
  for (let c = comments.length - 1; c >= 0; c--) {
    const cs = comments[c].range[0] - base;
    const ce = comments[c].range[1] - base;
    if (cs < 0 || !/^[ \t]*\n?[ \t]*$/.test(code.slice(ce, start))) break;
    if (code.lastIndexOf('\n', cs - 1) < 0) break; // the file's first line
    start = cs;
  }
  const lineStart = code.lastIndexOf('\n', start - 1) + 1;
  if (code.slice(lineStart, start).trim()) throw new CodemodError(`${program.where(stmt.range[0])} shares its line with other code`);
  return { i, code, start: lineStart };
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
  const { i, code, start } = blockStart(program, sourceCode, stmt);
  if (i === ti) throw new CodemodError(`${name} is already in ${to}`);
  const stmtEnd = stmt.range[1] - program.starts[i];
  let end = code.indexOf('\n', stmtEnd);
  end = end < 0 ? code.length : end + 1;
  if (!/^[ \t]*(\/\/.*)?\n?$/.test(code.slice(stmtEnd, end))) throw new CodemodError(`${program.where(stmt.range[1])} shares its line with other code`);
  let block = code.slice(start, end);
  if (!block.endsWith('\n')) block += '\n';

  // Take the block out, leaving one blank line where there were two.
  let head = code.slice(0, start);
  let tail = code.slice(end);
  if (/(^|\n)\n$/.test(head) && (tail === '' || tail.startsWith('\n'))) {
    if (tail === '') head = head.slice(0, -1);
    else tail = tail.slice(1);
  }
  const codes = scripts.map((s) => s.code);
  codes[i] = head + tail;

  if (before) {
    const anchor = declarationOf(topLevel(top, before), wrapper);
    const at = blockStart(program, sourceCode, anchor);
    if (at.i !== ti) throw new CodemodError(`${before} is declared in ${scripts[at.i].file}, not ${to}`);
    codes[ti] = at.code.slice(0, at.start) + block + '\n' + at.code.slice(at.start);
  } else {
    codes[ti] = `${codes[ti].replace(/\n*$/, '')}\n\n${block}`;
  }
  const after = scripts.map(({ file }, k) => ({ file, code: codes[k] }));
  check(eslint, globals, scripts, after);
  return { scripts: after, from: scripts[i].file, to };
}

/**
 * Lines outside ui/ that mention a name: tests, docs and the like that a
 * rename leaves for the person to check.
 * @param {string} name
 */
function otherMentions(name) {
  try {
    return execFileSync('git', ['grep', '-n', '-w', '-F', name, '--', '.', ':!sidecars/context_monitor/ui', ':!vscode-extension/media'], {
      cwd: repoDir,
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean);
  } catch {
    return []; // none (git grep exits 1), or not a git checkout
  }
}

const USAGE = `Usage:
  npm run codemod -- rename <name> <newName> [--dry-run] [--dir <sidecar folder>]
  npm run codemod -- move <name> <file.js> [--before <name>] [--dry-run] [--dir <sidecar folder>]`;

/** @param {string[]} argv */
async function main(argv) {
  const args = [];
  /** @type {{ dryRun: boolean, dir: string, before?: string }} */
  const opts = { dryRun: false, dir: DEFAULT_DIR };
  for (let k = 0; k < argv.length; k++) {
    if (argv[k] === '--dry-run') opts.dryRun = true;
    else if (argv[k] === '--dir') opts.dir = resolve(argv[++k] || '');
    else if (argv[k] === '--before') opts.before = argv[++k];
    else args.push(argv[k]);
  }
  const [command, name, target] = args;
  if (!['rename', 'move'].includes(command) || !name || !target || args.length > 3) {
    console.error(USAGE);
    return 2;
  }
  const eslint = await import('eslint').catch(() => null);
  const globals = (await import('globals').catch(() => null))?.default;
  if (!eslint || !globals) {
    console.error('The codemods use ESLint: run npm install first.');
    return 1;
  }
  const before = readUiScripts(opts.dir);
  let after;
  try {
    if (command === 'rename') {
      const result = renameTopLevel(eslint, globals, before, name, target);
      after = result.scripts;
      console.log(`Renamed ${name} to ${target}: ${result.edits} place(s).`);
    } else {
      const result = moveTopLevel(eslint, globals, before, name, target, { before: opts.before });
      after = result.scripts;
      console.log(`Moved ${name} from ${result.from} to ${result.to}.`);
    }
  } catch (err) {
    if (!(err instanceof CodemodError)) throw err;
    console.error(`${command} ${name}: ${err.message}`);
    return 1;
  }
  for (const [k, { file, code }] of after.entries()) {
    if (code === before[k].code) continue;
    console.log(`  ${opts.dryRun ? 'would change' : 'changed'} ${file}`);
    if (!opts.dryRun) writeFileSync(join(opts.dir, file), code);
  }
  if (command === 'rename' && opts.dir === DEFAULT_DIR) {
    const mentions = otherMentions(name);
    if (mentions.length) console.log(`Mentions of ${name} outside ui/, not changed (check them):\n  ${mentions.join('\n  ')}`);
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

