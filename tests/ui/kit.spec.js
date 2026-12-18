// The ui.js kit in place of the browser's confirm() and prompt(): a real dialog, named by its question, that keeps
// focus, closes on Escape without acting and gives focus back; a required answer is asked for again; toasts share one
// polite live region. Checked at both sizes (a bottom sheet on a phone), with axe and an approved screenshot.
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import fs from 'node:fs';

const PORT = process.env.KWELI_UI_PORT || 4900;
const SITE = `http://savanna.localhost:${PORT}`;
const OURS = /^(savanna|kweli)\.localhost$|^127\.0\.0\.1$/;
const staffToken = () => JSON.parse(fs.readFileSync('tests/ui/.auth/staff.json', 'utf8')).token;
const axeOf = async (page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => `${n.target.join(' ')} [${(n.failureSummary || '').replace(/\s+/g, ' ').slice(0, 160)}]`).join(' | ')}`);
};

test.beforeEach(async ({ page }, info) => {
  await page.route((u) => !OURS.test(u.hostname), (r) => r.abort());
  await page.clock.setFixedTime(new Date('2026-12-01T10:00:00+03:00'));
  await page.addInitScript((t) => sessionStorage.setItem('kweli-staff', t), staffToken());
  await page.goto(`${SITE}/admin.html`);
  await expect(page.getByRole('heading', { name: 'Pipeline' })).toBeVisible();
  if (info.project.name.startsWith('phone')) await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('navigation', { name: 'Staff sections' }).getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await page.waitForLoadState('networkidle');
});

test('confirm: a named dialog that cancels safely and gives focus back', async ({ page }) => {
  const remove = page.getByRole('button', { name: /^Remove .+ from the team$/ }).first();
  await expect(remove).toBeVisible(); // the team list loads after the page
  const rows = await page.getByRole('button', { name: /^Remove .+ from the team$/ }).count();
  await remove.click();
  const dlg = page.getByRole('dialog', { name: /^Remove .+ from the team\?$/ });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByText('They can no longer sign in.')).toBeVisible();
  // Destructive: focus starts on the safe choice.
  await expect(dlg.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
  await expect(page).toHaveScreenshot('kit-confirm.png');
  expect.soft(await axeOf(page), 'axe WCAG 2.2 AA violations').toEqual([]);
  // Tab stays inside the dialog.
  await page.keyboard.press('Tab');
  await expect(dlg.getByRole('button', { name: 'Remove' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dlg.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(remove).toBeFocused();
  // Nothing was removed.
  await expect(page.getByRole('button', { name: /^Remove .+ from the team$/ })).toHaveCount(rows);
});

test('prompt: a required answer is asked for again, then returned', async ({ page }) => {
  const answer = page.evaluate(async () => {
    const { promptDialog } = await import('/ui.js');
    return promptDialog({ title: 'Add a computer', label: 'Name', required: true, confirmLabel: 'Add' });
  });
  const dlg = page.getByRole('dialog', { name: 'Add a computer' });
  const field = dlg.getByRole('textbox', { name: 'Name' });
  await expect(field).toBeFocused();
  await dlg.getByRole('button', { name: 'Add' }).click();
  await expect(dlg.getByText('Please fill this in.')).toBeVisible();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(dlg).toBeVisible();
  // A selection dragged from the field out onto the backdrop does not close it.
  await field.fill('  Office Mac  ');
  const box = await field.boundingBox();
  await page.mouse.move(box.x + 10, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(2, 2);
  await page.mouse.up();
  await expect(dlg).toBeVisible();
  await expect(field).toHaveValue('  Office Mac  ');
  await field.focus();
  await page.keyboard.press('Enter');
  await expect(dlg).toBeHidden();
  expect(await answer).toBe('Office Mac');
});

test('toasts share one polite live region and stack', async ({ page }) => {
  await page.evaluate(async () => {
    const { toast } = await import('/ui.js');
    toast('Saved', 'ok');
    toast('Could not reach the server', 'error');
    toast('<b>not html</b>');
  });
  const region = page.getByRole('status');
  await expect(region).toHaveCount(1);
  await expect(region).toHaveAttribute('aria-live', 'polite');
  await expect(region.locator('.toast')).toHaveCount(3);
  await expect(region.getByText('<b>not html</b>')).toBeVisible();
});
