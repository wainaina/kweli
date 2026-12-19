// The Kweli web app: every request belongs to one tenant (from its hostname), except Kweli's own
// platform host, which serves onboarding (/start.html) and the super-admin console (/super.html).
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { db } from './db.js';
import * as sales from './sales.js';
import * as mpesa from './mpesa.js';
import * as clik from './clik.js';
import * as oidc from './oidc.js';
import * as clikPlatform from './clik-platform.js';
import * as clikWebhooks from './clik-webhooks.js';
import { mountClik, mountSuperClik } from './routes-clik.js';
import * as clikDeals from './clik-deals.js';
import * as tenants from './tenants.js';
import { buildProject, signUp } from './onboarding.js';
import * as audit from './audit.js';
import * as billing from './billing.js';
import * as domains from './domains.js';
import * as media from './media.js';
import * as captures from './captures.js';
import * as captureJobs from './capture-jobs.js';
import * as compute from './compute.js';
import * as listings from './listing-pages.js';
import * as clicks from './clicks.js';
import * as inventory from './inventory.js';
import * as roads from './roads.js';
import * as reports from './reports.js';
import * as documents from './documents.js';
import * as messages from './messages.js';
import * as plans from './plans.js';
import * as privacy from './privacy.js';
import * as lettings from './lettings.js';
import { campaignLabel } from './campaign.js';
import * as geocode from './geocode.js';
import * as buyerAuth from './buyer-auth.js';
import * as health from './health.js';

const ROOT = path.resolve(import.meta.dirname, '..');

