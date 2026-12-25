// What a user sees and does in the Context pane, driven in a real browser.
import AxeBuilder from '@axe-core/playwright';
import { appendSteps, planner, SESSIONS, TITLES } from './fixtures.mjs';
import { expect, horizontalOverflow, openSession, settle, test } from './harness.mjs';

test.describe('a session with model turns', () => {
  test('Overview shows usage, the breakdown and the session it tracks', async ({ page }) => {
    await openSession(page, SESSIONS.refactor);

    await expect(page.locator('#model-name')).toHaveText('Gemini 4 Hydrogen');
    await expect(page.locator('#session-label')).toHaveText(TITLES.refactor);
    await expect(page.locator('#used-pct')).toHaveText('8% used');
    await expect(page.locator('#used-tokens')).toContainText('39.0K');
    await expect(page.locator('#tab-turn-badge')).toHaveText('8');

    const breakdown = page.getByRole('region', { name: 'Token breakdown' });
    for (const label of ['System prompt', 'Files', 'Free space']) {
      await expect(breakdown.getByText(label, { exact: true })).toBeVisible();
    }
    // gateway.ts was read, then edited: its old read is reclaimable.
    await expect(page.locator('#waste-hint')).toContainText('1 stale read');
  });

  test('the tabs switch views, and History plots one point per turn', async ({ page }) => {
    await openSession(page, SESSIONS.refactor);
    const tabs = page.getByRole('tablist', { name: 'Context views' });

    await tabs.getByRole('tab', { name: /History/ }).click();
    await expect(page.locator('#tab-history')).toBeVisible();
    await expect(page.locator('#tab-overview')).toBeHidden();
    await expect(page.locator('#chart-dots > *')).toHaveCount(8);

    await tabs.getByRole('tab', { name: 'Cache' }).click();
    await expect(page.locator('#tab-cache')).toBeVisible();

    await tabs.getByRole('tab', { name: 'Settings' }).click();
    await expect(page.locator('#tab-settings')).toBeVisible();

    await tabs.getByRole('tab', { name: 'Overview' }).click();
    await expect(page.locator('#tab-overview')).toBeVisible();
  });

  test('a new turn in the transcript shows up without a reload', async ({ page, sidecar }) => {
    await openSession(page, SESSIONS.refactor);
    await expect(page.locator('#tab-turn-badge')).toHaveText('8');

    appendSteps(sidecar.appData, SESSIONS.refactor, [planner(100, Date.now(), 120_000)]);

    await expect(page.locator('#tab-turn-badge')).toHaveText('9');
    await expect(page.locator('#used-tokens')).toContainText('120.0K');
    await expect(page.locator('#used-pct')).toHaveText('23% used');
  });
});

test('All-session cost adds up every session once its section is opened', async ({ page }) => {
  await openSession(page, SESSIONS.refactor);
  await page.getByRole('tab', { name: /History/ }).click();
  await expect(page.locator('#sec-spending-body')).toBeHidden();

  await page.locator('#spending-toggle').click();
  await expect(page.locator('#spending-meta')).toHaveText(/^~?\$\d.* · 14d$/);
  await expect(page.locator('.spend-col')).toHaveCount(14);
  await expect(page.locator('#spending-picked')).toHaveText('Most expensive sessions');

  await page.locator('.spend-col').last().hover();
  await expect(page.locator('#cm-tip')).toContainText(/\w{3}, \w{3} \d+: /);

  await page.locator('#spending-days').press('ArrowRight');
  await expect(page.locator('#spending-picked')).toHaveText(/: nothing spent$/);
  await page.locator('#spending-days').press('Escape');

  await page.locator('#spending-toggle').click();
  await expect(page.locator('#sec-spending-body')).toBeHidden();

  await page.locator('#spending-toggle').click();
  await page.locator('#spending-sessions').getByRole('button', { name: new RegExp(TITLES.multiModel.slice(0, 20)) }).click();
  await expect(page.locator('#tab-overview')).toBeVisible();
  await expect(page.locator('#session-label')).toHaveText(TITLES.multiModel);
});

