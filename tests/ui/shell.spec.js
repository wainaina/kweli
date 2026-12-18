// The back-office shell (shell.js): on a phone the main sections sit in a bottom bar with More for the rest; on a
// desktop the menu is on the left and there is no bar. Found by role and name, as a screen reader would.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';

const PORT = process.env.KWELI_UI_PORT || 4900;
const SITE = `http://savanna.localhost:${PORT}`;
const PLATFORM = `http://kweli.localhost:${PORT}`;
const OURS = /^(savanna|kweli)\.localhost$|^127\.0\.0\.1$/;
const staffToken = () => JSON.parse(fs.readFileSync('tests/ui/.auth/staff.json', 'utf8')).token;

test.beforeEach(async ({ page }) => {
  await page.route((u) => !OURS.test(u.hostname), (r) => r.abort());
  await page.clock.setFixedTime(new Date('2026-12-01T10:00:00+03:00'));
});

test('staff: bottom bar on a phone, menu on the left on a desktop', async ({ page }, info) => {
  await page.addInitScript((t) => sessionStorage.setItem('kweli-staff', t), staffToken());
  await page.goto(`${SITE}/admin.html`);
  await expect(page.getByRole('heading', { name: 'Pipeline' })).toBeVisible();
  const bar = page.getByRole('navigation', { name: 'Main sections' });
  const menu = page.getByRole('navigation', { name: 'Staff sections' });
  if (!info.project.name.startsWith('phone')) {
    await expect(bar).toBeHidden();
    await expect(menu.getByRole('button', { name: 'Pipeline' })).toHaveAttribute('aria-current', 'page');
    return;
  }
  await expect(page.getByRole('button', { name: 'Menu' })).toBeHidden();
  for (const name of ['Pipeline', 'Follow-ups', 'Visits', 'Reports', 'More']) await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Pipeline' })).toHaveAttribute('aria-current', 'page');
  await bar.getByRole('button', { name: 'Visits' }).click();
  await expect(page.getByRole('heading', { name: 'Site visits' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Visits' })).toHaveAttribute('aria-current', 'page');
  // More opens the full menu; Escape closes it and gives focus back to More.
  const more = bar.getByRole('button', { name: 'More' });
  await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.getByRole('button', { name: 'Site visits' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(more).toBeFocused();
  // A section only in the menu: More is marked as where you are.
  await more.click();
  await menu.getByRole('button', { name: 'Arrears', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Arrears' })).toBeVisible();
  await expect(more).toHaveAttribute('aria-current', 'page');
  await expect(menu).not.toBeInViewport();
});

test('super-admin: the same shell, sections in the menu', async ({ page }, info) => {
  await page.addInitScript(() => sessionStorage.setItem('kweli-super', 'ui-check-super'));
  await page.goto(`${PLATFORM}/super.html`);
  await expect(page.getByRole('heading', { name: 'Companies' })).toBeVisible();
  const phone = info.project.name.startsWith('phone');
  if (phone) await page.getByRole('navigation', { name: 'Main sections' }).getByRole('button', { name: 'Invoices' }).click();
  else await page.getByRole('navigation', { name: 'Super-admin sections' }).getByRole('button', { name: 'Invoices' }).click();
  await expect(page.getByRole('heading', { name: 'Invoices', level: 1 })).toBeVisible();
});
