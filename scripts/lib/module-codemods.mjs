// Codemods for the repo's ES modules, through the module graph
// (./module-graph.mjs): rename an export or a JSDoc typedef everywhere it is
// taken, and move an exported declaration to another module, rewriting the
// imports. Each computes every changed file in memory and refuses
// (CodemodError) when the result doesn't parse, leaves an import (or a JSDoc
// `import('./x.mjs').Type`) naming something that doesn't exist, adds an
// import cycle (counting top-level `await import()`), breaks the parser's
// import order, or has a module read a declaration before it has run.
import { posix } from 'node:path';
import { CodemodError, IDENT_RE, applyEdits, bindingsOf, declarationBlock, isShorthandValue, removeLines } from './edits.mjs';
import { readsBeforeInit } from './init-order.mjs';
import { importTypeRe, jsdocMatches, jsdocTypes, typeofRe } from './jsdoc-types.mjs';
import { buildGraph, importCycles, importEdges, resolveSpecifier, specifierFor } from './module-graph.mjs';

/** @typedef {import('./module-graph.mjs').ModuleInfo} ModuleInfo */
/** @typedef {import('./edits.mjs').Edit} Edit */

const PARSER_INDEX = 'sidecars/context_monitor/parser.mjs';
const PARSER_DIR = 'sidecars/context_monitor/parser/';

/**
 * Problems with the import structure: imports of names a module doesn't
 * export (JSDoc type imports included), import cycles, and parser modules importing one listed after them
 * in parser.mjs's map ("Modules import each other in one direction").
 * @param {Map<string, ModuleInfo>} graph
 * @returns {string[]}
 */
export function structureProblems(graph) {
  /** @type {string[]} */
  const problems = [];
  for (const info of graph.values()) {
    for (const u of info.uses) {
      const target = graph.get(u.from);
      if (!target) continue;
      const name = u.kind === 'namespace' ? null : u.kind === 'dynamic' ? (u.specifier ? u.specifier.key.name : null) : (u.node.name ?? u.node.value);
      if (name && !target.exports.has(name)) problems.push(`${info.file}:${u.node.loc.start.line} imports ${name}, which ${u.from} doesn't export`);
    }
  }
  for (const info of graph.values()) {
    for (const t of jsdocTypes(info).imports) {
      const from = resolveSpecifier(info.root, info.file, t.spec);
      const target = from && graph.get(from);
      if (target && !jsdocTypes(target).typedefs.has(t.name) && !target.exports.has(t.name)) {
        problems.push(`${info.file}:${info.sourceCode.getLocFromIndex(t.start).line} imports type ${t.name}, which ${from} doesn't declare`);
      }
    }
  }
  const edges = importEdges(graph);
  for (const cycle of importCycles(edges)) problems.push(`import cycle: ${cycle}`);
  const index = graph.get(PARSER_INDEX);
  if (index) {
    const order = [...index.code.matchAll(/^\/\/ {3}([\w-]+\.mjs) {2,}\S/gm)].map((m) => PARSER_DIR + m[1]);
    for (const [i, file] of order.entries()) {
      for (const to of edges.get(file) || []) {
        if (to.startsWith(PARSER_DIR) && order.indexOf(to) >= i) problems.push(`${file} imports ${to}, which parser.mjs lists after it`);
      }
    }
  }
  return problems;
}

/** Per-file edits, collected before anything is applied. */
class Changes {
  /** @param {Map<string, ModuleInfo>} graph */
  constructor(graph) {
    this.graph = graph;
    /** @type {Map<string, Map<number, Edit>>} file -> start -> edit */
    this.edits = new Map();
  }

  /**
   * @param {string} file
   * @param {number} start
   * @param {number} end
   * @param {string} text
   */
  add(file, start, end, text) {
    if (!this.edits.has(file)) this.edits.set(file, new Map());
    const byStart = /** @type {Map<number, Edit>} */ (this.edits.get(file));
    const prev = byStart.get(start);
    if (prev && (prev.end !== end || prev.text !== text)) {
      // The same identifier reached twice (a specifier's local and imported
      // share a range): the longer replacement wins.
      if (prev.text.length >= text.length) return;
    }
    byStart.set(start, { start, end, text });
  }

  /** @returns {Map<string, string>} file -> new code */
  apply() {
    /** @type {Map<string, string>} */
    const out = new Map();
    for (const [file, edits] of this.edits) {
      const info = /** @type {ModuleInfo} */ (this.graph.get(file));
      out.set(file, applyEdits(info.code, [...edits.values()]));
    }
    return out;
  }
}

