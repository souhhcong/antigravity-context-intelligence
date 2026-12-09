// legacy-view/: the view-only plugin the move from the old id installs as
// plugins/context-monitor, so Context tabs that sessions saved under
// `context-monitor/context_monitor` keep opening instead of showing
// "UI view does not exist".
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LEGACY_PLUGIN_NAME, LEGACY_VIEW_DIR, OUR_REPOS } from '../sidecars/context_monitor/migrate.mjs';
import { PLUGIN_NAME } from '../sidecars/context_monitor/updates.mjs';
import { repoDir } from './helpers/zip.mjs';
import { bootApp, uiScripts } from './helpers/dom.mjs';
import { legacyAppSource } from '../sidecars/context_monitor/legacy-app.mjs';

const VIEW = join(repoDir, LEGACY_VIEW_DIR);
const json = (...p) => JSON.parse(readFileSync(join(...p), 'utf8'));

test('the view registers the old view id and nothing else', () => {
  const manifest = json(VIEW, 'plugin.json');
  assert.equal(manifest.name, LEGACY_PLUGIN_NAME, 'agy installs it to plugins/<name>, the old id');
  assert.ok(OUR_REPOS.includes(manifest.repository), 'legacyKind only recognizes our own repository');
  // Saved tabs name `<plugin.json name>/<sidecar folder>` plus a view path.
  assert.deepEqual(readdirSync(join(VIEW, 'sidecars')), readdirSync(join(repoDir, 'sidecars')), 'same sidecar folder as the current plugin');
  const sidecar = readdirSync(join(VIEW, 'sidecars'))[0];
  const view = json(VIEW, 'sidecars', sidecar, 'sidecar.json');
  const current = json(repoDir, 'sidecars', sidecar, 'sidecar.json');
  assert.deepEqual(view.ui_config.views.map((v) => v.path), current.ui_config.views.map((v) => v.path), 'same view paths');
  assert.equal(view.has_web_ui, true);
  // Antigravity's Plugins menu lists only AUX_PANE views; a saved tab is
  // resolved by sidecar id and path alone, so this keeps old tabs working
  // without a second "Context" entry for new tabs.
  for (const v of view.ui_config.views) assert.notEqual(v.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  // No hooks, skills, rules or MCP servers: nothing runs twice.
  assert.deepEqual(readdirSync(VIEW).sort(), ['plugin.json', 'sidecars']);
});

test('the view entry point loads the current install\'s sidecar', async () => {
  const src = readFileSync(join(VIEW, 'sidecars', 'context_monitor', 'legacy-view.mjs'), 'utf8');
  const rel = /new URL\('([^']+)', import\.meta\.url\)/.exec(src)?.[1];
  // As installed: plugins/<old id>/sidecars/context_monitor/legacy-view.mjs.
  // An absolute base (with a drive letter on Windows), so the URL round trip is exact.
  const plugins = join(tmpdir(), 'p', 'plugins');
  const installed = pathToFileURL(join(plugins, LEGACY_PLUGIN_NAME, 'sidecars', 'context_monitor', 'legacy-view.mjs'));
  assert.equal(fileURLToPath(new URL(rel, installed)), join(plugins, PLUGIN_NAME, 'sidecars', 'context_monitor', 'main.mjs'));
});

test('agy plugin validate --strict accepts the view as a plugin with one sidecar and no hooks', (t) => {
  const probe = spawnSync('agy', ['plugin', 'validate', '--strict', '--json', VIEW], { encoding: 'utf8' });
  if (probe.error) {
    t.skip('agy CLI not installed');
    return;
  }
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  const report = JSON.parse(probe.stdout);
  assert.equal(report.name, LEGACY_PLUGIN_NAME);
  assert.deepEqual(report.components, { agents: 0, hooks: 0, mcpServers: 0, rules: 0, sidecars: 1, skills: 0 });
});

const SDK_STUB = `
export class SidecarApp {
  constructor() {
    this.pages = new Map();
    this.apis = new Map();
    this.config = {};
    (globalThis.__sidecarApps ||= []).push(this);
  }
  page(route, fn) { this.pages.set(route, fn); }
  api(route, fn, method = 'GET') { this.apis.set(\`\${method} \${route}\`, fn); }
  run() { this.running = true; }
}
export class Response { constructor(body) { this.body = body; } }
`;

