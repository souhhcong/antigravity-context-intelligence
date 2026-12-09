// Playwright fixtures for the pane tests: each test gets its own sidecar
// (e2e/server.mjs) over a fresh copy of the sample sessions, and its page
// fails the test on any uncaught error or console error.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { writeAllSessions } from './fixtures.mjs';

const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));

function startSidecar(root, env = {}) {
  const child = spawn(process.execPath, [SERVER, root], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let log = '';
  const port = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      log += chunk;
      const m = /listening (\d+)/.exec(log);
      if (m) resolve(Number(m[1]));
    });
    child.stderr.on('data', (chunk) => {
      log += chunk;
    });
    child.on('exit', (code) => reject(new Error(`sidecar exited (${code}) before listening:\n${log}`)));
  });
  return { child, port, log: () => log };
}

export const test = base.extend({
  // test.use({ oldSidecar: true }): served by v1.5.2's sidecar, started before
  // the update replaced its files (see e2e/server.mjs).
  oldSidecar: [false, { option: true }],

  sidecar: async ({ oldSidecar }, use, testInfo) => {
    const root = testInfo.outputPath('sidecar');
    const appData = writeAllSessions(root);
    const server = startSidecar(root, oldSidecar ? { E2E_OLD_SIDECAR: '1' } : {});
    const port = await server.port;
    await use({
      url: `http://127.0.0.1:${port}`,
      root,
      appData,
      betaConfig: () => JSON.parse(readFileSync(join(root, 'beta.json'), 'utf8')),
    });
    server.child.kill();
    if (testInfo.status !== testInfo.expectedStatus) {
      await testInfo.attach('sidecar.log', { body: server.log(), contentType: 'text/plain' });
    }
  },

  baseURL: async ({ sidecar }, use) => use(sidecar.url),

  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
    });
    // The pane must work offline: nothing leaves the sidecar's origin.
    await page.route(/^(?!http:\/\/127\.0\.0\.1:\d+\/)/, (route) => route.abort('blockedbyclient'));
    await use(page);
    expect(errors, 'the page logged errors').toEqual([]);
  },
});

export { expect };

/** Opens the pane on session `id` and waits for its first render. */
export async function openSession(page, id) {
  await page.goto(`/?conversationId=${id}`);
  await expect(page.locator('#content')).toBeVisible();
}

/** Switches the page to the host's dark theme, as Antigravity's webview classes do. */
export async function useDarkTheme(page) {
  await page.evaluate(() => document.body.classList.add('vscode-dark'));
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
}

/** Waits for running CSS transitions and animations, so colors are final before they're measured. */
export async function settle(page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
}

/** Elements wider than the pane, which would make it scroll sideways. */
export function horizontalOverflow(page) {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (!r.width || getComputedStyle(el).visibility === 'hidden') continue;
      // Contents that their own box clips (ellipsis, scroll areas) don't count.
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const ox = getComputedStyle(p).overflowX;
        if (ox !== 'visible') {
          clipped = true;
          break;
        }
      }
      if (!clipped && (r.right > width + 0.5 || r.left < -0.5)) {
        out.push(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${[...el.classList].join('.')} [${Math.round(r.left)}, ${Math.round(r.right)}]`);
      }
    }
    return { width, scrollWidth: document.documentElement.scrollWidth, offenders: out.slice(0, 10) };
  });
}
