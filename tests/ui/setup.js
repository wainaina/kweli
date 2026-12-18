// Signs in once as the demo company's owner and saves the staff token for the screen checks (the staff area keeps
// it in sessionStorage, which Playwright's saved state doesn't carry, so the checks put it back before each page).
// The sign-in runs from a page on the company's address, as the form does.
import { test as setup, expect } from '@playwright/test';
import fs from 'node:fs';

setup('sign in staff', async ({ page }) => {
  await page.goto(`http://savanna.localhost:${process.env.KWELI_UI_PORT || 4900}/admin.html`);
  const r = await page.evaluate(async () => {
    const res = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@savanna.test', password: 'ui-check-password' }) });
    return { status: res.status, body: await res.json() };
  });
  expect(r.status).toBe(200);
  fs.mkdirSync('tests/ui/.auth', { recursive: true });
  fs.writeFileSync('tests/ui/.auth/staff.json', JSON.stringify({ token: r.body.token }));
});