/**
 * The current plugin's sidecar folder, as `agy plugin install` leaves it, in
 * `dir`. Its migrate.mjs only counts startMigration() calls.
 * @param {string} dir
 */
function installCurrent(dir) {
  const src = join(repoDir, 'sidecars', 'context_monitor');
  // Not app.js: the sidecar writes it when it starts (legacy-app.mjs).
  cpSync(src, dir, { recursive: true, filter: (from) => from !== join(src, 'app.js') });
  writeFileSync(join(dir, 'migrate.mjs'), 'export function startMigration() { globalThis.__migrationStarts = (globalThis.__migrationStarts || 0) + 1; }\n');
}

/**
 * A plugins folder as agy leaves it after the move: the current install,
 * the view under the old id, and a stub SDK. The current install's
 * migrate.mjs only counts startMigration() calls.
 */
function installBoth(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-legacy-view-'));
  const savedView = process.env.AGY_CTX_LEGACY_VIEW;
  const savedData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const savedFetch = globalThis.fetch;
  t.after(() => {
    if (savedView === undefined) delete process.env.AGY_CTX_LEGACY_VIEW;
    else process.env.AGY_CTX_LEGACY_VIEW = savedView;
    if (savedData === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = savedData;
    globalThis.fetch = savedFetch;
    rmSync(home, { recursive: true, force: true });
  });
  const plugins = join(home, 'plugins');
  const current = join(plugins, PLUGIN_NAME, 'sidecars', 'context_monitor');
  mkdirSync(current, { recursive: true });
  installCurrent(current);
  const view = join(plugins, LEGACY_PLUGIN_NAME, 'sidecars', 'context_monitor');
  mkdirSync(view, { recursive: true });
  for (const f of readdirSync(join(VIEW, 'sidecars', 'context_monitor'))) {
    copyFileSync(join(VIEW, 'sidecars', 'context_monitor', f), join(view, f));
  }
  const sdk = join(home, 'node_modules', 'sidecar_sdk');
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: 'sidecar_sdk', type: 'module', main: 'index.js' }));
  writeFileSync(join(sdk, 'index.js'), SDK_STUB);
  const appData = join(home, 'appdata');
  mkdirSync(join(appData, 'brain'), { recursive: true });
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(appData, 'sidecar_data', 'context_monitor');
  return { current, view, appData };
}

async function load(file) {
  const before = globalThis.__sidecarApps?.length || 0;
  await import(`${pathToFileURL(file).href}?t=${Date.now()}-${Math.random()}`);
  return globalThis.__sidecarApps[before];
}

test('an old tab gets the current pane, without a second migration or update check', async (t) => {
  const { current, view } = installBoth(t);
  const fetches = [];
  globalThis.fetch = async (url) => {
    fetches.push(String(url));
    return { ok: true, json: async () => ({ tag_name: 'v99.0.0', html_url: 'https://example.invalid' }) };
  };
  const starts = globalThis.__migrationStarts || 0;

  const app = await load(join(view, 'legacy-view.mjs'));
  assert.ok(app, 'the view started a sidecar app');
  assert.equal(app.running, true);
  assert.equal(app.pages.get('/')(), readFileSync(join(current, 'index.html'), 'utf8'), 'the same pane as new tabs');
  assert.equal(app.apis.get('GET /ui/core.js')().body, readFileSync(join(current, 'ui', 'core.js'), 'utf8'));
  assert.deepEqual(app.apis.get('GET /api/context')({}), { conversationId: null, hasData: false, etag: 'none' });

  const status = await app.apis.get('GET /api/update-status')({ force: '1' });
  assert.deepEqual(fetches, [], 'update checks stay with the current plugin');
  assert.equal(status.latest, null);
  assert.equal(status.updateAvailable, false);
  const update = await app.apis.get('POST /api/update')({ expected: '99.0.0' });
  assert.equal(update.ok, false, 'never installs from an old tab');
  assert.equal(globalThis.__migrationStarts || 0, starts, 'the old-install move stays with the current plugin');

  // The current plugin's own sidecar still does both.
  delete process.env.AGY_CTX_LEGACY_VIEW;
  const own = await load(join(current, 'main.mjs'));
  assert.equal(globalThis.__migrationStarts, starts + 1);
  const ownStatus = await own.apis.get('GET /api/update-status')({ force: '1' });
  assert.equal(fetches.length, 1);
  assert.equal(ownStatus.latest, '99.0.0');
});

