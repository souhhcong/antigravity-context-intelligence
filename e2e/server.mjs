// Serves the Context pane exactly as the plugin ships it: the real sidecar
// entry point (sidecars/context_monitor/main.mjs) with the real parser, behind
// a small HTTP stand-in for Antigravity's `sidecar_sdk`. Everything the
// sidecar would read or reach outside its own files is pointed at a scratch
// directory, so a run never touches ~/.gemini, never runs `agy`, and never
// calls GitHub.
//
//   node e2e/server.mjs <scratch-dir> [port]
//
// <scratch-dir> must hold appdata/brain/<id>/.system_generated/logs/*.jsonl
// (see e2e/fixtures.mjs). Prints `listening <port>` once it accepts requests.
// Port 0 (the default) picks a free one.
import { createServer } from 'node:http';
import { copyFileSync, cpSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sidecarDir = join(repoDir, 'sidecars', 'context_monitor');
const [scratch, portArg = '0'] = process.argv.slice(2);
if (!scratch) {
  console.error('usage: node e2e/server.mjs <scratch-dir> [port]');
  process.exit(2);
}
const root = resolve(scratch);

// Isolate before main.mjs loads: the parser, updater and migration read these.
process.env.HOME = join(root, 'home');
process.env.USERPROFILE = process.env.HOME;
process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'appdata', 'sidecar_data', 'context_monitor');
process.env.AGY_CTX_BETA_CONFIG = join(root, 'beta.json');
process.env.AGY_CTX_PRICING_FILE = join(root, 'pricing.json');
process.env.AGY_CTX_DISABLE_USAGE = '1';
process.env.AGY_CTX_NO_MIGRATE = '1';
process.env.AGY_BIN = join(root, 'no-agy');

// The update check asks GitHub for the latest release: answer with the
// installed version, so the pane shows it as up to date.
const installed = JSON.parse(readFileSync(join(repoDir, 'plugin.json'), 'utf8')).version;
const latestTag = `v${installed}`;
globalThis.fetch = async (url) => {
  if (String(url).startsWith('https://api.github.com/')) {
    return new Response(JSON.stringify({ tag_name: latestTag, html_url: `https://example.invalid/releases/${latestTag}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  throw new TypeError(`e2e server: no network access (${url})`);
};

// main.mjs imports `sidecar_sdk`, which only exists inside Antigravity.
const SDK_URL = 'e2e:sidecar_sdk';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'sidecar_sdk') return { url: SDK_URL, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === SDK_URL) {
      return { format: 'module', source: 'export const { SidecarApp, Response } = globalThis.__e2eSidecarSdk;', shortCircuit: true };
    }
    return next(url, context);
  },
});

class SdkResponse {
  constructor(body, { contentType = 'text/plain; charset=utf-8', headers = {}, status = 200 } = {}) {
    Object.assign(this, { body, contentType, headers, status });
  }
}

/** Records routes the way the SDK's SidecarApp does; the HTTP server below serves them. */
class SidecarApp {
  constructor() {
    this.pages = new Map();
    this.routes = new Map();
    this.config = {};
    app = this;
  }
  page(path, render) {
    this.pages.set(path, render);
  }
  api(path, handler, method = 'GET') {
    this.routes.set(`${method} ${path}`, handler);
  }
  run() {}
}

/** @type {SidecarApp | null} */
let app = null;
globalThis.__e2eSidecarSdk = { SidecarApp, Response: SdkResponse };
if (process.env.E2E_OLD_SIDECAR === '1') {
  // A process an update didn't restart (the legacy view serving tabs saved
  // before the rename): v1.5.2's main.mjs starts, then the plugin's files are
  // replaced with this checkout's while it keeps running with its old routes.
  const installed = join(root, 'installed', 'sidecars', 'context_monitor');
  cpSync(sidecarDir, installed, { recursive: true });
  rmSync(join(installed, 'ui'), { recursive: true });
  copyFileSync(join(repoDir, 'test', 'fixtures', 'main-1.5.2.mjs.txt'), join(installed, 'main.mjs'));
  process.env.AGY_CTX_LEGACY_VIEW = '1';
  await import(pathToFileURL(join(installed, 'main.mjs')).href);
  rmSync(installed, { recursive: true });
  cpSync(sidecarDir, installed, { recursive: true });
  console.error(`old sidecar, then replaced: ${readdirSync(installed).join(' ')}`);
} else {
  await import(pathToFileURL(join(sidecarDir, 'main.mjs')).href);
}
if (!app) throw new Error('main.mjs did not construct a SidecarApp');

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
}

function send(res, status, body, contentType, headers = {}) {
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store', ...headers });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    const page = req.method === 'GET' && app.pages.get(url.pathname);
    if (page) return send(res, 200, page(), 'text/html; charset=utf-8');
    // The host injects a bridge script; the pane falls back to plain fetch without one.
    if (url.pathname === '/preload.js') return send(res, 200, '', 'application/javascript');
    const handler = app.routes.get(`${req.method} ${url.pathname}`);
    if (!handler) return send(res, 404, 'not found', 'text/plain');
    const data = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(req);
    const out = await handler(data);
    if (out instanceof SdkResponse) return send(res, out.status, out.body, out.contentType, out.headers);
    return send(res, 200, JSON.stringify(out ?? null), 'application/json');
  } catch (err) {
    return send(res, 500, String(err?.stack || err), 'text/plain');
  }
});

server.listen(Number(portArg), '127.0.0.1', () => {
  console.log(`listening ${server.address().port}`);
});
