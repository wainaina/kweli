// Per-page behaviour from the wave 3 passes, by role and name: tables become cards on a phone (nothing runs off the
// side), the walk-through access choice is a set of labelled radio cards, and an empty pipeline says what to do next.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';

const PORT = process.env.KWELI_UI_PORT || 4900;
const SITE = `http://savanna.localhost:${PORT}`;
const OURS = /^(savanna|kweli)\.localhost$|^127\.0\.0\.1$/;
const staffToken = () => JSON.parse(fs.readFileSync('tests/ui/.auth/staff.json', 'utf8')).token;

test.beforeEach(async ({ page }) => {
  await page.route((u) => !OURS.test(u.hostname), (r) => r.abort());
  await page.clock.setFixedTime(new Date('2026-12-01T10:00:00+03:00'));
  await page.addInitScript((t) => sessionStorage.setItem('kweli-staff', t), staffToken());
  await page.goto(`${SITE}/admin.html`);
  await expect(page.getByRole('heading', { name: 'Pipeline', level: 1 })).toBeVisible();
});

async function open(page, info, section) {
  if (info.project.name.startsWith('phone')) await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('navigation', { name: 'Staff sections' }).getByRole('button', { name: section, exact: true }).click();
  await expect(page.getByRole('heading', { name: section, level: 1 })).toBeVisible();
}

test('an empty pipeline says what to do next', async ({ page }) => {
  await expect(page.getByRole('heading', { name: 'No deals yet' })).toBeVisible();
  await page.getByRole('button', { name: 'Open Share and ads' }).click();
  await expect(page.getByRole('heading', { name: 'Share and ads', level: 1 })).toBeVisible();
});

test('settings: the team is readable at this size and the access choice is labelled radios', async ({ page }, info) => {
  await open(page, info, 'Settings');
  const team = page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: 'Email' }) });
  const row = team.getByRole('row').filter({ hasText: 'sales@savanna.test' });
  await expect(row).toBeVisible();
  const width = page.viewportSize().width;
  for (const cell of await row.getByRole('cell').all()) {
    const box = await cell.boundingBox();
    if (box) expect(box.x + box.width, 'a cell runs off the side').toBeLessThanOrEqual(width);
  }
  // The card label beside each value is for the eye only: the cell's name is its value, not "Email sales@…".
  await expect(row.getByRole('cell', { name: 'sales@savanna.test', exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: /^Everyone/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Signed-in buyers only/ })).not.toBeChecked();
});

test('super-admin companies: on a phone the action buttons stay inside their card', async ({ page }, info) => {
  test.skip(!info.project.name.startsWith('phone'), 'phone layout');
  await page.addInitScript(() => sessionStorage.setItem('kweli-super', 'ui-check-super'));
  await page.goto(`http://kweli.localhost:${PORT}/super.html`);
  await expect(page.getByRole('heading', { name: 'Companies', level: 1 })).toBeVisible();
  const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'Suspend' }) }).first();
  const card = await row.boundingBox();
  for (const b of await row.getByRole('button').all()) {
    const box = await b.boundingBox();
    expect(box.x + box.width, 'a button crosses the card edge').toBeLessThanOrEqual(card.x + card.width);
  }
});

test('onboarding: every step keeps its name for screen readers, and the current one is marked', async ({ page }) => {
  await page.goto(`http://kweli.localhost:${PORT}/start.html`);
  // What screen readers get, not the text content: on a phone the other names are hidden from the eye, never from them.
  const list = page.getByRole('list').filter({ has: page.getByText('First project') });
  await expect(list).toMatchAriaSnapshot(`
    - list:
      - listitem: 1 Company
      - listitem: 2 Brand
      - listitem: 3 First project
      - listitem: 4 Done`);
  await expect(list.getByRole('listitem').first()).toHaveAttribute('aria-current', 'step');
});
