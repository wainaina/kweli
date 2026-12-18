// UI checks: every main screen at phone (390×844) and desktop (1440×900) size, in light and dark, no console errors, an axe scan
// (WCAG 2.2 AA) and an approved screenshot. Run: npm run ui (approve new screenshots: npm run ui -- --update-snapshots).
// Baselines are approved on macOS; CI on Linux runs the same checks with --ignore-snapshots (fonts render differently).
import { defineConfig } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Use an already installed Chromium when Playwright's own build isn't downloaded (no extra download needed).
function chromium() {
  if (process.env.KWELI_UI_CHROMIUM) return process.env.KWELI_UI_CHROMIUM;
  if (process.env.CI) return undefined;
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  try {
    for (const d of fs.readdirSync(cache).filter((x) => /^chromium_headless_shell-\d+$/.test(x)).sort().reverse()) {
      const p = path.join(cache, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
      if (fs.existsSync(p)) return p;
    }
  } catch { /* no cache: Playwright's own browser */ }
  return undefined;
}
const executablePath = chromium();
// Another copy of the checks (a second checkout, say) can run beside this one on its own port. Screenshots are
// approved on 4900: on another port, pages that show their own address (share links) differ, so compare on 4900.
const port = Number(process.env.KWELI_UI_PORT ||= '4900');

export default defineConfig({
  testDir: 'tests/ui',
  snapshotPathTemplate: '{testDir}/baselines/{projectName}/{arg}{ext}',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0, // a slow shared runner shouldn't hold back a deploy; a real failure fails twice
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled', caret: 'hide' } },
  use: {
    launchOptions: { ...(executablePath && { executablePath }), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
    locale: 'en-GB', timezoneId: 'Africa/Nairobi', colorScheme: 'light', trace: 'retain-on-failure',
  },
  webServer: { command: 'node scripts/ui-server.js', url: `http://127.0.0.1:${port}/health`, reuseExistingServer: false, timeout: 60_000 },
  projects: [
    { name: 'setup', testMatch: /setup\.js/ },
    { name: 'phone', dependencies: ['setup'], testMatch: /screens\.spec\.js/, use: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true } },
    { name: 'desktop', dependencies: ['setup'], testMatch: /screens\.spec\.js/, use: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 } },
    // Dark: the same screens with the system set to dark (tokens.css has a dark set).
    { name: 'phone-dark', dependencies: ['setup'], testMatch: /screens\.spec\.js/, use: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, colorScheme: 'dark' } },
    { name: 'desktop-dark', dependencies: ['setup'], testMatch: /screens\.spec\.js/, use: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark' } },
  ],
});
