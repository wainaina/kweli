// Kweli for the Playwright UI checks (npm run ui): an in-memory database with the two demo companies, the M-Pesa
// simulator and fixed passwords, on port 4900. The clock starts at a fixed instant (and then runs normally), so the
// seeded dates, and so the screenshots, are the same on every run. Never used outside the UI checks.
const FIXED = Date.parse('2026-12-01T07:00:00Z');
const shift = FIXED - Date.now();
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [RealDate.now() + shift])); }
  static now() { return RealDate.now() + shift; }
};

process.env.KWELI_DB = 'memory';
process.env.MPESA_MODE = 'simulate';
process.env.DEMO_STAFF_PASSWORD = 'ui-check-password';
for (const k of ['CLIK_URL', 'CLIK_API_KEY', 'CLIK_PLATFORM_KEY', 'DATABASE_URL', 'KWELI_MESSAGES_LIVE']) delete process.env[k];

const http = await import('node:http');
const { init } = await import('../src/db.js');
await init();
const { seed } = await import('../src/seed.js');
await seed();
const { createApp } = await import('../src/app.js');
const server = http.createServer(createApp({ superPassword: 'ui-check-super' }));
server.listen(4900, '127.0.0.1', () => console.log('Kweli UI check server on http://savanna.localhost:4900'));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
