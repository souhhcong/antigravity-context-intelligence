// What code reaches while it first runs: a ui/ script as the page loads, or
// an ES module as it is evaluated. A read that runs then and reaches a
// `const`, `let` or class before its declaration has run throws ("Cannot
// access 'x' before initialization"), and one that reaches a later ui/ file
// finds nothing. ./ui-program.mjs and ./module-codemods.mjs check for both
// through this. Works on ESLint scope analysis (eslint-scope).

// Calls that keep a callback to run later: events, timers, observers, promise
// handlers, and the host's on* subscriptions.
const DEFERS = /^(addEventListener|setTimeout|setInterval|requestAnimationFrame|queueMicrotask|then|catch|finally|MutationObserver|ResizeObserver|IntersectionObserver|on[A-Z]\w*)$/;

const callsLater = (/** @type {any} */ call) => {
  const callee = call.callee.type === 'MemberExpression' ? call.callee.property : call.callee;
  const name = callee?.type === 'Identifier' ? callee.name : '';
  return DEFERS.test(name);
};

/**
 * Does a function's body run as soon as the code around it does? A
 * declaration or a function stored in a variable runs when called (followed
 * through its calls instead); a callback runs right away (forEach, map, sort,
 * new Promise, ...) unless it is handed to something that calls it later.
 * @param {any} fnScope
 */
const runsNow = (fnScope) => {
  const fn = fnScope.block;
  const parent = fn.parent;
  if (fn.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') return false;
  if ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.arguments.includes(fn)) return !callsLater(parent);
  return false;
};

/**
 * Does a reference run as soon as `block`'s code does (with no function
 * between them that runs later)? Instance field initializers run on `new`,
 * not when the class is defined.
 * @param {any} ref
 * @param {any} block
 */
const runsWith = (ref, block) => {
  for (let s = ref.from; s && s.block !== block; s = s.upper) {
    if (s.type === 'function' && !runsNow(s)) return false;
    if (s.type === 'class-field-initializer' && !s.block.parent?.static) return false;
  }
  return true;
};

/** A declaration whose value is a function: what runs when it is called. */
const fnNode = (/** @type {any} */ v) => {
  const n = v.defs[0]?.node;
  if (n?.type === 'FunctionDeclaration') return n;
  if (n?.type === 'VariableDeclarator' && /^(Arrow)?Function(Expression)?$/.test(n.init?.type)) return n.init;
  return null;
};

/**
 * Every top-level binding that code reaches while `top`'s code first runs:
 * for each read that runs then, the binding it names and every binding the
 * top-level functions it calls read in turn (`path` is the chain, by name).
 * @param {any} top the scope whose code runs: a module scope, or the function
 *   ui/ is joined into (./ui-program.mjs)
 * @returns {{ ref: any, variable: any, path: string[] }[]}
 */
export function loadTimeReaches(top) {
  const declared = top.variables.filter((/** @type {any} */ v) => v.defs[0]);
  /** @type {Map<any, any[]>} */
  const usesCache = new Map();
  // What a top-level function reads when it is called.
  const uses = (/** @type {any} */ v) => {
    if (!usesCache.has(v)) {
      const fn = fnNode(v);
      usesCache.set(v, fn ? declared.filter((w) => w.references.some((/** @type {any} */ r) => fn.range[0] <= r.identifier.range[0] && r.identifier.range[1] <= fn.range[1] && runsWith(r, fn))) : []);
    }
    return /** @type {any[]} */ (usesCache.get(v));
  };
  /** @type {{ ref: any, variable: any, path: string[] }[]} */
  const out = [];
  for (const v of declared) {
    for (const ref of v.references) {
      // `const x = ...` itself is the initialization, not a read before it.
      if (ref.init || !runsWith(ref, top.block)) continue;
      const seen = new Set();
      /** @type {[any, string[]][]} */
      const stack = [[v, [v.name]]];
      while (stack.length) {
        const [w, path] = /** @type {[any, string[]]} */ (stack.pop());
        if (seen.has(w)) continue;
        seen.add(w);
        out.push({ ref, variable: w, path });
        for (const u of uses(w)) stack.push([u, [...path, u.name]]);
      }
    }
  }
  return out;
}

/**
 * Where a binding becomes usable: never before its declaration has run
 * (`const`, `let`, `class`, and `var`, which reads as undefined until then),
 * or null for a function declaration or an import, which are ready first.
 * @param {any} v
 * @returns {number | null} offset of the declaration's end
 */
export function initializedAt(v) {
  const def = v.defs[0];
  if (!def || def.type === 'FunctionName' || def.type === 'ImportBinding') return null;
  if (def.type === 'Variable' || def.type === 'ClassName') return def.node.range[1];
  return null;
}

/**
 * Reads that run while `top`'s code first runs and reach a binding of the
 * same code before its declaration has run.
 * @param {any} top
 * @returns {{ ref: any, variable: any, path: string[] }[]}
 */
export function readsBeforeInit(top) {
  return loadTimeReaches(top).filter(({ ref, variable }) => {
    const at = initializedAt(variable);
    return at !== null && ref.identifier.range[0] < at;
  });
}
