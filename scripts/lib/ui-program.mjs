// The Context pane's ui/ scripts, read and analysed as the one program they
// make: plain scripts that index.html loads in order and that share one scope.
// test/ui-scripts.test.mjs checks them with this, and scripts/codemod.mjs
// edits them through it. Parsing and scope analysis come from ESLint (a dev
// dependency), which callers import and pass in, so CI jobs that run without
// an install can skip what needs it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A script tag in index.html: one ui/ file, by name. */
const UI_SCRIPT_TAG_RE = /<script src="\/ui\?file=([\w-]+\.js)" defer><\/script>/g;

/**
 * The ui/ scripts in the order index.html loads them, with their source.
 * @param {string} sidecarDir The sidecar folder (holds index.html and ui/).
 * @returns {{ file: string, code: string }[]} `file` relative to sidecarDir (ui/<name>.js).
 */
export function readUiScripts(sidecarDir) {
  const html = readFileSync(join(sidecarDir, 'index.html'), 'utf8');
  const files = [...html.matchAll(UI_SCRIPT_TAG_RE)].map((m) => `ui/${m[1]}`);
  if (files.length === 0) throw new Error(`${join(sidecarDir, 'index.html')} loads no ui/ scripts`);
  return files.map((file) => ({ file, code: readFileSync(join(sidecarDir, file), 'utf8') }));
}

const PREFIX = '(() => {\n';

/**
 * All of ui/ as the one function it would be: every file's top-level names
 * land in that function's scope, as they share the page's scope. Offsets in
 * `joined` map back to a file and an offset in it.
 * @param {{ file: string, code: string }[]} scripts
 */
export function joinUi(scripts) {
  /** @type {number[]} where each file starts in `joined` */
  const starts = [];
  let joined = PREFIX;
  for (const { code } of scripts) {
    starts.push(joined.length);
    joined += `${code}\n`;
  }
  joined += '})();\n';
  /** @param {number} offset in `joined` */
  const indexAt = (offset) => Math.max(0, starts.findLastIndex((s) => s <= offset));
  /** @param {number} offset in `joined` */
  const fileAt = (offset) => scripts[indexAt(offset)].file;
  /**
   * "ui/<name>.js:<line>" for an offset in `joined`.
   * @param {number} offset
   */
  const where = (offset) => {
    const i = indexAt(offset);
    const line = scripts[i].code.slice(0, offset - starts[i]).split('\n').length;
    return `${scripts[i].file}:${line}`;
  };
  return { scripts, joined, starts, indexAt, fileAt, where };
}

/** @typedef {ReturnType<typeof joinUi>} UiProgram */

/**
 * Parse a joined program with ESLint's parser and scope analysis.
 * `top` is the scope every file's top-level names are declared in.
 * @param {any} eslint The `eslint` module.
 * @param {UiProgram} program
 * @returns {{ sourceCode: any, wrapper: any, top: any }}
 */
export function parseUi(eslint, program) {
  /** @type {any} */
  let sourceCode = null;
  const messages = new eslint.Linter().verify(program.joined, {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'script' },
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
  if (fatal || !sourceCode) {
    const lines = program.joined.split('\n');
    const offset = lines.slice(0, (fatal?.line || 1) - 1).join('\n').length + 1;
    throw new Error(`${program.where(offset)}: ${fatal?.message || 'could not parse ui/'}`);
  }
  const wrapper = sourceCode.ast.body[0].expression.callee;
  return { sourceCode, wrapper, top: sourceCode.scopeManager.acquire(wrapper) };
}

/**
 * Names declared twice, used but never declared, or declared but never used.
 * @param {any} eslint The `eslint` module.
 * @param {any} globals The `globals` module.
 * @param {UiProgram} program
 * @returns {string[]} "ui/<file>.js: <message>"
 */
export function nameProblems(eslint, globals, program) {
  const messages = new eslint.Linter().verify(program.joined, {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: { ...globals.browser, acquireVsCodeApi: 'readonly' } },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  });
  const lines = program.joined.split('\n');
  return messages.map((/** @type {any} */ m) => {
    const offset = lines.slice(0, m.line - 1).join('\n').length + 1;
    return `${program.fileAt(offset)}: ${m.message}`;
  });
}

