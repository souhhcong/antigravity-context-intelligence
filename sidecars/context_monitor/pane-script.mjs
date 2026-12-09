// @ts-check
// The pane's code is written as the plain scripts in ui/, but the page loads
// it as one /app.js: the ui/ scripts in UI_SCRIPTS order inside one function,
// as app.js was before the split.
//
// Why one file: a sidecar process loads main.mjs once, and its routes stay
// those of the release it started from, while it reads index.html and app.js
// from disk on each request. After an update, a process nothing restarted (the
// legacy view serving tabs saved before the rename, or this plugin's own
// sidecar until Antigravity restarts it) serves the new index.html through
// the old routes, which have /app.js and no /ui/. So the page asks only for
// /app.js, and app.js is committed (built by `npm run build:app`), so it is in
// place as soon as agy installs the release.
//
// The current main.mjs builds /app.js from ui/ on each request instead of
// reading app.js, so an edit to ui/ shows on the next pane reload without a
// build; test/ui-scripts.test.mjs fails while the committed app.js is stale.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** ui/ scripts in load order: code that runs while loading may use only earlier files' names. */
export const UI_SCRIPTS = [
  'core.js',
  'compaction.js',
  'cache.js',
  'sections.js',
  'history-chart.js',
  'survival-chart.js',
  'render.js',
  'cards.js',
  'sessions.js',
  'chart-hover.js',
  'beta.js',
  'updates.js',
  'boot.js',
];

const PANE_SCRIPT_HEADER =
  '// Generated from ui/ by `npm run build:app` (sidecars/context_monitor/pane-script.mjs). Edit ui/, not this file.\n';

/**
 * /app.js: every ui/ script, in order, inside one function.
 * @param {string} dir The sidecar folder.
 */
export function paneScript(dir) {
  // LF whatever the checkout uses, so the build is the same on every platform.
  const body = UI_SCRIPTS.map((file) => readFileSync(join(dir, 'ui', file), 'utf-8').replace(/\r\n/g, '\n')).join('\n');
  return `${PANE_SCRIPT_HEADER}(() => {\n${body}\n})();\n`;
}
