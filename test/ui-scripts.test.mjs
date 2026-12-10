import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { uiScripts } from './helpers/dom.mjs';
import { repoDir } from './helpers/zip.mjs';

// The pane's code is plain scripts (sidecars/context_monitor/ui/) that
// index.html loads in order and that share one page scope. These checks keep
// what one script gave for free: every name declared once and used, and no
// code that runs while loading reaching a file that hasn't loaded yet.

// ESLint is a dev dependency. The macOS, Windows and WSL jobs run the suite
// with no install, so the two checks below that use it skip there; they only
// read source, and the Ubuntu job (which installs it) runs them.
const eslint = await import('eslint').catch(() => null);
const globals = (await import('globals').catch(() => null))?.default;
const needsEslint = { skip: !eslint || !globals ? 'needs ESLint (npm install)' : false };

const sidecarDir = join(repoDir, 'sidecars', 'context_monitor');
const html = readFileSync(join(sidecarDir, 'index.html'), 'utf8');
const scripts = uiScripts();

// All of ui/ as the one function it would be, with where each file starts.
const PREFIX = '(() => {\n';
const starts = [];
let joined = PREFIX;
for (const { code } of scripts) {
  starts.push(joined.length);
  joined += `${code}\n`;
}
joined += '})();\n';
const fileAt = (offset) => scripts[starts.findLastIndex((s) => s <= offset)].file;

test('index.html loads every ui/ script once, and its map says what each covers', () => {
  const onDisk = readdirSync(join(sidecarDir, 'ui')).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(scripts.map(({ file }) => file.slice(3)).sort(), onDisk, 'script tags match ui/');
  // The comment above the tags: "<name>.js  <what it covers>", in load order.
  const map = [...html.matchAll(/^ {9}([\w-]+\.js) +(\S.*)$/gm)].map(([, file, what]) => [`ui/${file}`, what]);
  assert.deepEqual(map.map(([file]) => file), scripts.map(({ file }) => file), 'the map lists the scripts in load order');
  for (const [i, { file, code }] of scripts.entries()) {
    const header = code.split(/\r?\n/)[0];
    assert.match(header, /^\/\/ \S/, `${file} starts with a line saying what it covers`);
    assert.equal(map[i][1], header.slice(3).replace(/ Loads last\.$/, ''), `index.html's map and ${file}'s first line agree`);
  }
});

test('ui/ scripts, joined in load order, declare each name once and use every one', needsEslint, () => {
  const messages = new eslint.Linter().verify(joined, {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: { ...globals.browser, acquireVsCodeApi: 'readonly' } },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  });
  const where = (m) => {
    const offset = joined.split('\n').slice(0, m.line - 1).join('\n').length + 1;
    return fileAt(offset);
  };
  assert.deepEqual(messages.map((m) => `${where(m)}: ${m.message}`), []);
});

// Calls that keep a callback to run later: events, timers, observers, promise
// handlers, and the host's on* subscriptions.
const DEFERS = /^(addEventListener|setTimeout|setInterval|requestAnimationFrame|queueMicrotask|then|catch|finally|MutationObserver|ResizeObserver|IntersectionObserver|on[A-Z]\w*)$/;

test('ui/ scripts run no code while loading that needs a later script', needsEslint, () => {
  const problems = [];
  const linter = new eslint.Linter();
  linter.verify(joined, {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'script' },
    plugins: {
      local: {
        rules: {
          'load-order': {
            create(context) {
              return {
                'Program:exit'(program) {
                  const sm = context.sourceCode.scopeManager;
                  const wrapper = program.body[0].expression.callee;
                  const top = sm.acquire(wrapper);
                  const order = scripts.map(({ file }) => file);
                  /** @type {Map<any, string>} top-level variable -> file */
                  const fileOf = new Map(top.variables.filter((v) => v.defs[0]).map((v) => [v, fileAt(v.defs[0].node.range[0])]));
                  // A declaration whose value is a function: what it uses when called.
                  const fnNode = (v) => {
                    const n = v.defs[0]?.node;
                    if (n?.type === 'FunctionDeclaration') return n;
                    if (n?.type === 'VariableDeclarator' && /^(Arrow)?Function(Expression)?$/.test(n.init?.type)) return n.init;
                    return null;
                  };
                  const inside = (node, outer) => outer.range[0] <= node.range[0] && node.range[1] <= outer.range[1];
                  // Is a reference evaluated while loading? Code inside a function is,
                  // unless the function is a top-level declaration (followed through
                  // its calls below) or a callback handed to something that calls it
                  // later. Any other callback (forEach, map, sort, new Promise, ...)
                  // runs right away.
                  const callsLater = (call) => {
                    const callee = call.callee.type === 'MemberExpression' ? call.callee.property : call.callee;
                    const name = callee?.type === 'Identifier' ? callee.name : '';
                    return DEFERS.test(name);
                  };
                  const runsNow = (fnScope) => {
                    const fn = fnScope.block;
                    const parent = fn.parent;
                    if (fn.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') return false;
                    if ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.arguments.includes(fn)) return !callsLater(parent);
                    return false;
                  };
                  const atLoad = (ref) => {
                    for (let s = ref.from; s && s !== top; s = s.upper) if (s.type === 'function' && !runsNow(s)) return false;
                    return true;
                  };
                  const uses = (v) => {
                    const fn = fnNode(v);
                    if (!fn) return [];
                    return [...fileOf.keys()].filter((w) => w.references.some((r) => inside(r.identifier, fn)));
                  };
                  for (const v of fileOf.keys()) {
                    for (const ref of v.references) {
                      if (!atLoad(ref)) continue;
                      const from = fileAt(ref.identifier.range[0]);
                      // Follow calls: what the referenced function uses, and so on.
                      const seen = new Set();
                      const stack = [[v, [v.name]]];
                      while (stack.length) {
                        const [w, path] = stack.pop();
                        if (seen.has(w)) continue;
                        seen.add(w);
                        if (order.indexOf(fileOf.get(w)) > order.indexOf(from)) {
                          problems.push(`${from} uses ${path.join(' -> ')} (${fileOf.get(w)}) while loading`);
                        }
                        for (const u of uses(w)) stack.push([u, [...path, u.name]]);
                      }
                    }
                  }
                },
              };
            },
          },
        },
      },
    },
    rules: { 'local/load-order': 'error' },
  });
  assert.deepEqual([...new Set(problems)], []);
});

test("only boot.js subscribes to the host's events", () => {
  for (const { file, code } of scripts) {
    if (file === 'ui/boot.js') assert.match(code, /window\.sidecar\??\.on[A-Z]/, 'boot.js subscribes');
    else assert.doesNotMatch(code, /\bsidecar\??\.on[A-Z]\w*\??\.?\(/, `${file} subscribes to a host event before every script has loaded`);
  }
});
