// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- Antigravity provides sidecar_sdk at runtime and publishes no types for it.
import { SidecarApp, Response } from 'sidecar_sdk';
import { ID_RE } from './parser/transcript.mjs';
import { listSessionChoices } from './parser/sessions.mjs';
import { findRecurringFailures } from './parser/failures.mjs';
import { loadBetaConfig, saveBetaConfig } from './parser/beta.mjs';
import { refreshAccountUsage } from './parser/quota.mjs';
import { readContextSnapshot } from './parser/snapshot.mjs';
import { readDailySpending } from './parser/spending.mjs';
import { checkForUpdate, runUpdate } from './updates.mjs';
import { startMigration } from './migrate.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Set by legacy-view/ when this runs as the pane for tabs saved under the
// pre-rename id: same pane, but the old-install move and update checks stay
// with this plugin's own sidecar, so neither runs twice.
const LEGACY_VIEW = process.env.AGY_CTX_LEGACY_VIEW === '1';

/** @type {Record<string, [string, string]>} Route -> [file in this folder, content type]. */
const STATIC = { '/styles.css': ['styles.css', 'text/css; charset=utf-8'] };
// The pane's scripts (ui/<name>.js), which index.html loads as /ui?file=<name>.js.
// One route that reads the file named in the request, not a route per file
// found at startup: a sidecar keeps running across an in-pane Update (and the
// legacy view across every update), so it must serve whatever ui/ files the
// installed release's index.html asks for, including ones added since it started.
const UI_FILE_RE = /^[\w-]+\.js$/;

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
  '/ui',
  (data) => {
    const name = typeof data?.file === 'string' ? data.file : '';
    const file = join(__dirname, 'ui', name);
    if (!UI_FILE_RE.test(name) || !existsSync(file)) {
      return new Response('not found', { status: 404, contentType: 'text/plain; charset=utf-8' });
    }
    return new Response(readFileSync(file, 'utf-8'), {
      contentType: 'application/javascript; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    });
  },
  'GET',
);

app.api(
  '/api/context',
  (data) => {
    const conv = data?.conversationId || app.config?.conversationId || '';
    if (!conv || !ID_RE.test(conv)) {
      return { conversationId: null, hasData: false, etag: 'none' };
    }
    const etag = typeof data?.etag === 'string' ? data.etag : '';
    refreshAccountUsage({ force: etag === '' });
    return readContextSnapshot(conv, { etag });
  },
  'GET',
);

// Session picker: recent sessions plus the one the host hands the pane. The
// pane keeps the choice itself and asks /api/context for that id. The list
// comes a page at a time (`limit`, then `cursor`, `since` and `movedAfter`
// from the pages before: see pageSessionChoices), and `q` searches all
// sessions by title or id.
app.api(
  '/api/sessions',
  (data) => {
    const host = app.config?.conversationId || '';
    const page = listSessionChoices({
      limit: data?.limit,
      query: typeof data?.q === 'string' ? data.q : '',
      cursor: data?.cursor,
      since: data?.since,
      movedAfter: data?.movedAfter,
    });
    return { current: ID_RE.test(host) ? host : '', ...page };
  },
  'GET',
);

// Recurring failures (Settings, off by default): a batch of transcripts per
// request, so the sidecar keeps answering the pane's polls in between.
app.api('/api/failures', () => findRecurringFailures({ budgetMs: 150 }), 'GET');

// Opt-in Beta features: the same file the plugin's hooks and the VS Code extension read.
app.api('/api/beta-config', () => loadBetaConfig(), 'GET');
app.api('/api/beta-config', (data) => saveBetaConfig(data), 'POST');

// What all sessions cost per day, a batch of transcripts per request (`pending` counts the rest).
app.api('/api/spending', () => readDailySpending({ budgetMs: 150 }), 'GET');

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