/**
 * Rename a variable everywhere in its module, or refuse if the new name
 * would clash, hide a global, or be captured. Returns the export names this
 * module stops using because of it (`export { old }` becomes `export { new }`).
 * @param {ModuleInfo} info
 * @param {any} variable
 * @param {string} newName
 * @param {Changes} changes
 * @param {Set<any>} [keepShorthand] shorthand properties whose key renames too
 * @returns {string[]}
 */
function renameBinding(info, variable, newName, changes, keepShorthand = new Set()) {
  const where = (/** @type {any} */ node) => `${info.file}:${node.loc.start.line}`;
  const scope = variable.scope;
  const clash = scope.set.get(newName);
  if (clash) throw new CodemodError(`${newName} is already declared at ${where(clash.identifiers[0] || clash.defs[0]?.name)}`);
  const outer = scope.through.find((/** @type {any} */ r) => r.identifier.name === newName);
  if (outer) throw new CodemodError(`${where(outer.identifier)} uses an outer ${newName}, which ${variable.name} renamed would hide`);
  // A class declaration is also bound inside its own body.
  const bindings = bindingsOf(variable);
  const refs = bindings.flatMap((b) => b.references);
  for (const ref of refs) {
    for (let s = ref.from; s && s !== scope; s = s.upper) {
      if (s.set.has(newName)) throw new CodemodError(`at ${where(ref.identifier)} a local ${newName} would capture the renamed ${variable.name}`);
    }
  }
  /** @type {string[]} */
  const exportsDropped = [];
  const ids = new Map();
  for (const id of variable.identifiers) ids.set(id.range[0], id);
  for (const r of refs) ids.set(r.identifier.range[0], r.identifier);
  for (const id of ids.values()) {
    const p = id.parent;
    const shorthand = isShorthandValue(id);
    const prop = shorthand ? (id.parent.type === 'AssignmentPattern' ? id.parent.parent : id.parent) : null;
    if (p?.type === 'ExportSpecifier' && p.local === id && p.exported.range[0] === id.range[0]) exportsDropped.push(variable.name);
    changes.add(info.file, id.range[0], id.range[1], shorthand && !keepShorthand.has(prop) ? `${variable.name}: ${newName}` : newName);
  }
  // JSDoc types read module-level values as `typeof name`.
  if (scope.type === 'module') {
    for (const m of jsdocMatches(info, typeofRe(variable.name))) changes.add(info.file, m.start, m.end, newName);
  }
  return exportsDropped;
}

/**
 * Rename an export: in the module that declares it and in every module that
 * imports it, re-exports it (following parser.mjs and other re-exports), or
 * reads it from a namespace or `await import()`. A module that imports it
 * under its own name renames its local binding too; one that aliases it
 * (`import { a as b }`) keeps its alias.
 * @param {any} eslint
 * @param {string} root
 * @param {string} file the module that declares the export, relative to root
 * @param {string} name
 * @param {string} newName
 * @param {{ graph?: Map<string, ModuleInfo> }} [options]
 * @returns {{ files: Map<string, string>, edits: number }}
 */
