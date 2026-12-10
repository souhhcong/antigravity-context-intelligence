// Small pieces the codemods share: their refusal error, text edits by
// offset, finding a declaration's block (the statement and the comment
// lines right above it), and the bindings a rename has to follow.

/** A refusal with a reason meant for the person running the codemod. */
export class CodemodError extends Error {}

/** A valid JavaScript identifier (reserved words are caught when the result is parsed). */
export const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

/**
 * @typedef {{ start: number, end: number, text: string }} Edit
 */

/**
 * Apply non-overlapping edits to one file's text.
 * @param {string} code
 * @param {Edit[]} edits
 */
export function applyEdits(code, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].end > sorted[i - 1].start) throw new Error(`overlapping edits at ${sorted[i].start}`);
  }
  let out = code;
  for (const e of sorted) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/**
 * Is this identifier the value of a `{ name }` shorthand property (or
 * `{ name = x }` in a pattern)? Renaming it alone would change the key.
 * @param {any} id
 */
export function isShorthandValue(id) {
  const node = id.parent?.type === 'AssignmentPattern' && id.parent.left === id ? id.parent : id;
  const p = node.parent;
  return p?.type === 'Property' && p.shorthand && p.value === node;
}

/**
 * The lines a top-level statement occupies, with the comment lines right
 * above it (not a comment on the file's first line, which says what the
 * file covers): [start, end) in `code`, whole lines.
 * @param {string} code the statement's file
 * @param {any} sourceCode
 * @param {any} stmt
 * @param {number} [base] where the file starts in the parsed text
 * @param {string} [where] for messages
 */
export function declarationBlock(code, sourceCode, stmt, base = 0, where = 'it') {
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
  if (code.slice(lineStart, start).trim()) throw new CodemodError(`${where} shares its line with other code`);
  const stmtEnd = stmt.range[1] - base;
  let end = code.indexOf('\n', stmtEnd);
  end = end < 0 ? code.length : end + 1;
  if (!/^[ \t]*(\/\/.*)?\n?$/.test(code.slice(stmtEnd, end))) throw new CodemodError(`${where} shares its line with other code`);
  return { start: lineStart, end };
}

/**
 * Remove [start, end) from `code`, leaving one blank line where that would
 * leave two (or a blank line at the end of the file).
 * @param {string} code
 * @param {number} start
 * @param {number} end
 */
export function removeLines(code, start, end) {
  let head = code.slice(0, start);
  let tail = code.slice(end);
  if (/(^|\n)\n$/.test(head) && (tail === '' || tail.startsWith('\n'))) {
    if (tail === '') head = head.slice(0, -1);
    else tail = tail.slice(1);
  }
  return head + tail;
}

/**
 * A variable and, for a class declaration, the binding of the same name
 * inside the class (what `new Widget()` in its own methods reads): a rename
 * has to follow both.
 * @param {any} v an eslint-scope Variable
 * @returns {any[]}
 */
export function bindingsOf(v) {
  const def = v.defs[0];
  if (def?.type !== 'ClassName') return [v];
  const classScope = v.scope.childScopes.find((/** @type {any} */ s) => s.type === 'class' && s.block === def.node);
  const inner = classScope?.set.get(v.name);
  return inner ? [v, inner] : [v];
}
