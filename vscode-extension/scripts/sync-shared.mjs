import { copyFileSync, mkdirSync } from 'node:fs';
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

copyFileSync(join(sidecarDir, 'parser.mjs'), join(sharedDir, 'parser.mjs'));
for (const file of ['index.html', 'styles.css', 'app.js']) {
  copyFileSync(join(sidecarDir, file), join(mediaDir, file));
}
copyFileSync(join(repoDir, 'assets', 'logo.svg'), join(mediaDir, 'logo.svg'));

console.log('Synced shared parser and UI assets into vscode-extension/');
