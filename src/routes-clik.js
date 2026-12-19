// Routes for the deep Clik integration (Phase 3): the company's link to Clik and its states, deal timelines,
// offers and chat for staff, notifications, Sign in with Clik for buyers and staff, the buyer's deal area
// with help, and Clik usage for the super-admin. See docs/clik-integration.md for the map to Clik's API.
import crypto from 'node:crypto';
import express from 'express';
import { db } from './db.js';
import * as clik from './clik.js';
import * as clikPlatform from './clik-platform.js';
import * as clikDeals from './clik-deals.js';
import * as oidc from './oidc.js';
import * as audit from './audit.js';
import * as tenants from './tenants.js';
import { syncDeal } from './clik-webhooks.js';
import { check as clikCheck } from './clik-check.js';
import { SalesError, logEvent } from './sales.js';

import { COOKIE, sha, cookies, startSession, sessionOf, accessSuspended } from './buyer-auth.js';


// Shown to a person whose Clik access is suspended. No reason: Clik shares none (identity decision ID-2).
export const SUSPENDED_WORDS = 'Sign-in with this Clik account is paused. Open the Clik app for help, then try again.';

/** The company's link to Clik, as one of: not_connected | waiting | connected | suspended | revoked. */
export function linkState(t) {
  const key = Boolean(t.clik_key_enc);
  const how = t.clik_link === 'platform' ? 'platform' : t.clik_link === 'manual_key' ? 'key' : '';
  let state = 'not_connected';
  if (t.clik_link_session) state = 'waiting';
  else if (key && t.clik_biz_status === 'suspended') state = 'suspended';
  else if (key && t.clik_biz_status === 'revoked') state = 'revoked';
  else if (key) state = 'connected';
  else if (t.clik_biz_status === 'revoked') state = 'revoked';
  const words = {
    not_connected: 'Not connected. Connect your business to Clik to list on Clik and run deals there.',
    waiting: 'Waiting for the owner to approve the link on Clik.',
    connected: how === 'platform' ? 'Connected through Kweli. Listings sync automatically.' : 'Connected with a pasted Clik key. Listings sync automatically.',
    suspended: 'Suspended on Clik. Listings and deals are paused until it is resumed.',
    revoked: t.clik_revoked_by === 'business' ? 'Disconnected by the owner on Clik. Connect again to resume.' : 'Disconnected. Connect again to resume.',
  };
  return { state, how, business: t.clik_business || '', words: words[state], checkedAt: t.clik_biz_checked_at || null, signIn: oidc.linked(t) };
}