/** The picker entry whose title line is `title` ("Follow current session" shows it as a subtitle). */
function sessionOption(page, title) {
  return page
    .locator('#session-menu')
    .getByRole('menuitemradio')
    .filter({ has: page.locator('.session-opt-title').getByText(title, { exact: true }) });
}

test.describe('the session picker', () => {
  test('lists recent sessions by title and switches to the one picked', async ({ page }) => {
    await openSession(page, SESSIONS.refactor);

    await page.locator('#session-btn').click();
    const menu = page.locator('#session-menu');
    await expect(menu).toBeVisible();
    await expect(sessionOption(page, 'Follow current session')).toHaveAttribute('aria-checked', 'true');
    for (const title of Object.values(TITLES)) {
      await expect(sessionOption(page, title)).toHaveCount(1);
    }

    await sessionOption(page, TITLES.multiModel).click();
    await expect(menu).toBeHidden();
    await expect(page.locator('#session-label')).toHaveText(TITLES.multiModel);
    await expect(page.locator('#tab-turn-badge')).toHaveText('5');
    await expect(page.locator('#used-tokens')).toContainText('41.0K');
  });

});

test('a session with no model turn yet shows the waiting state', async ({ page }) => {
  await page.goto(`/?conversationId=${SESSIONS.fresh}`);
  await expect(page.locator('#empty-state')).toBeVisible();
  await expect(page.locator('#empty-state')).toContainText('Waiting for session data');
  await expect(page.locator('#content')).toBeHidden();
});

test.describe('Settings → Beta', () => {
  test('a flag turned on is saved to the shared config and stays on after a reload', async ({ page, sidecar }) => {
    await openSession(page, SESSIONS.refactor);
    await page.getByRole('tab', { name: 'Settings' }).click();

    const flag = page.getByRole('checkbox', { name: 'Compaction nudge' });
    await expect(flag).not.toBeChecked();
    await expect(page.locator('#beta-meta')).toHaveText('0/6');

    await flag.check();
    await expect(page.locator('#beta-meta')).toHaveText('1/6');
    await expect.poll(() => sidecar.betaConfig().compactionNudge).toBe(true);

    await page.reload();
    await page.getByRole('tab', { name: 'Settings' }).click();
    await expect(page.getByRole('checkbox', { name: 'Compaction nudge' })).toBeChecked();
  });
});