export function renameExport(eslint, root, file, name, newName, { graph = buildGraph(eslint, root) } = {}) {
  if (!IDENT_RE.test(newName)) throw new CodemodError(`${newName} is not a valid name`);
  if (newName === name) throw new CodemodError(`${name} already has that name`);
  const info = graph.get(file);
  if (!info) throw new CodemodError(`${file} is not an ES module in the repo`);
  const exp = info.exports.get(name);
  if (!exp) throw new CodemodError(`${file} doesn't export ${name}`);
  if (exp.reexportFrom) throw new CodemodError(`${file} only re-exports ${name}; rename it in ${exp.reexportFrom}`);
  if (info.exports.has(newName)) throw new CodemodError(`${file} already exports ${newName}`);
  const changes = new Changes(graph);

  if (exp.local.name === name) {
    renameBinding(info, info.module.set.get(name), newName, changes);
  } else {
    changes.add(file, exp.exported.range[0], exp.exported.range[1], newName); // export { local as name }
  }

  /** @type {[string, string][]} modules whose export `name` is now `newName` */
  const queue = [[file, name]];
  const seen = new Set();
  while (queue.length) {
    const [from, old] = /** @type {[string, string]} */ (queue.shift());
    if (seen.has(`${from}\0${old}`)) continue;
    seen.add(`${from}\0${old}`);
    for (const m of graph.values()) {
      // A binding taken from `from` and exported again as is (`export { old }`)
      // renames that export too: follow it on to this module's importers.
      const followExports = (/** @type {string[]} */ dropped) => {
        for (const name of dropped) {
          if (m.exports.has(newName)) throw new CodemodError(`${m.file} exports ${name} and already exports ${newName}`);
          queue.push([m.file, name]);
        }
      };
      for (const j of jsdocMatches(m, importTypeRe(old))) {
        if (resolveSpecifier(root, m.file, j.match[2]) === from) changes.add(m.file, j.start, j.end, newName);
      }
      for (const u of m.uses) {
        if (u.from !== from) continue;
        if (u.kind === 'import' && (u.node.name ?? u.node.value) === old) {
          if (u.specifier.local.name === old) {
            followExports(renameBinding(m, u.binding, newName, changes));
            changes.add(m.file, u.node.range[0], u.node.range[1], newName);
          } else {
            changes.add(m.file, u.node.range[0], u.node.range[1], newName);
          }
        } else if (u.kind === 'reexport' && (u.node.name ?? u.node.value) === old) {
          const exported = u.specifier.exported;
          if (exported.range[0] === u.node.range[0]) {
            if (m.exports.has(newName)) throw new CodemodError(`${m.file} re-exports ${old} and already exports ${newName}`);
            changes.add(m.file, u.node.range[0], u.node.range[1], newName);
            queue.push([m.file, old]);
          } else {
            changes.add(m.file, u.node.range[0], u.node.range[1], newName);
          }
        } else if ((u.kind === 'namespace' || (u.kind === 'dynamic' && !u.specifier)) && u.binding) {
          for (const r of u.binding.references) {
            const mem = r.identifier.parent;
            if (mem?.type === 'MemberExpression' && mem.object === r.identifier && !mem.computed && mem.property.name === old) {
              changes.add(m.file, mem.property.range[0], mem.property.range[1], newName);
            }
          }
        } else if (u.kind === 'dynamic' && u.specifier && u.specifier.key.name === old) {
          const prop = u.specifier;
          if (prop.shorthand) {
            followExports(renameBinding(m, u.binding, newName, changes, new Set([prop])));
          } else {
            changes.add(m.file, prop.key.range[0], prop.key.range[1], newName);
          }
        }
      }
    }
  }
  const files = changes.apply();
  verify(eslint, root, graph, files);
  return { files, edits: [...changes.edits.values()].reduce((n, e) => n + e.size, 0) };
}

/**
 * Rename a typedef's declaration and every bare use of it in one module, or
 * refuse if the new name is taken there.
 * @param {ModuleInfo} info
 * @param {string} name
 * @param {string} newName
 * @param {Changes} changes
 */
function renameTypeIn(info, name, newName, changes) {
  const types = jsdocTypes(info);
  const line = (/** @type {number} */ at) => `${info.file}:${info.sourceCode.getLocFromIndex(at).line}`;
  const taken = types.typedefs.get(newName);
  if (taken) throw new CodemodError(`${newName} is already a typedef at ${line(taken.start)}`);
  const value = info.module.set.get(newName);
  if (value) throw new CodemodError(`${newName} is already declared at ${line(value.identifiers[0]?.range[0] ?? 0)}`);
  const used = types.refs.find((r) => r.name === newName && !types.templates[r.comment].has(newName));
  if (used) throw new CodemodError(`${line(used.start)} uses a type ${newName}, which ${name} renamed would hide`);
  const template = types.templates.findIndex((t) => t.has(newName));
  if (template >= 0 && types.refs.some((r) => r.name === name)) throw new CodemodError(`${info.file} has a @template ${newName}, which could capture the renamed ${name}`);
  const decl = /** @type {{ start: number, end: number }} */ (types.typedefs.get(name));
  changes.add(info.file, decl.start, decl.end, newName);
  for (const r of types.refs) {
    if (r.name === name && !types.templates[r.comment].has(name)) changes.add(info.file, r.start, r.end, newName);
  }
}

/**
 * Rename a JSDoc typedef (or callback) in the module that declares it, in
 * every JSDoc import type that takes it (`import(<module>).Name`), and in
 * the typedefs that re-export it under the same name (as parser.mjs does for
 * Turn), followed on to their importers. A typedef that takes it under another name keeps that name.
 * @param {any} eslint
 * @param {string} root
 * @param {string} file the module that declares the typedef, relative to root
 * @param {string} name
 * @param {string} newName
 * @param {{ graph?: Map<string, ModuleInfo> }} [options]
 * @returns {{ files: Map<string, string>, edits: number }}
 */
