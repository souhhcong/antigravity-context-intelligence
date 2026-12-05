import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoDir } from './helpers/zip.mjs';

// Runs the real sidecar entry point (main.mjs) against a stub `sidecar_sdk`
// that records the routes it registers, then calls those routes directly.

const ID = 'dddddddd-1111-2222-3333-444444444444';

const SDK_STUB = `
export class Response {
  constructor(body, { contentType = 'text/plain', headers = {} } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.headers = headers;
  }
}
export class SidecarApp {
  constructor() {
    this.pages = new Map();
    this.apis = new Map();
    this.config = {};
    this.running = false;
    (globalThis.__sidecarApps ||= []).push(this);
  }
  page(route, fn) { this.pages.set(route, fn); }
  api(route, fn, method = 'GET') {
    if (method === 'GET') this.apis.set(route, { fn, method });
    else (this.posts ||= new Map()).set(route, { fn, method });
  }
  run() { this.running = true; }
}
`;

async function loadSidecar(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-sidecar-'));
  const savedEnv = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  t.after(() => {
    if (savedEnv === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = savedEnv;
    rmSync(root, { recursive: true, force: true });
  });

  const dir = join(root, 'sidecar');
  const src = join(repoDir, 'sidecars', 'context_monitor');
  mkdirSync(dir, { recursive: true });
  for (const f of ['main.mjs', 'parser.mjs', 'updates.mjs', 'index.html', 'styles.css', 'app.js', 'package.json']) {
    copyFileSync(join(src, f), join(dir, f));
  }
  const sdk = join(dir, 'node_modules', 'sidecar_sdk');
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: 'sidecar_sdk', type: 'module', main: 'index.js' }));
  writeFileSync(join(sdk, 'index.js'), SDK_STUB);

  // Antigravity sets this to <appData>/sidecar_data/<plugin>; the parser walks
  // up from it to find brain/.
  const appData = join(root, 'appdata');
  mkdirSync(join(appData, 'brain'), { recursive: true });
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(appData, 'sidecar_data', 'context_monitor');

  const before = globalThis.__sidecarApps?.length || 0;
  await import(`${pathToFileURL(join(dir, 'main.mjs')).href}?t=${Date.now()}`);
  const app = globalThis.__sidecarApps[before];
  assert.ok(app, 'main.mjs constructed a SidecarApp');
  return { app, appData, dir };
}

function writeTranscript(appData, id, lines) {
  const logs = join(appData, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('main.mjs registers the page, static assets and the context API, then runs', async (t) => {
  const { app, dir } = await loadSidecar(t);
  assert.equal(app.running, true);
  assert.deepEqual([...app.pages.keys()], ['/']);
  assert.deepEqual([...app.apis.keys()].sort(), ['/api/beta-config', '/api/context', '/api/update-status', '/app.js', '/styles.css']);
  assert.deepEqual([...(app.posts?.keys() || [])], ['/api/beta-config', '/api/update']);
  for (const { method } of app.apis.values()) assert.equal(method, 'GET');

  assert.equal(app.pages.get('/')(), readFileSync(join(dir, 'index.html'), 'utf-8'));

  const css = app.apis.get('/styles.css').fn();
  assert.equal(css.contentType, 'text/css; charset=utf-8');
  assert.equal(css.headers['Cache-Control'], 'no-store');
  assert.equal(css.body, readFileSync(join(dir, 'styles.css'), 'utf-8'));

  const js = app.apis.get('/app.js').fn();
  assert.equal(js.contentType, 'application/javascript; charset=utf-8');
  assert.equal(js.headers['Cache-Control'], 'no-store');
  assert.equal(js.body, readFileSync(join(dir, 'app.js'), 'utf-8'));
});

test('/api/context rejects missing and malformed conversation ids before touching disk', async (t) => {
  const { app } = await loadSidecar(t);
  const api = app.apis.get('/api/context').fn;
  const none = { conversationId: null, hasData: false, etag: 'none' };
  assert.deepEqual(api({}), none);
  assert.deepEqual(api(undefined), none);
  for (const bad of ['short', '../../etc/passwd', 'abcdefgh/..', 'zzzzzzzz-1111', `${ID}\n`, 'ID WITH SPACES']) {
    assert.deepEqual(api({ conversationId: bad }), none, `rejects ${JSON.stringify(bad)}`);
  }
  // Valid shape but no transcript on disk.
  assert.deepEqual(api({ conversationId: ID }), { conversationId: ID, etag: 'empty', hasData: false });
});

test('/api/context falls back to app.config, returns a snapshot, then answers a matching etag as unchanged', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/context').fn;
  writeTranscript(appData, ID, [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T15:04:10Z', model: 'gemini-4-hydrogen-high', input_tokens: 9000, cache_read_tokens: 1000, output_tokens: 20 },
  ]);

  app.config = { conversationId: ID };
  const snap = api({});
  assert.equal(snap.conversationId, ID);
  assert.equal(snap.hasData, true);
  assert.equal(snap.currentContext, 10_000);
  assert.match(snap.etag, /^v\d+:/);
  assert.equal(snap.ttlObservations, undefined, 'internal fields are stripped');

  const again = api({ conversationId: ID, etag: snap.etag });
  assert.deepEqual(again, { conversationId: ID, unchanged: true, etag: snap.etag });

  // A stale or non-string etag gets the full snapshot.
  assert.equal(api({ conversationId: ID, etag: 'stale' }).hasData, true);
  assert.equal(api({ conversationId: ID, etag: 42 }).hasData, true);

  // The request's id wins over app.config.
  const other = 'eeeeeeee-1111-2222-3333-444444444444';
  assert.deepEqual(api({ conversationId: other }), { conversationId: other, etag: 'empty', hasData: false });
});

test('/api/beta-config reads and saves the shared beta config file', async (t) => {
  const { app } = await loadSidecar(t);
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-beta-'));
  const saved = process.env.AGY_CTX_BETA_CONFIG;
  t.after(() => {
    if (saved === undefined) delete process.env.AGY_CTX_BETA_CONFIG;
    else process.env.AGY_CTX_BETA_CONFIG = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'beta.json');
  process.env.AGY_CTX_BETA_CONFIG = file;
  const get = app.apis.get('/api/beta-config').fn;
  const post = app.posts.get('/api/beta-config').fn;
  assert.equal(Object.values(get({})).filter(Boolean).length, 0, 'all off by default');
  const next = post({ runawayOutputAlert: true, conversationId: 'ignored' });
  assert.equal(next.runawayOutputAlert, true);
  assert.equal(next.conversationId, undefined);
  assert.equal(JSON.parse(readFileSync(file, 'utf-8')).runawayOutputAlert, true);
  assert.deepEqual(get({}), next);
});
