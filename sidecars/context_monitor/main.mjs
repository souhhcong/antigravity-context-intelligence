import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import * as initialParser from './parser.mjs';
import { checkForUpdate, runUpdate } from './updates.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const parserPath = join(__dirname, 'parser.mjs');
const parserUrl = pathToFileURL(parserPath).href;

let parserMod = initialParser;
let lastParserMtime = 0;
try {
  lastParserMtime = statSync(parserPath).mtimeMs;
} catch {
  lastParserMtime = 0;
}

let reloadInFlight = false;
setInterval(async () => {
  if (reloadInFlight) return;
  try {
    const mtime = statSync(parserPath).mtimeMs;
    if (mtime === lastParserMtime) return;
    reloadInFlight = true;
    const nextMod = await import(`${parserUrl}?t=${mtime}`);
    parserMod = nextMod;
    lastParserMtime = mtime;
  } catch {
    // Keep existing parser module if file is mid-write or invalid.
  } finally {
    reloadInFlight = false;
  }
}, 2000).unref();

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(
    route,
    () =>
      new Response(readFileSync(join(__dirname, file), 'utf-8'), {
        contentType,
        headers: { 'Cache-Control': 'no-store' },
      }),
    'GET',
  );
}

app.api(
  '/api/context',
  (data) => {
    const conv = data?.conversationId || app.config?.conversationId || '';
    if (!conv || !parserMod.ID_RE.test(conv)) {
      return { conversationId: null, hasData: false, etag: 'none' };
    }
    const etag = typeof data?.etag === 'string' ? data.etag : '';
    parserMod.refreshAccountUsage?.({ force: etag === '' });
    return parserMod.readContextSnapshot(conv, {
      etag,
    });
  },
  'GET',
);

// Opt-in Beta features: the same file the plugin's hooks and the VS Code extension read.
app.api('/api/beta-config', () => parserMod.loadBetaConfig(), 'GET');
app.api('/api/beta-config', (data) => parserMod.saveBetaConfig(data), 'POST');

// Update check (on by default; the pane stops calling it once "Check for updates" is off).
app.api('/api/update-status', (data) => checkForUpdate({ force: data?.force === '1' || data?.force === true, local: data?.local === '1' || data?.local === true }), 'GET');
app.api('/api/update', (data) => runUpdate({ requested: typeof data?.expected === 'string' ? data.expected : undefined }), 'POST');

app.run();