export function createApp({ superPassword = process.env.SUPERADMIN_PASSWORD || '', role = '' } = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Paths are matched exactly as written, so role checks on req.path can't be dodged with /STAFF.
  app.set('case sensitive routing', true);
  // /health and /ready come first: any Host, no tenant, no rate limit (see src/health.js).
  health.mount(app, { role });

  // Behind a TLS proxy: KWELI_TRUST_PROXY=1 takes the scheme from X-Forwarded-Proto and the visitor's address
  // from the proxy, so links say https and rate limits and the audit log see visitors, not the proxy.
  //   DigitalOcean App Platform: KWELI_CLIENT_IP_HEADER=do-connecting-ip (the first value of that header).
  //   Caddy (deploy/docker-compose.yml) or any one proxy hop: leave KWELI_CLIENT_IP_HEADER empty; the address is
  //   the last X-Forwarded-For entry, the one the proxy itself added (earlier entries come from the visitor).
  // The Host header is used as sent (X-Forwarded-Host is ignored): Caddy passes it through unchanged.
  // Off by default: those headers are only trustworthy behind a proxy that sets them.
  if (process.env.KWELI_TRUST_PROXY === '1') {
    const ipHeader = String(process.env.KWELI_CLIENT_IP_HEADER || '').toLowerCase();
    app.use((req, res, next) => {
      const proto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim();
      if (proto === 'https' || proto === 'http') Object.defineProperty(req, 'protocol', { value: proto, configurable: true });
      const ip = ipHeader ? String(req.get(ipHeader) || '').split(',')[0].trim() : String(req.get('x-forwarded-for') || '').split(',').at(-1).trim();
      if (ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
      next();
    });
  }

  // ---- companies that haven't paid yet: <platform host>/s/<slug>/… (see subdomainLive in tenants.js) ----
  // The prefix is stripped, so every route below sees the usual paths. Pages ask for /api/…, /media/… and
  // /styles.css without it; those requests carry the page's address as Referer (or, failing that, the cookie
  // set here), which names the company. Paths that belong to the platform itself are never taken over.
  const PLATFORM_ONLY = /^\/(start\.(html|js)|super\.(html|js)|api\/(platform|super|worker|clik\/webhooks)(\/|$)|api\/mpesa\/(callback|c2b)\/)/;
  const siteCookie = (req) => /(?:^|;\s*)kweli_site=([a-z0-9-]{1,63})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || '';
  const refererSite = (req) => {
    try {
      const u = new URL(req.get('referer') || '');
      return u.host === req.get('host') ? tenants.SITE_PATH.exec(u.pathname)?.[1] || '' : '';
    } catch {
      return '';
    }
  };
  app.use(async (req, res, next) => {
    try {
      if (!tenants.isPlatformHost(req.hostname)) return next();
      const query = req.url.slice(req.path.length);
      const m = tenants.SITE_PATH.exec(req.path);
      if (m) {
        const t = await tenants.getTenant(m[1]);
        if (!t) return res.status(404).type('text').send('There is no site at this address.');
        if (tenants.subdomainLive(t)) return res.redirect(301, `${(await tenants.siteOrigin(t.id)).url}${m[2] || '/'}${query}`);
        if (!m[2]) return res.redirect(301, `/s/${t.id}/${query}`);
        req.url = m[2] + query;
        req.siteTenant = t;
        res.cookie('kweli_site', t.id, { path: '/', sameSite: 'lax', httpOnly: true, secure: req.protocol === 'https' });
        return next();
      }
      if (PLATFORM_ONLY.test(req.path)) return next();
      const fromPage = refererSite(req);
      // Plain / is the platform's own front door, unless a company's page links to its own home.
      if (req.path === '/' && !fromPage) return next();
      const t = await tenants.getTenant(fromPage || siteCookie(req));
      if (!t || tenants.subdomainLive(t)) return next();
      // A link to /admin.html (say) from a company's page: show it at that company's address.
      if (req.method === 'GET' && (req.get('sec-fetch-mode') === 'navigate' || req.path === '/' || /\.html$/.test(req.path))) {
        return res.redirect(302, `/s/${t.id}${req.path}${query}`);
      }
      req.siteTenant = t;
      next();
    } catch (e) {
      next(e);
    }
  });

  // Bigger bodies only where a logo or a CSV is uploaded.
  // Clik webhooks are verified against the exact bytes Clik signed, so keep them raw.
  app.use('/api/clik/webhooks', express.raw({ type: '*/*', limit: '256kb' }));
  app.use(['/api/platform/signup', '/api/platform/preview', '/api/admin/settings', '/api/admin/projects'], express.json({ limit: '1mb' }));
  app.use(express.json({ limit: '64kb' }));

  // Which websites may embed the buyer pages. Staff and platform pages can never be framed.
  const EMBED_ORIGINS = String(process.env.EMBED_ALLOWED_ORIGINS || '')
    .split(/[\s,]+/)
    .filter((o) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o));
  const PRIVATE = /^\/(admin|api\/admin|super|api\/super|start|api\/platform)/;
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.set('Content-Security-Policy', `frame-ancestors ${PRIVATE.test(req.path) ? "'none'" : ["'self'", ...EMBED_ORIGINS].join(' ')}`);
    next();
  });

  // ---- tiny fixed-window rate limiter (per IP + bucket) ----
  const hits = new Map();
  const limit = (bucket, max, windowMs) => (req, res, next) => {
    const key = `${bucket}:${req.ip}`;
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now > h.reset) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
    next();
  };
  setInterval(() => {
    const now = Date.now();
    for (const [k, h] of hits) if (now > h.reset) hits.delete(k);
  }, 60000).unref();

  const wrap = (fn) => async (req, res) => {
    try {
      res.json(await fn(req, res));
    } catch (e) {
      const status = e instanceof sales.SalesError ? e.status : 500;
      if (status === 500) console.error(e);
      res.status(status).json({ error: status === 500 ? 'Something went wrong' : e.message });
    }
  };

  // ---------------- which tenant? ----------------
  app.use(async (req, res, next) => {
    try {
      req.platform = !req.siteTenant && tenants.isPlatformHost(req.hostname);
      req.tenant = req.siteTenant || (req.platform ? null : await tenants.resolveHost(req.hostname));
      next();
    } catch (e) {
      next(e);
    }
  });
  // Behind the TLS proxy req.protocol is http; public addresses are always https (links in ads, previews,
  // sitemaps must not redirect). Only local development hosts stay http.
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$|\.(localhost|test)(:\d+)?$/i;
  // A company still on the platform host (see /s/<slug>/ above) keeps that prefix in every link it is given.
  const origin = (req) => `${req.protocol === 'https' || !LOCAL.test(req.get('host') || '') ? 'https' : 'http'}://${req.get('host')}${req.siteTenant ? `/s/${req.siteTenant.id}` : ''}`;

  // Platform pages live only on the platform host; tenant sites live only on tenant hosts.
  app.get('/', (req, res, next) => (req.platform ? res.redirect(302, '/start.html') : next()));
  app.use(['/start.html', '/start.js', '/super.html', '/super.js'], (req, res, next) => (req.platform ? next() : res.status(404).send('Not found')));

  /** Public and staff routes need a tenant that is open for business. */
  // A company suspended for an unpaid invoice can still sign in to its staff area to see the invoice.
  const BILLING_OPEN = /^\/admin\/(login|handoff|logout|me|billing)$/;
  const billingHold = (req, p) => req.tenant?.status === 'suspended' && req.tenant.suspended_reason === 'billing' && BILLING_OPEN.test(p);
  const needTenant = (req, res, next) => {
    if (!req.tenant) return res.status(404).json({ error: 'There is no site at this address' });
    if (req.tenant.status !== 'active' && !billingHold(req, req.path)) return res.status(503).json({ error: 'This site is paused. Please contact the company directly.' });
    next();
  };

  // ---------------- listing pages: one per project and unit, for sharing and ads ----------------
  const plainPage = (res, status, msg) => res.status(status).type('html').send(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>${msg}</title><p style="font:16px system-ui;margin:2rem">${msg} <a href="/">See all listings</a></p>`);
  const listingPage = async (req, res) => {
    if (req.platform || !req.tenant) return res.status(404).type('text').send('Not found');
    if (req.tenant.status !== 'active') return plainPage(res, 503, 'This site is paused. Please contact the company directly.');
    try {
      // A single listing is its one unit: the project's page is the unit's.
      if (req.params.unit === undefined) {
        const one = await db.get(`SELECT pl.number FROM projects p JOIN plots pl ON pl.tenant_id = p.tenant_id AND pl.project_id = p.id
          WHERE p.tenant_id = ? AND p.id = ? AND p.single LIMIT 1`, [req.tenant.id, req.params.project]);
        if (one) return res.redirect(302, `${req.siteTenant ? `/s/${req.siteTenant.id}` : ''}/p/${encodeURIComponent(req.params.project)}/${encodeURIComponent(one.number)}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
      }
      const l = await listings.listing(req.tenant.id, req.params.project, req.params.unit);
      res.set('Cache-Control', 'public, max-age=300');
      res.type('html').send(listings.page(req.tenant, l, origin(req)));
    } catch (e) {
      if (e.status === 404) return plainPage(res, 404, 'That listing is not here any more.');
      console.error(e);
      plainPage(res, 500, 'Something went wrong.');
    }
  };
  app.get('/p/:project', listingPage);
  app.get('/p/:project/:unit', listingPage);
  app.get('/privacy', (req, res, next) => {
    if (!req.tenant) return next();
    res.type('html').send(privacy.noticePage(req.tenant));
  });
  app.get('/api/privacy', wrap((req) => ({ notice: privacy.notice(req.tenant) })));
  app.get('/sitemap.xml', async (req, res, next) => {
    if (req.platform || req.tenant?.status !== 'active') return next();
    res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(await listings.sitemap(req.tenant.id, origin(req)));
  });
  app.get('/robots.txt', (req, res, next) => {
    if (req.platform || !req.tenant) return next();
    res.type('text').send(`User-agent: *\nDisallow: /admin.html\nDisallow: /account.html\nDisallow: /api/\nSitemap: ${origin(req)}/sitemap.xml\n`);
  });

  // ---------------- platform: onboarding ----------------
  app.use('/api/platform', (req, res, next) => (req.platform ? next() : res.status(404).json({ error: 'Not found' })));
  app.get('/api/platform/slug', limit('slug', 60, 60000), wrap(async (req) => {
    const want = req.query.slug ? String(req.query.slug) : tenants.suggestSlug(req.query.name || '');
    let slug;
    try {
      slug = tenants.cleanSlug(want);
    } catch (e) {
      return { slug: want, available: false, reason: e.message };
    }
    const taken = await db.get('SELECT 1 FROM tenants WHERE id = ?', [slug]);
    return { slug, available: !taken, host: `${slug}.${tenants.BASE_DOMAIN}`, reason: taken ? 'That web address is taken' : '' };
  }));
  app.post('/api/platform/preview', limit('preview', 60, 60000), wrap((req) => {
    const b = buildProject(req.body || {});
    return { project: b.project, plots: b.plots.map((p) => ({ number: p.number, polygon: p.polygon, price: p.price, floor: p.floor ?? null, unit_type: p.unit_type || '',
      property_type: p.property_type || '', rent_monthly: p.rent_monthly ?? null, nightly_rate: p.nightly_rate ?? null, size_label: p.size_label })), approximate: Boolean(b.approximate) };
  }));
  app.post('/api/platform/signup', limit('signup', 5, 10 * 60000), wrap(async (req) => {
    const r = await signUp(req.body || {});
    await audit.record({ tenantId: r.tenant, actor: { kind: 'public', name: String(req.body?.owner?.email || '').toLowerCase() }, action: 'tenant.create', target: r.tenant,
      detail: { listings: r.listings }, ip: req.ip });
    // Its own subdomain only once it has paid (and on a laptop, where every subdomain works); until then
    // the new site lives on the platform host under /s/<slug>.
    const port = req.get('host').includes(':') ? ':' + req.get('host').split(':').pop() : '';
    const site = tenants.subdomainLive(await tenants.getTenant(r.tenant))
      ? `${origin(req).split(':')[0]}://${r.tenant}.${tenants.BASE_DOMAIN}${port}`
      : `${origin(req)}/s/${r.tenant}`;
    // The handoff code is one-use and short-lived; it lets the new owner land signed in on their own site.
    return { tenant: r.tenant, site, admin: `${site}/admin.html#handoff=${r.handoff}`, listings: r.listings };
  }));
  // The wizard's site map: find a place by name (or pasted coordinates), and name the place under the pin.
  // The sign-up page's plan step: the free trial in plain words and each plan's price (config/plans.json).
  app.get('/api/platform/plans', (req, res) => res.json(billing.offer()));
  app.get('/api/platform/geocode', limit('geocode', 30, 60000), wrap((req) => geocode.search(req.query.q)));
  app.get('/api/platform/reverse', limit('geocode', 30, 60000), wrap((req) => geocode.reverse(req.query.lon, req.query.lat)));
  // For the TLS proxy in front of Kweli (Caddy on_demand_tls `ask`): certificates only for verified domains.
  app.get('/api/platform/domain-check', limit('domain-check', 600, 60000), async (req, res) =>
    res.status((await domains.tlsAllowed(req.query.domain)) ? 200 : 404).end());

  // ---------------- platform: super-admin ----------------
  const superAuth = (req, res, next) => {
    if (!req.platform) return res.status(404).json({ error: 'Not found' });
    const [scheme, value] = String(req.headers.authorization || '').split(' ');
    const given = scheme === 'Bearer' ? Buffer.from(value || '') : Buffer.alloc(0);
    const want = Buffer.from(superPassword);
    if (superPassword && given.length === want.length && crypto.timingSafeEqual(given, want)) {
      req.superAdmin = true;
      return next();
    }
    if (given.length) audit.record({ actor: { kind: 'public', name: '' }, action: 'super.login_failed', ip: req.ip });
    res.status(401).json({ error: 'Wrong password' });
  };
  app.use('/api/super', limit('super', 60, 60000), superAuth);
  app.get('/api/super/tenants', wrap(() => tenants.usage()));
  app.post('/api/super/tenants/:id/subdomain', wrap(async (req) => {
    const r = await tenants.setSubdomainLive(req.params.id, req.body?.live === true);
    await audit.fromReq(req, r.subdomain_live ? 'tenant.subdomain_on' : 'tenant.subdomain_off', req.params.id, {}, req.params.id);
    return r;
  }));
  app.post('/api/super/tenants/:id/status', wrap(async (req) => {
    const status = String(req.body?.status || '');
    const r = await tenants.setStatus(req.params.id, status);
    await audit.fromReq(req, status === 'suspended' ? 'tenant.suspend' : 'tenant.resume', req.params.id, {}, req.params.id);
    // A company linked through Kweli's Clik platform is suspended (or resumed) on Clik too, so its key stops.
    const t = await tenants.getTenant(req.params.id);
    if (t.clik_link === 'platform' && clikPlatform.available()) {
      try {
        await clikPlatform.setBusinessStatus(t, status === 'suspended' ? 'suspend' : 'resume');
        r.clik = status === 'suspended' ? 'suspended' : 'resumed';
      } catch (e) {
        r.clik = `not changed on Clik: ${e.message}`;
      }
    }
    return r;
  }));
  // Billing: invoices across companies, recording payments made outside Kweli, plans, trials, the billing run.
  app.get('/api/super/invoices', wrap((req) => billing.invoices({ status: req.query.status ? String(req.query.status) : '' })));
  app.post('/api/super/invoices/:id/paid', wrap((req) => billing.markPaid(req.params.id, req.body || {}, audit.actorOf(req))));
  app.post('/api/super/invoices/:id/void', wrap((req) => billing.voidInvoice(req.params.id, req.body?.note, audit.actorOf(req))));
  app.get('/api/super/tenants/:id/billing', wrap((req) => billing.summary(req.params.id)));
  app.post('/api/super/tenants/:id/billing', wrap(async (req) => {
    const b = req.body || {};
    if (!(await tenants.getTenant(req.params.id))) throw new sales.SalesError('Tenant not found', 404);
    if (b.plan) await billing.setPlan(req.params.id, String(b.plan), audit.actorOf(req));
    return b.state ? billing.setState(req.params.id, { state: String(b.state), trialDays: b.trialDays }, audit.actorOf(req)) : billing.summary(req.params.id);
  }));
  app.post('/api/super/billing/run', wrap(() => billing.run()));
  app.get('/api/super/audit', wrap((req) => audit.list({ tenantId: req.query.tenant ? String(req.query.tenant) : null, before: req.query.before, action: req.query.action })));
  app.get('/api/super/domains', wrap(() =>
    db.all("SELECT h.host, h.tenant_id, h.verified, h.created_at, h.verified_at, h.checked_at, h.last_error FROM tenant_hosts h WHERE h.kind = 'custom' ORDER BY h.verified, h.created_at DESC")));
  app.post('/api/super/domains/remove', wrap(async (req) => {
    const r = await domains.forceRemove(req.body?.host);
    await audit.fromReq(req, 'domain.force_remove', r.host, {}, r.tenant_id);
    return r;
  }));
  app.post('/api/super/domains/verify', wrap(async (req) => {
    const r = await domains.forceVerify(req.body?.host);
    await audit.fromReq(req, 'domain.force_verify', r.host, {}, r.tenant_id);
    return r;
  }));

  // Where 3D scans are processed: your own computer, or rented cloud GPUs (a switch), and the computers' keys.
  app.get('/api/super/compute', wrap(() => compute.status()));
  app.post('/api/super/compute', wrap(async (req) => {
    const r = await compute.save(req.body || {});
    await audit.record({ actor: { kind: 'super', name: 'super-admin' }, action: 'compute.settings', detail: { mode: r.mode, cloud: r.cloud }, ip: req.ip });
    return r;
  }));
  app.post('/api/super/compute/workers', wrap(async (req) => {
    const r = await captureJobs.addWorker(req.body?.name, 'own');
    await audit.record({ actor: { kind: 'super', name: 'super-admin' }, action: 'compute.worker_add', target: r.id, detail: { name: req.body?.name }, ip: req.ip });
    return r; // the key is shown this once
  }));
  app.delete('/api/super/compute/workers/:id', wrap(async (req) => {
    await captureJobs.revokeWorker(req.params.id);
    await audit.record({ actor: { kind: 'super', name: 'super-admin' }, action: 'compute.worker_revoke', target: req.params.id, ip: req.ip });
    return { ok: true };
  }));

  // ---------------- processing workers (platform host; their own keys) ----------------
  // A worker on your own computer or a rented GPU pulls jobs: claim, download the video, report, upload, finish.
  const workerAuth = async (req, res, next) => {
    try {
      if (!req.platform) return res.status(404).json({ error: 'Not found' });
      req.worker = await captureJobs.workerFromKey(req.headers.authorization);
      if (!req.worker) return res.status(401).json({ error: 'Unknown worker key' });
      next();
    } catch (e) {
      next(e);
    }
  };
  app.use('/api/worker', limit('worker', 1200, 60000), workerAuth);
  app.post('/api/worker/claim', wrap((req) => captureJobs.claim(req.worker, req.body)));
  app.post('/api/worker/jobs/:id/progress', wrap((req) => captureJobs.progress(req.worker, req.params.id, req.body)));
  app.get('/api/worker/jobs/:id/input', async (req, res) => {
    try {
      const file = await captureJobs.input(req.worker, req.params.id);
      res.sendFile(file, { dotfiles: 'allow', headers: { 'Content-Type': 'application/octet-stream' } }, (e) => e && !res.headersSent && res.status(404).json({ error: 'The video is missing' }));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  });
  app.get('/api/worker/jobs/:id/files/:name', wrap((req) => captureJobs.outputReceived(req.worker, req.params.id, req.params.name)));
  app.put('/api/worker/jobs/:id/files/:name', express.raw({ type: () => true, limit: captures.PART_MAX_BYTES + 1024 }), wrap((req) =>
    captureJobs.putOutput(req.worker, req.params.id, req.params.name, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), captures.parseRange(req.get('content-range')))));
  const workerActor = (req) => ({ kind: 'system', name: `worker:${req.worker.name}` });
  app.post('/api/worker/jobs/:id/done', wrap(async (req) => {
    const r = await captureJobs.done(req.worker, req.params.id, req.body || {});
    await audit.record({ tenantId: r.tenantId, actor: workerActor(req), action: 'capture.processed', target: r.captureId, ip: req.ip });
    return { ok: true };
  }));
  app.post('/api/worker/jobs/:id/fail', wrap(async (req) => {
    const r = await captureJobs.fail(req.worker, req.params.id, req.body || {});
    if (r.tenantId) await audit.record({ tenantId: r.tenantId, actor: workerActor(req), action: 'capture.failed', target: r.captureId, detail: { error: String(req.body?.error || '').slice(0, 300) }, ip: req.ip });
    return { ok: true, requeued: Boolean(r.requeued) };
  }));

  // Kweli's own Clik platform: linked businesses as Clik sees them, and recent webhook deliveries.
  mountSuperClik(app, { wrap });
  app.get('/api/super/clik', wrap(async () => {
    let businesses = null;
    let error = '';
    if (clikPlatform.available()) {
      try {
        businesses = await clikPlatform.listBusinesses();
      } catch (e) {
        error = e.message;
      }
    }
    return { platform: clikPlatform.available(), webhooks: clikWebhooks.configured(), businesses, error, events: await clikWebhooks.recent(30) };
  }));

  // ---------------- Clik platform webhooks (platform host only; see src/clik-webhooks.js) ----------------
  // Signed traffic: a generous limit, since a big listing sync makes Clik send many events at once.
  app.post('/api/clik/webhooks', limit('clik-webhooks', 10000, 60000), async (req, res) => {
    if (!req.platform) return res.status(404).json({ error: 'Not found' });
    try {
      const r = await clikWebhooks.receive(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.headers);
      res.status(r.status).json(r.body);
    } catch (e) {
      console.error('[clik webhooks]', e);
      res.status(500).json({ error: 'server_error' });
    }
  });

  // ---------------- public: catalogue ----------------
  // Everything below needs an active tenant, except Daraja's platform-wide callbacks.
  app.use(['/api', '/clik'], (req, res, next) => (req.baseUrl === '/api' && /^\/(mpesa\/(callback|c2b)|messages\/delivery)\//.test(req.path) ? next() : needTenant(req, res, next)));
  // Any change a company makes (a reservation, a stage, a price) reaches its Clik listings shortly. A visitor's tap count
  // changes no listing, so it never triggers a sync (anyone can send one).
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.tenant && req.path !== '/clicks') res.on('finish', () => res.statusCode < 400 && clik.nudge(req.tenant.id));
    next();
  });

  // GOOGLE_MAPS_API_KEY is a browser key (Map Tiles API only, restricted to this site's address), so it is safe to hand to the page.
  app.get('/api/brand', wrap(async (req) => ({
    ...tenants.publicBrand(req.tenant), ...(!mpesa.allowedFor(req.tenant) && { paybill: '' }), mpesaMode: mpesa.MODE, mpesaPay: mpesa.allowedFor(req.tenant), mpesaDemo: mpesa.demoFor(req.tenant), maxPerTransaction: mpesa.MAX_PER_TRANSACTION,
    googleMapsKey: process.env.GOOGLE_MAPS_API_KEY || '', clik: await clik.links(req.tenant),
    signInWithClik: Boolean(oidc.linked(req.tenant) && clik.baseUrl()), clikConnected: clik.enabled(req.tenant),
  })));

  // Connect with Clik: start a consent request and send the customer to Clik. Clik only returns to an
  // https site, so on http (dev) the customer finishes on Clik and staff read the outcome from
  // /api/admin/clik/customers (we never trust the redirect alone anyway).
  app.get('/clik/connect', limit('clik-connect', 10, 60000), async (req, res) => {
    if (!clik.enabled(req.tenant)) return res.status(404).send('Clik is not set up.');
    try {
      const back = req.protocol === 'https' ? `${origin(req)}/?clik=connected` : `${clik.baseUrl()}/settings/connected-businesses`;
      res.redirect(303, await clik.startConnect(req.tenant, back));
    } catch (e) {
      res.status(502).send(e.message);
    }
  });

  app.get('/api/projects', wrap(async (req) =>
    (await db.all(
      `SELECT p.id, p.name, p.location, p.county, p.description, p.amenities, p.center_lat, p.center_lon, p.status,
              p.deposit_pct, p.plans, p.title_days, p.instalment_markup_pct, p.kind, p.completion, p.single,
              string_agg(DISTINCT pl.unit_type, ',') AS unit_types,
              MIN(CASE WHEN pl.status = 'available' AND pl.price > 0 THEN pl.price END) AS from_price,
              MIN(CASE WHEN pl.status = 'available' THEN pl.rent_monthly END) AS from_rent,
              MIN(CASE WHEN pl.status = 'available' THEN pl.nightly_rate END) AS from_night,
              COUNT(pl.id) FILTER (WHERE pl.status = 'available') AS available, COUNT(pl.id) AS total,
              string_agg(DISTINCT pl.size_label, ',') AS sizes
       FROM projects p LEFT JOIN plots pl ON pl.tenant_id = p.tenant_id AND pl.project_id = p.id
       WHERE p.tenant_id = ? GROUP BY p.tenant_id, p.id ORDER BY p.seq`,
      [req.tenant.id],
    )).map((p) => ({ ...p, amenities: JSON.parse(p.amenities), plans: JSON.parse(p.plans), sizes: (p.sizes || '').split(','), unit_types: (p.unit_types || '').split(',').filter(Boolean) })),
  ));

  app.get('/api/projects/:id', wrap(async (req) => {
    const p = await sales.getProject(db, req.tenant.id, req.params.id);
    await captures.ensureBuiltins(req.tenant.id);
    // A listing's walk-through shows only once it is published; tour_kind says which viewer it opens.
    const plots = (await db.all(
      `SELECT pl.id, pl.number, pl.size_label, pl.area_m2, pl.price, pl.rent_monthly, pl.nightly_rate, pl.property_type, pl.polygon, pl.frontage, pl.status, pl.photos,
         pl.floor, pl.unit_type, pl.aspect, (pl.title_no <> '') AS has_title, CASE WHEN c.id IS NULL THEN '' ELSE pl.tour END AS tour, COALESCE(c.kind, '') AS tour_kind
       FROM plots pl LEFT JOIN captures c ON c.tenant_id = pl.tenant_id AND c.id = pl.tour AND c.status = 'published'
       WHERE pl.tenant_id = ? AND pl.project_id = ? ORDER BY pl.number`,
      [req.tenant.id, p.id],
    )).map((x) => ({ ...x, polygon: JSON.parse(x.polygon), photos: JSON.parse(x.photos || '[]'), status: x.status === 'held' ? 'reserved' : x.status }));
    // Who sells a single listing and which agent has it are for staff only.
    const { seller, agent_id, model, road_lines, entrance, ...pub } = p;
    pub.roadLines = roads.linesOf(p).map(({ line, width, name, reserve, buildingLine }) => ({ line, width, name, reserve, buildingLine }));
    pub.entrance = roads.entranceOf(p);
    // The project's published 3D model: the full one, or its light copy (or none) behind a gated sign-in.
    let siteModel = null;
    if (model) {
      const b = await tourBuyer(req).catch(() => null);
      const m = await captures.forBuyer(req.tenant, model, { signedIn: Boolean(b?.consented) }).catch(() => null);
      if (m?.placement) siteModel = { id: m.id, title: m.title, file: m.file || '', full: m.full, placement: m.placement, parts: m.parts || {}, tree: m.tree || null, capture: m.capture };
    }
    return { ...pub, plots, siteModel };
  }));

  // One unit or plot with its project's headline terms (used by the walk-through page).
  app.get('/api/units/:id', wrap(async (req) => {
    const u = await sales.getPlot(db, req.tenant.id, req.params.id);
    const p = await sales.getProject(db, req.tenant.id, u.project_id);
    return {
      id: u.id, number: u.number, size_label: u.size_label, area_m2: u.area_m2, price: u.price, frontage: u.frontage, floor: u.floor,
      unit_type: u.unit_type, aspect: u.aspect, tour: u.tour, status: u.status === 'held' ? 'reserved' : u.status, photos: JSON.parse(u.photos || '[]'),
      project: { id: p.id, name: p.name, location: p.location, kind: p.kind, deposit_pct: p.deposit_pct, booking_fee: p.booking_fee, completion: p.completion },
    };
  }));

  // A published walk-through (what tour.html plays).
  // ---------------- tours: a free preview, and the full tour after a quick sign-in ----------------
  // The company's gate (tenants.tour_gate) is off until an owner turns it on: then the full tour needs a
  // signed-in buyer who agreed to be contacted about it. Opening it makes a lead (source "tour").
  const tourBuyer = async (req) => {
    const b = await buyerAuth.sessionOf(req);
    if (!b) return null;
    const c = await db.get('SELECT consent_at FROM customers WHERE tenant_id = ? AND id = ?', [req.tenant.id, b.customerId]);
    return { ...b, consented: Boolean(c?.consent_at) };
  };
  // Cookie-authenticated writes take JSON only, so a form on another site can't post them.
  app.use(['/api/tours', '/api/buyer'], (req, res, next) => (req.method !== 'GET' && !req.is('application/json') ? res.status(415).json({ error: 'Send JSON' }) : next()));
  const signInWays = async (req) => ({ clik: Boolean(oidc.linked(req.tenant) && clik.baseUrl()), code: await buyerAuth.codesAvailable(req.tenant.id) });
  // Generous: many buyers share one mobile-network address.
  app.get('/api/tours/:id', limit('tour', 600, 60000), wrap(async (req) => {
    const b = await tourBuyer(req);
    const m = await captures.forBuyer(req.tenant, req.params.id, { signedIn: Boolean(b?.consented) });
    return { ...m, signedIn: Boolean(b), ...(!m.full && { signIn: await signInWays(req), company: req.tenant.name }) };
  }));
  app.post('/api/tours/:id/unlock', limit('tour-full', 20, 60000), wrap(async (req) => {
    const b = await buyerAuth.sessionOf(req);
    if (!b) throw new sales.SalesError('Please sign in to see the full tour', 401);
    if (req.body?.consent !== true) throw new sales.SalesError(`Please tick the box to agree that ${req.tenant.name} may contact you about this home`);
    await privacy.recordConsentFor(req.tenant.id, b.customerId, 'tour');
    return { ok: true };
  }));
  // The full tour is open: note it on the buyer's lead, and how far they get (beats every 30 s).
  const TOURS_A_DAY = 30;
  app.post('/api/tours/:id/view', limit('tour-full', 20, 60000), wrap(async (req) => {
    const b = await tourBuyer(req);
    if (!b) throw new sales.SalesError('Please sign in', 401);
    // Nothing is noted unless the company gates its tours and the buyer agreed to it.
    if (!req.tenant.tour_gate || req.tenant.tour_gate === 'off') return { viewId: null };
    if (!b.consented) throw new sales.SalesError('Agree to be contacted first', 403);
    const today = await db.get("SELECT count(*)::int AS n FROM tour_views WHERE tenant_id = ? AND customer_id = ? AND started_at > now() - interval '1 day'", [req.tenant.id, b.customerId]);
    if (today.n >= TOURS_A_DAY) throw new sales.SalesError('That is a lot of tours for one day. Please come back tomorrow, or call us.', 429);
    const c = await captures.publishedRow(req.tenant.id, req.params.id);
    const m = await captures.publicManifest(req.tenant.id, c.id);
    const asked = req.body?.unit ? await db.get('SELECT id, project_id, tour FROM plots WHERE tenant_id = ? AND id = ?', [req.tenant.id, String(req.body.unit)]) : null;
    const plot = asked && (asked.tour === c.id || asked.project_id === c.project_id) ? asked
      : await db.get('SELECT id, project_id FROM plots WHERE tenant_id = ? AND tour = ? ORDER BY number LIMIT 1', [req.tenant.id, c.id]);
    const projectId = plot?.project_id || c.project_id || '';
    const dealId = projectId ? await sales.tourLead(req.tenant.id, { customerId: b.customerId, customerIds: b.customerIds, projectId, plotId: plot?.id || null, title: c.title }) : null;
    const total = (m.kind === 'pano' ? m.rooms : m.stations)?.length || 0;
    const v = await db.get('INSERT INTO tour_views (tenant_id, customer_id, deal_id, capture_id, rooms_total) VALUES (?, ?, ?, ?, ?) RETURNING id', [req.tenant.id, b.customerId, dealId, c.id, total]);
    return { viewId: v.id };
  }));
  app.post('/api/tours/:id/progress', limit('tour-beat', 30, 60000), wrap(async (req) => {
    const b = await buyerAuth.sessionOf(req);
    if (!b) throw new sales.SalesError('Please sign in', 401);
    const v = await db.get(`SELECT * FROM tour_views WHERE tenant_id = ? AND id = ? AND capture_id = ? AND customer_id = ? AND started_at > now() - interval '12 hours'`,
      [req.tenant.id, Number(req.body?.viewId) || 0, String(req.params.id), b.customerId]);
    if (!v) throw new sales.SalesError('Not found', 404);
    const seen = new Set(JSON.parse(v.rooms_seen || '[]'));
    for (const r of (Array.isArray(req.body?.rooms) ? req.body.rooms : []).slice(0, 40)) if (seen.size < 40) seen.add(String(r).slice(0, 60));
    // Seconds can't run ahead of the clock since the tour opened.
    const elapsed = Math.floor((Date.now() - new Date(v.started_at).getTime()) / 1000) + 5;
    const seconds = Math.max(v.seconds, Math.min(Number(req.body?.seconds) || 0, elapsed, 6 * 3600));
    await db.run('UPDATE tour_views SET rooms_seen = ?, seconds = ?, last_at = now() WHERE tenant_id = ? AND id = ?', [JSON.stringify([...seen]), Math.floor(seconds), req.tenant.id, v.id]);
    return { ok: true };
  }));

  // A sign-in code by text (when the company's SMS is live; KWELI_DEMO_CODES=1 shows it on screen in the demo).
  app.post('/api/buyer/code', limit('buyer-code', 30, 60 * 60000), wrap(async (req) => {
    if (req.body?.consent !== true) throw new sales.SalesError(`Please tick the box to agree that ${req.tenant.name} may contact you about this home`);
    return buyerAuth.requestCode(req.tenant.id, req.body?.phone, { brandName: req.tenant.name });
  }));
  app.post('/api/buyer/verify', limit('buyer-verify', 60, 10 * 60000), wrap(async (req, res) => {
    const r = await buyerAuth.verifyCode(req.tenant.id, req.body?.phone, req.body?.code, { name: req.body?.name });
    if (req.body?.consent === true) await privacy.recordConsentFor(req.tenant.id, r.customerId, 'tour');
    await buyerAuth.startSession(req, res, { customerId: r.customerId });
    return { ok: true };
  }));

  app.get('/api/quote', wrap(async (req) => {
    const plot = await sales.getPlot(db, req.tenant.id, req.query.plotId);
    return sales.quote(await sales.getProject(db, req.tenant.id, plot.project_id), plot, req.query.months);
  }));

  // ---------------- public: site visits & reservations ----------------
  // The forms ask for consent; it is recorded on the buyer when given.
  const consented = (where) => async (req, r) => { if (req.body?.consent) await privacy.recordConsent(req.tenant.id, req.body.phone, where); return r; };
  // A question or a visit means we will contact them: the form must carry their agreement (so no one can
  // have messages sent to someone else's number without it).
  const mustConsent = (req) => { if (!req.body?.consent) throw new sales.SalesError('Please tick the box to agree that we may contact you'); };
  app.post('/api/enquiries', limit('enquiry', 6, 60000), wrap(async (req) => { mustConsent(req); return consented('question')(req, await sales.enquire(req.tenant.id, req.body || {})); }));
  app.post('/api/site-visits', limit('visit', 10, 60000), wrap(async (req) => { mustConsent(req); return consented('site visit')(req, await sales.bookSiteVisit(req.tenant.id, req.body || {}, req.tenant.brand)); }));

  // A tap on a listing page's WhatsApp button: only a count (see clicks.js). Sent with sendBeacon, so the
  // answer is never read; 204 keeps it small.
  app.post('/api/clicks', limit('click', 30, 60000), async (req, res) => {
    try {
      await clicks.count(req.tenant.id, req.body || {});
      res.status(204).end();
    } catch (e) {
      const status = e instanceof sales.SalesError ? e.status : 500;
      if (status === 500) console.error(e);
      res.status(status).json({ error: status === 500 ? 'Something went wrong' : e.message });
    }
  });

  // Production takes no money through Kweli's own M-Pesa (SC-1): new payments are refused with 410.
  const noLiveMpesa = (req, res, next) => (mpesa.allowedFor(req.tenant) ? next() : res.status(410).json({ error: mpesa.CLIK_ONLY, reserveWithClik: true }));
  app.post('/api/reservations', noLiveMpesa, limit('reserve', 6, 60000), wrap(async (req) => {
    const r = await sales.startReservation(req.tenant.id, req.body || {});
    await consented('reservation')(req, r);
    const pay = await mpesa.stkPush(req.tenant.id, { dealId: r.dealId, ref: r.ref, amount: r.quote.bookingFee, phone: r.phone, description: 'Booking fee' });
    delete r.dealId;
    return { ...r, payment: pay };
  }));

  /** Buyer account: needs the booking reference and the phone number on the deal. */
  async function buyerDeal(req) {
    const deal = await sales.getDealByRef(req.tenant.id, req.body?.ref ?? req.query.ref);
    const customer = await db.get('SELECT phone FROM customers WHERE tenant_id = ? AND id = ?', [req.tenant.id, deal.customer_id]);
    let phone;
    try {
      phone = sales.normalizePhone(req.body?.phone ?? req.query.phone);
    } catch {
      phone = '';
    }
    if (phone !== customer.phone) throw new sales.SalesError('Booking reference and phone number do not match', 404);
    return deal;
  }
  app.get('/api/account', limit('account', 30, 60000), wrap(async (req) => sales.dealSummary(await buyerDeal(req))));
  // Tenants: their rent ledger and repairs, with their tenancy reference and phone.
  app.post('/api/tenancy', limit('account', 30, 60000), wrap(async (req) => { const r = await lettings.forTenant(req.tenant.id, req.body?.ref, req.body?.phone); delete r._id; return r; }));
  app.post('/api/tenancy/repairs', limit('repair', 6, 60000), wrap(async (req) => {
    const r = await lettings.forTenant(req.tenant.id, req.body?.ref, req.body?.phone);
    return lettings.reportRepair(req.tenant.id, r._id, req.body || {}, 'tenant');
  }));
  // The buyer's own data: a copy, stop messages, ask to be deleted.
  app.post('/api/account/privacy/export', limit('account', 30, 60000), async (req, res) => {
    try {
      const data = await privacy.exportFor(await buyerDeal(req));
      res.set('Content-Disposition', 'attachment; filename="my-details.json"').set('Cache-Control', 'no-store').json(data);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong' });
    }
  });
  app.post('/api/account/privacy/messages', limit('account', 30, 60000), wrap(async (req) => privacy.setNoMessages(await buyerDeal(req), req.body?.stop)));
  app.post('/api/account/privacy/erase', limit('account', 30, 60000), wrap(async (req) => privacy.askErase(await buyerDeal(req), req.body?.reason)));
  // Receipts, statement and allotment letter as printable pages. POST so the phone number stays out of URLs.
  app.post('/api/account/documents', limit('account', 30, 60000), wrap(async (req) => documents.available(await buyerDeal(req))));
  app.post('/api/account/documents/:kind', limit('account', 30, 60000), async (req, res) => {
    try {
      const html = await documents.render(req.tenant, await buyerDeal(req), req.params.kind, { paymentId: req.body?.payment, base: origin(req) });
      res.set('Cache-Control', 'no-store').type('html').send(html);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong' });
    }
  });

  app.post('/api/account/pay', noLiveMpesa, limit('pay', 6, 60000), wrap(async (req) => {
    const deal = await buyerDeal(req);
    if (!['reserved', 'deposit_paid'].includes(deal.stage)) throw new sales.SalesError('There is nothing to pay on this booking right now');
    const s = await sales.dealSummary(deal);
    const amount = Math.round(Number(req.body.amount));
    if (!(amount > 0) || amount > s.balance) throw new sales.SalesError(`Enter an amount up to the balance of KES ${s.balance.toLocaleString()}`);
    const phone = req.body.payPhone ? sales.normalizePhone(req.body.payPhone) : s.customer.phone;
    if (!sales.isMpesaPhone(phone)) throw new sales.SalesError('Enter a Safaricom M-Pesa number to pay');
    return mpesa.stkPush(req.tenant.id, { dealId: deal.id, ref: deal.ref, amount, phone, description: 'Land payment' });
  }));

  app.get('/api/payments/:checkoutId', wrap(async (req) => {
    const p = await db.get('SELECT status, amount, receipt, result_desc FROM payments WHERE tenant_id = ? AND checkout_id = ?', [req.tenant.id, req.params.checkoutId]);
    if (!p) throw new sales.SalesError('Not found', 404);
    return p;
  }));

  // Delivery reports from Africa's Talking (form posts, platform-wide; the company and its token are in the address).
  app.post('/api/messages/delivery/africastalking/:tenant/:token', limit('dlr', 600, 60000), express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    try { await messages.deliveryReport(req.params.tenant, req.params.token, req.body || {}); } catch (e) { console.error('[messages] delivery report', e.message); }
    res.sendStatus(200);
  });

  // ---------------- M-Pesa (platform-wide callbacks; the tenant comes from the payment or the reference) ----------------
  app.post('/api/mpesa/callback/:secret', async (req, res) => {
    if (req.params.secret !== mpesa.CALLBACK_SECRET) return res.status(404).end();
    try {
      await sales.recordPaymentResult(mpesa.parseStkCallback(req.body));
    } catch (e) {
      console.error('[mpesa] callback', e.message);
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  });

  // With M-Pesa off (production), Paybill payments are rejected before Safaricom takes them. Results of money
  // already taken (an STK prompt approved before the switch, a Paybill payment without validation) are
  // still recorded below, so no buyer's payment is lost.
  app.post('/api/mpesa/c2b/validation/:secret', async (req, res) => {
    if (req.params.secret !== mpesa.CALLBACK_SECRET) return res.status(404).end();
    if (process.env.NODE_ENV === 'production') return res.json({ ResultCode: 'C2B00016', ResultDesc: 'Rejected: pay through Clik' });
    // Accept only payments whose account number is a known booking reference.
    const ok = await db.get('SELECT 1 FROM deals WHERE ref = ?', [String(req.body?.BillRefNumber || '').toUpperCase().trim()]);
    res.json(ok ? { ResultCode: '0', ResultDesc: 'Accepted' } : { ResultCode: 'C2B00012', ResultDesc: 'Rejected: unknown account number' });
  });

  app.post('/api/mpesa/c2b/confirmation/:secret', async (req, res) => {
    if (req.params.secret !== mpesa.CALLBACK_SECRET) return res.status(404).end();
    const b = req.body || {};
    try {
      const r = await sales.recordPaybillPayment({ ref: b.BillRefNumber, amount: Math.round(Number(b.TransAmount)), receipt: b.TransID, phone: String(b.MSISDN || '') });
      if (r.unmatched) console.warn('[mpesa] unmatched Paybill payment', b.TransID, b.BillRefNumber);
    } catch (e) {
      console.error('[mpesa] c2b', e.message);
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  });

  if (mpesa.MODE === 'simulate') {
    // Stands in for the customer's phone: approve or decline, then deliver a Daraja-shaped callback.
    app.post('/api/mpesa/simulate/:checkoutId', needTenant, noLiveMpesa, wrap(async (req) => {
      const cb = await mpesa.simulatedCallback(req.tenant.id, req.params.checkoutId, !!req.body?.approve);
      const pay = await sales.recordPaymentResult(mpesa.parseStkCallback(cb));
      return { status: pay.status };
    }));
  }

  // ---------------- staff ----------------
  app.post('/api/admin/login', limit('login', 10, 60000), wrap(async (req) => {
    const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 200);
    try {
      const r = await tenants.login(req.tenant.id, email, req.body?.password);
      await audit.record({ tenantId: req.tenant.id, actor: { kind: 'staff', name: email }, action: 'staff.login', ip: req.ip });
      return r;
    } catch (e) {
      await audit.record({ tenantId: req.tenant.id, actor: { kind: 'public', name: email }, action: 'staff.login_failed', ip: req.ip });
      throw e;
    }
  }));
  app.post('/api/admin/handoff', limit('login', 10, 60000), wrap(async (req) => {
    const r = await tenants.redeemHandoff(req.tenant.id, req.body?.code);
    await audit.record({ tenantId: req.tenant.id, actor: { kind: 'staff', name: r.user.email }, action: 'staff.login', detail: { via: 'onboarding handoff' }, ip: req.ip });
    return r;
  }));

  const bearer = (req) => {
    const [scheme, value] = String(req.headers.authorization || '').split(' ');
    return scheme === 'Bearer' ? value || '' : '';
  };
  // Owner-only areas; everything else is open to sales; viewers may only read.
  const OWNER_ONLY = [/^\/settings/i, /^\/staff/i, /^\/clik\/(key|link|sync|signin)/i, /^\/domains/i, /^\/billing/i, /^\/audit/i];
  app.use('/api/admin', limit('admin', 240, 60000), async (req, res, next) => {
    try {
      req.user = await tenants.authenticate(req.tenant.id, bearer(req));
      if (!req.user) return res.status(401).json({ error: 'Please sign in' });
      const owner = req.user.role === 'owner';
      if (OWNER_ONLY.some((r) => r.test(req.path)) && !owner) return res.status(403).json({ error: 'Only an owner can do that' });
      if (req.method !== 'GET' && req.user.role === 'viewer' && req.path !== '/logout') return res.status(403).json({ error: 'Your role can view but not change things' });
      next();
    } catch (e) {
      next(e);
    }
  });
  app.get('/api/admin/me', wrap((req) => ({ id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role, tenant: req.tenant.id,
    suspended: req.tenant.status === 'suspended' ? req.tenant.suspended_reason || 'admin' : '' })));
  app.post('/api/admin/logout', wrap(async (req) => (await tenants.logout(req.tenant.id, bearer(req)), { ok: true })));

  // Settings (owner): brand, team and the Clik link.
  app.get('/api/admin/settings', wrap(async (req) => ({
    name: req.tenant.name,
    brand: tenants.publicBrand(req.tenant),
    clik: { ...clik.status(req.tenant), platformAvailable: clikPlatform.available() },
    staff: await db.all("SELECT id, email, name, role, created_at, clik_hold <> '' AS held FROM staff_users WHERE tenant_id = ? ORDER BY id", [req.tenant.id]),
    tours: { gate: req.tenant.tour_gate || 'off', codes: await buyerAuth.codesAvailable(req.tenant.id), clikSignIn: Boolean(oidc.linked(req.tenant) && clik.baseUrl()) },
  })));
  // Who may see a full walk-through: everyone (off), signed-in buyers after a free preview (full), or signed-in only (all).
  app.put('/api/admin/settings/tours', wrap(async (req) => {
    const gate = String(req.body?.gate || '');
    if (!captures.GATES.includes(gate)) throw new sales.SalesError('Pick who sees the full tour');
    // Buyers must have a way in before the tours close behind a sign-in.
    if (gate !== 'off' && !Object.values(await signInWays(req)).some(Boolean)) throw new sales.SalesError('Buyers have no way to sign in yet: connect Clik with sign-in, or switch on your SMS provider, first');
    await db.run('UPDATE tenants SET tour_gate = ? WHERE id = ?', [gate, req.tenant.id]);
    await audit.fromReq(req, 'settings.tours', 'tours', { gate });
    return { gate };
  }));
  app.put('/api/admin/settings/brand', wrap(async (req) => {
    const b = tenants.cleanBrand(req.body || {}, req.tenant.brand, { ownLogo: (u) => media.ownsUrl(req.tenant.id, u) });
    await db.run('UPDATE tenants SET brand = ? WHERE id = ?', [JSON.stringify(b), req.tenant.id]);
    await audit.fromReq(req, 'brand.update', '', { fields: Object.keys(req.body || {}).join(',') });
    return { ok: true };
  }));
  app.post('/api/admin/staff', wrap(async (req) => {
    await billing.check(req.tenant.id, 'staff');
    const id = await tenants.addStaff(db, req.tenant.id, req.body || {});
    await audit.fromReq(req, 'staff.add', String(req.body?.email || '').toLowerCase(), { role: req.body?.role });
    return { id };
  }));
  app.delete('/api/admin/staff/:id', wrap(async (req) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) throw new sales.SalesError('Not found', 404);
    if (id === Number(req.user.id)) throw new sales.SalesError("You can't remove yourself");
    const r = await db.get('DELETE FROM staff_users WHERE tenant_id = ? AND id = ? RETURNING id, email, role', [req.tenant.id, id]);
    if (!r) throw new sales.SalesError('Not found', 404);
    await db.run('UPDATE deals SET assigned_to = NULL WHERE tenant_id = ? AND assigned_to = ?', [req.tenant.id, id]);
    await audit.fromReq(req, 'staff.remove', r.email, { role: r.role });
    return { ok: true };
  }));
  // A staff member held because Clik suspended their access: an owner may let their password work again.
  app.post('/api/admin/staff/:id/lift-hold', wrap(async (req) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || !(await tenants.liftHold(req.tenant.id, id))) throw new sales.SalesError('Not found', 404);
    await audit.fromReq(req, 'staff.hold_lifted', String(id));
    return { ok: true };
  }));
  app.put('/api/admin/clik/key', wrap(async (req) => {
    // Leaving a platform link (disconnecting, or switching to a pasted key) revokes it on Clik as well:
    // otherwise Clik keeps the business linked and refuses a later "Connect" as already_connected.
    const revoke = await clikPlatform.leavePlatformLink(req.tenant);
    const r = await clik.setManualKey(req.tenant, req.body?.key);
    await audit.fromReq(req, req.body?.key ? 'clik.key_set' : 'clik.disconnect', '', { revokedOnClik: revoke });
    return r;
  }));
  // "Connect your business to Clik" (platform provisioning; see src/clik-platform.js).
  app.post('/api/admin/clik/link', wrap(async (req) => {
    const r = await clikPlatform.startLink(req.tenant, { returnUrl: `${origin(req)}/clik/platform/return`, contactEmail: req.user.email });
    if (r.connected) {
      // Already linked on Clik: no new session. If Kweli had lost the key, it now holds a fresh one.
      await audit.fromReq(req, r.recovered ? 'clik.linked' : 'clik.link_start', r.business, { alreadyConnected: true });
      if (r.recovered) clik.syncChanged(req.tenant.id, { all: true });
      return { connected: true, business: r.business, recovered: Boolean(r.recovered) };
    }
    await audit.fromReq(req, 'clik.link_start', r.id || '');
    return { url: r.url, expiresAt: r.expiresAt };
  }));
  const finishLink = (tenant, req) => finishClikLink(tenant, req, origin);
  app.get('/clik/platform/return', limit('clik-return', 20, 60000), async (req, res) => {
    try {
      await finishLink(req.tenant, req);
    } catch (e) {
      console.error('[clik platform]', e.message);
    }
    res.redirect(303, '/admin.html#settings');
  });
  // The same check by hand, for when the owner didn't come back through the return link.
  app.post('/api/admin/clik/link/check', wrap((req) => finishLink(req.tenant, req)));

  // Clik (staff): sync listings, see connected customers, offer a deal, and chat on it.
  app.post('/api/admin/clik/sync', wrap(async (req) => {
    const r = await clik.syncChanged(req.tenant.id, { all: true });
    if (r?.error) throw new sales.SalesError(r.error, r.unverified ? 409 : 502);
    if (r?.busy) throw new sales.SalesError('A sync with Clik is already running. Try again in a minute.', 409);
    return r;
  }));
  app.get('/api/admin/clik/listings', wrap((req) => clik.syncStatus(req.tenant)));
  app.get('/api/admin/clik/customers', wrap((req) => clik.customers(req.tenant)));
  app.get('/api/admin/clik/plots/:id/deals', wrap(async (req) => {
    await sales.getPlot(db, req.tenant.id, req.params.id);
    return clik.listingDeals(req.tenant, req.params.id);
  }));
  app.get('/api/admin/clik/deals/:id', wrap((req) => clik.getDeal(req.tenant, req.params.id)));
  app.get('/api/admin/clik/deals/:id/messages', wrap((req) => clik.listMessages(req.tenant, req.params.id)));
  mountClik(app, { wrap, limit, origin });
  app.post('/api/admin/clik/deals/:id/messages', wrap((req) => clik.postMessage(req.tenant, req.params.id, String(req.body?.text || '').slice(0, 4000))));

  app.get('/api/admin/pipeline', wrap(async (req) => {
    const t = req.tenant.id;
    const rows = await db.all(
      `SELECT d.*, to_char(d.follow_up_on, 'YYYY-MM-DD') AS follow_up_day, c.name AS customer, c.phone, p.name AS project, p.kind AS project_kind, pl.number AS plot, su.name AS assignee,
              (SELECT COALESCE(SUM(amount),0) FROM payments WHERE tenant_id = d.tenant_id AND deal_id = d.id AND status = 'success') AS paid,
              (SELECT visit_date FROM site_visits WHERE tenant_id = d.tenant_id AND deal_id = d.id ORDER BY visit_date DESC LIMIT 1) AS visit_date
       FROM deals d JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id
       JOIN projects p ON p.tenant_id = d.tenant_id AND p.id = d.project_id
       LEFT JOIN plots pl ON pl.tenant_id = d.tenant_id AND pl.id = d.plot_id
       LEFT JOIN staff_users su ON su.tenant_id = d.tenant_id AND su.id = d.assigned_to
       WHERE d.tenant_id = ? ORDER BY d.updated_at DESC`,
      [t],
    );
    const deals = [];
    for (const d of rows) {
      deals.push({
        id: d.id, ref: d.ref, stage: d.stage, plan_months: d.plan_months, price: d.price, title_fee: d.title_fee, updated_at: d.updated_at, created_at: d.created_at,
        reserved_until: d.reserved_until, lost_reason: d.lost_reason, customer: d.customer, phone: d.phone, project: d.project, kind: d.project_kind, plot: d.plot, paid: d.paid, visit_date: d.visit_date,
        cameFrom: campaignLabel(JSON.parse(d.campaign || 'null')), assignee: d.assignee || '', assigned_to: d.assigned_to,
        follow_up_on: d.follow_up_day || null,
        arrears: d.plot ? (await sales.dealSummary(d)).arrears : 0,
        clik: d.clik_deal ? (({ state, stateLabel, progress, templateLabel, terms }) => ({ state, stateLabel, progress, templateLabel, turn: terms.approvals }))(clikDeals.timeline(clikDeals.snapshotOf(d)) || { terms: {} }) : null,
      });
    }
    const plots = await db.all('SELECT status, COUNT(*) AS n, SUM(price) AS v FROM plots WHERE tenant_id = ? GROUP BY status', [t]);
    const collected = (await db.get("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE tenant_id = ? AND status = 'success'", [t])).t;
    const collected30 = (await db.get("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE tenant_id = ? AND status = 'success' AND completed_at > now() - interval '30 days'", [t])).t;
    return { stages: sales.STAGES, deals, plots, collected, collected30, mpesaMode: mpesa.MODE, role: req.user.role };
  }));

  // Projects and prices. Everyone signed in can look; owners change prices, terms and what is on sale.
  const ownerOnly = (req, what = 'change prices and terms') => { if (req.user.role !== 'owner') throw new sales.SalesError(`Only an owner can ${what}`, 403); };
  app.get('/api/admin/stock', wrap((req) => inventory.list(req.tenant.id, { seller: req.user.role !== 'viewer' })));
  app.post('/api/admin/projects', wrap(async (req) => {
    ownerOnly(req);
    const preview = req.body?.preview === true;
    const r = await inventory.addProject(req.tenant.id, req.body || {}, { preview });
    if (!preview) await audit.fromReq(req, 'project.add', r.id, { units: r.units });
    return r;
  }));
  app.patch('/api/admin/projects/:id', wrap(async (req) => {
    ownerOnly(req);
    const r = await inventory.updateProject(req.tenant.id, req.params.id, req.body || {});
    if (Object.keys(r.changed).length) await audit.fromReq(req, 'project.update', req.params.id, r.changed);
    return r;
  }));
  // Roads, boundary and entrance after setup (plots stay as they are).
  app.put('/api/admin/projects/:id/roads', wrap(async (req) => {
    ownerOnly(req);
    const r = await roads.updateRoads(req.tenant.id, req.params.id, req.body || {});
    await audit.fromReq(req, 'project.roads', req.params.id, r);
    return r;
  }));
  app.patch('/api/admin/units/:id', wrap(async (req) => {
    ownerOnly(req);
    const r = await inventory.updateUnit(req.tenant.id, req.params.id, req.body || {});
    if (Object.keys(r.changed).length) await audit.fromReq(req, 'unit.update', req.params.id, r.changed);
    return r;
  }));
  app.post('/api/admin/projects/:id/prices', wrap(async (req) => {
    ownerOnly(req);
    const r = await inventory.bulkPrice(req.tenant.id, req.params.id, req.body || {});
    if (r.applied) await audit.fromReq(req, 'prices.bulk', req.params.id, { field: r.field, units: r.rows.length, change: req.body?.change, sample: r.rows.slice(0, 20) });
    return r;
  }));
  app.get('/api/admin/projects/:id/price-list.csv', async (req, res) => {
    try {
      const r = await inventory.priceList(req.tenant.id, req.params.id);
      res.set('Content-Disposition', `attachment; filename="${r.name}"`).type('text/csv').send(r.csv);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong' });
    }
  });
  app.post('/api/admin/projects/:id/price-list', wrap(async (req) => {
    ownerOnly(req);
    const r = await inventory.importPriceList(req.tenant.id, req.params.id, String(req.body?.csv || ''), { apply: req.body?.apply === true });
    if (r.applied) await audit.fromReq(req, 'prices.import', req.params.id, { units: r.changes.length, sample: r.changes.slice(0, 20) });
    return r;
  }));

  // Documents for a deal, for staff to print or send.
  const staffDeal = async (req) => {
    const deal = await db.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [req.tenant.id, Number(req.params.id) || 0]);
    if (!deal) throw new sales.SalesError('Deal not found', 404);
    return deal;
  };
  app.get('/api/admin/deals/:id/documents', wrap(async (req) => documents.available(await staffDeal(req))));
  app.get('/api/admin/deals/:id/documents/:kind', async (req, res) => {
    try {
      const html = await documents.render(req.tenant, await staffDeal(req), req.params.kind, { paymentId: req.query.payment, base: origin(req) });
      res.set('Cache-Control', 'no-store').type('html').send(html);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong' });
    }
  });

  // Messages to buyers (simulated until an SMS and email provider is connected).
  app.get('/api/admin/messages', wrap(async (req) => ({ settings: await messages.settings(req.tenant.id).then((s) => { if (req.user.role !== 'owner') {
    // Only owners see how providers are set up (account names, key hints, the report address).
    for (const ch of Object.keys(s.providers || {})) s.providers[ch] = { type: s.providers[ch].type, enabled: s.providers[ch].enabled };
  }
  return s; }), sample: await messages.sampleFor(req.tenant.id), outbox: await messages.outbox(req.tenant.id, { dealId: req.query.deal, limit: req.query.limit }) })));
  app.put('/api/admin/messages/settings', wrap(async (req) => {
    ownerOnly(req, 'change messages');
    const r = await messages.saveSettings(req.tenant.id, req.body || {});
    await audit.fromReq(req, 'messages.settings', '', { channels: r.channels, textVia: r.textVia, auto: r.auto });
    return r;
  }));
  app.put('/api/admin/messages/providers/:channel', wrap(async (req) => {
    ownerOnly(req, 'change message providers');
    const r = await messages.saveProvider(req.tenant.id, req.params.channel, req.body || {});
    const p = r.providers[req.params.channel];
    await audit.fromReq(req, 'messages.provider', req.params.channel, { type: p.type, enabled: p.enabled, from: p.from, secretsSaved: Object.keys(p.saved || {}) });
    return r;
  }));
  app.post('/api/admin/messages/preview', wrap((req) => messages.previewEmail(req.tenant.id, req.body || {})));
  app.post('/api/admin/messages/test', wrap(async (req) => {
    ownerOnly(req, 'send test messages');
    const r = await messages.sendTest(req.tenant.id, req.body || {}, req.user.name || req.user.email);
    await audit.fromReq(req, 'messages.test', req.body?.channel || '', { kind: req.body?.kind, sent: r.sent });
    return r;
  }));
  app.get('/api/admin/outbox/:id/html', wrap(async (req) => ({ html: await messages.outboxHtml(req.tenant.id, req.params.id) })));
  app.post('/api/admin/outbox/:id/retry', wrap((req) => messages.retry(req.tenant.id, req.params.id)));
  app.post('/api/admin/deals/:id/messages', wrap(async (req) => {
    const r = await messages.sendOne(req.tenant.id, req.params.id, req.body || {}, req.user.name || req.user.email);
    await audit.fromReq(req, 'message.send', String(req.params.id), { kind: req.body?.kind || 'custom', channel: req.body?.channel });
    return r;
  }));

  // Lettings: tenancies, rent ledger, repairs. Staff record rent payments; no money moves through Kweli.
  app.get('/api/admin/lettings', wrap(async (req) => ({ tenancies: await lettings.list(req.tenant.id), lettable: await lettings.lettable(req.tenant.id), repairs: await lettings.repairs(req.tenant.id) })));
  app.post('/api/admin/lettings', wrap(async (req) => {
    const r = await lettings.create(req.tenant.id, req.body || {}, req.user.name || req.user.email);
    await audit.fromReq(req, 'tenancy.create', r.ref, { plotId: req.body?.plotId });
    return r;
  }));
  app.get('/api/admin/lettings/:id', wrap((req) => lettings.ledger(req.tenant.id, req.params.id)));
  app.post('/api/admin/lettings/:id/payments', wrap(async (req) => {
    const r = await lettings.recordPayment(req.tenant.id, req.params.id, req.body || {}, req.user.name || req.user.email);
    await audit.fromReq(req, 'tenancy.payment', String(req.params.id), { amount: req.body?.amount, receipt: req.body?.receipt });
    return r;
  }));
  app.post('/api/admin/lettings/:id/end', wrap(async (req) => {
    const r = await lettings.end(req.tenant.id, req.params.id, req.body || {});
    await audit.fromReq(req, 'tenancy.end', String(req.params.id), { endOn: req.body?.endOn });
    return r;
  }));
  app.post('/api/admin/lettings/:id/repairs', wrap((req) => lettings.reportRepair(req.tenant.id, req.params.id, req.body || {}, req.user.name || req.user.email)));
  app.patch('/api/admin/repairs/:id', wrap((req) => lettings.updateRepair(req.tenant.id, req.params.id, req.body || {})));

  // Privacy requests from buyers, handled by owners.
  app.get('/api/admin/privacy', wrap((req) => privacy.requests(req.tenant.id)));
  app.post('/api/admin/privacy/:id/erase', wrap(async (req) => {
    const r = await privacy.erase(req.tenant.id, req.params.id, req.user);
    await audit.fromReq(req, 'privacy.erase', String(req.params.id));
    return r;
  }));
  app.post('/api/admin/privacy/:id/close', wrap(async (req) => {
    const r = await privacy.closeRequest(req.tenant.id, req.params.id, req.user, req.body?.outcome);
    await audit.fromReq(req, 'privacy.close', String(req.params.id), { outcome: req.body?.outcome });
    return r;
  }));

  // Changes to a sale: sales staff ask, owners approve (see src/plans.js). No money moves.
  app.get('/api/admin/changes', wrap((req) => plans.list(req.tenant.id, { dealId: req.query.deal, status: req.query.status })));
  app.post('/api/admin/deals/:id/changes', wrap(async (req) => {
    const r = await plans.request(req.tenant.id, req.params.id, req.body || {}, req.user);
    // No buyer's contacts in the audit log (they could not be erased from it later).
    await audit.fromReq(req, `deal.change.${r.status === 'approved' ? 'made' : 'asked'}`, String(req.params.id), { kind: req.body?.kind, words: req.body?.kind === 'move_buyer' ? 'Move the sale to another buyer' : r.words });
    return r;
  }));
  for (const decision of ['approve', 'reject']) {
    app.post(`/api/admin/changes/:id/${decision}`, wrap(async (req) => {
      const r = await plans.decide(req.tenant.id, req.params.id, decision === 'approve', req.user, req.body?.reason);
      await audit.fromReq(req, `deal.change.${r.status}`, String(req.params.id));
      return r;
    }));
  }

  // Reports for everyone signed in; CSV downloads (customers' contacts) for owners.
  app.get('/api/admin/reports', wrap((req) => reports.monthly(req.tenant.id, req.query.months)));
  app.get('/api/admin/reports/agents', wrap((req) => reports.agents(req.tenant.id, req.query.months, { type: req.query.type || '', project: req.query.project || '' })));
  app.get('/api/admin/reports/overview', wrap((req) => reports.overview(req.tenant.id, { months: req.query.months, type: String(req.query.type || ''), project: String(req.query.project || '') })));
  app.get('/api/admin/reports/summary', async (req, res) => {
    try {
      const html = await reports.summaryHtml(req.tenant, { type: String(req.query.type || ''), project: String(req.query.project || '') }, origin(req));
      res.set('Cache-Control', 'no-store').type('html').send(html);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong' });
    }
  });
  app.put('/api/admin/staff/:id/commission', wrap(async (req) => {
    const r = await reports.setRate(req.tenant.id, req.params.id, req.body?.rate);
    await audit.fromReq(req, 'staff.commission', r.email, { rate: r.rate });
    return r;
  }));
  app.get('/api/admin/exports/:file', async (req, res) => {
    try {
      const kind = String(req.params.file).replace(/\.csv$/, '');
      if (!reports.EXPORTS.includes(kind)) throw new sales.SalesError('Not found', 404);
      ownerOnly(req, 'download customer data');
      const r = await reports.exportCsv(req.tenant.id, kind);
      await audit.fromReq(req, 'export.csv', kind);
      res.set('Content-Disposition', `attachment; filename="${r.name}"`).set('Cache-Control', 'no-store').type('text/csv').send(r.csv);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong' });
    }
  });

  // Leads: who looks after them and when to call next.
  app.get('/api/admin/team', wrap((req) => db.all("SELECT id, name, email, role FROM staff_users WHERE tenant_id = ? AND role <> 'viewer' ORDER BY name, email", [req.tenant.id])));
  app.get('/api/admin/follow-ups', wrap((req) => sales.followUps(req.tenant.id, { userId: req.query.mine === '1' ? req.user.id : null, days: req.query.days })));
  app.post('/api/admin/deals/:id/follow-up', wrap(async (req) => {
    const b = req.body || {};
    const r = await sales.setFollowUp(req.tenant.id, req.params.id, { assignedTo: b.assignedTo, followUpOn: b.followUpOn, followUpNote: b.followUpNote }, req.user.name || req.user.email, req.user.role);
    await audit.fromReq(req, 'deal.follow_up', String(req.params.id), { assignedTo: b.assignedTo ?? null, followUpOn: b.followUpOn ?? null });
    return r;
  }));

  // Share and ads: every listing page, its preview and where leads came from.
  app.get('/api/admin/share', wrap(async (req) => ({ ...(await listings.overview(req.tenant.id, origin(req))), company: req.tenant.name })));
  app.put('/api/admin/projects/:id/share', wrap(async (req) => {
    const r = await listings.saveShare(req.tenant.id, req.params.id, req.body || {});
    await audit.fromReq(req, 'listing.share', String(req.params.id), { headline: r.headline || '', photo: Boolean(r.photo), card: Boolean(r.card) });
    return r;
  }));

  app.get('/api/admin/deals/:id', wrap(async (req) => {
    const deal = await db.get("SELECT *, to_char(follow_up_on, 'YYYY-MM-DD') AS follow_up_day FROM deals WHERE tenant_id = ? AND id = ?", [req.tenant.id, Number(req.params.id) || 0]);
    if (!deal) throw new sales.SalesError('Not found', 404);
    return {
      id: deal.id, ...(await sales.dealSummary(deal)), clikDeal: deal.clik_deal || '', cameFrom: campaignLabel(JSON.parse(deal.campaign || 'null')),
      assignedTo: deal.assigned_to, followUpOn: deal.follow_up_day || '', followUpNote: deal.follow_up_note,
      events: await db.all('SELECT kind, note, created_at FROM events WHERE tenant_id = ? AND deal_id = ? ORDER BY id DESC', [req.tenant.id, deal.id]),
      tourViews: (await db.all(`SELECT v.capture_id, c.title, v.rooms_seen, v.rooms_total, v.seconds, v.started_at FROM tour_views v
        LEFT JOIN captures c ON c.tenant_id = v.tenant_id AND c.id = v.capture_id WHERE v.tenant_id = ? AND v.deal_id = ? ORDER BY v.id DESC LIMIT 20`, [req.tenant.id, deal.id]))
        .map((v) => ({ title: v.title || 'Walk-through', seen: JSON.parse(v.rooms_seen || '[]').length, total: v.rooms_total, seconds: v.seconds, at: v.started_at })),
    };
  }));

  app.post('/api/admin/deals/:id/stage', wrap(async (req) => {
    const r = await sales.staffSetStage(req.tenant.id, Number(req.params.id), req.body?.stage, String(req.body?.note || '').slice(0, 500));
    await audit.fromReq(req, 'deal.stage', String(req.params.id), { stage: req.body?.stage });
    return r ?? { ok: true };
  }));
  app.post('/api/admin/deals/:id/payments', wrap(async (req) => {
    const r = await sales.recordManualPayment(req.tenant.id, Number(req.params.id), req.body || {});
    await audit.fromReq(req, 'deal.payment', String(req.params.id), { amount: req.body?.amount, method: req.body?.method, receipt: req.body?.receipt });
    return r ?? { ok: true };
  }));
  app.post('/api/admin/deals/:id/notes', wrap(async (req) => (await sales.addNote(req.tenant.id, Number(req.params.id), req.body?.note), { ok: true })));

  app.get('/api/admin/site-visits', wrap((req) =>
    db.all(
      `SELECT v.id, v.visit_date, v.pickup, v.status, d.id AS deal_id, d.ref, c.name, c.phone, p.name AS project, p.kind
       FROM site_visits v JOIN deals d ON d.tenant_id = v.tenant_id AND d.id = v.deal_id
       JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id
       JOIN projects p ON p.tenant_id = d.tenant_id AND p.id = d.project_id
       WHERE v.tenant_id = ? AND v.visit_date >= ${/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? '?' : "to_char(current_date - 7, 'YYYY-MM-DD')"}
       ORDER BY v.visit_date DESC, v.pickup LIMIT 2000`,
      /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? [req.tenant.id, String(req.query.from)] : [req.tenant.id],
    ),
  ));

  // Domains (owner): add the company's own address, check its TXT record, remove it.
  app.get('/api/admin/domains', wrap((req) => domains.list(req.tenant.id)));
  app.post('/api/admin/domains', wrap(async (req) => {
    const r = await domains.add(req.tenant.id, req.body?.host);
    await audit.fromReq(req, 'domain.add', r.host);
    return r;
  }));
  app.post('/api/admin/domains/verify', limit('domain-verify', 20, 60000), wrap(async (req) => {
    const r = await domains.verify(req.tenant.id, req.body?.host);
    if (r.verified) await audit.fromReq(req, 'domain.verified', r.host);
    return r;
  }));
  app.delete('/api/admin/domains/:host', wrap(async (req) => {
    const r = await domains.remove(req.tenant.id, req.params.host);
    await audit.fromReq(req, 'domain.remove', req.params.host);
    return r;
  }));

  // Plan and invoices (owner). Open even while the site is suspended for an unpaid invoice.
  app.get('/api/admin/billing', wrap((req) => billing.summary(req.tenant.id)));
  app.put('/api/admin/billing/plan', wrap((req) => billing.setPlan(req.tenant.id, String(req.body?.plan || ''), audit.actorOf(req))));

  // Media: upload an image (raw body), list and delete. Sales may upload; deleting is for owners.
  // The raw file, typed by its Content-Type (checked against the bytes in media.js). Parsed only after sign-in.
  app.post('/api/admin/media', limit('media', 30, 60000), express.raw({ type: () => true, limit: media.MAX_BYTES + 1024 }), wrap(async (req) => {
    if (/x-sog/i.test(req.get('content-type') || '')) throw new sales.SalesError('Upload a PNG, JPEG, WebP or SVG image');
    const r = await media.put(req.tenant.id, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.get('content-type'), req.user.email);
    await audit.fromReq(req, 'media.upload', r.key, { bytes: r.bytes });
    return r;
  }));
  app.get('/api/admin/media', wrap((req) => media.list(req.tenant.id)));
  app.delete('/api/admin/media/:file', wrap(async (req) => {
    if (req.user.role !== 'owner') throw new sales.SalesError('Only an owner can do that', 403);
    // ?private=1: a private tour file (KWELI_PRIVATE_TOURS).
    const key = `${req.query.private === '1' ? 'private/' : ''}${req.tenant.id}/${req.params.file}`;
    const using = await db.get('SELECT number FROM plots WHERE tenant_id = ? AND photos LIKE ? LIMIT 1', [req.tenant.id, `%${key}"%`]);
    if (using) throw new sales.SalesError(`Unit ${using.number} shows this photo: remove it there first`);
    const r = await media.remove(req.tenant.id, key);
    await audit.fromReq(req, 'media.delete', key);
    return r;
  }));

  // Walk-throughs (captures): sales and owners make, review and publish them; viewers can look.
  app.get('/api/admin/captures', wrap((req) => captures.list(req.tenant.id)));
  app.post('/api/admin/captures', wrap(async (req) => {
    const r = await captures.create(req.tenant.id, req.body, req.user.email);
    await audit.fromReq(req, 'capture.create', r.capture.id, { kind: r.capture.kind, title: r.capture.title });
    return r;
  }));
  app.get('/api/admin/captures/:id', wrap((req) => captures.get(req.tenant.id, req.params.id)));
  app.patch('/api/admin/captures/:id', wrap((req) => captures.update(req.tenant.id, req.params.id, req.body)));
  app.post('/api/admin/captures/:id/publish', wrap(async (req) => {
    const r = await captures.publish(req.tenant.id, req.params.id, req.body, req.user.email);
    await audit.fromReq(req, 'capture.publish', r.capture.id, { rooms: r.capture.rooms });
    return r;
  }));
  app.post('/api/admin/captures/:id/unpublish', wrap(async (req) => {
    const r = await captures.unpublish(req.tenant.id, req.params.id);
    await audit.fromReq(req, 'capture.unpublish', r.capture.id);
    return r;
  }));
  app.post('/api/admin/captures/:id/archive', wrap(async (req) => {
    const r = await captures.archive(req.tenant.id, req.params.id);
    await audit.fromReq(req, 'capture.archive', req.params.id);
    return r;
  }));
  app.put('/api/admin/captures/:id/units', wrap(async (req) => {
    const r = await captures.assign(req.tenant.id, req.params.id, req.body?.plotIds);
    await audit.fromReq(req, 'capture.assign', r.capture.id, { units: r.capture.usedBy.map((u) => u.number) });
    return r;
  }));
  // A 360° photo in parts (Content-Range), so an upload can carry on after a dropped connection.
  app.get('/api/admin/captures/:id/uploads/:upload', wrap((req) => captures.received(req.tenant.id, req.params.id, req.params.upload)));
  app.put('/api/admin/captures/:id/uploads/:upload', limit('capture-part', 600, 60000),
    express.raw({ type: () => true, limit: captures.PART_MAX_BYTES + 1024 }), wrap(async (req) => {
      const r = await captures.putPart(req.tenant.id, req.params.id, req.params.upload, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        captures.parseRange(req.get('content-range')), req.get('content-type'), req.user.email);
      if (r.done) await audit.fromReq(req, 'capture.upload', req.params.id, { key: r.key, width: r.width });
      return r;
    }));

  app.post('/api/admin/captures/:id/retry', wrap(async (req) => {
    const r = await captures.retry(req.tenant.id, req.params.id);
    await audit.fromReq(req, 'capture.retry', req.params.id);
    return r;
  }));

  // The company's activity log (owner).
  app.get('/api/admin/audit', wrap((req) => audit.list({ tenantId: req.tenant.id, before: req.query.before, action: req.query.action, q: req.query.q, from: req.query.from, to: req.query.to })));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // ---------------- static ----------------
  app.use('/cesium', express.static(path.join(ROOT, 'node_modules/cesium/Build/Cesium'), { maxAge: '7d' }));
  // 3D walk-through viewer libraries (three.js + Spark gaussian-splat renderer, both MIT).
  app.use('/vendor/three', express.static(path.join(ROOT, 'node_modules/three/build'), { maxAge: '7d' }));
  app.use('/vendor/three-addons', express.static(path.join(ROOT, 'node_modules/three/examples/jsm'), { maxAge: '7d' }));
  app.use('/vendor/spark', express.static(path.join(ROOT, 'node_modules/@sparkjsdev/spark/dist'), { maxAge: '7d' }));
  // The font files change only with a new name; inter.css itself is re-checked, so a change to it reaches everyone.
  app.use('/fonts', express.static(path.join(ROOT, 'public/fonts'), { maxAge: '30d', setHeaders: (res, file) => { if (file.endsWith('.css')) res.set('Cache-Control', 'no-cache'); } }));
  app.use('/tours', express.static(path.join(ROOT, 'public/tours'), { maxAge: '1d' }));
  // Private tour files (KWELI_PRIVATE_TOURS, local store): only through a signed link, on the company's own host.
  app.get('/media/private/:tenant/:file', (req, res) => {
    const file = req.tenant?.id === req.params.tenant ? media.checkSigned(req.params.tenant, req.params.file, req.query.exp, req.query.sig) : null;
    if (!file) return res.status(403).type('text').send('This link has expired. Open the walk-through again.');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('Cache-Control', 'private, max-age=1800');
    res.type(media.CONTENT_TYPE[req.params.file.split('.').pop()] || 'application/octet-stream');
    res.sendFile(file, { dotfiles: 'allow' }, (e) => e && !res.headersSent && res.status(404).type('text').send('Not found'));
  });
  // Locally stored media, only on the company's own host. Served so a file can never run as a page.
  app.get('/media/:tenant/:file', (req, res) => {
    const file = req.tenant?.id === req.params.tenant ? media.localFile(req.params.tenant, req.params.file) : null;
    if (!file) return res.status(404).type('text').send('Not found');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.type(media.CONTENT_TYPE[req.params.file.split('.').pop()]);
    // dotfiles: the name is checked in media.localFile; this only lets the media folder sit under a dot folder (.claude worktrees).
    res.sendFile(file, { maxAge: '30d', immutable: true, dotfiles: 'allow' }, (e) => e && !res.headersSent && res.status(404).type('text').send('Not found'));
  });
  // A suspended or unknown tenant's pages say so plainly instead of loading a broken site.
  app.use((req, res, next) => {
    if (req.platform || !/^\/($|index\.html|admin\.html|account\.html|tour\.html|embed)/.test(req.path)) return next();
    if (!req.tenant) return res.status(404).type('text').send('There is no site at this address.');
    if (req.tenant.status !== 'active' && !(req.tenant.suspended_reason === 'billing' && req.path === '/admin.html')) {
      return res.status(503).type('text').send('This site is paused. Please contact the company directly.');
    }
    next();
  });
  app.use(express.static(path.join(ROOT, 'public')));

  app.use((err, req, res, _next) => {
    // Body parser errors (too large, bad JSON) are the sender's: say so, so Clik doesn't retry a 413.
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: err.type === 'entity.too.large' ? 'Too large' : 'Bad request' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });
  return app;
}

