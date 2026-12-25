// The pane lives in a narrow side panel: no view may scroll sideways at the
// widths users dock it at, in either theme.
/* global renderCompactLabel -- a pane global, called inside page.evaluate */
import { SESSIONS } from './fixtures.mjs';
import { expect, horizontalOverflow, openSession, test, useDarkTheme } from './harness.mjs';

const TABS = ['Overview', 'History', 'Cache', 'Settings'];

for (const width of [240, 281, 300, 361, 380, 560]) {
  for (const theme of ['light', 'dark']) {
    test(`no view scrolls sideways at ${width}px (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openSession(page, SESSIONS.refactor);
      if (theme === 'dark') await useDarkTheme(page);

      // Long sessions put four digits in the History badge.
      await page.locator('#tab-turn-badge').evaluate((badge) => {
        badge.textContent = '1234';
      });
      // The tab row fits inside the content box, not just the window: the
      // page-edge check alone missed it until a wider Linux font hit the edge.
      const tabs = await page.locator('.tabs').evaluate((nav) => ({
        right: nav.getBoundingClientRect().right,
        lastTab: Math.max(...[...nav.querySelectorAll('.tab')].map((t) => t.getBoundingClientRect().right)),
      }));
      expect(tabs.lastTab, `tab row at ${width}px`).toBeLessThanOrEqual(tabs.right + 0.5);

      // Same for the words under the usage bar, wherever its marker sits.
      const label = await page.locator('#compact-scale').evaluate((scale) => {
        const words = scale.querySelector('#compact-scale-label');
        const bar = scale.getBoundingClientRect();
        /** @type {number[]} */
        const past = [];
        for (const pct of [0, 15, 50, 69.34, 84, 100]) {
          renderCompactLabel(pct, 355_000, { lo: 256_000, hi: 435_000 });
          const box = words.getBoundingClientRect();
          past.push(Math.max(bar.left - box.left, box.right - bar.right));
        }
        return Math.max(...past);
      });
      expect(label, `compact label past the bar at ${width}px`).toBeLessThanOrEqual(0.5);

      for (const tab of TABS) {
        await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
        await expect(page.locator(`#tab-${tab.toLowerCase()}`)).toBeVisible();
        const result = await horizontalOverflow(page);
        expect(result.offenders, `${tab} at ${width}px`).toEqual([]);
        expect(result.scrollWidth, `${tab} page width at ${width}px`).toBeLessThanOrEqual(result.width);
      }
    });
  }
}