export function mountClik(app, { wrap, limit, origin }) {
  // ---------------- the company's link ----------------
  app.get('/api/admin/clik/state', wrap(async (req) => {
    let t = req.tenant;
    // Clik sends no event when an owner disconnects or ops suspends: look, at most once a minute.
    const stale = !t.clik_biz_checked_at || Date.now() - new Date(t.clik_biz_checked_at).getTime() > 60e3;
    if (t.clik_link === 'platform' && stale) {
      await clikPlatform.refreshBusiness(t).catch((e) => console.error(`[clik] ${t.id}: business status check failed:`, e.message));
      t = await tenants.getTenant(t.id);
    }
    return { ...linkState(t), sync: clik.enabled(t) ? await clik.syncStatus(t) : null, platformAvailable: clikPlatform.available() };
  }));

  // Sign in with Clik for this company: register a client through the platform, or save one an owner made on Clik.
  app.post('/api/admin/clik/signin', wrap(async (req) => {
    const pasted = String(req.body?.clientId || '').trim();
    if (pasted) {
      if (!/^oc_(test|live)_[0-9a-f]{24}$/.test(pasted)) throw new SalesError('A Sign in with Clik client id starts with oc_test_ or oc_live_');
      // Identity rule ID-5: only a client of the Clik business this company is linked to (asked of Clik).
      await clikPlatform.checkSignInClient(req.tenant, pasted);
      await db.run('UPDATE tenants SET oidc_client_id = ?, oidc_redirects = ? WHERE id = ?', [pasted, JSON.stringify(await redirectUris(req)), req.tenant.id]);
    } else {
      await clikPlatform.registerSignIn(req.tenant, await redirectUris(req));
    }
    await audit.fromReq(req, 'clik.signin_setup', pasted ? 'pasted' : 'platform');
    return { ok: true, redirectUris: await redirectUris(req) };
  }));

  // ---------------- deals: timeline, chat, offers ----------------
  const kweliDeal = async (req) => {
    const d = await db.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [req.tenant.id, Number(req.params.id) || 0]);
    if (!d) throw new SalesError('Not found', 404);
    return d;
  };
  /** Read the deal from Clik now (keeps the snapshot and notifications current), or fall back to the last snapshot. */
  async function fresh(tenant, d) {
    if (!d.clik_deal) return { deal: null, live: false };
    if (clik.enabled(tenant)) {
      try {
        const deal = await clik.getDeal(tenant, d.clik_deal);
        await syncDeal(tenant, deal, '');
        return { deal, live: true };
      } catch (e) {
        return { deal: clikDeals.snapshotOf(d), live: false, error: e.message };
      }
    }
    return { deal: clikDeals.snapshotOf(d), live: false, error: 'Clik is not connected' };
  }

  app.get('/api/admin/deals/:id/clik', wrap(async (req) => {
    const d = await kweliDeal(req);
    if (!d.clik_deal) return { linked: false };
    const { deal, live, error } = await fresh(req.tenant, d);
    const entries = live ? await clik.dealTimeline(req.tenant, d.clik_deal).catch(() => null) : null;
    const events = await db.all("SELECT kind, note, created_at FROM events WHERE tenant_id = ? AND deal_id = ? AND kind IN ('clik','stage','created','support') ORDER BY id DESC LIMIT 40", [req.tenant.id, d.id]);
    let messages = [];
    let chatError = '';
    if (clik.enabled(req.tenant)) {
      try {
        messages = (await clik.listMessages(req.tenant, d.clik_deal, { limit: 50 })).data || [];
      } catch (e) {
        chatError = e.message;
      }
    }
    return { linked: true, live, error: error || '', clikDeal: d.clik_deal, timeline: clikDeals.timeline(deal, { side: 'business', events, entries }), messages: messages.reverse(), chatError };
  }));

  app.post('/api/admin/deals/:id/clik/messages', limit('clik-chat', 30, 60000), wrap(async (req) => {
    const d = await kweliDeal(req);
    if (!d.clik_deal) throw new SalesError('This deal is not on Clik');
    const text = String(req.body?.text || '').trim().slice(0, 4000);
    if (!text) throw new SalesError('Write a message');
    const m = await clik.postMessage(req.tenant, d.clik_deal, text);
    await logEvent(db, req.tenant.id, d.id, 'clik', `${req.user.name || req.user.email} replied on the Clik chat`);
    return m;
  }));

  // A file in the deal chat (an image or a PDF, up to 10 MB), passed straight on to Clik: Kweli keeps no copy.
  const CHAT_FILES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
  app.post('/api/admin/deals/:id/clik/attachments', limit('clik-chat', 30, 60000), express.raw({ type: () => true, limit: 10 * 1048576 }), wrap(async (req) => {
    const d = await kweliDeal(req);
    if (!d.clik_deal) throw new SalesError('This deal is not on Clik');
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!CHAT_FILES.includes(type)) throw new SalesError('Send an image (JPEG, PNG, WebP, GIF) or a PDF');
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new SalesError('The file is empty');
    const name = decodeURIComponent(String(req.headers['x-file-name'] || 'file')).replace(/[\u0000-\u001f\\/]/g, '').slice(0, 120) || 'file';
    const text = decodeURIComponent(String(req.headers['x-message'] || '')).trim().slice(0, 4000);
    const m = await clik.postAttachment(req.tenant, d.clik_deal, { text, name, type, bytes: req.body });
    await logEvent(db, req.tenant.id, d.id, 'clik', `${req.user.name || req.user.email} sent ${name} on the Clik chat`);
    return m;
  }));

  for (const action of ['send', 'withdraw']) {
    app.post(`/api/admin/deals/:id/clik/${action}`, wrap(async (req) => {
      const d = await kweliDeal(req);
      if (!d.clik_deal) throw new SalesError('This deal is not on Clik');
      const deal = await (action === 'send' ? clik.sendDeal : clik.withdrawDeal)(req.tenant, d.clik_deal);
      await syncDeal(req.tenant, deal, `Offer ${action === 'send' ? 'sent' : 'withdrawn'} on Clik by ${req.user.email}`);
      await audit.fromReq(req, `clik.deal_${action}`, d.clik_deal);
      return { timeline: clikDeals.timeline(deal) };
    }));
  }

  // What an offer can be made on: listings on Clik that are free, and customers who connected with Clik.
  app.get('/api/admin/clik/offer-options', wrap(async (req) => {
    const plots = await db.all(
      `SELECT pl.id, pl.number, pl.price, pl.rent_monthly, pl.nightly_rate, pl.clik_action, pl.size_label, p.name AS project
         FROM plots pl JOIN projects p ON p.tenant_id = pl.tenant_id AND p.id = pl.project_id
        WHERE pl.tenant_id = ? AND pl.clik_listing <> '' AND pl.status = 'available' ORDER BY p.name, pl.number`, [req.tenant.id]);
    const rows = await db.all(
      `SELECT clik_customer AS id, name, email FROM customers WHERE tenant_id = ? AND clik_customer <> ''
       UNION SELECT customer AS id, name, '' AS email FROM clik_customers WHERE tenant_id = ? AND status = 'completed' AND customer IS NOT NULL`, [req.tenant.id, req.tenant.id]);
    // Plus everyone connected to this business on Clik itself (not only through Kweli): Clik's own list.
    const onClik = clik.enabled(req.tenant) ? await clik.connectedCustomers(req.tenant).catch(() => []) : [];
    for (const c of onClik) if (!rows.some((r) => r.id === c.id)) rows.push({ id: c.id, name: c.name || c.phone || c.id, email: '' });
    // A buyer who disconnected from the business on Clik (customer.revoked) can't be offered a deal.
    const back = new Set(onClik.map((c) => c.id)); // connected again since
    const gone = new Set((await db.all("SELECT customer FROM clik_customers WHERE tenant_id = ? AND status = 'revoked'", [req.tenant.id])).map((r) => r.customer).filter((id) => !back.has(id)));
    const customers = [...new Map(rows.filter((c) => !gone.has(c.id)).map((c) => [c.id, c])).values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { plots, customers };
  }));

  // An offer to a connected customer: a draft deal on Clik that lands in the pipeline at once.
  app.post('/api/admin/clik/offers', wrap(async (req) => {
    const b = req.body || {};
    const plot = await db.get('SELECT id, number FROM plots WHERE tenant_id = ? AND id = ?', [req.tenant.id, String(b.plotId || '')]);
    if (!plot) throw new SalesError('Choose a plot or unit', 404);
    if (!/^cus_[0-9a-f]{24}$/.test(String(b.customer || ''))) throw new SalesError('Choose a customer who connected with Clik');
    const options = {};
    if (b.options?.start_date) options.start_date = String(b.options.start_date).slice(0, 10);
    if (b.options?.check_in) Object.assign(options, { check_in: String(b.options.check_in).slice(0, 10), check_out: String(b.options.check_out || '').slice(0, 10), guests: Number(b.options.guests) || 1 });
    const mode = ['fixed', 'review', 'propose', 'codraft'].includes(b.drafting_mode) ? b.drafting_mode : undefined;
    const deal = await clik.offerDeal(req.tenant, { plotId: plot.id, customer: b.customer, options, drafting_mode: mode });
    await syncDeal(req.tenant, deal, `Offer made in Kweli by ${req.user.email}${mode ? ` (${mode})` : ''}`);
    const k = await db.get('SELECT id, ref FROM deals WHERE tenant_id = ? AND clik_deal = ?', [req.tenant.id, deal.id]);
    await audit.fromReq(req, 'clik.offer', deal.id, { plot: plot.number, mode });
    return { deal: k, timeline: clikDeals.timeline(deal) };
  }));

  // ---------------- notifications (staff) ----------------
  app.get('/api/admin/notifications', wrap((req) => clikDeals.feed(req.tenant.id, { audience: 'staff', limit: 30 })));
  app.post('/api/admin/notifications/read', wrap(async (req) => {
    await clikDeals.markRead(req.tenant.id, { audience: 'staff', upTo: Number(req.body?.upTo) || null });
    return { ok: true };
  }));

  // ---------------- Sign in with Clik ----------------
  async function redirectUris(req) {
    const o = new URL(origin(req));
    const hosts = (await db.all('SELECT host FROM tenant_hosts WHERE tenant_id = ? AND verified ORDER BY host', [req.tenant.id])).map((h) => h.host);
    const port = o.port ? `:${o.port}` : '';
    return [...new Set([`${origin(req)}/clik/auth/callback`, ...hosts.map((h) => `${o.protocol}//${h}${port}/clik/auth/callback`)])].slice(0, 10);
  }
  const callbackFor = (req) => {
    const want = `${origin(req)}/clik/auth/callback`;
    const known = JSON.parse(req.tenant.oidc_redirects || '[]');
    return known.includes(want) ? want : known[0] || want;
  };

  app.get('/clik/auth/start', limit('clik-auth', 20, 60000), async (req, res) => {
    try {
      const purpose = req.query.for === 'staff' ? 'staff' : 'buyer';
      const url = await oidc.start(req.tenant, { purpose, redirectUri: callbackFor(req), returnTo: String(req.query.return || '') });
      // Tie the sign-in to this browser: the callback must come back to the browser that started it.
      res.setHeader('Set-Cookie', `kweli_oidc=${sha(new URL(url).searchParams.get('state'))}; Path=/clik/auth; HttpOnly; SameSite=Lax; Max-Age=600${req.secure ? '; Secure' : ''}`);
      res.redirect(303, url);
    } catch (e) {
      res.redirect(303, `${req.query.for === 'staff' ? '/admin.html' : '/account.html'}#error=${encodeURIComponent(e.message)}`);
    }
  });

  app.get('/clik/auth/callback', limit('clik-auth', 20, 60000), async (req, res) => {
    let purpose = 'buyer';
    try {
      if (!req.query.state || cookies(req).kweli_oidc !== sha(req.query.state)) throw new SalesError('This sign-in link has expired or was opened in another browser. Please try again.', 400);
      res.append('Set-Cookie', 'kweli_oidc=; Path=/clik/auth; HttpOnly; SameSite=Lax; Max-Age=0');
      const r = await oidc.finish(req.tenant, req.query);
      purpose = r.purpose;
      const c = r.claims;
      // Clik suspended this person's access (customer.access_suspended): no sign-in here until it is restored.
      if (await accessSuspended(req.tenant.id, c.sub)) throw new SalesError(SUSPENDED_WORDS, 403);
      if (r.purpose === 'staff') {
        // Staff: by the Clik id they used before, or by Clik's verified email the first time. Identity rule ID-5:
        // the email links only a staff account with no Clik link yet; an existing link is never overwritten.
        let u = await db.get('SELECT * FROM staff_users WHERE tenant_id = ? AND clik_sub = ?', [req.tenant.id, c.sub]);
        if (!u && c.email && c.email_verified) {
          const byEmail = await db.get('SELECT * FROM staff_users WHERE tenant_id = ? AND email = ?', [req.tenant.id, c.email.toLowerCase()]);
          if (byEmail?.clik_sub) throw new SalesError('Your staff account here is already linked to another Clik account. Sign in with your password, or ask an owner for help.', 403);
          if (byEmail) {
            // Only if it is still unlinked when we write (two sign-ins at once can't both take it).
            u = await db.get("UPDATE staff_users SET clik_sub = ? WHERE tenant_id = ? AND id = ? AND clik_sub = '' RETURNING *", [c.sub, req.tenant.id, byEmail.id]);
            if (!u) throw new SalesError('Your staff account here is already linked to another Clik account. Sign in with your password, or ask an owner for help.', 403);
            await audit.record({ tenantId: req.tenant.id, actor: { kind: 'staff', name: u.email }, action: 'staff.clik_linked', target: c.sub, detail: { via: 'verified email' }, ip: req.ip });
          }
        }
        if (!u) throw new SalesError('No staff account here matches your Clik email. Ask an owner to add you, or sign in with your password.', 403);
        const handoff = await tenants.issueToken(db, req.tenant.id, u.id, 'handoff');
        // Suspended while this sign-in was on its way (the event's work may have run before the link was written).
        if (await accessSuspended(req.tenant.id, c.sub)) {
          await db.run("UPDATE staff_users SET clik_sub = '', clik_hold = ? WHERE tenant_id = ? AND id = ?", [c.sub, req.tenant.id, u.id]);
          await db.run('DELETE FROM staff_sessions WHERE tenant_id = ? AND user_id = ?', [req.tenant.id, u.id]);
          throw new SalesError(SUSPENDED_WORDS, 403);
        }
        await audit.record({ tenantId: req.tenant.id, actor: { kind: 'staff', name: u.email }, action: 'staff.login', detail: { via: 'Sign in with Clik' }, ip: req.ip });
        return res.redirect(303, `/admin.html#handoff=${handoff}`);
      }
      // Buyer: the company's customer with this Clik id (made the first time), and a cookie session.
      let cust = await db.get("SELECT * FROM customers WHERE tenant_id = ? AND (clik_customer = ? OR phone = ?) ORDER BY id LIMIT 1", [req.tenant.id, c.sub, `clik:${c.sub}`]);
      if (!cust) {
        cust = await db.get('INSERT INTO customers (tenant_id, name, phone, email, clik_customer) VALUES (?, ?, ?, ?, ?) RETURNING *',
          [req.tenant.id, (c.name || 'Clik customer').slice(0, 120), `clik:${c.sub}`, (c.email || '').slice(0, 200), c.sub]);
      } else {
        await db.run("UPDATE customers SET clik_customer = ?, name = CASE WHEN ? <> '' THEN ? ELSE name END, email = CASE WHEN ? <> '' THEN ? ELSE email END WHERE tenant_id = ? AND id = ?",
          [c.sub, c.name, c.name.slice(0, 120), c.email, c.email.slice(0, 200), req.tenant.id, cust.id]);
      }
      await startSession(req, res, { customerId: cust.id, clikCustomer: c.sub });
      // Suspended while this sign-in was on its way: the session just made goes too.
      if (await accessSuspended(req.tenant.id, c.sub)) {
        await db.run('DELETE FROM buyer_sessions WHERE tenant_id = ? AND clik_customer = ?', [req.tenant.id, c.sub]);
        await db.run("UPDATE customers SET clik_customer = '' WHERE tenant_id = ? AND clik_customer = ?", [req.tenant.id, c.sub]);
        throw new SalesError(SUSPENDED_WORDS, 403);
      }
      return res.redirect(303, r.returnTo || '/account.html');
    } catch (e) {
      return res.redirect(303, `${purpose === 'staff' ? '/admin.html' : '/account.html'}#error=${encodeURIComponent(e.message)}`);
    }
  });

  // ---------------- the buyer's own area (signed in with Clik) ----------------
  // Cookie-authenticated writes take JSON only, so a form on another site (even a sibling subdomain) can't post them.
  app.use('/api/me', (req, res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) return res.status(415).json({ error: 'Send JSON' });
    next();
  });
  async function buyer(req) {
    if (!cookies(req)[COOKIE]) throw new SalesError('Please sign in', 401);
    const b = await sessionOf(req);
    if (!b) throw new SalesError('Please sign in again', 401);
    return b;
  }
  const buyerDeals = async (req, b) => db.all(
    `SELECT d.*, p.name AS project, p.location, p.kind, pl.number AS plot_number, pl.unit_type, pl.property_type, pl.rent_monthly, pl.nightly_rate, pl.tour
       FROM deals d JOIN projects p ON p.tenant_id = d.tenant_id AND p.id = d.project_id LEFT JOIN plots pl ON pl.tenant_id = d.tenant_id AND pl.id = d.plot_id
      WHERE d.tenant_id = ? AND d.customer_id IN (${b.customerIds.map(() => '?').join(',')}) ORDER BY d.updated_at DESC`, [req.tenant.id, ...b.customerIds]);
  const dealCard = (d) => ({
    ref: d.ref, project: d.project, location: d.location, kind: d.kind, plot: d.plot_number, unitType: d.unit_type, propertyType: d.property_type,
    tour: d.tour ? d.plot_id : '', stage: d.stage, onClik: Boolean(d.clik_deal), timeline: clikDeals.timeline(clikDeals.snapshotOf(d), { side: 'customer' }),
    rentMonthly: d.rent_monthly, nightlyRate: d.nightly_rate, price: d.price, updatedAt: d.updated_at,
  });

  app.get('/api/me', limit('me', 60, 60000), wrap(async (req) => {
    const b = await buyer(req);
    const c = await db.get('SELECT name, email FROM customers WHERE tenant_id = ? AND id = ?', [req.tenant.id, b.session.customer_id]);
    const deals = (await buyerDeals(req, b)).map(dealCard);
    return { customer: { name: c?.name || '', email: c?.email || '' }, deals, notifications: await clikDeals.feed(req.tenant.id, { audience: 'customer', customerIds: b.customerIds, limit: 20 }) };
  }));

  app.get('/api/me/deals/:ref', limit('me', 60, 60000), wrap(async (req) => {
    const b = await buyer(req);
    const d = (await buyerDeals(req, b)).find((x) => x.ref === String(req.params.ref).toUpperCase());
    if (!d) throw new SalesError('Not found', 404);
    let messages = [];
    let deal = clikDeals.snapshotOf(d);
    let entries = null;
    if (d.clik_deal && clik.enabled(req.tenant)) {
      deal = (await fresh(req.tenant, d)).deal;
      entries = await clik.dealTimeline(req.tenant, d.clik_deal).catch(() => null);
      messages = ((await clik.listMessages(req.tenant, d.clik_deal, { limit: 50 }).catch(() => ({ data: [] }))).data || []).reverse();
    }
    const card = dealCard(d);
    card.timeline = clikDeals.timeline(deal, { side: 'customer', entries });
    const help = await db.all("SELECT note, created_at FROM events WHERE tenant_id = ? AND deal_id = ? AND kind = 'support' ORDER BY id DESC LIMIT 10", [req.tenant.id, d.id]);
    // Messages are the deal's Clik chat. The buyer replies in Clik (the API posts only as the company).
    return { ...card, messages: messages.map((m) => ({ id: m.id, from: m.from, text: m.text, attachment: m.attachment, createdAt: m.created_at, via: m.via_api ? 'Kweli' : '' })), help };
  }));

  // Help with a deal: the question reaches the company's staff (notification and the deal's history); they answer in the chat.
  app.post('/api/me/deals/:ref/help', limit('help', 6, 60000), wrap(async (req) => {
    const b = await buyer(req);
    const d = (await buyerDeals(req, b)).find((x) => x.ref === String(req.params.ref).toUpperCase());
    if (!d) throw new SalesError('Not found', 404);
    const topic = ['payment', 'documents', 'visit', 'terms', 'other'].includes(req.body?.topic) ? req.body.topic : 'other';
    const text = String(req.body?.text || '').trim().slice(0, 1000);
    if (text.length < 3) throw new SalesError('Tell us what you need help with');
    await logEvent(db, req.tenant.id, d.id, 'support', `[${topic}] ${text}`);
    await clikDeals.notify(db, { tenantId: req.tenant.id, audience: 'staff', dealId: d.id, customerId: d.customer_id, kind: 'support', title: `Help asked on ${d.plot_number || d.ref} (${topic})`, body: text });
    return { ok: true };
  }));

  // Homes the buyer saved (from a walk-through or the map), on their account page.
  app.get('/api/me/saved', limit('me', 60, 60000), wrap(async (req) => {
    const b = await buyer(req);
    return db.all(`SELECT pl.id, pl.number, pl.unit_type, pl.size_label, pl.price, pl.rent_monthly, pl.nightly_rate, pl.status, pl.tour, p.id AS project_id, p.name AS project, p.location
      FROM saved_homes s JOIN plots pl ON pl.tenant_id = s.tenant_id AND pl.id = s.plot_id JOIN projects p ON p.tenant_id = pl.tenant_id AND p.id = pl.project_id
      WHERE s.tenant_id = ? AND s.customer_id IN (${b.customerIds.map(() => '?').join(',')}) ORDER BY s.created_at DESC LIMIT 100`, [req.tenant.id, ...b.customerIds]);
  }));
  app.post('/api/me/saved', limit('me-save', 30, 60000), wrap(async (req) => {
    const b = await buyer(req);
    const plot = await db.get('SELECT id, project_id, number FROM plots WHERE tenant_id = ? AND id = ?', [req.tenant.id, String(req.body?.unit || '')]);
    if (!plot) throw new SalesError('Listing not found', 404);
    if (req.body?.saved === false) {
      await db.run(`DELETE FROM saved_homes WHERE tenant_id = ? AND plot_id = ? AND customer_id IN (${b.customerIds.map(() => '?').join(',')})`, [req.tenant.id, plot.id, ...b.customerIds]);
      return { saved: false };
    }
    const n = await db.get('SELECT count(*)::int AS n FROM saved_homes WHERE tenant_id = ? AND customer_id = ?', [req.tenant.id, b.customerId]);
    if (n.n >= 100) throw new SalesError('You have saved 100 homes: remove some first');
    const fresh = await db.get('INSERT INTO saved_homes (tenant_id, customer_id, plot_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING plot_id', [req.tenant.id, b.customerId, plot.id]);
    // Saving is a strong sign of interest: the buyer's lead says so (when they agreed to be contacted).
    const c = await db.get('SELECT consent_at FROM customers WHERE tenant_id = ? AND id = ?', [req.tenant.id, b.customerId]);
    if (fresh && c?.consent_at) {
      const lead = await db.get(`SELECT id FROM deals WHERE tenant_id = ? AND customer_id = ? AND project_id = ? AND stage IN ('enquiry','visit_booked','visited') ORDER BY id DESC LIMIT 1`, [req.tenant.id, b.customerId, plot.project_id]);
      if (lead) await logEvent(db, req.tenant.id, lead.id, 'saved', `Saved ${plot.number} to their account`);
    }
    return { saved: true };
  }));

  app.post('/api/me/notifications/read', wrap(async (req) => {
    const b = await buyer(req);
    await clikDeals.markRead(req.tenant.id, { audience: 'customer', customerIds: b.customerIds, upTo: Number(req.body?.upTo) || null });
    return { ok: true };
  }));
  app.post('/api/me/logout', wrap(async (req, res) => {
    const token = cookies(req)[COOKIE];
    if (token) await db.run('DELETE FROM buyer_sessions WHERE token_hash = ?', [sha(token)]);
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  }));
}

