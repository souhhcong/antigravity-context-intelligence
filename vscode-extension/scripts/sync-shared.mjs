import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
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
// The modules parser.mjs re-exports. Copied over the old ones rather than
// clearing the folder first, so a build running at the same time (parallel
// test files) never sees it empty; then a removed module is dropped.
const parserSrc = join(sidecarDir, 'parser');
const parserDst = join(sharedDir, 'parser');
cpSync(parserSrc, parserDst, { recursive: true });
for (const file of readdirSync(parserDst)) {
  if (!existsSync(join(parserSrc, file))) rmSync(join(parserDst, file), { recursive: true, force: true });
}
for (const file of ['index.html', 'styles.css', 'app.js']) {
  copyFileSync(join(sidecarDir, file), join(mediaDir, file));
}
copyFileSync(join(repoDir, 'assets', 'logo.svg'), join(mediaDir, 'logo.svg'));

console.log('Synced shared parser and UI assets into vscode-extension/');