test.describe('Settings → Past sessions', () => {
  test('a failure repeated across sessions is listed once the check is on, and still after a reload', async ({ page, sidecar }) => {
    for (const id of [SESSIONS.refactor, SESSIONS.multiModel]) {
      appendSteps(sidecar.appData, id, [1, 2].flatMap(() => [
        planner(90, Date.now(), 39_000, { calls: [{ name: 'run_command', args: { CommandLine: 'rg -n total src' } }] }),
        { step_index: 91, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 127.\nzsh:1: command not found: rg' },
      ]));
    }
    await openSession(page, SESSIONS.refactor);
    await page.getByRole('tab', { name: 'Settings' }).click();
    const box = page.getByRole('checkbox', { name: 'Find recurring failures' });
    const row = page.getByRole('list', { name: 'Recurring failures' }).getByRole('button', { name: 'rg is not installed' });
    await expect(box).not.toBeChecked();
    await box.check();
    await expect(row).toContainText('4× · last');

    await page.reload();
    await page.getByRole('tab', { name: 'Settings' }).click();
    await expect(row).toBeVisible();
    // Keyboard users see the rule before Enter copies it, like the mouse's tooltip.
    await box.focus();
    await page.keyboard.press('Tab');
    await expect(row).toBeFocused();
    await expect(page.locator('#cm-tip')).toContainText('Do not call it');
    await expect(row).toHaveAccessibleDescription(/Do not call it/);
    await page.setViewportSize({ width: 300, height: 700 });
    expect((await horizontalOverflow(page)).offenders).toEqual([]);
    expect((await new AxeBuilder({ page }).include('#sec-failures').analyze()).violations).toEqual([]);
  });
});

test.describe('the Overview menus', () => {
  test('a context limit picked from the menu rescales usage and is kept after a reload', async ({ page }) => {
    await openSession(page, SESSIONS.refactor);
    const limitBtn = page.locator('#limit-btn');
    await expect(page.locator('#used-pct')).toHaveText('8% used');

    await limitBtn.click();
    const menu = page.getByRole('menu', { name: 'Context window limit' });
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitemradio', { name: '128K' }).click();
    await expect(menu).toBeHidden();
    // 39.0K of 128K.
    await expect(page.locator('#used-pct')).toHaveText('30% used');
    await expect(limitBtn).toHaveText('128K');

    await page.reload();
    await expect(page.locator('#used-pct')).toHaveText('30% used');
    await limitBtn.click();
    await expect(menu.getByRole('menuitemradio', { name: '128K' })).toHaveClass(/\bactive\b/);

    await menu.getByRole('menuitemradio', { name: /^Auto/ }).click();
    await expect(page.locator('#used-pct')).toHaveText('8% used');
  });

  test('a cache TTL picked from the menu changes the countdown and is kept after a reload', async ({ page }) => {
    await openSession(page, SESSIONS.refactor);
    const ttlBtn = page.locator('#ttl-btn');
    // The last turn was a minute ago: under the 5-minute default, a few minutes remain.
    await expect(ttlBtn).toHaveText(/^~[0-4]:\d\d left$/);

    await ttlBtn.click();
    const menu = page.getByRole('menu', { name: 'Cache TTL window' });
    await menu.getByRole('menuitemradio', { name: '1h' }).click();
    await expect(menu).toBeHidden();
    await expect(ttlBtn).toHaveText(/^~5\d:\d\d left$/);

    await page.reload();
    await expect(ttlBtn).toHaveText(/^~5\d:\d\d left$/);
    await ttlBtn.click();
    await expect(menu.getByRole('menuitemradio', { name: '1h' })).toHaveClass(/\bactive\b/);

    await menu.getByRole('menuitemradio', { name: 'Auto' }).click();
    await expect(ttlBtn).toHaveText(/^~[0-4]:\d\d left$/);
  });
});

test('Cache: a session with two models gets a survival curve per model', async ({ page }) => {
  await openSession(page, SESSIONS.multiModel);
  await page.getByRole('tab', { name: 'Cache' }).click();

  const tabs = page.locator('#curve-model-tabs');
  await expect(tabs).toBeVisible();
  const gemini = tabs.getByRole('button', { name: 'Gemini 4 Hydrogen' });
  const claude = tabs.getByRole('button', { name: /Claude/ });
  await expect(gemini).toHaveCount(1);
  await expect(claude).toHaveCount(1);
  // The model of the latest turn is selected first.
  await expect(claude).toHaveAttribute('aria-pressed', 'true');
  const claudeCalls = await page.locator('#curve-stat-calls').textContent();

  await gemini.click();
  await expect(gemini).toHaveAttribute('aria-pressed', 'true');
  await expect(claude).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#curve-stat-calls')).not.toHaveText(claudeCalls);

  // The curve is drawn in the colour of the picked model's legend dot.
  const curve = page.locator('#curve-step-line');
  for (const tab of [gemini, claude]) {
    await tab.click();
    const dot = await tab.locator('.legend-dot').evaluate((el) => getComputedStyle(el).backgroundColor);
    await expect(curve).toHaveCSS('stroke', dot);
  }
});

test.describe('exporting a chart as an image', () => {
  // Export cards are 640 CSS px wide (CARD_WIDTH in ui/cards.js), rendered at 2x.
  const CARD_PX = 1280;

  /** Width, height and number of distinct colours of a PNG, decoded by the browser. */
  async function inspectPng(page, bytes) {
    return page.evaluate(async (data) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(data)], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const g = canvas.getContext('2d');
      g.drawImage(bitmap, 0, 0);
      const px = g.getImageData(0, 0, bitmap.width, bitmap.height).data;
      const colours = new Set();
      for (let i = 0; i < px.length; i += 4 * 97) colours.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
      return { width: bitmap.width, height: bitmap.height, colours: colours.size };
    }, [...bytes]);
  }

  test('History → copy puts a rendered 2x PNG of the chart on the clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openSession(page, SESSIONS.refactor);
    await page.getByRole('tab', { name: /^History/ }).click();

    const copy = page.locator('#tab-history button[data-export="history"]');
    await copy.click();
    await expect(page.locator('#tab-history .sec-export-msg')).toHaveText('Copied');

    const bytes = await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      const blob = await item.getType('image/png');
      return [...new Uint8Array(await blob.arrayBuffer())];
    });
    const png = await inspectPng(page, bytes);
    expect(png.width, 'a 640px card at 2x').toBe(CARD_PX);
    expect(png.height).toBeGreaterThanOrEqual(400);
    // A blank or single-colour image means the SVG failed to render.
    expect(png.colours).toBeGreaterThan(8);
  });

  test('Cache → copy saves a PNG file where the clipboard takes no images', async ({ page }) => {
    // VS Code webviews have no ClipboardItem; the pane falls back to a download.
    await page.addInitScript(() => {
      delete window.ClipboardItem;
    });
    await openSession(page, SESSIONS.refactor);
    await page.getByRole('tab', { name: 'Cache' }).click();

    const download = page.waitForEvent('download');
    await page.locator('#tab-cache button[data-export="cache"]').click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^context-cache-survival-\d{8}-\d{4}\.png$/);
    await expect(page.locator('#tab-cache .sec-export-msg')).toHaveText('Saved');

    const { readFile } = await import('node:fs/promises');
    const png = await inspectPng(page, await readFile(await file.path()));
    expect(png.width, 'a 640px card at 2x').toBe(CARD_PX);
    expect(png.colours).toBeGreaterThan(8);
  });
});

