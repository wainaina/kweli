// Every main screen, at the project's size (phone 390×844, desktop 1440×900): it loads with no console errors, passes
// an axe scan for WCAG 2.2 AA, and matches its approved screenshot. Pages are opened and checked by role and name.
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import fs from 'node:fs';

const PORT = process.env.KWELI_UI_PORT || 4900;
const SITE = `http://savanna.localhost:${PORT}`;
const PLATFORM = `http://kweli.localhost:${PORT}`;
const OURS = /^(savanna|kweli)\.localhost$|^127\.0\.0\.1$/;
const NOW = new Date('2026-12-01T10:00:00+03:00');
const heading = (name) => ({ role: 'heading', name });
const staffToken = () => JSON.parse(fs.readFileSync('tests/ui/.auth/staff.json', 'utf8')).token;

// [name, url, what shows when it is ready, who is signed in, section to open in the staff area]
const SCREENS = [
  ['home', `${SITE}/`, heading('Homes and land for sale')],
  ['listing-project', `${SITE}/p/acacia-ridge`, heading(/Acacia Ridge Gardens/)],
  ['listing-plot', `${SITE}/p/acacia-ridge/AR004`, heading(/Plot AR004/)],
  ['listing-house', `${SITE}/p/kitengela-bungalow`, heading(/Three-bedroom bungalow/)],
  ['privacy', `${SITE}/privacy`, heading(/uses your details/)],
  ['account-signin', `${SITE}/account.html`, heading(/See your home, plot or stay/)],
  ['walkthrough', `${SITE}/tour.html?tour=three-bed`, { role: 'button', name: 'Close the walk-through' }],
  ['staff-signin', `${SITE}/admin.html`, { role: 'button', name: /Sign in/ }],
  ['onboarding', `${PLATFORM}/start.html`, heading('Your company')],
  ['super-signin', `${PLATFORM}/super.html`, { role: 'button', name: /Sign in/ }],
  ['super-companies', `${PLATFORM}/super.html`, heading('Companies'), 'super'],
  ...['Pipeline', 'Follow-ups', 'Site visits', 'Arrears', 'Projects and prices', 'Lettings', 'Walk-throughs', 'Share and ads',
    'Reports', 'Messages', 'Clik', 'Settings', 'Plan and invoices', 'Activity'].map((s) =>
    [`staff-${s.toLowerCase().replace(/\W+/g, '-')}`, `${SITE}/admin.html`, heading(s), 'staff', s]),
];

for (const [name, url, ready, who, section] of SCREENS) {
  test(name, async ({ page }, info) => {
    const errors = [];
    const refused = new Set(); // outside addresses these checks refuse (map imagery, say)
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const from = m.location().url;
      // "Failed to load resource" names the resource: one we refused below is expected, one of Kweli's is not.
      if (from && refused.has(from)) return;
      // The account page asks whether the buyer is signed in with Clik; a 401 means "no", which is the case here.
      if (name === 'account-signin' && /status of 401/.test(m.text()) && new URL(from).pathname === '/api/me') return;
      // With its outside imagery refused, the 3D map (Cesium) logs the failed tile request. Rendering failures are
      // caught separately, by Cesium's own error panel (below).
      if (name === 'home' && from.includes('/cesium/') && refused.size && !/render/i.test(m.text())) return;
      errors.push(`${m.text()} (${from})`);
    });
    page.on('pageerror', (e) => errors.push(String(e)));
    // Nothing leaves the machine.
    await page.route((u) => !OURS.test(u.hostname), (r) => { refused.add(r.request().url()); return r.abort(); });
    await page.clock.setFixedTime(NOW);
    if (who === 'staff') await page.addInitScript((t) => sessionStorage.setItem('kweli-staff', t), staffToken());
    if (who === 'super') await page.addInitScript(() => sessionStorage.setItem('kweli-super', 'ui-check-super'));
    await page.goto(url);
    if (section && section !== 'Pipeline') {
      await expect(page.getByRole('heading', { name: 'Pipeline' })).toBeVisible();
      // On a phone the main sections are in the bottom bar and the rest under More.
      const inBar = page.getByRole('navigation', { name: 'Main sections' }).getByRole('button', { name: section, exact: true });
      if (info.project.name.startsWith('phone') && await inBar.count()) await inBar.click();
      else {
        if (info.project.name.startsWith('phone')) await page.getByRole('button', { name: 'More' }).click();
        await page.getByRole('navigation', { name: 'Staff sections' }).getByRole('button', { name: section, exact: true }).click();
      }
    }
    await expect(page.getByRole(ready.role, { name: ready.name }).first()).toBeVisible();
    // Ready: Kweli's own requests are done, nothing says it is busy, fonts are in and nothing is still moving.
    if (name !== 'home') await page.waitForLoadState('networkidle');
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
    if (name === 'home') await expect(page.locator('.cesium-widget-errorPanel'), 'the 3D map failed to render').toHaveCount(0);
    await expect(page).toHaveScreenshot(`${name}.png`, { fullPage: true, stylePath: 'tests/ui/hide-3d.css', timeout: 30_000 });
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    // Each finding names the rule, where it is, the element and why, so a failure on CI can be read from the log.
    const found = axe.violations.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes.slice(0, 3).map((n) =>
      `${n.target.join(' ')} ${n.html.slice(0, 120)} [${(n.failureSummary || '').replace(/\s+/g, ' ').slice(0, 160)}]`).join(' | ')}`);
    expect.soft(found, 'axe WCAG 2.2 AA violations').toEqual([]);
    expect.soft(errors, 'console errors').toEqual([]);
  });
}