test('with Context Intelligence uninstalled, an old tab says so instead of failing', async (t) => {
  const { current, view } = installBoth(t);
  rmSync(join(current, '..', '..'), { recursive: true, force: true });
  assert.equal(existsSync(join(current, 'main.mjs')), false);
  const app = await load(join(view, 'legacy-view.mjs'));
  assert.equal(app.running, true);
  const page = app.pages.get('/')();
  assert.match(page, /no longer installed/);
  assert.match(page, /agy plugin install https:\/\/github\.com\/souhhcong\/antigravity-context-intelligence/);
});

// Tabs saved before the rename are served by a separate process that loaded
// the plugin's main.mjs when it started, and nothing restarts it on update.
// One started from a release whose pane was one app.js keeps that release's
// routes, but reads index.html and app.js from disk on each request.
test('an old tab served by a process from before ui/ still loads the pane after an update', async (t) => {
  const { current, view, appData } = installBoth(t);
  const ID = 'dddddddd-1111-2222-3333-444444444444';
  const logs = join(appData, 'brain', ID, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, 'transcript.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T15:04:10Z', model: 'gemini-4-hydrogen-high', input_tokens: 9000, cache_read_tokens: 1000, output_tokens: 20 },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );

  // 1. v1.5.2 is installed and the old tab's process starts from it.
  const plugin = join(current, '..', '..');
  rmSync(plugin, { recursive: true, force: true });
  installCurrent(current);
  for (const f of readdirSync(current)) if (f === 'ui' || f === 'legacy-app.mjs' || f === 'index.html') rmSync(join(current, f), { recursive: true });
  copyFileSync(join(repoDir, 'test', 'fixtures', 'main-1.5.2.mjs.txt'), join(current, 'main.mjs'));
  const old = await load(join(view, 'legacy-view.mjs'));
  assert.ok(old?.running, 'the old process started');
  assert.ok(old.apis.has('GET /app.js') && !old.apis.has('GET /ui/core.js'), 'it has the one-app.js routes');

  // 2. The update replaces the plugin's files; the old process keeps running.
  rmSync(plugin, { recursive: true, force: true });
  installCurrent(current);

  // 3. Antigravity restarts the plugin's own sidecar (not the old tab's).
  delete process.env.AGY_CTX_LEGACY_VIEW;
  const own = await load(join(current, 'main.mjs'));
  assert.equal(own.apis.get('GET /app.js')().body, '', 'the current sidecar serves the ui/ scripts, and /app.js empty');

  // 4. The old tab reloads: each script index.html asks for, as the old process answers it.
  const html = old.pages.get('/')();
  assert.equal(html, readFileSync(join(current, 'index.html'), 'utf8'), 'the old process serves the new index.html');
  const served = [];
  for (const [, src] of html.matchAll(/<script src="([^"]+)"/g)) {
    if (src === '/preload.js') continue; // Antigravity's own
    const route = old.apis.get(`GET ${src}`);
    if (route) served.push({ file: src.slice(1), code: route().body });
  }
  assert.deepEqual(
    served.map((s) => s.file),
    ['app.js'],
    'the old process has no /ui/ routes, only /app.js',
  );
  assert.equal(served[0].code, legacyAppSource(current), 'app.js is the ui/ scripts');

  const snapshot = await old.apis.get('GET /api/context')({ conversationId: ID });
  assert.equal(snapshot.hasData, true);
  const pane = await bootApp({ snapshot, search: `?conversationId=${ID}`, scripts: served });
  assert.equal(pane.$('content').classList.contains('hidden'), false, 'the pane shows the session');
  assert.equal(pane.$('used-tokens').textContent, '10.0K');
  assert.equal(pane.requests.length, 1, 'it polled once');
});

test("app.js does nothing where the ui/ scripts loaded", async () => {
  const code = legacyAppSource(join(repoDir, 'sidecars', 'context_monitor'));
  const once = await bootApp();
  const both = await bootApp({ scripts: [...uiScripts(), { file: 'app.js', code }] });
  assert.equal(both.requests.length, once.requests.length, 'no second poll');
  assert.equal(both.timeouts.length, once.timeouts.length, 'no second timer');
});
