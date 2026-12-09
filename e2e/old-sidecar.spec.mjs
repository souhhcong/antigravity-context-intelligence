// After an update, a sidecar process nothing restarted (the legacy view that
// serves Context tabs saved before the rename) keeps the routes of the release
// it started from, but reads index.html and app.js from disk. The pane it
// serves must be whole, with every request answered: the harness fails the
// test on any console error, which includes a failed resource load.
import { SESSIONS } from './fixtures.mjs';
import { expect, openSession, test } from './harness.mjs';

test.use({ oldSidecar: true });

test('a tab served by a v1.5.2 process the update did not restart shows the whole pane', async ({ page }) => {
  const failed = [];
  page.on('response', (res) => {
    if (res.status() >= 400) failed.push(`${res.status()} ${new URL(res.url()).pathname}`);
  });
  await openSession(page, SESSIONS.refactor);
  await expect(page.locator('#used-pct')).toHaveText('8% used');
  await expect(page.locator('#used-tokens')).toContainText('39.0K');

  const tabs = page.getByRole('tablist', { name: 'Context views' });
  await tabs.getByRole('tab', { name: /History/ }).click();
  await expect(page.locator('#chart-dots > *')).toHaveCount(8);
  await tabs.getByRole('tab', { name: 'Cache' }).click();
  await expect(page.locator('#tab-cache')).toBeVisible();

  await page.reload();
  await expect(page.locator('#content')).toBeVisible();
  expect(failed, 'requests the old process could not answer').toEqual([]);
});
