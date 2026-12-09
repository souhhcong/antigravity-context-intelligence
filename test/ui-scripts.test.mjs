import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { uiScripts } from './helpers/dom.mjs';
import { paneScript, UI_SCRIPTS } from '../sidecars/context_monitor/pane-script.mjs';
import { repoDir } from './helpers/zip.mjs';

// The pane's code is plain scripts (sidecars/context_monitor/ui/) that run in
// order in one scope, joined into the one /app.js index.html loads. These checks keep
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

// All of ui/ as one function, as app.js has it, with where each file starts.
const PREFIX = '(() => {\n';
const starts = [];
let joined = PREFIX;
for (const { code } of scripts) {
  starts.push(joined.length);
  joined += `${code}\n`;
}
joined += '})();\n';
const fileAt = (offset) => scripts[starts.findLastIndex((s) => s <= offset)].file;

test('the load order lists every ui/ script once, and index.html\'s map says what each covers', () => {
  const onDisk = readdirSync(join(sidecarDir, 'ui')).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual([...UI_SCRIPTS].sort(), onDisk, 'UI_SCRIPTS matches ui/');
  // The comment above the script tag: "<name>.js  <what it covers>", in load order.
  const map = [...html.matchAll(/^ {9}([\w-]+\.js) +(\S.*)$/gm)].map(([, file, what]) => [`ui/${file}`, what]);
  assert.deepEqual(map.map(([file]) => file), scripts.map(({ file }) => file), 'the map lists the scripts in load order');
  for (const [i, { file, code }] of scripts.entries()) {
    const header = code.split(/\r?\n/)[0];
    assert.match(header, /^\/\/ \S/, `${file} starts with a line saying what it covers`);
    assert.equal(map[i][1], header.slice(3).replace(/ Loads last\.$/, ''), `index.html's map and ${file}'s first line agree`);
  }
});

// A process an update didn't restart keeps the routes of the release it
// started from, but reads index.html and app.js from disk. Every release has
// routed /app.js, and none before this one /ui/.
test('index.html loads only /app.js, as every earlier release did', () => {
  const srcs = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(srcs, ['/preload.js', '/app.js'], 'Antigravity\'s preload, then the pane');
});

test('the committed app.js is ui/ as built now (run npm run build:app after editing ui/)', () => {
  // agy installs the release's files as committed: an older process serves this copy.
  const lf = (t) => t.replace(/\r\n/g, '\n');
  assert.ok(lf(readFileSync(join(sidecarDir, 'app.js'), 'utf8')) === lf(paneScript(sidecarDir)), 'app.js is stale: run npm run build:app');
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
                  // Is a reference evaluated while loading (not inside any function)?
                  const atLoad = (ref) => {
                    for (let s = ref.from; s && s !== top; s = s.upper) if (s.type === 'function') return false;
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
