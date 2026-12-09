// Accessibility checks (axe-core, WCAG 2.2 A/AA) on every view of the pane,
// in both themes. Violations that already existed when these checks were
// added are listed in a11y-baseline.json: they are reported but don't fail.
// Anything new fails, and a baseline entry that no longer occurs fails too,
// so the list only shrinks. Rebuild it with E2E_UPDATE_A11Y_BASELINE=1.
// Deliberate design exceptions are listed in ACCEPTED below instead.
import { readFileSync, writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { SESSIONS } from './fixtures.mjs';
import { expect, openSession, settle, test, useDarkTheme } from './harness.mjs';

const BASELINE_URL = new URL('./a11y-baseline.json', import.meta.url);
const UPDATE = process.env.E2E_UPDATE_A11Y_BASELINE === '1';
const baseline = JSON.parse(readFileSync(BASELINE_URL, 'utf8'));
const TABS = ['Overview', 'History', 'Cache', 'Settings'];

// Deliberate exceptions, by rule and a CSS selector fragment of the element.
// Secondary text is kept low-contrast on purpose so it doesn't clutter the
// pane (owner's decision, 2026-12-09): the reclaimable hint under the usage
// bar and the "Copy image" labels in section headers. Don't "fix" these; any
// other contrast failure still fails the run.
const ACCEPTED = [
  ['color-contrast', '.waste-text'],
  ['color-contrast', '.sec-export-label'],
];
const accepted = (rule, target) => ACCEPTED.some(([r, sel]) => r === rule && target.includes(sel));

// Tests run in parallel, so a baseline rebuild runs them one at a time.
if (UPDATE) test.describe.configure({ mode: 'serial' });

for (const theme of ['light', 'dark']) {
  for (const tab of TABS) {
    const key = `${theme}/${tab}`;
    test(`axe: ${tab} (${theme})`, async ({ page }) => {
      await openSession(page, SESSIONS.refactor);
      if (theme === 'dark') await useDarkTheme(page);
      await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
      await expect(page.locator(`#tab-${tab.toLowerCase()}`)).toBeVisible();
      await settle(page);

      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      // One entry per rule and element, e.g. "color-contrast #kv-new".
      const found = violations
        .flatMap((v) => v.nodes.map((n) => [v.id, n.target.join(' ')]))
        .filter(([rule, target]) => !accepted(rule, target))
        .map(([rule, target]) => `${rule} ${target}`)
        .sort();

      if (UPDATE) {
        const current = JSON.parse(readFileSync(BASELINE_URL, 'utf8'));
        current[key] = found;
        writeFileSync(BASELINE_URL, JSON.stringify(current, null, 2) + '\n');
        return;
      }
      const known = baseline[key] || [];
      const details = violations.map((v) => `${v.id}: ${v.help} (${v.nodes.length}×) ${v.helpUrl}`).join('\n');
      expect(found.filter((f) => !known.includes(f)), `new accessibility violations:\n${details}`).toEqual([]);
      expect(known.filter((k) => !found.includes(k)), 'fixed: remove these from e2e/a11y-baseline.json').toEqual([]);
    });
  }
}