// Calls that keep a callback to run later: events, timers, observers, promise
// handlers, and the host's on* subscriptions.
const DEFERS = /^(addEventListener|setTimeout|setInterval|requestAnimationFrame|queueMicrotask|then|catch|finally|MutationObserver|ResizeObserver|IntersectionObserver|on[A-Z]\w*)$/;

/**
 * Code that runs while the page loads and reaches a name from a later file
 * (directly, or through the functions it calls).
 * @param {any} eslint The `eslint` module.
 * @param {UiProgram} program
 * @returns {string[]} "<file> uses <a> -> <b> (<file of b>) while loading"
 */
export function loadOrderProblems(eslint, program) {
  const { top } = parseUi(eslint, program);
  const order = program.scripts.map(({ file }) => file);
  /** @type {Map<any, string>} top-level variable -> file */
  const fileOf = new Map(top.variables.filter((/** @type {any} */ v) => v.defs[0]).map((/** @type {any} */ v) => [v, program.fileAt(v.defs[0].node.range[0])]));
  // A declaration whose value is a function: what it uses when called.
  const fnNode = (/** @type {any} */ v) => {
    const n = v.defs[0]?.node;
    if (n?.type === 'FunctionDeclaration') return n;
    if (n?.type === 'VariableDeclarator' && /^(Arrow)?Function(Expression)?$/.test(n.init?.type)) return n.init;
    return null;
  };
  const inside = (/** @type {any} */ node, /** @type {any} */ outer) => outer.range[0] <= node.range[0] && node.range[1] <= outer.range[1];
  // Is a reference evaluated while loading? Code inside a function is,
  // unless the function is a top-level declaration (followed through its
  // calls below) or a callback handed to something that calls it later. Any
  // other callback (forEach, map, sort, new Promise, ...) runs right away.
  const callsLater = (/** @type {any} */ call) => {
    const callee = call.callee.type === 'MemberExpression' ? call.callee.property : call.callee;
    const name = callee?.type === 'Identifier' ? callee.name : '';
    return DEFERS.test(name);
  };
  const runsNow = (/** @type {any} */ fnScope) => {
    const fn = fnScope.block;
    const parent = fn.parent;
    if (fn.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') return false;
    if ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.arguments.includes(fn)) return !callsLater(parent);
    return false;
  };
  const atLoad = (/** @type {any} */ ref) => {
    for (let s = ref.from; s && s !== top; s = s.upper) if (s.type === 'function' && !runsNow(s)) return false;
    return true;
  };
  const uses = (/** @type {any} */ v) => {
    const fn = fnNode(v);
    if (!fn) return [];
    return [...fileOf.keys()].filter((w) => w.references.some((/** @type {any} */ r) => inside(r.identifier, fn)));
  };
  /** @type {Set<string>} */
  const problems = new Set();
  for (const v of fileOf.keys()) {
    for (const ref of v.references) {
      if (!atLoad(ref)) continue;
      const from = program.fileAt(ref.identifier.range[0]);
      // Follow calls: what the referenced function uses, and so on.
      const seen = new Set();
      /** @type {[any, string[]][]} */
      const stack = [[v, [v.name]]];
      while (stack.length) {
        const [w, path] = /** @type {[any, string[]]} */ (stack.pop());
        if (seen.has(w)) continue;
        seen.add(w);
        if (order.indexOf(fileOf.get(w) || '') > order.indexOf(from)) {
          problems.add(`${from} uses ${path.join(' -> ')} (${fileOf.get(w)}) while loading`);
        }
        for (const u of uses(w)) stack.push([u, [...path, u.name]]);
      }
    }
  }
  return [...problems];
}
