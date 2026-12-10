// What code reaches while it first runs: a ui/ script as the page loads, or
// an ES module as it is evaluated. A read that runs then and reaches a
// `const`, `let` or class before its declaration has run throws ("Cannot
// access 'x' before initialization"), and one that reaches a later ui/ file
// finds nothing. ./ui-program.mjs and ./module-codemods.mjs check for both
// through this. Works on ESLint scope analysis (eslint-scope).
//
// This is a guard, not a proof: it follows code that runs where it is
// written, top-level functions called while loading, and top-level classes
// constructed then, but not every way code can run (a class defined and
// built inside a function, a callback a promise runs). The tests and
// typecheck are the backstop for a codemod's result.

// Calls that keep a callback to run later: events, timers, observers, promise
// handlers, and the host's on* subscriptions.
const DEFERS = /^(addEventListener|setTimeout|setInterval|requestAnimationFrame|queueMicrotask|then|catch|finally|MutationObserver|ResizeObserver|IntersectionObserver|on[A-Z]\w*)$/;

const callsLater = (/** @type {any} */ call) => {
  const callee = call.callee.type === 'MemberExpression' ? call.callee.property : call.callee;
  const name = callee?.type === 'Identifier' ? callee.name : '';
  return DEFERS.test(name);
};

/**
 * Does a function's body run as soon as the code around it does? One called
 * where it is written runs (`(() => x)()`, `fn.call(...)`); a declaration or
 * a function stored in a variable runs when called (followed through its
 * calls instead); a callback runs right away (forEach, map, sort, new
 * Promise, ...) unless it is handed to something that calls it later.
 * @param {any} fn a function node
 */
const runsNow = (fn) => {
  const parent = fn.parent;
  if (fn.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') return false;
  if ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.callee === fn) return true;
  if (parent?.type === 'MemberExpression' && parent.object === fn && /^(call|apply)$/.test(parent.property?.name) && parent.parent?.type === 'CallExpression' && parent.parent.callee === parent) return true;
  if ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.arguments.includes(fn)) return !callsLater(parent);
  return false;
};

/** Is `node` (a function or field initializer) a member of class `cls`'s body? */
const memberOf = (/** @type {any} */ node, /** @type {any} */ cls) => Boolean(cls) && node.parent?.parent === cls.body;

/**
 * Does a reference run as soon as `block`'s code does (with no function
 * between them that runs later)? Instance field initializers run on `new`,
 * not when the class is defined. With `cls` (a class being constructed or
 * used), its constructor, methods and instance fields count as running.
 * @param {any} ref
 * @param {any} block
 * @param {any} [cls]
 */
const runsWith = (ref, block, cls = null) => {
  for (let s = ref.from; s && s.block !== block; s = s.upper) {
    if (s.type === 'function' && !runsNow(s.block) && !(memberOf(s.block, cls) && s.block.parent.type === 'MethodDefinition')) return false;
    if (s.type === 'class-field-initializer' && !s.block.parent?.static && !memberOf(s.block, cls)) return false;
  }
  return true;
};

/**
 * What runs when a top-level binding is used: a function's body when it is
 * called, or a class (its constructor, fields and methods) when it is
 * constructed or its methods called.
 * @param {any} v
 */
const bodyOf = (v) => {
  const n = v.defs[0]?.node;
  if (n?.type === 'FunctionDeclaration' || n?.type === 'ClassDeclaration') return n;
  if (n?.type === 'VariableDeclarator' && /^((Arrow)?Function|Class)(Expression)?$/.test(n.init?.type)) return n.init;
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
  // What a top-level function reads when it is called, or a class when it is used.
  const uses = (/** @type {any} */ v) => {
    if (!usesCache.has(v)) {
      const body = bodyOf(v);
      const cls = /^Class/.test(body?.type) ? body : null;
      usesCache.set(v, body ? declared.filter((w) => w.references.some((/** @type {any} */ r) => body.range[0] <= r.identifier.range[0] && r.identifier.range[1] <= body.range[1] && runsWith(r, body, cls))) : []);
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

/**
 * Does `node` run while `top`'s code first runs? It does outside any
 * function, inside functions that run where they are written, and inside the
 * body of a top-level function or class that loading reaches.
 * @param {any} top
 * @param {any} node
 * @param {Set<any>} [reached] bodies loading reaches (from reachedBodies)
 */
export function runsAtLoad(top, node, reached = reachedBodies(top)) {
  for (let n = node.parent, child = node; n; child = n, n = n.parent) {
    if (reached.has(n)) return true;
    const isFn = /Function/.test(n.type);
    if (isFn && !runsNow(n) && !(n.parent?.type === 'MethodDefinition' && reached.has(n.parent.parent.parent))) return false;
    if (n.type === 'PropertyDefinition' && child === n.value && !n.static && !reached.has(n.parent.parent)) return false;
  }
  return true;
}

/**
 * The function and class bodies of top-level bindings that loading reaches.
 * @param {any} top
 * @returns {Set<any>}
 */
export function reachedBodies(top) {
  return new Set(loadTimeReaches(top).map(({ variable }) => bodyOf(variable)).filter(Boolean));
}
