// The repo's ES modules (.mjs) as a graph: what each exports, and every place
// another module takes one of those exports (import, re-export, a namespace
// import's `ns.name`, or `const { name } = await import('./x.mjs')`).
// scripts/codemod.mjs renames and moves exports through it, and
// test/module-graph.test.mjs checks the repo's imports with it.
// Parsing comes from ESLint (a dev dependency), which callers pass in.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { reachedBodies, runsAtLoad } from './init-order.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git']);

/**
 * Every .mjs file under `root`, relative and with "/" separators: the files
 * git tracks or would track (so generated copies it ignores are left out),
 * or every one under `root` when it isn't a git checkout's top.
 * @param {string} root
 * @returns {string[]}
 */
function listModules(root) {
  if (existsSync(join(root, '.git'))) {
    try {
      const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--', '*.mjs'], { cwd: root, encoding: 'utf8' });
      return out.split('\n').filter((f) => f && existsSync(join(root, f))).sort();
    } catch {
      // fall through to a walk
    }
  }
  /** @type {string[]} */
  const found = [];
  const walk = (/** @type {string} */ dir) => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.mjs')) found.push(relative(root, path).split(sep).join('/'));
    }
  };
  walk(root);
  return found.sort();
}

/**
 * Parse one module, keeping ESLint's SourceCode (AST, scopes, comments).
 * @param {any} eslint
 * @param {string} code
 * @param {string} file for messages
 */
function parseModule(eslint, code, file) {
  /** @type {any} */
  let sourceCode = null;
  const messages = new eslint.Linter().verify(code, {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    plugins: {
      local: {
        rules: {
          capture: {
            create(/** @type {any} */ context) {
              return {
                'Program:exit'() {
                  sourceCode = context.sourceCode;
                },
              };
            },
          },
        },
      },
    },
    rules: { 'local/capture': 'error' },
  });
  const fatal = messages.find((/** @type {any} */ m) => m.fatal);
  if (fatal || !sourceCode) throw new Error(`${file}:${fatal?.line ?? 1}: ${fatal?.message || 'could not parse'}`);
  return sourceCode;
}

/**
 * The module a relative specifier names, relative to `root`, or null for a
 * package or a path outside `root`.
 * @param {string} root
 * @param {string} fromFile relative to root
 * @param {unknown} specifier
 */
