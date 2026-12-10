// The JSDoc types of a module, read from its comments: the typedefs it
// declares, the bare type names its type expressions use, and the types it
// takes from other modules with `import('./x.mjs').Name`. TypeScript checks
// these (npm run typecheck); the codemods rename them through this.
/** @typedef {import('./module-graph.mjs').ModuleInfo} ModuleInfo */

const NAME_RE = /[A-Za-z_$][\w$]*/y;
// Words in type expressions that aren't type names.
const KEYWORDS = new Set(['typeof', 'keyof', 'readonly', 'unique', 'infer', 'extends', 'is', 'asserts', 'import', 'const', 'new', 'in', 'as']);

/**
 * @typedef {{ start: number, end: number }} Range offsets in the module's code
 * @typedef {{ name: string, start: number, end: number, comment: number }} TypeRef
 * @typedef {{ spec: string, name: string, start: number, end: number, comment: number, aliasOf: string | null }} TypeImport
 *   `import('<spec>').name`, not under `typeof`; aliasOf names the typedef
 *   it makes when it is that typedef's whole type (`@typedef {import(...).X} Y`)
 * @typedef {{
 *   typedefs: Map<string, Range>,
 *   refs: TypeRef[],
 *   imports: TypeImport[],
 *   templates: Set<string>[],
 * }} JsdocTypes
 *   typedefs: name -> where the declared name is; refs: bare names in type
 *   positions; templates: the `@template` names of each JSDoc comment, by
 *   the index refs and imports carry as `comment`
 */

/** @type {WeakMap<ModuleInfo, JsdocTypes>} */
const cache = new WeakMap();

/**
 * The end of the `{...}` that opens at `text[open]`, past the closing brace,
 * or -1 if it isn't closed.
 * @param {string} text
 * @param {number} open
 */
function braceEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const close = text.indexOf(ch, i + 1);
      if (close < 0) return -1;
      i = close;
    } else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * The name at `text[at]` after optional whitespace (JSDoc's `*` line starts
 * included), or null.
 * @param {string} text
 * @param {number} at
 */
function nameAfter(text, at) {
  const skip = /(?:\s|\*)*/y;
  skip.lastIndex = at;
  skip.exec(text);
  NAME_RE.lastIndex = skip.lastIndex;
  const m = NAME_RE.exec(text);
  return m ? { name: m[0], start: m.index, end: m.index + m[0].length } : null;
}

/**
 * Bare type names and import types in one type expression.
 * @param {string} expr
 * @param {number} base offset of expr in the module's code
 * @param {number} comment
 * @param {JsdocTypes} out
 * @param {string | null} typedefName set when expr is a typedef's whole type
 */
function scanExpression(expr, base, comment, out, typedefName) {
  const token = /(['"`])(?:\\.|(?!\1)[^\\])*\1|(typeof\s+)?import\(\s*(['"])([^'"]+)\3\s*\)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)|[A-Za-z_$][\w$]*/g;
  for (const m of expr.matchAll(token)) {
    const at = /** @type {number} */ (m.index);
    if (m[1]) continue; // a string literal
    if (m[4] !== undefined) {
      // import('<spec>').A.B: only the first name is the module's; a
      // `typeof import(...)` names a value, which the value rename handles.
      const first = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(m[5]);
      if (m[2] || !first) continue;
      const end = at + m[0].length - m[5].length + first[0].length;
      const whole = expr.trim() === m[0].trim();
      out.imports.push({ spec: m[4], name: first[1], start: base + end - first[1].length, end: base + end, comment, aliasOf: whole ? typedefName : null });
      continue;
    }
    if (KEYWORDS.has(m[0])) continue;
    const before = expr.slice(0, at);
    const after = expr.slice(at + m[0].length);
    if (/\.\s*$/.test(before)) continue; // ns.Name: a member, not this module's name
    if (/\btypeof\s+$/.test(before)) continue; // a value
    if (/^\s*\??\s*:/.test(after) && !/\?\s*$/.test(before)) continue; // an object type's key
    out.refs.push({ name: m[0], start: base + at, end: base + at + m[0].length, comment });
  }
}

/**
 * @param {ModuleInfo} info
 * @returns {JsdocTypes}
 */
export function jsdocTypes(info) {
  const hit = cache.get(info);
  if (hit) return hit;
  /** @type {JsdocTypes} */
  const out = { typedefs: new Map(), refs: [], imports: [], templates: [] };
  for (const c of info.sourceCode.getAllComments()) {
    if (c.type !== 'Block' || !c.value.startsWith('*')) continue;
    const text = c.value;
    const base = c.range[0] + 2;
    const comment = out.templates.length;
    /** @type {Set<string>} */
    const templates = new Set();
    out.templates.push(templates);
    for (const tag of text.matchAll(/@(\w+)/g)) {
      let at = /** @type {number} */ (tag.index) + tag[0].length;
      const open = /^\s*\{/.exec(text.slice(at));
      let exprRange = null;
      if (open) {
        const start = at + open[0].length - 1;
        const end = braceEnd(text, start);
        if (end < 0) continue;
        exprRange = { start: start + 1, end: end - 1 };
        at = end;
      }
      const name = tag[1] === 'typedef' || tag[1] === 'callback' ? nameAfter(text, at) : null;
      if (name) out.typedefs.set(name.name, { start: base + name.start, end: base + name.end });
      if (tag[1] === 'template') {
        const list = /^(?:\s|\*)*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)/.exec(text.slice(at));
        for (const n of list ? list[1].split(/\s*,\s*/) : []) templates.add(n);
      }
      if (exprRange) {
        scanExpression(text.slice(exprRange.start, exprRange.end), base + exprRange.start, comment, out, tag[1] === 'typedef' ? (name?.name ?? null) : null);
      }
    }
  }
  cache.set(info, out);
  return out;
}

/**
 * Where JSDoc comments in a module name `name` through a pattern: `typeof
 * name` (a value in this module's scope) or `import('<spec>').name`.
 * @param {ModuleInfo} info
 * @param {RegExp} re a global regex whose last group is the name
 * @returns {{ start: number, end: number, match: RegExpExecArray }[]}
 */
export function jsdocMatches(info, re) {
  const out = [];
  for (const c of info.sourceCode.getAllComments()) {
    if (c.type !== 'Block') continue;
    for (const match of c.value.matchAll(re)) {
      const name = match[match.length - 1];
      const end = c.range[0] + 2 + /** @type {number} */ (match.index) + match[0].length;
      out.push({ start: end - name.length, end, match: /** @type {RegExpExecArray} */ (match) });
    }
  }
  return out;
}

const escapeRe = (/** @type {string} */ s) => s.replace(/[$.*+?^()[\]{}|\\]/g, '\\$&');

/** `typeof name` in JSDoc. @param {string} name */
export const typeofRe = (name) => new RegExp(`\\btypeof\\s+(${escapeRe(name)})(?![\\w$])`, 'g');

/** `import('<spec>').name` in JSDoc. @param {string} name */
export const importTypeRe = (name) => new RegExp(`import\\(\\s*(['"])([^'"]+)\\1\\s*\\)\\.(${escapeRe(name)})(?![\\w$])`, 'g');
