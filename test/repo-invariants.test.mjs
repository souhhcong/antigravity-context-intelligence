// Invariants that used to live only in CI or reviewers' heads, so a plain
// local `node --test` catches them too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoDir } from './helpers/zip.mjs';

const read = (p) => readFileSync(join(repoDir, p), 'utf8');

// Same pairs vscode-extension/scripts/sync-shared.mjs generates at package time.
const SYNCED = [
  ['sidecars/context_monitor/parser.mjs', 'vscode-extension/shared/parser.mjs'],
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

test('numeric lists keep a space after each comma', () => {
  // Agents adding presets repeatedly wrote `400_000,512_000`; keep lists uniform.
  for (const f of ['sidecars/context_monitor/app.js', 'sidecars/context_monitor/parser.mjs', 'vscode-extension/extension.cjs']) {
    read(f).split('\n').forEach((line, i) => {
      const code = line.replace(/\{\d+,\d*\}/g, '').replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '');
      assert.doesNotMatch(code, /[\d_],[\d]/, `${f}:${i + 1}: ${line.trim()}`);
    });
  }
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