export function resolveSpecifier(root, fromFile, specifier) {
  if (typeof specifier !== 'string' || !/^\.\.?\//.test(specifier)) return null;
  const abs = resolve(root, dirname(fromFile), specifier.split('?')[0]);
  const rel = relative(root, abs).split(sep).join('/');
  return rel.startsWith('..') ? null : rel;
}

/**
 * The specifier `fromFile` would use to import `toFile` ("./x.mjs", "../y/z.mjs").
 * @param {string} fromFile
 * @param {string} toFile
 */
export function specifierFor(fromFile, toFile) {
  const rel = relative(dirname(fromFile), toFile).split(sep).join('/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/** A string literal or a template with no expressions: its value. */
const staticString = (/** @type {any} */ node) => {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
};

/**
 * @typedef {{
 *   kind: 'import' | 'reexport' | 'namespace' | 'dynamic',
 *   file: string,
 *   from: string,
 *   node: any,
 *   specifier?: any,
 *   statement?: any,
 *   binding?: any,
 * }} Use
 *   import:    `import { a as b } from` — specifier is the ImportSpecifier, binding its local variable.
 *   reexport:  `export { a as b } from` — specifier is the ExportSpecifier.
 *   namespace: `import * as ns from` — binding is ns; its uses are `ns.a`.
 *   dynamic:   `const { a } = await import(...)` (specifier is the pattern's Property, binding its variable)
 *              or `const ns = await import(...)` (binding is ns).
 */

/**
 * @typedef {{
 *   root: string,
 *   file: string,
 *   code: string,
 *   sourceCode: any,
 *   module: any,
 *   exports: Map<string, { exported: any, local: any, declaration: any, statement: any, reexportFrom?: string }>,
 *   uses: Use[],
 * }} ModuleInfo
 */

/**
 * Read and parse every module under `root`.
 * @param {any} eslint
 * @param {string} root
 * @param {Map<string, string>} [overrides] file -> code to use instead of the file on disk
 * @returns {Map<string, ModuleInfo>}
 */
export function buildGraph(eslint, root, overrides = new Map()) {
  /** @type {Map<string, ModuleInfo>} */
  const graph = new Map();
  const files = new Set([...listModules(root), ...overrides.keys()]);
  for (const file of [...files].sort()) {
    const code = overrides.get(file) ?? readFileSync(join(root, file), 'utf8');
    graph.set(file, analyzeModule(eslint, root, file, code));
  }
  return graph;
}

/**
 * @param {any} eslint
 * @param {string} root
 * @param {string} file
 * @param {string} code
 * @returns {ModuleInfo}
 */
function analyzeModule(eslint, root, file, code) {
  const sourceCode = parseModule(eslint, code, file);
  const program = sourceCode.ast;
  const module = sourceCode.scopeManager.globalScope.childScopes.find((/** @type {any} */ s) => s.type === 'module');
  /** @type {ModuleInfo['exports']} */
  const exports = new Map();
  /** @type {Use[]} */
  const uses = [];
  for (const stmt of program.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      const from = stmt.source ? resolveSpecifier(root, file, stmt.source.value) : null;
      if (stmt.declaration) {
        const decl = stmt.declaration;
        const ids = decl.type === 'VariableDeclaration' ? decl.declarations.map((/** @type {any} */ d) => d.id).filter((/** @type {any} */ id) => id.type === 'Identifier') : [decl.id];
        for (const id of ids) exports.set(id.name, { exported: id, local: id, declaration: decl, statement: stmt });
      }
      for (const spec of stmt.specifiers || []) {
        const name = spec.exported.name ?? spec.exported.value;
        exports.set(name, { exported: spec.exported, local: spec.local, declaration: null, statement: stmt, reexportFrom: from || undefined });
        if (from) uses.push({ kind: 'reexport', file, from, node: spec.local, specifier: spec, statement: stmt });
      }
    } else if (stmt.type === 'ImportDeclaration') {
      const from = resolveSpecifier(root, file, stmt.source.value);
      if (!from) continue;
      for (const spec of stmt.specifiers) {
        const binding = module.set.get(spec.local.name);
        if (spec.type === 'ImportSpecifier') uses.push({ kind: 'import', file, from, node: spec.imported, specifier: spec, statement: stmt, binding });
        else if (spec.type === 'ImportNamespaceSpecifier') uses.push({ kind: 'namespace', file, from, node: spec, statement: stmt, binding });
      }
    }
  }
  // `await import('./x.mjs')`, destructured or kept as a namespace.
  const visit = (/** @type {any} */ node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ImportExpression') {
      const from = resolveSpecifier(root, file, staticString(node.source));
      let decl = node.parent;
      if (decl?.type === 'AwaitExpression') decl = decl.parent;
      if (from && decl?.type === 'VariableDeclarator') {
        const variables = sourceCode.scopeManager.getDeclaredVariables(decl);
        if (decl.id.type === 'ObjectPattern') {
          for (const prop of decl.id.properties) {
            if (prop.type !== 'Property' || prop.computed || prop.key.type !== 'Identifier') continue;
            const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
            const binding = variables.find((/** @type {any} */ v) => v.identifiers.includes(target));
            uses.push({ kind: 'dynamic', file, from, node: prop.key, specifier: prop, statement: decl, binding });
          }
        } else if (decl.id.type === 'Identifier') {
          uses.push({ kind: 'dynamic', file, from, node: decl.id, statement: decl, binding: variables[0] });
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'parent') continue;
      const child = node[key];
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child.type === 'string') visit(child);
    }
  };
  visit(program);
  return { root, file, code, sourceCode, module, exports, uses };
}

/**
 * The modules each module needs evaluated before it finishes, within the
 * graph: what it imports or re-exports from, and, in a module that awaits at
 * its top level, every literal `import()` that runs while it loads (written
 * at the top level, or in a function loading calls), since the await can
 * wait on it however the promise travels and a loop through it never settles.
 * "Runs while it loads" is ./init-order.mjs's best effort: an `import()`
 * inside a promise callback, for one, isn't counted.
 * @param {Map<string, ModuleInfo>} graph
 * @returns {Map<string, Set<string>>}
 */
export function importEdges(graph) {
  /** @type {Map<string, Set<string>>} */
  const edges = new Map([...graph.keys()].map((f) => [f, new Set()]));
  for (const info of graph.values()) {
    const add = (/** @type {unknown} */ specifier) => {
      const to = resolveSpecifier(info.root, info.file, specifier);
      if (to && graph.has(to)) edges.get(info.file)?.add(to);
    };
    for (const stmt of info.sourceCode.ast.body) {
      if (stmt.type === 'ImportDeclaration' || (stmt.type === 'ExportNamedDeclaration' && stmt.source)) add(stmt.source.value);
    }
    /** @type {any[]} */
    const dynamic = [];
    let topLevelAwait = false;
    const visit = (/** @type {any} */ node, /** @type {boolean} */ inFunction) => {
      if (!node || typeof node.type !== 'string') return;
      if (!inFunction && (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await))) topLevelAwait = true;
      if (node.type === 'ImportExpression') dynamic.push(node);
      const inner = inFunction || /Function/.test(node.type);
      for (const key of Object.keys(node)) {
        if (key === 'parent') continue;
        const child = node[key];
        if (Array.isArray(child)) for (const c of child) visit(c, inner);
        else if (child && typeof child.type === 'string') visit(child, inner);
      }
    };
    visit(info.sourceCode.ast, false);
    if (!topLevelAwait || dynamic.length === 0) continue;
    const reached = reachedBodies(info.module);
    for (const node of dynamic) if (runsAtLoad(info.module, node, reached)) add(staticString(node.source));
  }
  return edges;
}

/**
 * Import cycles, each as "a.mjs -> b.mjs -> a.mjs".
 * @param {Map<string, Set<string>>} edges
 * @returns {string[]}
 */
export function importCycles(edges) {
  /** @type {string[]} */
  const cycles = [];
  /** @type {Map<string, number>} 1 = on the stack, 2 = done */
  const state = new Map();
  /** @type {string[]} */
  const stack = [];
  const dfs = (/** @type {string} */ f) => {
    state.set(f, 1);
    stack.push(f);
    for (const g of edges.get(f) || []) {
      if (state.get(g) === 1) cycles.push([...stack.slice(stack.indexOf(g)), g].join(' -> '));
      else if (!state.has(g)) dfs(g);
    }
    stack.pop();
    state.set(f, 2);
  };
  for (const f of [...edges.keys()].sort()) if (!state.has(f)) dfs(f);
  return cycles;
}
