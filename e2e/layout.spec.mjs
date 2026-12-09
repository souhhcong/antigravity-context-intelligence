// The pane lives in a narrow side panel: no view may scroll sideways at the
// widths users dock it at, in either theme.
import { SESSIONS } from './fixtures.mjs';
import { expect, horizontalOverflow, openSession, test, useDarkTheme } from './harness.mjs';

const TABS = ['Overview', 'History', 'Cache', 'Settings'];

for (const width of [300, 380, 560]) {
  for (const theme of ['light', 'dark']) {
    test(`no view scrolls sideways at ${width}px (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openSession(page, SESSIONS.refactor);
      if (theme === 'dark') await useDarkTheme(page);

      // The tab row fits inside the content box, not just the window: the
      // page-edge check alone missed it until a wider Linux font hit the edge.
      const tabs = await page.locator('.tabs').evaluate((nav) => ({
        right: nav.getBoundingClientRect().right,
        lastTab: Math.max(...[...nav.querySelectorAll('.tab')].map((t) => t.getBoundingClientRect().right)),
      }));
      expect(tabs.lastTab, `tab row at ${width}px`).toBeLessThanOrEqual(tabs.right + 0.5);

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
