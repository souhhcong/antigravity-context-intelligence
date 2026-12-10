// End-to-end check of the plugin's self-update, against the real GitHub
// release and the real `agy` CLI, in a throwaway HOME so the developer's own
// install is never touched.
//
// It installs a copy of this checkout as an out-of-date plugin (version
// 0.0.1), loads the real sidecar from that copy, then drives the same two
// endpoints the pane uses: /api/update-status must see the newer release and
// /api/update must have agy replace the installed copy with it.
//
// Needs network access and agy on this machine, so it only runs when asked:
//   AGY_E2E=1 node --test test/update-e2e.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoDir } from './helpers/zip.mjs';
import { findAgyBinary } from '../sidecars/context_monitor/parser/platform.mjs';
import { LATEST_RELEASE_API, PLUGIN_NAME } from '../sidecars/context_monitor/updates.mjs';

const E2E = process.env.AGY_E2E === '1';
const OLD_VERSION = '0.0.1';

const SDK_STUB = `
export class Response {
  constructor(body, { contentType = 'text/plain', status = 200, headers = {} } = {}) {
    Object.assign(this, { body, contentType, status, headers });
  }
}
export class SidecarApp {
  constructor() {
    this.pages = new Map();
    this.gets = new Map();
    this.posts = new Map();
    this.config = {};
    (globalThis.__e2eSidecarApps ||= []).push(this);
  }
  page(route, fn) { this.pages.set(route, fn); }
  api(route, fn, method = 'GET') { (method === 'GET' ? this.gets : this.posts).set(route, fn); }
  run() {}
}
`;

function installOutdatedCopy(pluginDir) {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: repoDir, encoding: 'utf-8' })
    .split('\n')
    .filter((f) => f && !f.startsWith('.claude/') && existsSync(join(repoDir, f)));
  for (const f of files) {
    mkdirSync(dirname(join(pluginDir, f)), { recursive: true });
    copyFileSync(join(repoDir, f), join(pluginDir, f));
  }
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf-8'));
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ ...manifest, version: OLD_VERSION }, null, 2));
  // The host provides sidecar_sdk; a stub records the routes main.mjs registers.
  const sdk = join(pluginDir, 'sidecars', 'context_monitor', 'node_modules', 'sidecar_sdk');
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: 'sidecar_sdk', type: 'module', main: 'index.js' }));
  writeFileSync(join(sdk, 'index.js'), SDK_STUB);
}

test(
  'Update replaces an out-of-date agy install with the latest GitHub release',
  { skip: !E2E && 'set AGY_E2E=1 to run (needs network and agy)', timeout: 300_000 },
  async (t) => {
    const agy = findAgyBinary();
    assert.ok(existsSync(agy), `agy not found (looked for ${agy}); set AGY_BIN`);

    const res = await fetch(LATEST_RELEASE_API, { headers: { 'User-Agent': 'context-monitor-e2e' } });
    assert.ok(res.ok, `GitHub release lookup failed: ${res.status}`);
    const tag = String((await res.json()).tag_name);
    const latest = tag.replace(/^v/, '');
    const manifestUrl = `https://api.github.com/repos/souhhcong/antigravity-context-intelligence/contents/plugin.json?ref=${encodeURIComponent(tag)}`;
    const manifestRes = await fetch(manifestUrl, {
      headers: { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'context-monitor-e2e' },
    });
    if (manifestRes.ok) {
      const releaseId = JSON.parse(await manifestRes.text()).name;
      if (releaseId && releaseId !== PLUGIN_NAME) {
        t.skip(`latest release ${tag} uses plugin id "${releaseId}", not "${PLUGIN_NAME}"`);
        return;
      }
    }

    const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-e2e-home-')));
    const saved = { HOME: process.env.HOME, AGY_BIN: process.env.AGY_BIN, AGY_CTX_PLUGIN_DIR: process.env.AGY_CTX_PLUGIN_DIR };
    t.after(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true });
    });
    // updates.mjs and agy both find the plugin under $HOME; pin agy itself first.
    process.env.AGY_BIN = agy;
    process.env.HOME = home;
    delete process.env.AGY_CTX_PLUGIN_DIR;

    const pluginDir = join(home, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    installOutdatedCopy(pluginDir);

    const before = globalThis.__e2eSidecarApps?.length || 0;
    await import(`${pathToFileURL(join(pluginDir, 'sidecars', 'context_monitor', 'main.mjs')).href}?e2e=${Date.now()}`);
    const app = globalThis.__e2eSidecarApps[before];
    assert.ok(app, 'the installed main.mjs started');

    // 1. The pane's check: the real release is newer than the installed copy.
    const status = await app.gets.get('/api/update-status')({ force: '1' });
    assert.equal(status.error, null, status.error);
    assert.equal(status.current, OLD_VERSION);
    assert.equal(status.latest, latest);
    assert.equal(status.installKind, 'managed', 'a plain agy install can update itself');
    assert.equal(status.canUpdate, true);
    assert.equal(status.updateAvailable, true);

    // 2. The Update button: agy installs that release's tag over the running copy.
    // The pane always names the release it showed; an unnamed request is refused.
    assert.equal((await app.posts.get('/api/update')({})).ok, false);
    const result = await app.posts.get('/api/update')({ expected: latest });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.previous, OLD_VERSION);
    assert.equal(result.current, latest);
    assert.equal(result.updateAvailable, false);

    // 3. The install on disk is the release, and agy agrees.
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf-8')).version, latest);
    const listed = JSON.parse(execFileSync(agy, ['plugin', 'list', '--json'], { env: { ...process.env, HOME: home }, encoding: 'utf-8' }));
    const entry = listed.find((p) => p.name === PLUGIN_NAME);
    assert.equal(entry?.version, latest);
    assert.equal(realpathSync(entry.path), realpathSync(pluginDir));

    // 4. The still-running sidecar reads the pane's files from disk on each
    //    request, so the pane's reload after Update gets the release's copies:
    //    its page, styles, and every ui/ script the release has, whatever
    //    files it adds or renames. (A release from before the ui/ split has
    //    none, and its index.html asks for none.)
    const sidecar = join(pluginDir, 'sidecars', 'context_monitor');
    assert.equal(app.pages.get('/')(), readFileSync(join(sidecar, 'index.html'), 'utf-8'));
    assert.equal(app.gets.get('/styles.css')().body, readFileSync(join(sidecar, 'styles.css'), 'utf-8'));
    const uiDir = join(sidecar, 'ui');
    for (const file of existsSync(uiDir) ? readdirSync(uiDir) : []) {
      assert.equal(app.gets.get('/ui')({ file }).body, readFileSync(join(uiDir, file), 'utf-8'), file);
    }
  },
);
