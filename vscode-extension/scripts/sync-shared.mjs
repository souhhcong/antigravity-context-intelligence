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

copyFileSync(join(sidecarDir, 'parser.mjs'), join(sharedDir, 'parser.mjs'));
// The modules parser.mjs re-exports. Builds can run at the same time
// (parallel test files), so a module is never deleted or replaced while
// another build may be reading it: only changed ones are rewritten, in place
// (cpSync can unlink before copying, depending on the Node version), and
// only modules that no longer exist are dropped.
const parserSrc = join(sidecarDir, 'parser');
const parserDst = join(sharedDir, 'parser');
mkdirSync(parserDst, { recursive: true });
for (const file of readdirSync(parserSrc)) {
  const from = join(parserSrc, file);
  const to = join(parserDst, file);
  if (!existsSync(to) || !readFileSync(to).equals(readFileSync(from))) copyFileSync(from, to);
}
for (const file of readdirSync(parserDst)) {
  if (!existsSync(join(parserSrc, file))) rmSync(join(parserDst, file), { recursive: true, force: true });
}
for (const file of ['index.html', 'styles.css', 'app.js']) {
  copyFileSync(join(sidecarDir, file), join(mediaDir, file));
}
copyFileSync(join(repoDir, 'assets', 'logo.svg'), join(mediaDir, 'logo.svg'));

console.log('Synced shared parser and UI assets into vscode-extension/');
