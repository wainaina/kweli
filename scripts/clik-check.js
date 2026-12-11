// npm run clik:check — what the Clik at CLIK_URL can do for Kweli right now, feature by feature.
// Uses CLIK_API_KEY (a business test key) and CLIK_PLATFORM_KEY from .env. Read-only; prints no key.
import { check } from '../src/clik-check.js';

const r = await check({ businessKey: process.env.CLIK_API_KEY || '' });
const mark = { live: '✓ live   ', waiting: '… waiting', missing: '✗ not yet' };
console.log(`Clik: ${r.clik || '(CLIK_URL not set)'}  ·  ${r.checkedAt}\n`);
for (const f of r.features) {
  console.log(`${mark[f.state]}  ${f.label}\n            ${f.detail}${f.needs ? `\n            Needs: ${f.needs}` : ''}`);
}