/** Super-admin: Clik usage per company (#691), joined to Kweli's own companies. */
export function mountSuperClik(app, { wrap }) {
  // What the Clik at CLIK_URL can do for Kweli now, feature by feature (read-only probes; no key is returned).
  app.get('/api/super/clik/check', wrap(async () => {
    const t = (await db.all("SELECT * FROM tenants WHERE status = 'active' AND clik_key_enc <> '' ORDER BY created_at")).find((x) => clik.enabled(x));
    return clikCheck({ businessKey: t ? clik.keyFor(t) : '' });
  }));
  app.get('/api/super/clik/usage', wrap(async (req) => {
    if (!clikPlatform.available()) return { available: false, reason: 'Set CLIK_PLATFORM_KEY to read usage from Clik.' };
    let u;
    try {
      const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : undefined);
      u = await clikPlatform.usage({ from: day(req.query.from), to: day(req.query.to) });
    } catch (e) {
      return { available: false, reason: e.status === 404 ? 'This Clik has no usage API yet (Clik PR #691).' : e.message };
    }
    const names = new Map((await db.all('SELECT id, name, clik_business FROM tenants')).map((t) => [t.id, t]));
    return { available: true, period: u.period, totals: u.totals, businesses: u.businesses.map((b) => ({ ...b, tenant: names.get(b.external_id)?.name || '', kweli: Boolean(names.get(b.external_id)) })) };
  }));
}
