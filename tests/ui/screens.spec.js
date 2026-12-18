// Every main screen, at the project's size (phone 390×844, desktop 1440×900): it loads with no console errors, passes
// an axe scan for WCAG 2.2 AA, and matches its approved screenshot. Elements are found by role and name only.
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import fs from 'node:fs';

const SITE = 'http://savanna.localhost:4900';
const PLATFORM = 'http://kweli.localhost:4900';
const NOW = new Date('2026-12-01T10:00:00+03:00');
const heading = (name) => ({ role: 'heading', name });
const staffToken = () => JSON.parse(fs.readFileSync('tests/ui/.auth/staff.json', 'utf8')).token;

// [name, url, what shows when it is ready, who is signed in, masks (3D views draw differently on every run)]
const map = (page) => [page.locator('#map')];
const SCREENS = [
  ['home', `${SITE}/`, heading('Homes and land for sale'), null, map],
  ['listing-project', `${SITE}/p/acacia-ridge`, heading(/Acacia Ridge Gardens/), null],
  ['listing-plot', `${SITE}/p/acacia-ridge/AR004`, heading(/Plot AR004/), null],
  ['listing-house', `${SITE}/p/kitengela-bungalow`, heading(/Three-bedroom bungalow/), null],
  ['privacy', `${SITE}/privacy`, heading(/uses your details/), null],
  ['account-signin', `${SITE}/account.html`, heading(/See your home, plot or stay/), null],
  ['walkthrough', `${SITE}/tour.html?tour=three-bed`, { role: 'button', name: 'Close the walk-through' }, null, (page) => [page.locator('canvas')]],
  ['staff-signin', `${SITE}/admin.html`, { role: 'button', name: /Sign in/ }, null],
  ['onboarding', `${PLATFORM}/start.html`, heading('Your company'), null],
  ['super-signin', `${PLATFORM}/super.html`, { role: 'button', name: /Sign in/ }, null],
  ['super-companies', `${PLATFORM}/super.html`, { role: 'tab', name: 'Companies' }, 'super'],
  ...['Pipeline', 'Follow-ups', 'Site visits', 'Arrears', 'Projects and prices', 'Lettings', 'Walk-throughs', 'Share and ads',
    'Reports', 'Messages', 'Clik', 'Settings', 'Plan and invoices', 'Activity'].map((s) =>
    [`staff-${s.toLowerCase().replace(/\W+/g, '-')}`, `${SITE}/admin.html`, heading(s), 'staff', null, s]),
];

for (const [name, url, ready, who, masks, section] of SCREENS) {
  test(name, async ({ page }, info) => {
    const errors = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      // The 3D map (Cesium) reports the outside imagery and terrain these checks refuse; that is not the page's fault.
      if (m.location().url.includes('/cesium/')) return;
      // The account page asks whether the buyer is signed in with Clik; a 401 means "no", which is the case here.
      if (name === 'account-signin' && /status of 401/.test(m.text())) return;
      errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(String(e)));
    // Nothing leaves the machine: map imagery, terrain and fonts from outside are refused.
    await page.route((u) => !/^(savanna|kweli)\.localhost$|^127\.0\.0\.1$/.test(u.hostname), (r) => r.abort());
    await page.clock.setFixedTime(NOW);
    if (who === 'staff') await page.addInitScript((t) => sessionStorage.setItem('kweli-staff', t), staffToken());
    if (who === 'super') await page.addInitScript(() => sessionStorage.setItem('kweli-super', 'ui-check-super'));
    await page.goto(url);
    if (section && section !== 'Pipeline') {
      await expect(page.getByRole('heading', { name: 'Pipeline' })).toBeVisible();
      if (info.project.name === 'phone') await page.getByRole('button', { name: 'Menu' }).click();
      await page.getByRole('navigation', { name: 'Staff sections' }).getByRole('button', { name: section, exact: true }).click();
    }
    await expect(page.getByRole(ready.role, { name: ready.name }).first()).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300); // let entrance animations settle
    await expect(page).toHaveScreenshot(`${name}.png`, { fullPage: true, mask: masks ? masks(page) : [], timeout: 30_000 });
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    const found = axe.violations.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
    expect.soft(found, 'axe WCAG 2.2 AA violations').toEqual([]);
    // Requests refused above show up as network errors; they are expected and not the page's fault.
    expect.soft(errors.filter((e) => !/ERR_FAILED|ERR_BLOCKED|net::/.test(e)), 'console errors').toEqual([]);
  });
}
