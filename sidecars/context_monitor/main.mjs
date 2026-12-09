// @ts-check
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// @ts-expect-error -- Antigravity provides sidecar_sdk at runtime and publishes no types for it.
import { SidecarApp, Response } from 'sidecar_sdk';
import * as initialParserMod from './parser.mjs';
import { checkForUpdate, runUpdate } from './updates.mjs';
import { startMigration } from './migrate.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Set by legacy-view/ when this runs as the pane for tabs saved under the
// pre-rename id: same pane, but the old-install move and update checks stay
// with this plugin's own sidecar, so neither runs twice.
const LEGACY_VIEW = process.env.AGY_CTX_LEGACY_VIEW === '1';
const PARSER_PATH = join(__dirname, 'parser.mjs');
const PARSER_URL = pathToFileURL(PARSER_PATH).href;

/** @typedef {typeof import('./parser.mjs')} ParserModule */

/** @type {ParserModule} */
let parserMod = initialParserMod;
let parserMtimeMs = 0;
try {
  parserMtimeMs = statSync(PARSER_PATH).mtimeMs;
} catch {
  // Keep initial static import if stat fails.
}
/** @type {Promise<ParserModule> | null} */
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

/**
 * @template T
 * @param {(parser: ParserModule) => T} fn
 * @returns {T | Promise<T>}
 */
function withParser(fn) {
  const pending = maybeReloadParser();
  return pending ? pending.then(fn) : fn(parserMod);
}

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

/**
 * The part of the SDK's app this sidecar uses. Request data is whatever the
 * pane sent (query or JSON body), so handlers check each field they read.
 * @type {{
 *   page: (path: string, render: () => string) => void,
 *   api: (path: string, handler: (data: { [key: string]: any } | undefined) => unknown, method?: string) => void,
 *   run: () => void,
 *   config?: { conversationId?: string },
 * }}
 */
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

// Session picker: recent sessions plus the one the host hands the pane. The
// pane keeps the choice itself and asks /api/context for that id. The list
// comes a page at a time (`limit`, then `cursor`, `since` and `movedAfter`
// from the pages before: see pageSessionChoices), and `q` searches all
// sessions by title or id.
app.api(
  '/api/sessions',
  (data) =>
    withParser((parser) => {
      const host = app.config?.conversationId || '';
      const page = parser.listSessionChoices({
        limit: data?.limit,
        query: typeof data?.q === 'string' ? data.q : '',
        cursor: data?.cursor,
        since: data?.since,
        movedAfter: data?.movedAfter,
      });
      return { current: parser.ID_RE.test(host) ? host : '', ...page };
    }),
  'GET',
);

// Opt-in Beta features: the same file the plugin's hooks and the VS Code extension read.
app.api('/api/beta-config', () => withParser((parser) => parser.loadBetaConfig()), 'GET');
app.api('/api/beta-config', (data) => withParser((parser) => parser.saveBetaConfig(data)), 'POST');

// Update check (on by default; the pane stops calling it once "Check for updates" is off).
// The legacy view only reports the installed version: it never asks GitHub,
// so it never has a release to offer and runUpdate refuses.
app.api(
  '/api/update-status',
  (data) =>
    checkForUpdate({
      force: data?.force === '1' || data?.force === true,
      local: LEGACY_VIEW || data?.local === '1' || data?.local === true,
    }),
  'GET',
);
app.api('/api/update', (data) => runUpdate({ requested: typeof data?.expected === 'string' ? data.expected : undefined }), 'POST');

app.run();

// Moves a copy installed under the old id, in the background (no-op once done).
if (!LEGACY_VIEW) startMigration();
