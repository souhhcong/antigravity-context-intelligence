// Invariants that used to live only in CI or reviewers' heads, so a plain
// local `node --test` catches them too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoDir } from './helpers/zip.mjs';

const read = (p) => readFileSync(join(repoDir, p), 'utf8');

// Same pairs vscode-extension/scripts/sync-shared.mjs generates at package time.
const SYNCED = [
  ['sidecars/context_monitor/parser.mjs', 'vscode-extension/shared/parser.mjs'],
  ['sidecars/context_monitor/parser', 'vscode-extension/shared/parser'],
  ['sidecars/context_monitor/index.html', 'vscode-extension/media/index.html'],
  ['sidecars/context_monitor/styles.css', 'vscode-extension/media/styles.css'],
  ['sidecars/context_monitor/app.js', 'vscode-extension/media/app.js'],
  ['assets/logo.svg', 'vscode-extension/media/logo.svg'],
];

test('vscode-extension synced copies are generated at build time, not tracked in git', (t) => {
  const script = read('vscode-extension/scripts/sync-shared.mjs');
  for (const [src] of SYNCED) {
    const name = src.split('/').pop();
    assert.ok(script.includes(name), `sync-shared.mjs no longer copies ${name}; update this list`);
  }
  const probe = spawnSync('git', ['ls-files', '--', ...SYNCED.map(([, dst]) => dst)], { cwd: repoDir, encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('git unavailable');
    return;
  }
  assert.equal(probe.stdout.trim(), '', `generated extension copies should not be tracked in git:\n${probe.stdout}`);
});

test('agy plugin validate --strict passes and counts the hook, skills and sidecar', (t) => {
  const probe = spawnSync('agy', ['plugin', 'validate', '--strict', '--json', repoDir], { encoding: 'utf8' });
  if (probe.error) {
    t.skip('agy CLI not installed');
    return;
  }
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  const report = JSON.parse(probe.stdout);
  assert.deepEqual(report.findings, []);
  assert.equal(report.components.hooks, 1);
  assert.equal(report.components.skills, 2);
  assert.equal(report.components.sidecars, 1);
});

test('parser modules import only from modules listed before them in parser.mjs', () => {
  // parser.mjs lists its modules in dependency order ("//   name.mjs   What it covers").
  const order = [...read('sidecars/context_monitor/parser.mjs').matchAll(/^\/\/ {3}([\w-]+\.mjs) +\S/gm)].map((m) => m[1]);
  const files = readdirSync(join(repoDir, 'sidecars/context_monitor/parser')).filter((f) => f !== 'types.mjs').sort();
  assert.deepEqual([...order].sort(), files, 'parser.mjs lists every module in parser/ (types.mjs aside)');
  for (const [i, mod] of order.entries()) {
    const code = read(`sidecars/context_monitor/parser/${mod}`);
    assert.match(code.split('\n')[1], /^\/\/ \S/, `${mod} starts with a line saying what it covers`);
    // Static imports and re-exports (with or without bindings) and dynamic imports.
    const deps = [...code.matchAll(/^(?:import|export)\b[^;]*?'\.\/([\w-]+\.mjs)';$/gm), ...code.matchAll(/\bimport\(\s*'\.\/([\w-]+\.mjs)'/g)];
    for (const [, dep] of deps) {
      if (dep === 'types.mjs') continue; // typedefs only (JSDoc import() types)
      assert.ok(order.indexOf(dep) >= 0 && order.indexOf(dep) < i, `${mod} imports ${dep}, which parser.mjs lists after it`);
    }
    assert.doesNotMatch(code, /from '\.\.\/parser\.mjs'/, `${mod} imports the public entry point`);
  }
});

test('parser.mjs exports every parser function the VS Code extension calls', async () => {
  // The extension loads parser.mjs itself, so it is the only consumer of the
  // public entry point that the parser's own tests (which import each module
  // directly) don't exercise.
  const parser = await import('../sidecars/context_monitor/parser.mjs');
  const called = new Set([...read('vscode-extension/extension.cjs').matchAll(/\b(?:parser|p)\.(\w+)\(/g)].map((m) => m[1]));
  assert.ok(called.size >= 10, `found the extension's parser calls (${called.size})`);
  for (const name of called) assert.equal(typeof parser[name], 'function', `parser.mjs exports ${name}`);
});