/** Finish a link (the query string Clik adds is never trusted: we read the session), then list everything on Clik. */
async function finishClikLink(tenant, req, origin) {
  const r = await clikPlatform.completeLink(tenant);
  if (r.status === 'completed' && r.business) {
    await audit.record({ tenantId: tenant.id, actor: { kind: 'system', name: 'clik' }, action: 'clik.linked', target: r.business });
    await db.run("UPDATE tenants SET clik_biz_status = 'active', clik_revoked_by = '', clik_biz_checked_at = now() WHERE id = ?", [tenant.id]);
    const fresh = await tenants.getTenant(tenant.id);
    clik.syncChanged(fresh.id, { all: true }); // logs its own errors
    // Sign in with Clik for buyers and staff, if the owner allowed it (identity:sign_in) and this Clik has it.
    if (!fresh.oidc_client_id && req) {
      const o = new URL(origin(req));
      const hosts = (await db.all('SELECT host FROM tenant_hosts WHERE tenant_id = ? AND verified', [tenant.id])).map((h) => `${o.protocol}//${h.host}${o.port ? `:${o.port}` : ''}/clik/auth/callback`);
      await clikPlatform.registerSignIn(fresh, [...new Set([`${origin(req)}/clik/auth/callback`, ...hosts])].slice(0, 10))
        .then(() => audit.record({ tenantId: tenant.id, actor: { kind: 'system', name: 'clik' }, action: 'clik.signin_setup', target: 'platform' }))
        .catch((e) => console.log(`Clik (${tenant.id}): Sign in with Clik not set up: ${e.message}`));
    }
  }
  return r;
}

/** An owner may approve on Clik and never come back through the return link: finish open links (a worker job, every minute). */
export async function finishOpenLinks() {
  if (!clikPlatform.available()) return;
  for (const t of await db.all("SELECT * FROM tenants WHERE clik_link_session <> ''").catch(() => [])) {
    await finishClikLink(t, null, null).catch((e) => console.error(`[clik platform] ${t.id}:`, e.message));
  }
}