export function renameTypedef(eslint, root, file, name, newName, { graph = buildGraph(eslint, root) } = {}) {
  if (!IDENT_RE.test(newName)) throw new CodemodError(`${newName} is not a valid name`);
  if (newName === name) throw new CodemodError(`${name} already has that name`);
  const info = graph.get(file);
  if (!info) throw new CodemodError(`${file} is not an ES module in the repo`);
  const types = jsdocTypes(info);
  if (!types.typedefs.has(name)) throw new CodemodError(`${file} doesn't declare a typedef ${name}`);
  const own = types.imports.find((t) => t.aliasOf === name);
  if (own && resolveSpecifier(root, file, own.spec)) throw new CodemodError(`${file} only re-exports type ${name}; rename it in ${resolveSpecifier(root, file, own.spec)}`);
  const changes = new Changes(graph);
  renameTypeIn(info, name, newName, changes);

  /** @type {string[]} modules whose type `name` is now `newName` */
  const queue = [file];
  const seen = new Set();
  while (queue.length) {
    const from = /** @type {string} */ (queue.shift());
    if (seen.has(from)) continue;
    seen.add(from);
    for (const m of graph.values()) {
      for (const t of jsdocTypes(m).imports) {
        if (t.name !== name || resolveSpecifier(root, m.file, t.spec) !== from) continue;
        changes.add(m.file, t.start, t.end, newName);
        if (t.aliasOf === name) {
          renameTypeIn(m, name, newName, changes);
          queue.push(m.file);
        }
      }
    }
  }
  const files = changes.apply();
  verify(eslint, root, graph, files);
  return { files, edits: [...changes.edits.values()].reduce((n, e) => n + e.size, 0) };
}

/**
 * Rename what a module calls `name`: an export (renameExport) or, when it
 * exports no such value, a JSDoc typedef (renameTypedef).
 * @param {any} eslint
 * @param {string} root
 * @param {string} file relative to root
 * @param {string} name
 * @param {string} newName
 * @param {{ graph?: Map<string, ModuleInfo> }} [options]
 * @returns {{ files: Map<string, string>, edits: number, kind: 'export' | 'type' }}
 */
export function renameInModule(eslint, root, file, name, newName, { graph = buildGraph(eslint, root) } = {}) {
  const info = graph.get(file);
  if (!info) throw new CodemodError(`${file} is not an ES module in the repo`);
  const isType = jsdocTypes(info).typedefs.has(name);
  if (info.exports.has(name) && isType) throw new CodemodError(`${file} has both an export and a typedef named ${name}; rename one by hand first`);
  if (isType) return { ...renameTypedef(eslint, root, file, name, newName, { graph }), kind: 'type' };
  return { ...renameExport(eslint, root, file, name, newName, { graph }), kind: 'export' };
}

/**
 * Throw unless the changed files parse and add no structure problem.
 * @param {any} eslint
 * @param {string} root
 * @param {Map<string, ModuleInfo>} graph before
 * @param {Map<string, string>} files changed file -> code
 */
function verify(eslint, root, graph, files) {
  let after;
  try {
    after = buildGraph(eslint, root, files);
  } catch (err) {
    throw new CodemodError(`the result doesn't parse: ${err.message}`);
  }
  const old = new Set(structureProblems(graph).map(stripLine));
  const added = structureProblems(after).filter((p) => !old.has(stripLine(p)));
  for (const file of files.keys()) {
    const was = new Set(graph.get(file) ? initProblems(/** @type {ModuleInfo} */ (graph.get(file))).map(stripLines) : []);
    added.push(...initProblems(/** @type {ModuleInfo} */ (after.get(file))).filter((p) => !was.has(stripLines(p))));
  }
  if (added.length) throw new CodemodError(`this would leave the modules with problems, so nothing was changed:\n  ${added.join('\n  ')}`);
}

/**
 * Reads that run while a module is evaluated and reach one of its `const`s,
 * `let`s or classes before the declaration has run, which throws. Each names
 * the top-level statement holding the read: a declaration moved above it
 * (`--before <name>`) is ready in time.
 * @param {ModuleInfo} info
 * @returns {string[]}
 */
function initProblems(info) {
  const line = (/** @type {number} */ at) => `${info.file}:${info.sourceCode.getLocFromIndex(at).line}`;
  return [
    ...new Set(
      readsBeforeInit(info.module).map(({ ref, variable, path }) => {
        const stmt = topStatement(ref.identifier);
        const decl = stmt?.type === 'ExportNamedDeclaration' || stmt?.type === 'ExportDefaultDeclaration' ? stmt.declaration : stmt;
        const named = decl?.type === 'VariableDeclaration' ? decl.declarations[0]?.id?.name : decl?.id?.name;
        const hint = named ? `; --before ${named} puts it above that read` : '';
        return `${line(ref.identifier.range[0])} reads ${path.join(' -> ')} while the module loads, before ${line(variable.defs[0].name.range[0])} declares it${hint}`;
      }),
    ),
  ];
}