test('hovering a breakdown row highlights its slice of the usage bar, and leaving clears it', async ({ page }) => {
  await openSession(page, SESSIONS.refactor);
  const bar = page.locator('#seg-bar');
  const opacity = (cat) => bar.locator(`.seg[data-cat="${cat}"]`).evaluate((el) => getComputedStyle(el).opacity);

  const files = page.getByRole('region', { name: 'Token breakdown' }).getByText('Files', { exact: true });
  await files.hover();
  await expect(bar).toHaveAttribute('data-hover', 'files');
  await settle(page);
  expect(await opacity('files')).toBe('1');
  expect(await opacity('system')).toBe('0.35');

  await page.locator('#model-name').hover();
  await expect(bar).not.toHaveAttribute('data-hover');
  await settle(page);
  expect(await opacity('system')).toBe('1');
});

test('Cache drops lists each drop, and picking one opens its turn in History', async ({ page, sidecar }) => {
  await openSession(page, SESSIONS.multiModel);
  const row = page.locator('#kv-drops-row');
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await row.press('Enter');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  const drops = page.locator('#drops-list button');
  await expect(drops).toHaveCount(1);
  await expect(drops.first()).toContainText('TTL expired');
  await expect(drops.first()).toHaveAttribute('title', /^TTL expired \(25m.*Show T5 in History$/);
  const overflow = await horizontalOverflow(page);
  expect(overflow.offenders).toEqual([]);
  // WCAG 2.2 minimum target size; the axe run never opens this list.
  expect((await drops.first().boundingBox())?.height).toBeGreaterThanOrEqual(24);

  // A new turn rebuilds the list; the row in use keeps keyboard focus.
  await drops.first().focus();
  const title = page.locator('#output-meta');
  const before = await title.textContent();
  appendSteps(sidecar.appData, SESSIONS.multiModel, [planner(6, Date.now(), 43_000, { model: 'claude-sonnet-4-5', cached: 40_000 })]);
  await expect(title).not.toHaveText(before ?? '', { timeout: 15_000 });
  await expect(drops.first()).toBeFocused();

  await drops.first().click();
  await expect(page.locator('#tab-history')).toBeVisible();
  await expect(page.locator('#turn-detail-title')).toContainText('Turn 5');
});

test('a section header collapses and expands its section', async ({ page }) => {
  await openSession(page, SESSIONS.refactor);
  const toggle = page.locator('#sec-cache .sec-toggle');
  const body = page.locator('#sec-cache-body');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(body).toBeVisible();

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(body).toBeHidden();

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(body).toBeVisible();
});
