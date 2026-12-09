// The Context pane under the plugin's pre-rename id (context-monitor).
//
// Antigravity saves each session's side-pane tabs by view id,
// `<plugin.json name>/<sidecar folder>`, so a Context tab opened before the
// rename names `context-monitor/context_monitor`. Once the old install is gone
// nothing registers that id, and Antigravity draws "UI view does not exist"
// in those tabs without loading any plugin code. Context Intelligence's move
// from the old id (sidecars/context_monitor/migrate.mjs) installs this folder
// as plugins/context-monitor so that id keeps resolving.
//
// It runs the installed context-intelligence sidecar in view-only mode
// (AGY_CTX_LEGACY_VIEW), so old tabs show the same, current pane while hooks,
// the old-install move and update checks stay with context-intelligence. Its
// view's entrypoint is one no Antigravity menu lists, so new tabs keep opening
// context-intelligence/context_monitor.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// plugins/context-monitor/sidecars/context_monitor/ -> plugins/context-intelligence/...
export const CURRENT_MAIN = new URL('../../../context-intelligence/sidecars/context_monitor/main.mjs', import.meta.url);

process.env.AGY_CTX_LEGACY_VIEW = '1';

if (existsSync(fileURLToPath(CURRENT_MAIN))) {
  await import(CURRENT_MAIN.href);
} else {
  // Context Intelligence was uninstalled: say so instead of failing to start.
  const { SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();
  app.page(
    '/',
    () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Context</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 16px; font: 13px/1.5 system-ui, sans-serif; }
  code { font-size: 12px; }
</style>
</head>
<body>
<p>This tab was saved by Context Intelligence, which is no longer installed.</p>
<p>Install it again with <code>agy plugin install https://github.com/souhhcong/antigravity-context-intelligence</code>, or close this tab.</p>
</body>
</html>`,
  );
  app.run();
}