// Line numbers move when lines are added above; compare problems without them.
const stripLine = (/** @type {string} */ p) => p.replace(/:\d+ /, ' ');
const stripLines = (/** @type {string} */ p) => p.replace(/:\d+/g, '');

/**
 * An import or export-from statement as a list of specifiers, rewritten as
 * one line when it changes.
 */
class SpecifierList {
  /**
   * @param {'import' | 'export'} kind
   * @param {string} sourceText the quoted module specifier
   * @param {{ name: string, as: string }[]} specs name in the source module, name here
   * @param {any} [statement] the statement it came from
   */
  constructor(kind, sourceText, specs, statement = null) {
    /** @type {'import' | 'export'} */ this.kind = kind;
    /** @type {string} */ this.sourceText = sourceText;
    /** @type {{ name: string, as: string }[]} */ this.specs = specs;
    this.statement = statement;
    this.sorted = specs.every((s, i) => i === 0 || specs[i - 1].name <= s.name);
    this.changed = false;
    // A list written one specifier per line stays that way.
    this.indent = statement && statement.loc.start.line !== statement.loc.end.line && statement.specifiers.length ? ' '.repeat(statement.specifiers[0].loc.start.column) : '';
  }

  /** @param {any} stmt */
  static of(stmt, /** @type {string} */ code) {
    const kind = stmt.type === 'ImportDeclaration' ? 'import' : 'export';
    const specs = stmt.specifiers.map((/** @type {any} */ s) =>
      kind === 'import' ? { name: s.imported.name ?? s.imported.value, as: s.local.name } : { name: s.local.name ?? s.local.value, as: s.exported.name ?? s.exported.value },
    );
    return new SpecifierList(kind, code.slice(stmt.source.range[0], stmt.source.range[1]), specs, stmt);
  }

  /** @param {string} name */
  remove(name) {
    const before = this.specs.length;
    this.specs = this.specs.filter((s) => s.name !== name);
    this.changed ||= this.specs.length !== before;
  }

  /** @param {{ name: string, as: string }} spec */
  addSpec(spec) {
    if (this.specs.some((s) => s.name === spec.name && s.as === spec.as)) return;
    this.specs.push(spec);
    if (this.sorted) this.specs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.changed = true;
  }

  text() {
    const items = this.specs.map((s) => (s.name === s.as ? s.name : `${s.name} as ${s.as}`));
    if (this.indent) return `${this.kind} {\n${items.map((i) => `${this.indent}${i},\n`).join('')}} from ${this.sourceText};`;
    return `${this.kind} { ${items.join(', ')} } from ${this.sourceText};`;
  }
}

/** The import and export-from statements of one module, edited as lists. */
class ModuleImports {
  /** @param {ModuleInfo} info */
  constructor(info) {
    this.info = info;
    /** @type {SpecifierList[]} */
    this.lists = [];
    for (const stmt of info.sourceCode.ast.body) {
      if ((stmt.type === 'ImportDeclaration' && stmt.specifiers.every((/** @type {any} */ s) => s.type === 'ImportSpecifier')) || (stmt.type === 'ExportNamedDeclaration' && stmt.source)) {
        this.lists.push(SpecifierList.of(stmt, info.code));
      }
    }
    /** @type {SpecifierList[]} */
    this.added = [];
  }

  /**
   * The list for `kind` statements from `module` (a repo path or a package
   * specifier), creating a new statement if there is none.
   * @param {'import' | 'export'} kind
   * @param {string} module
   */
  listFor(kind, module) {
    const isFile = module.endsWith('.mjs') && !module.includes(':');
    const target = (/** @type {SpecifierList} */ l) => {
      const value = l.sourceText.slice(1, -1);
      return isFile ? resolveSpecifier(this.info.root, this.info.file, value) === module : value === module;
    };
    const found = [...this.lists, ...this.added].find((l) => l.kind === kind && target(l));
    if (found) return found;
    const spec = isFile ? specifierFor(this.info.file, module) : module;
    const list = new SpecifierList(kind, `'${spec}'`, []);
    list.sorted = true;
    this.added.push(list);
    return list;
  }

