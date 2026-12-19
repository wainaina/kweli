// WhatsApp taps on a listing page are counted once per page visit, whichever button is used (the page's own or
// the Quick actions bar's), and show on the staff Share and ads page under the ad that brought the visitor.
// Runs on the second demo company (mlima) so its taps never change the approved screenshots of savanna's pages.
import { test, expect } from '@playwright/test';

const PORT = process.env.KWELI_UI_PORT || 4900;
const SITE = `http://mlima.localhost:${PORT}`;
const OURS = /^(mlima|kweli)\.localhost$|^127\.0\.0\.1$/;

async function tapsFor(request, label) {
  const login = await request.post(`${SITE}/api/admin/login`, { data: { email: 'owner@mlima.test', password: 'ui-check-password' } });
  const { token } = await login.json();
  const share = await (await request.get(`${SITE}/api/admin/share`, { headers: { Authorization: `Bearer ${token}` } })).json();
  return share.sources.find((s) => s.label === label)?.whatsapp ?? 0;
}

test('a WhatsApp tap is counted once, even when both buttons are tapped', async ({ page, context, request }, info) => {
  await page.route((u) => !OURS.test(u.hostname), (r) => r.abort());
  context.on('page', (p) => p.close().catch(() => {}));   // WhatsApp opens in a new tab: close it
  const beacons = [];
  page.on('request', (r) => { if (r.url().endsWith('/api/clicks')) beacons.push(r.postDataJSON()); });

  // A tag of its own per run, so other projects' runs on the same server don't add to it.
  const campaign = `ui-${info.project.name}-${Date.now()}`;
  const { body: projects } = { body: await (await request.get(`${SITE}/api/projects`)).json() };
  const land = projects.find((p) => p.kind === 'land');
  await page.goto(`${SITE}/p/${land.id}?utm_source=uitest&utm_campaign=${campaign}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  // Nothing is sent just for opening the page.
  await page.waitForLoadState('networkidle');
  expect(beacons).toHaveLength(0);

  await page.locator('.l-actions').getByRole('link', { name: 'Chat on WhatsApp' }).click();
  await expect.poll(() => beacons.length).toBe(1);
  expect(beacons[0]).toEqual({ kind: 'whatsapp', projectId: land.id, campaign: { source: 'uitest', campaign, landing: `/p/${land.id}` } });
  expect(page.url()).not.toContain('whatsapp');   // nothing in the page's own address

  // The same visitor taps again: on a phone through the Quick actions bar, on a desktop the same button.
  if (info.project.name.startsWith('phone')) {
    await page.evaluate(() => window.scrollTo(0, document.querySelector('.l-actions').getBoundingClientRect().bottom + window.scrollY + 40));
    const bar = page.getByRole('complementary', { name: 'Quick actions' });
    await expect(bar).toBeVisible();
    await bar.getByRole('link', { name: /WhatsApp/ }).click();
  } else {
    await page.locator('.l-actions').getByRole('link', { name: 'Chat on WhatsApp' }).click();
  }
  await page.waitForTimeout(500);
  expect(beacons).toHaveLength(1);

  // Staff see one tap under that ad on Share and ads.
  await expect.poll(() => tapsFor(request, `uitest · ${campaign}`)).toBe(1);
});
