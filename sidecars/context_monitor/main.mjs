import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import * as initialParserMod from './parser.mjs';
import { checkForUpdate, runUpdate } from './updates.mjs';
import { startMigration } from './migrate.mjs';
import { startPaneTabRepair } from './pane-tabs.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PARSER_PATH = join(__dirname, 'parser.mjs');
const PARSER_URL = pathToFileURL(PARSER_PATH).href;

let parserMod = initialParserMod;
let parserMtimeMs = 0;
try {
  parserMtimeMs = statSync(PARSER_PATH).mtimeMs;
} catch {
  // Keep initial static import if stat fails.
}
let reloadPromise = null;

function maybeReloadParser() {
  let mtimeMs = parserMtimeMs;
  try {
    mtimeMs = statSync(PARSER_PATH).mtimeMs;
  } catch {
    return null;
  }
  if (mtimeMs === parserMtimeMs) return null;
  if (!reloadPromise) {
    reloadPromise = import(`${PARSER_URL}?t=${mtimeMs}`)
      .then((mod) => {
        parserMod = mod;
        parserMtimeMs = mtimeMs;
        return parserMod;
      })
      .catch(() => parserMod)
      .finally(() => {
        reloadPromise = null;
      });
  }
  return reloadPromise;
}

function withParser(fn) {
  const pending = maybeReloadParser();
  return pending ? pending.then(fn) : fn(parserMod);
}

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
  (data) =>
    withParser((parser) => {
      const conv = data?.conversationId || app.config?.conversationId || '';
      if (!conv || !parser.ID_RE.test(conv)) {
        return { conversationId: null, hasData: false, etag: 'none' };
      }
      const etag = typeof data?.etag === 'string' ? data.etag : '';
      parser.refreshAccountUsage?.({ force: etag === '' });
      return parser.readContextSnapshot(conv, {
        etag,
      });
    }),
  'GET',
);

// Opt-in Beta features: the same file the plugin's hooks and the VS Code extension read.
app.api('/api/beta-config', () => withParser((parser) => parser.loadBetaConfig()), 'GET');
app.api('/api/beta-config', (data) => withParser((parser) => parser.saveBetaConfig(data)), 'POST');

// Update check (on by default; the pane stops calling it once "Check for updates" is off).
app.api('/api/update-status', (data) => checkForUpdate({ force: data?.force === '1' || data?.force === true, local: data?.local === '1' || data?.local === true }), 'GET');
app.api('/api/update', (data) => runUpdate({ requested: typeof data?.expected === 'string' ? data.expected : undefined }), 'POST');

app.run();

// Moves a copy installed under the old id, in the background (no-op once done).
startMigration();
// Repoints the app's saved Context tabs from the old id once the app is closed.
startPaneTabRepair();