  /** @returns {Edit[]} */
  edits() {
    const { code, sourceCode } = this.info;
    /** @type {Edit[]} */
    const edits = [];
    for (const l of this.lists) {
      if (!l.changed) continue;
      const stmt = l.statement;
      if (l.specs.length === 0) {
        const block = declarationBlock(code, sourceCode, stmt, 0, `${this.info.file}:${stmt.loc.start.line}`);
        edits.push({ start: block.start, end: block.end, text: '' });
      } else {
        edits.push({ start: stmt.range[0], end: stmt.range[1], text: l.text() });
      }
    }
    const added = this.added.filter((l) => l.specs.length);
    if (added.length) {
      const imports = sourceCode.ast.body.filter((/** @type {any} */ s) => s.type === 'ImportDeclaration');
      const anchor = imports.at(-1) || sourceCode.ast.body[0];
      let at;
      if (imports.length) {
        at = code.indexOf('\n', anchor.range[1]);
        at = at < 0 ? code.length : at + 1;
      } else {
        at = anchor ? declarationBlock(code, sourceCode, anchor, 0).start : code.length;
      }
      const text = added.map((l) => `${l.text()}\n`).join('') + (imports.length ? '' : '\n');
      edits.push({ start: at, end: at, text });
    }
    return edits;
  }
}

/**
 * Move an exported declaration (`export function`, `export const` with one
 * name, `export class`) to another module, with the comment right above it.
 * Imports the declaration needs come with it; every module that imported it
 * from the old place imports it from the new one (parser.mjs's re-export
 * included); the old module imports it back if it still uses it.
 * @param {any} eslint
 * @param {string} root
 * @param {string} name
 * @param {string} fromFile relative to root
 * @param {string} toFile relative to root
 * @param {{ before?: string, graph?: Map<string, ModuleInfo> }} [options]
 * @returns {{ files: Map<string, string> }}
 */
