import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const extDir = dirname(__dirname);
const repoDir = dirname(extDir);

const sidecarDir = join(repoDir, 'sidecars', 'context_monitor');
const sharedDir = join(extDir, 'shared');
const mediaDir = join(extDir, 'media');

mkdirSync(sharedDir, { recursive: true });
mkdirSync(mediaDir, { recursive: true });

/**
 * Make `to` hold exactly the files in `from`. Builds can run at the same time
 * (parallel test files), so a file is never deleted or replaced while another
 * build may be reading it: only changed ones are rewritten, in place (cpSync
 * can unlink before copying, depending on the Node version), and only files
 * that no longer exist are dropped.
 * @param {string} from
 * @param {string} to
 */
function syncDir(from, to) {
  mkdirSync(to, { recursive: true });
  for (const file of readdirSync(from)) {
    const src = join(from, file);
    const dst = join(to, file);
    if (!existsSync(dst) || !readFileSync(dst).equals(readFileSync(src))) copyFileSync(src, dst);
  }
  for (const file of readdirSync(to)) {
    if (!existsSync(join(from, file))) rmSync(join(to, file), { recursive: true, force: true });
  }
}

copyFileSync(join(sidecarDir, 'parser.mjs'), join(sharedDir, 'parser.mjs'));
// The modules parser.mjs re-exports.
syncDir(join(sidecarDir, 'parser'), join(sharedDir, 'parser'));
for (const file of ['index.html', 'styles.css']) {
  copyFileSync(join(sidecarDir, file), join(mediaDir, file));
}
// The pane's scripts, which index.html loads in order.
syncDir(join(sidecarDir, 'ui'), join(mediaDir, 'ui'));
// Before the pane's code moved to ui/, it was one app.js.
rmSync(join(mediaDir, 'app.js'), { force: true });
copyFileSync(join(repoDir, 'assets', 'logo.svg'), join(mediaDir, 'logo.svg'));

console.log('Synced shared parser and UI assets into vscode-extension/');
