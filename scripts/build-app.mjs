// Writes sidecars/context_monitor/app.js from ui/ (see pane-script.mjs):
// `npm run build:app` after editing ui/. test/ui-scripts.test.mjs fails while
// the committed copy is stale.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paneScript } from '../sidecars/context_monitor/pane-script.mjs';

const sidecarDir = join(dirname(dirname(fileURLToPath(import.meta.url))), 'sidecars', 'context_monitor');
const file = join(sidecarDir, 'app.js');
const next = paneScript(sidecarDir);
let current = null;
try {
  current = readFileSync(file, 'utf8');
} catch {
  // First build.
}
if (current === next) console.log('app.js is up to date');
else {
  writeFileSync(file, next);
  console.log('Wrote sidecars/context_monitor/app.js');
}