export function moveExport(eslint, root, name, fromFile, toFile, { before, graph = buildGraph(eslint, root) } = {}) {
  const from = graph.get(fromFile);
  const to = graph.get(toFile);
  if (!from) throw new CodemodError(`${fromFile} is not an ES module in the repo`);
  if (!to) throw new CodemodError(`${toFile} is not an ES module in the repo (create it first)`);
  if (fromFile === toFile) throw new CodemodError(`${name} is already in ${toFile}`);
  const exp = from.exports.get(name);
  if (!exp?.declaration) throw new CodemodError(`${fromFile} doesn't declare export ${name} (export function, class or const)`);
  const decl = exp.declaration;
  if (decl.type === 'VariableDeclaration' && decl.declarations.length > 1) throw new CodemodError(`${name} shares its declaration with other names; split it first`);
  if (to.module.set.has(name) && !to.uses.some((u) => u.kind === 'import' && u.from === fromFile && u.specifier.local.name === name && (u.node.name ?? u.node.value) === name)) {
    throw new CodemodError(`${toFile} already declares ${name}`);
  }
  const stmt = exp.statement;
  const where = `${fromFile}:${stmt.loc.start.line}`;
  const block = declarationBlock(from.code, from.sourceCode, stmt, 0, where);
  const inside = (/** @type {any} */ node) => stmt.range[0] <= node.range[0] && node.range[1] <= stmt.range[1];
  const self = from.module.set.get(name);

  // What the declaration uses from its module: imports and other declarations.
  /** @type {Map<string, ModuleImports>} */
  const imports = new Map();
  const importsOf = (/** @type {string} */ file) => {
    if (!imports.has(file)) imports.set(file, new ModuleImports(/** @type {ModuleInfo} */ (graph.get(file))));
    return /** @type {ModuleImports} */ (imports.get(file));
  };
  /** @type {Edit[]} */
  const fromEdits = [];
  for (const v of from.module.variables) {
    if (v === self || !v.references.some((/** @type {any} */ r) => inside(r.identifier))) continue;
    const def = v.defs[0];
    if (def?.type === 'ImportBinding') {
      const importDecl = def.parent;
      if (def.node.type !== 'ImportSpecifier') throw new CodemodError(`${name} uses ${v.name}, a default or namespace import; move it by hand`);
      const source = importDecl.source.value;
      const resolved = resolveSpecifier(root, fromFile, source);
      const module = resolved || source;
      const imported = def.node.imported.name ?? def.node.imported.value;
      if (resolved === toFile) {
        if (imported !== v.name) throw new CodemodError(`${name} uses ${v.name}, imported from ${toFile} as ${imported}; rename it first`);
      } else {
        importsOf(toFile).listFor('import', module).addSpec({ name: imported, as: v.name });
      }
      if (v.references.every((/** @type {any} */ r) => inside(r.identifier))) {
        importsOf(fromFile).lists.find((l) => l.statement === importDecl)?.remove(imported);
      }
    } else if (from.exports.get(v.name)?.local?.name === v.name) {
      importsOf(toFile).listFor('import', fromFile).addSpec({ name: v.name, as: v.name });
    } else {
      throw new CodemodError(`${name} uses ${v.name}, which ${fromFile} doesn't export; move or export it first`);
    }
  }
  // The old module still using it imports it from the new one.
  if (self.references.some((/** @type {any} */ r) => !inside(r.identifier))) {
    importsOf(fromFile).listFor('import', toFile).addSpec({ name, as: name });
  }
  fromEdits.push({ start: block.start, end: block.end, text: '' });

  // Everyone who took it from the old module takes it from the new one.
  /** @type {[string, Edit][]} */
  const dynamicEdits = [];
  for (const m of graph.values()) {
    for (const u of m.uses) {
      if (u.from !== fromFile) continue;
      const taken = u.kind === 'import' || u.kind === 'reexport' ? (u.node.name ?? u.node.value) : u.kind === 'dynamic' && u.specifier ? u.specifier.key.name : null;
      if (u.kind === 'namespace' || (u.kind === 'dynamic' && !u.specifier)) {
        const viaMember = u.binding?.references.some((/** @type {any} */ r) => r.identifier.parent?.type === 'MemberExpression' && !r.identifier.parent.computed && r.identifier.parent.property.name === name);
        if (viaMember) throw new CodemodError(`${m.file}:${u.node.loc.start.line} reads ${name} from a namespace of ${fromFile}; change it by hand`);
        continue;
      }
      if (taken !== name) continue;
      if (u.kind === 'dynamic') {
        // `const { name } = await import('...')` taking only this name: point it at the new module.
        const pattern = u.statement.id;
        const call = u.statement.init?.type === 'AwaitExpression' ? u.statement.init.argument : u.statement.init;
        if (pattern.properties.length !== 1 || call?.type !== 'ImportExpression') {
          throw new CodemodError(`${m.file}:${u.node.loc.start.line} takes ${name} and more from await import(); change it by hand`);
        }
        dynamicEdits.push([m.file, { start: call.source.range[0], end: call.source.range[1], text: `'${specifierFor(m.file, toFile)}'` }]);
        continue;
      }
      const list = importsOf(m.file).lists.find((l) => l.statement === u.statement);
      const as = u.kind === 'import' ? u.specifier.local.name : (u.specifier.exported.name ?? u.specifier.exported.value);
      list?.remove(name);
      if (m.file === toFile) {
        if (as !== name) throw new CodemodError(`${toFile} imports ${name} as ${as}; rename that first`);
        continue;
      }
      importsOf(m.file).listFor(u.kind === 'import' ? 'import' : 'export', toFile).addSpec({ name, as });
    }
  }

  /** @type {Map<string, Edit[]>} */
  const editsByFile = new Map();
  const push = (/** @type {string} */ file, /** @type {Edit[]} */ edits) => editsByFile.set(file, [...(editsByFile.get(file) || []), ...edits]);
  for (const [file, mi] of imports) push(file, mi.edits());
  for (const [file, edit] of dynamicEdits) push(file, [edit]);
  push(fromFile, fromEdits);

  // JSDoc types: import('<old module>').name now points at the new module,
  // and `typeof name` left in the old one (with no import back) reads it
  // from there.
  const outsideBlock = (/** @type {string} */ file, /** @type {number} */ at) => file !== fromFile || at < block.start || at >= block.end;
  for (const m of graph.values()) {
    for (const j of jsdocMatches(m, importTypeRe(name))) {
      const start = j.end - j.match[0].length;
      if (resolveSpecifier(root, m.file, j.match[2]) !== fromFile || !outsideBlock(m.file, start)) continue;
      if (m.file === toFile) push(m.file, [{ start, end: j.end, text: name }]);
      else push(m.file, [{ start, end: j.end, text: `import(${j.match[1]}${specifierFor(m.file, toFile)}${j.match[1]}).${name}` }]);
    }
  }
  if (!self.references.some((/** @type {any} */ r) => !inside(r.identifier))) {
    for (const j of jsdocMatches(from, typeofRe(name))) {
      if (outsideBlock(fromFile, j.start)) push(fromFile, [{ start: j.start, end: j.end, text: `import('${specifierFor(fromFile, toFile)}').${name}` }]);
    }
  }

  /** @type {Map<string, string>} */
  const files = new Map();
  for (const [file, edits] of editsByFile) {
    const info = /** @type {ModuleInfo} */ (graph.get(file));
    // The moved block's removal leaves blank lines to tidy; other edits are exact.
    if (file === fromFile) {
      const others = edits.filter((e) => e !== fromEdits[0]);
      const marked = applyEdits(info.code, [...others, { start: block.start, end: block.end, text: '\u0000' }]);
      const at = marked.indexOf('\u0000');
      files.set(file, removeLines(marked, at, at + 1));
    } else {
      files.set(file, applyEdits(info.code, edits));
    }
  }

  // Put the block into the new module, with the relative paths in it
  // pointed from there.
  let blockText = applyEdits(from.code.slice(block.start, block.end), rebasePaths(from, block, toFile));
  if (!blockText.endsWith('\n')) blockText += '\n';
  const toCode = files.get(toFile) ?? to.code;
  let newTo;
  if (before) {
    // Re-parse: the import edits above may have shifted offsets.
    const reparsed = buildGraph(eslint, root, new Map([[toFile, toCode]])).get(toFile);
    const anchorVar = reparsed?.module.set.get(before);
    const anchorStmt = anchorVar?.defs[0] && topStatement(anchorVar.defs[0].node);
    if (!anchorStmt) throw new CodemodError(`${toFile} has no top-level ${before}`);
    const at = declarationBlock(toCode, reparsed?.sourceCode, anchorStmt, 0, `${toFile}:${anchorStmt.loc.start.line}`).start;
    newTo = `${toCode.slice(0, at)}${blockText}\n${toCode.slice(at)}`;
  } else {
    newTo = `${toCode.replace(/\n*$/, '')}\n\n${blockText}`;
  }
  files.set(toFile, newTo);
  verify(eslint, root, graph, files);
  return { files };
}

