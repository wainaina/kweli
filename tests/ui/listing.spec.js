// Listing pages (/p/…): booking is the main action, WhatsApp the second; once the page's own buttons scroll away a
// bar keeps both at hand, and it steps aside at the booking form so it never covers it.
import { test, expect } from '@playwright/test';

const PORT = process.env.KWELI_UI_PORT || 4900;
const SITE = `http://savanna.localhost:${PORT}`;
const OURS = /^(savanna|kweli)\.localhost$|^127\.0\.0\.1$/;

test.beforeEach(async ({ page }) => {
  await page.route((u) => !OURS.test(u.hostname), (r) => r.abort());
  await page.goto(`${SITE}/p/acacia-ridge/AR004`);
  await expect(page.getByRole('heading', { name: /Plot AR004/, level: 1 })).toBeVisible();
});

test('booking comes first, WhatsApp second, and the call button names the number', async ({ page }) => {
  const actions = page.locator('.l-actions').getByRole('link');
  await expect(actions.nth(0)).toHaveText('Book a site visit');
  await expect(actions.nth(1)).toHaveText('Chat on WhatsApp');
  await expect(page.getByRole('link', { name: /^Call \+254/ })).toBeVisible();
});

test('the action bar appears after scrolling past the buttons and steps aside at the booking form', async ({ page }, info) => {
  // On a desktop the booking form is already in the upper half once the buttons scroll away, so no bar is needed there.
  test.skip(!info.project.name.startsWith('phone'), 'phone layout');
  const bar = page.locator('.l-float');
  await expect(bar).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, document.querySelector('.l-actions').getBoundingClientRect().bottom + window.scrollY + 40));
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('link', { name: 'Book a site visit' })).toBeVisible();
  await expect(bar.getByRole('link', { name: 'Chat on WhatsApp' })).toBeVisible();
  await bar.getByRole('link', { name: 'Book a site visit' }).click();
  await expect(page.getByRole('heading', { name: 'Book a free site visit' })).toBeInViewport();
  await expect(bar).toBeHidden();
  await expect(page.getByRole('button', { name: 'Book my visit' })).toBeVisible();
});

test('the action bar never covers the item that has keyboard focus', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('phone'), 'phone layout');
  await page.goto(`${SITE}/p/acacia-ridge`);
  const bar = page.locator('.l-float');
  for (const link of await page.locator('.l-units a').all()) {
    await link.focus();
    if (!(await bar.isVisible())) continue;
    const l = await link.boundingBox(), b = await bar.boundingBox();
    expect(l.y + l.height, `${await link.textContent()} is under the bar`).toBeLessThanOrEqual(b.y + 1);
  }
});