/**
 * Relative paths in a moved block resolve from the module it leaves:
 * `import('./x.mjs')` in its code and `import('./x.mjs').Type` in its JSDoc.
 * Edits (offsets within the block) that point them from `toFile` instead, or
 * refuse what can't be pointed: an `import()` of a computed path when the
 * block changes folders, or `import.meta` (it names the module) in any move.
 * @param {ModuleInfo} from
 * @param {{ start: number, end: number }} block
 * @param {string} toFile
 * @returns {Edit[]}
 */
function rebasePaths(from, block, toFile) {
  const sameFolder = posix.dirname(from.file) === posix.dirname(toFile);
  const rebase = (/** @type {string} */ spec) => {
    const [path, ...query] = spec.split('?');
    const rel = posix.relative(posix.dirname(toFile), posix.join(posix.dirname(from.file), path));
    return [/^\.\.?\//.test(rel) ? rel : `./${rel}`, ...query].join('?');
  };
  const where = (/** @type {any} */ node) => `${from.file}:${node.loc.start.line}`;
  /** @type {Edit[]} */
  const edits = [];
  walk(from.sourceCode.ast, (node) => {
    if (node.range[1] <= block.start || node.range[0] >= block.end) return false;
    // import.meta.url and .filename name the module itself, in any folder.
    if (node.type === 'MetaProperty' && node.meta.name === 'import') {
      throw new CodemodError(`${where(node)} uses import.meta, which differs in ${toFile}; move it by hand`);
    }
    if (node.type === 'ImportExpression' && !sameFolder) {
      const src = node.source;
      const spec = src.type === 'Literal' && typeof src.value === 'string' ? src.value : src.type === 'TemplateLiteral' && src.expressions.length === 0 ? src.quasis[0].value.cooked : null;
      if (spec === null) throw new CodemodError(`${where(node)} imports a computed path, which can't be pointed from ${toFile}; move it by hand`);
      if (/^\.\.?\//.test(spec)) {
        const q = from.code[src.range[0]];
        edits.push({ start: src.range[0] - block.start, end: src.range[1] - block.start, text: `${q}${rebase(spec)}${q}` });
      }
    }
    return true;
  });
  if (sameFolder) return edits;
  for (const c of from.sourceCode.getAllComments()) {
    if (c.type !== 'Block' || c.range[1] <= block.start || c.range[0] >= block.end) continue;
    for (const m of c.value.matchAll(/import\(\s*(['"])(\.\.?\/[^'"]+)\1\s*\)/g)) {
      const start = c.range[0] + 2 + /** @type {number} */ (m.index) + m[0].indexOf(m[2]);
      edits.push({ start: start - block.start, end: start + m[2].length - block.start, text: rebase(m[2]) });
    }
  }
  return edits;
}

/**
 * Visit a syntax tree depth first; `visit` returns false to skip a node's children.
 * @param {any} node
 * @param {(node: any) => boolean} visit
 */
function walk(node, visit) {
  if (!node || typeof node.type !== 'string' || !visit(node)) return;
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue;
    const child = node[key];
    if (Array.isArray(child)) for (const c of child) walk(c, visit);
    else if (child && typeof child.type === 'string') walk(child, visit);
  }
}

/** @param {any} node */
function topStatement(node) {
  let n = node;
  while (n?.parent && n.parent.type !== 'Program') n = n.parent;
  return n?.parent?.type === 'Program' ? n : null;
}
