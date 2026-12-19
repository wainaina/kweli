// Clik sandbox simulator: a local stand-in for Clik's partner API, for tests and for demos on one machine.
//
// It follows the shapes of Clik's partner API as of v0-clik master (#686 platforms, #687/#690 property
// sales, #688 co-branding) and the open PRs #691 (metering) and #692 (Sign in with Clik). See
// docs/clik-integration.md for the map. Everything is test mode (livemode: false); no money exists here.
//
// What it has, beyond the API:
//   - the pages a person sees on Clik: approve a platform link, Commit/Book with Clik, Connect with Clik,
//     the Sign in with Clik consent screen, and a customer's deal page (with chat);
//   - a console at /sim to play the other side of a deal: approve terms, enact, pass stages, record the
//     official search, mark payments, chat as the customer, propose a change;
//   - signed platform webhooks to a URL (Clik-Signature, with the business tag), like Clik sends.
//
// Live Clik differs where the simulator is ahead of it: OIDC and metering are unmerged PRs, and on live Clik
// `staged_money_enabled` is off, so deals stay drafts. The simulator's `stagedMoney` switch (off by default)
// lets a demo show the whole lifecycle; payments it marks are pretend, and Kweli only displays them.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { page, esc } from './pages.js';

const hex = (n) => crypto.randomBytes(n).toString('hex');
const now = () => new Date().toISOString();
const day = (d, n) => new Date(new Date(d).getTime() + n * 864e5).toISOString().slice(0, 10);
const b64url = (b) => Buffer.from(b).toString('base64url');

/** Test people who can sign in on the simulator (Clik's test customers). */
export const PEOPLE = [
  { pid: 'p1', name: 'Wanjiru Kamau (test)', email: 'wanjiru@example.test', phone: '+254700000101' },
  { pid: 'p2', name: 'Otieno Odhiambo (test)', email: 'otieno@example.test', phone: '+254700000102' },
  { pid: 'p3', name: 'Amina Hassan (test)', email: 'amina@example.test', phone: '+254700000103' },
  { pid: 'p4', name: 'Kiprop Chebet (test)', email: 'kiprop@example.test', phone: '+254700000104' },
  // Staff at the demo companies, so Sign in with Clik works for staff too.
  { pid: 's1', name: 'Njeri Mwangi (test)', email: 'njeri@mlima.test', phone: '+254700000201' },
  { pid: 's2', name: 'Baraka Mutua (test)', email: 'baraka@savanna.test', phone: '+254700000202' },
];

// Deal templates: stage keys and payment legs as Clik's templates define them (lib/listings/*-template.ts).
// Clik's partner JSON gives only stage keys and statuses; the labels here are the simulator's own.
const TEMPLATE = { land_sale: 'land_sale_ke_v1', property_sale: 'property_sale_ke_v1', long_rental: 'lease_ke_v1', short_stay: 'short_stay_v1' };
function buildMoney(listing, options) {
  const price = Number(listing.price?.amount ?? listing.price ?? 0);
  const cls = listing.listing_class;
  const leg = (key, label, kind, amount, extra = {}) => ({ key, label, kind, amount: Math.round(amount), currency: 'KES', due_at: null, due_stage: null, status: 'not_started', paid_via: null, paid_at: null, ...extra });
  if (cls === 'land_sale') {
    const dep = price * 0.1;
    const inst = (price - dep) / 3;
    return { stages: ['reservation', 'land_search', 'sale_agreement', 'installments', 'lcb_consent', 'transfer'],
      payments: [leg('deposit', 'Deposit', 'deposit', dep, { due_stage: 'reservation' }), ...[1, 2, 3].map((i) => leg(`inst_${i}`, `Instalment ${i}`, 'installment', inst, { due_stage: 'installments' }))] };
  }
  if (cls === 'property_sale') {
    return { stages: ['title_search', 'sale_agreement', 'deposit', 'completion'],
      payments: [leg('deposit', 'Deposit', 'deposit', price * 0.1, { due_stage: 'deposit' }), leg('balance', 'Balance', 'balance', price * 0.9, { due_stage: 'completion' })] };
  }
  if (cls === 'long_rental') {
    const a = listing.attributes || {};
    const n = Math.min(12, Number(a.min_term_months || 12));
    const start = options?.start_date || day(now(), 7);
    return { stages: ['move_in', 'rent', 'move_out'],
      payments: [leg('deposit', 'Deposit', 'deposit', Number(a.deposit_amount || price * 2), { due_stage: 'move_in', channel: 'outside' }),
        ...Array.from({ length: n }, (_, i) => leg(`rent_${i + 1}`, `Rent, month ${i + 1}`, 'installment', price, { due_stage: i === 0 ? 'move_in' : 'rent', due_at: day(start, 30 * i) }))] };
  }
  const nights = Math.max(1, Math.round((Date.parse(options?.check_out) - Date.parse(options?.check_in)) / 864e5) || 1);
  return { stages: ['booking', 'stay'], payments: [leg('booking', 'Booking', 'per_unit', nights * price, { due_stage: 'booking' })], nights };
}

export async function startClikSim({ port = 0, host = '127.0.0.1', publicUrl = '', webhook = null, stagedMoney = false, propertySale = false, stateFile = '', localWebhooks = false } = {}) {
  const state = {
    platformKey: 'clik_test_platformkey_' + hex(8),
    platformName: 'Kweli',
    platformScopes: ['platform:manage', 'webhooks:manage'], // like Kweli's key on live Clik
    propertySale,
    stagedMoney,
    sessions: new Map(),     // pls_ → link session
    businesses: new Map(),   // biz_ → { id, external_id, name, status, key, scopes, connected_at, revoked_by }
    keys: new Map(),         // business key → biz_
    listings: new Map(),     // `${biz}:${external_id}` → listing
    deals: new Map(),        // deal_ → { business, view, thread }
    customers: new Map(),    // cus_ → { id, business, pid, status, shared_fields, connected_at }
    connects: new Map(),     // cs_ → connect session
    messages: new Map(),     // thread (`${biz}:${cus}`) → [message]
    clients: new Map(),      // oc_test_ → sign-in client
    codes: new Map(),        // clik_ac_ → { client, cus, redirect_uri, challenge, nonce, scope, exp }
    tokens: new Map(),       // clik_at_ → { client, cus, scope, exp }
    refreshTokens: new Map(), // clik_rt_ → { client, cus, revoked }
    unknownEvents: new Set(), // event types this Clik doesn't know yet (an older Clik refuses them: unknown_events)
    suspended: new Set(),    // people (pid) whose Clik access is suspended (identity ID-2): no sign-in anywhere
    endpoints: new Map(),    // we_ → webhook endpoint registered by API (#694): { id, url, events, secret, connect? }
    events: [],              // sent webhook events (newest last)
    calls: [],
  };
  if (stateFile && fs.existsSync(stateFile)) restore(state, JSON.parse(fs.readFileSync(stateFile, 'utf8')));
  let saveTimer;
  const save = () => {
    if (!stateFile) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => fs.writeFileSync(stateFile, JSON.stringify(dump(state))), 200);
  };
  const signing = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...signing.publicKey.export({ format: 'jwk' }), use: 'sig', alg: 'ES256' };
  jwk.kid = b64url(crypto.createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest());

  let base = publicUrl;
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const err = (res, status, type, message, extra = {}) => json(res, status, { error: { type, message, ...extra } });
  const html = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
    res.end(body);
  };
  const redirect = (res, to) => {
    res.writeHead(303, { Location: to });
    res.end();
  };

  // ---------------- business records ----------------
  const bizView = (b) => ({ id: b.id, object: 'platform_business', external_id: b.external_id, name: b.name, status: b.status, livemode: false,
    scopes: b.scopes, verified: false, key: b.key ? { prefix: b.key.slice(0, 18), status: 'active', created_at: b.connected_at, last_used_at: b.last_used_at || null } : null,
    connected_at: b.connected_at, suspended_at: b.suspended_at || null, revoked_at: b.revoked_at || null, revoked_by: b.revoked_by || null });
  const newKey = (biz) => {
    const k = 'clik_test_' + hex(24);
    for (const [old, b] of state.keys) if (b === biz) state.keys.delete(old);
    state.keys.set(k, biz);
    state.businesses.get(biz).key = k;
    save();
    return k;
  };
  const person = (pid) => PEOPLE.find((p) => p.pid === pid);
  /** The per-business customer id for a person, connecting them if they aren't yet. */
  function customerFor(biz, pid, fields = ['name', 'email', 'phone']) {
    let c = [...state.customers.values()].find((x) => x.business === biz && x.pid === pid);
    if (!c) {
      c = { id: 'cus_' + hex(12), business: biz, pid, status: 'active', shared_fields: fields, connected_at: now() };
      state.customers.set(c.id, c);
      emit(biz, 'customer.connected', { object: 'customer', id: c.id, status: 'active', shared_fields: c.shared_fields });
    } else {
      const was = c.status;
      const before = c.shared_fields.join();
      c.status = 'active';
      c.shared_fields = [...new Set([...c.shared_fields, ...fields])];
      if (was !== 'active') emit(biz, 'customer.connected', { object: 'customer', id: c.id, status: 'active', shared_fields: c.shared_fields });
      else if (before !== c.shared_fields.join()) emit(biz, 'customer.updated', { object: 'customer', id: c.id, status: 'active', shared_fields: c.shared_fields, changed_fields: fields });
    }
    save();
    return c;
  }
  /** The customer disconnects from the business on Clik. */
  function revokeCustomer(id) {
    const c = state.customers.get(id);
    if (!c || c.status !== 'active') return;
    Object.assign(c, { status: 'revoked', revoked_at: now() });
    emit(c.business, 'customer.revoked', { object: 'customer', id: c.id, status: 'revoked' });
    save();
  }
  /** Identity ID-2: a person's Clik access is suspended (frozen) or restored. Every business they are a customer
   *  of gets customer.access_suspended / customer.access_restored with only the customer id, no reason. */
  function setPersonAccess(pid, suspended) {
    if (suspended) state.suspended.add(pid);
    else state.suspended.delete(pid);
    for (const c of state.customers.values()) {
      if (c.pid !== pid) continue;
      if (suspended) for (const [k, v] of state.refreshTokens) if (v.cus === c.id) v.revoked = true; // a freeze revokes their tokens
      emit(c.business, suspended ? 'customer.access_suspended' : 'customer.access_restored', { object: 'customer', id: c.id });
    }
    save();
  }
  const customerView = (c) => {
    if (c.status !== 'active') return { object: 'customer', id: c.id, livemode: false, status: 'revoked', connected_at: c.connected_at, revoked_at: c.revoked_at };
    const p = person(c.pid) || {};
    const out = { object: 'customer', id: c.id, livemode: false, status: 'active', connected_at: c.connected_at, shared_fields: c.shared_fields };
    if (c.shared_fields.includes('name')) out.name = p.name;
    if (c.shared_fields.includes('email')) out.email = p.email;
    if (c.shared_fields.includes('phone')) out.phone = p.phone;
    return out;
  };

  // ---------------- webhooks (platform deliveries carry the business tag) ----------------
  // Like Clik (0571, 0598, 0592): a linked business's event reaches the platform only if the link grants a
  // scope for that family; chat text only with chat:read. platform.business.updated (biz = null) is the
  // platform's own and carries no `business` tag.
  const FAMILY = [['customer.', ['customers:read']], ['listing.', ['listings:read', 'listings:write']], ['deal.', ['deals:read', 'deals:write']],
    ['payment.', ['deals:read', 'deals:write']], ['chat.', ['chat:read', 'chat:write']]];
  function emit(biz, type, data) {
    const ev = { id: 'evt_' + hex(12), type, livemode: false, ...(biz && { business: biz }), occurred_at: now(), data: { ...data } };
    if (data.object === 'deal') ev.data.resource_url = `${base}/api/v1/deals/${data.id}`;
    if (data.object === 'listing') ev.data.resource_url = `${base}/api/v1/listings/${data.id}`;
    if (data.object === 'platform_business') ev.data.resource_url = `${base}/api/v1/platform/businesses/${data.id}`;
    state.events.push(ev);
    if (state.events.length > 500) state.events.shift();
    const link = biz ? state.businesses.get(biz) : null;
    const grants = (t) => !link || (FAMILY.find(([f]) => t.startsWith(f))?.[1] || []).some((s) => link.scopes?.includes(s));
    if (!grants(type)) return ev;
    let out = ev;
    if (type === 'chat.message.created') {
      const { message, ...thin } = ev.data;
      out = link?.scopes?.includes('chat:read') && message ? ev : { ...ev, data: thin };
    }
    if (webhook?.url) deliver(out, 1, webhook);
    for (const e of state.endpoints.values()) if (e.events.includes(type)) deliver(out, 1, e);
    return ev;
  }
  /** platform.business.updated (#699): a link was made, suspended, resumed or revoked. */
  const businessChanged = (b, action, changedBy = 'platform') =>
    emit(null, 'platform.business.updated', { object: 'platform_business', id: b.id, business: b.id, external_id: b.external_id, status: b.status, revoked_by: b.revoked_by || null, changed_by: changedBy, action });
  function deliver(ev, attempt, target) {
    const body = JSON.stringify(ev);
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${crypto.createHmac('sha256', target.secret).update(`${t}.${body}`).digest('hex')}`;
    const u = new URL(target.url);
    const req = http.request({ host: target.connect || u.hostname, port: u.port || 80, method: 'POST', path: u.pathname,
      headers: { Host: u.host, 'Content-Type': 'application/json', 'X-Clik-Event': ev.type, 'Clik-Signature': sig, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      ev.delivered = res.statusCode;
      if (res.statusCode >= 500 && attempt < 5) setTimeout(() => deliver(ev, attempt + 1, target), 1000 * 2 ** attempt);
    });
    req.on('error', () => attempt < 5 && setTimeout(() => deliver(ev, attempt + 1, target), 1000 * 2 ** attempt));
    req.end(body);
  }

  // ---------------- deals ----------------
  function createDeal(biz, listing, cus, { via = 'customer', options = {} } = {}) {
    const stay = listing.listing_class === 'short_stay';
    const existing = [...state.deals.values()].find((d) => d.business === biz && d.view.listing === listing.id && d.view.customer === cus
      && (!stay || (d.view.booking?.check_in === options.check_in && d.view.booking?.check_out === options.check_out)));
    if (existing) return { deal: existing, created: false };
    const money = buildMoney(listing, options);
    const id = 'deal_' + hex(12);
    const [sideA, sideB] = { land_sale: ['buyer', 'seller'], property_sale: ['buyer', 'seller'], long_rental: ['tenant', 'landlord'], short_stay: ['guest', 'host'] }[listing.listing_class];
    const view = {
      id, object: 'deal', template: TEMPLATE[listing.listing_class], listing: listing.id, listing_external_id: listing.external_id, customer: cus,
      state: 'draft', terms_version: 1, terms_status: 'draft', ready_to_send: state.stagedMoney,
      price: { amount: Number(listing.price?.amount ?? listing.price ?? 0), currency: 'KES' },
      stages: money.stages.map((key) => ({ key, status: 'not_started', opened_at: null, completed_at: null })),
      payments: money.payments, totals: { paid: 0, due_now: 0 }, documents: [], livemode: false, created_at: now(), created_via: via, withdrawn_at: null,
      approvals: { status: 'not_sent', parties: [{ role: sideB, side: 'business', approved: false, approved_at: null }, { role: sideA, side: 'customer', approved: false, approved_at: null }] },
      booking: stay ? { check_in: options.check_in, check_out: options.check_out, nights: money.nights, guests: Number(options.guests || 1), held: true } : undefined,
      deposit_return: listing.listing_class === 'long_rental' ? null : undefined,
    };
    const d = { business: biz, view, thread: `${biz}:${cus}` };
    log(d, 'deal.created', via === 'api' ? 'business' : 'customer');
    state.deals.set(id, d);
    emit(biz, 'deal.created', { object: 'deal', id, listing: listing.id, customer: cus });
    save();
    return { deal: d, created: true };
  }
  const listingOf = (d) => [...state.listings.values()].find((l) => l.id === d.view.listing);
  const totals = (v) => {
    v.totals = {
      paid: v.payments.filter((p) => ['held', 'released', 'paid_through', 'confirmed'].includes(p.status)).reduce((s, p) => s + p.amount, 0),
      due_now: v.payments.filter((p) => p.status === 'due').reduce((s, p) => s + p.amount, 0),
    };
  };
  function updated(d, reason) {
    totals(d.view);
    emit(d.business, 'deal.updated', { object: 'deal', id: d.view.id, reason });
    save();
  }
  /** Clik's deal timeline (#696, GET /api/v1/deals/:id/timeline): what happened, oldest first. */
  function log(d, kind, side, extra = {}) {
    (d.log ||= []).push({ id: 'tle_' + hex(12), object: 'timeline_entry', at: now(), kind, actor: { side }, ...extra });
  }
  const payView = (p) => ({ key: p.key, label: p.label, kind: p.kind, status: p.status, amount: p.amount, currency: p.currency, paid_via: p.paid_via });
  const docView = (x) => ({ id: x.id, type: x.type, title: x.title, sha256: x.sha256 });
  function openStage(d, i) {
    const v = d.view;
    const s = v.stages[i];
    if (!s) return;
    s.status = 'open';
    s.opened_at = now();
    log(d, 'stage.opened', 'clik', { stage: { key: s.key, status: 'open', opened_at: s.opened_at, completed_at: null } });
    for (const p of v.payments.filter((x) => x.due_stage === s.key && x.status === 'pending')) {
      p.status = 'due';
      p.due_at ||= day(now(), 7);
      emit(d.business, 'payment.due', { object: 'deal_payment', deal: v.id, payment: p.key, amount: p.amount, currency: p.currency, paid_via: null });
    }
  }
  /** Sim actions on a deal: the customer's side, the business owner in Clik, and time passing. */
  const actions = {
    // The customer (or the business, in Clik) approves the current terms; both approved → agreed → enacted.
    approve(d, { side = 'customer' } = {}) {
      const v = d.view;
      if (['active', 'completed', 'cancelled', 'withdrawn'].includes(v.state)) return 'already running';
      if (v.approvals.status === 'not_sent') v.approvals.status = 'open';
      const p = v.approvals.parties.find((x) => x.side === side);
      p.approved = true;
      p.approved_at = now();
      log(d, 'terms.approved', side, { terms: { version: v.terms_version } });
      v.state = 'in_review';
      v.terms_status = 'under_consensus';
      if (v.approvals.parties.every((x) => x.approved)) {
        v.approvals.status = 'agreed';
        v.terms_status = 'agreed';
        v.state = 'agreed';
        log(d, 'terms.agreed', 'clik', { terms: { version: v.terms_version } });
        updated(d, 'terms');
        if (!state.stagedMoney) return 'agreed (staged money is off, so it can not run)';
        v.state = 'active';
        log(d, 'deal.started', 'clik');
        for (const pay of v.payments) pay.status = 'pending';
        openStage(d, 0);
        updated(d, 'deal');
        return 'enacted';
      }
      updated(d, 'terms');
      return 'approved';
    },
    // A change proposed in Clik's negotiation: a new terms version every party approves again.
    propose(d, { price, by = 'customer' } = {}) {
      const v = d.view;
      if (!['draft', 'in_review', 'agreed'].includes(v.state)) return 'terms are locked once the deal runs';
      v.terms_version += 1;
      log(d, 'terms.version', by === 'customer' ? 'customer' : 'business', { terms: { version: v.terms_version } });
      log(d, 'terms.proposed', by === 'customer' ? 'customer' : 'business', { terms: { version: v.terms_version } });
      v.terms_status = 'proposed';
      v.state = 'in_review';
      v.approvals.status = 'open';
      for (const p of v.approvals.parties) Object.assign(p, { approved: p.side === (by === 'customer' ? 'customer' : 'business'), approved_at: p.side === (by === 'customer' ? 'customer' : 'business') ? now() : null });
      if (price) {
        const old = v.price.amount;
        v.price.amount = Math.round(Number(price));
        for (const p of v.payments) p.amount = Math.round((p.amount * v.price.amount) / old);
      }
      updated(d, 'terms');
      return `terms v${v.terms_version} proposed`;
    },
    // The official search is recorded (by the seller or a provider) and confirmed clear.
    search(d) {
      const v = d.view;
      const l = listingOf(d);
      v.documents = v.documents.filter((x) => x.type !== 'official_search');
      v.documents.push({ id: crypto.randomUUID(), type: 'official_search', title: 'Official land search', sha256: hex(32), added_at: now(), outcome: 'clear',
        searched_on: now().slice(0, 10), recorded_by: 'provider', confirmed_by: 'buyer', confirmed_at: now(), subject: `LR ${l?.lr_number || ''}`.trim() });
      log(d, 'document.added', 'business', { document: docView(v.documents.at(-1)) });
      log(d, 'gate.satisfied', 'customer', { gate: { kind: 'official_search', stage: v.stages.find((s) => s.status === 'open')?.key || null } });
      updated(d, 'document');
      return 'official search recorded: clear';
    },
    pay(d, { leg } = {}) {
      const v = d.view;
      const p = v.payments.find((x) => x.key === leg) || v.payments.find((x) => x.status === 'due');
      if (!p) return 'nothing due';
      p.status = p.channel === 'outside' ? 'confirmed' : 'held';
      p.paid_via = p.channel === 'outside' ? 'outside' : 'in_app';
      p.paid_at = now();
      log(d, 'payment.paid', 'customer', { payment: payView(p) });
      emit(d.business, 'payment.paid', { object: 'deal_payment', deal: v.id, payment: p.key, amount: p.amount, currency: p.currency, paid_via: p.paid_via });
      updated(d, 'payment');
      return `${p.label} paid (pretend)`;
    },
    document(d, { title = 'Signed sale agreement', type = 'contract' } = {}) {
      d.view.documents.push({ id: crypto.randomUUID(), type, title, sha256: hex(32), added_at: now() });
      log(d, 'document.added', 'business', { document: docView(d.view.documents.at(-1)) });
      updated(d, 'document'); // #696: deal.updated with reason document
      return `${title} added`;
    },
    // Complete the open stage: its payments are paid and its search is done first, as the gates need.
    advance(d) {
      const v = d.view;
      if (v.state !== 'active') return 'the deal is not running';
      const i = v.stages.findIndex((s) => s.status === 'open');
      if (i < 0) return 'no open stage';
      const s = v.stages[i];
      if (/search/.test(s.key) && !v.documents.some((x) => x.type === 'official_search')) actions.search(d);
      for (const p of v.payments.filter((x) => x.due_stage === s.key && !['held', 'confirmed', 'released', 'paid_through'].includes(x.status))) actions.pay(d, { leg: p.key });
      s.status = 'complete';
      s.completed_at = now();
      log(d, 'stage.completed', 'clik', { stage: { key: s.key, status: 'complete', opened_at: s.opened_at, completed_at: s.completed_at } });
      for (const p of v.payments.filter((x) => x.status === 'held')) {
        p.status = 'released';
        log(d, 'payment.released', 'clik', { payment: payView(p) });
        emit(d.business, 'payment.released', { object: 'deal_payment', deal: v.id, payment: p.key, amount: p.amount, currency: p.currency, paid_via: p.paid_via });
      }
      if (i + 1 < v.stages.length) {
        openStage(d, i + 1);
        updated(d, 'stage');
        return `${s.key} complete; ${v.stages[i + 1].key} open`;
      }
      v.state = 'completed';
      log(d, 'deal.completed', 'clik');
      updated(d, 'stage');
      const l = listingOf(d);
      if (l && ['land_sale', 'property_sale'].includes(l.listing_class)) {
        l.status = 'sold';
        l.kept_sold = true;
        emit(d.business, 'listing.updated', { object: 'listing', id: l.id, external_id: l.external_id, status: 'sold' });
      }
      return 'deal completed';
    },
    cancel(d) {
      const v = d.view;
      if (['agreed', 'active'].includes(v.state)) v.state = 'cancelled';
      else {
        v.state = 'withdrawn';
        v.withdrawn_at = now();
      }
      updated(d, 'deal');
      return v.state;
    },
    message(d, { text = '', from = 'customer' } = {}) {
      return postMessage(d, { text, from }).id;
    },
  };
  function postMessage(d, { text, from, via_api = false, attachment = null }) {
    const list = state.messages.get(d.thread) || [];
    const m = { id: 'msg_' + hex(16), object: 'message', from, via_api, type: attachment ? 'attachment' : 'text', text: text || null, attachment, created_at: now() };
    if (via_api) m.via = `${state.platformName} (platform)`;
    list.push(m);
    state.messages.set(d.thread, list);
    // Clik sends one event per deal linked to the thread (known Clik behaviour).
    for (const x of state.deals.values()) if (x.thread === d.thread) emit(x.business, 'chat.message.created', { object: 'message', id: m.id, deal: x.view.id, from, resource_url: `${base}/api/v1/deals/${x.view.id}/messages`, message: m });
    save();
    return m;
  }

  // ---------------- usage (#691) ----------------
  function usageRow(b, from, to) {
    const ls = [...state.listings.entries()].filter(([k]) => k.startsWith(b.id + ':')).map(([, l]) => l);
    const ds = [...state.deals.values()].filter((d) => d.business === b.id);
    const inPeriod = (t) => t && t.slice(0, 10) >= from && t.slice(0, 10) <= to;
    const byClass = { land_sale: 0, property_sale: 0, long_rental: 0, short_stay: 0 };
    for (const l of ls) if (['available', 'reserved'].includes(l.status || 'available')) byClass[l.listing_class]++;
    return { business: b.id, external_id: b.external_id, status: b.status, withheld: [],
      listings_active: b.status === 'revoked' ? null : Object.values(byClass).reduce((a, c) => a + c, 0), listings_by_class: byClass,
      deals_started: ds.filter((d) => inPeriod(d.view.created_at)).length,
      deals_enacted: ds.filter((d) => ['active', 'completed'].includes(d.view.state) && inPeriod(d.view.stages[0]?.opened_at)).length,
      deals_completed: ds.filter((d) => d.view.state === 'completed' && inPeriod(d.view.stages.at(-1)?.completed_at)).length };
  }
  function period(q) {
    const m = now().slice(0, 7);
    const from = q.get('from') || `${(q.get('to') || m).slice(0, 7)}-01`;
    const end = (ym) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).toISOString().slice(0, 10);
    const to = q.get('to') || end(from.slice(0, 7));
    return { from, to, timezone: 'Africa/Nairobi' };
  }

  // ---------------- OIDC (#692) ----------------
  function idToken(client, cus, nonce, accessToken) {
    const head = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: jwk.kid }));
    const t = Math.floor(Date.now() / 1000);
    const atHash = b64url(crypto.createHash('sha256').update(accessToken).digest().subarray(0, 16));
    const body = b64url(JSON.stringify({ iss: base, aud: client, sub: cus, iat: t, exp: t + 600, at_hash: atHash, ...(nonce && { nonce }) }));
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: signing.privateKey, dsaEncoding: 'ieee-p1363' });
    return `${head}.${body}.${b64url(sig)}`;
  }
  const claims = (cus, scope) => {
    const c = state.customers.get(cus);
    const p = person(c.pid);
    const out = { sub: cus };
    const s = scope.split(' ');
    if (s.includes('profile') && c.shared_fields.includes('name')) out.name = p.name;
    if (s.includes('email') && c.shared_fields.includes('email')) Object.assign(out, { email: p.email, email_verified: true });
    if (s.includes('phone') && c.shared_fields.includes('phone')) out.phone_number = p.phone;
    return out;
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const buf = Buffer.concat(chunks);
    const multipart = /^multipart\/form-data/.test(req.headers['content-type'] || '');
    const raw = multipart ? '' : buf.toString('utf8');
    const url = new URL(req.url, 'http://x');
    if (!base) base = `http://${req.headers.host}`;
    const p = url.pathname;
    const form = /x-www-form-urlencoded/.test(req.headers['content-type'] || '') ? Object.fromEntries(new URLSearchParams(raw)) : null;
    let data;
    try {
      data = form || (raw ? JSON.parse(raw) : undefined);
    } catch {
      return err(res, 400, 'invalid_body', 'Body is not JSON.');
    }
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    state.calls.push(`${req.method} ${p}`);
    if (state.calls.length > 2000) state.calls.splice(0, 1000);
    let m;
    try {
      // ---------- public pages ----------
      if (p === '/' || p === '/sim') return html(res, 200, consolePage());
      if (p === '/sim/api/state') return json(res, 200, dump(state, true));
      if ((m = p.match(/^\/sim\/api\/deals\/(deal_[0-9a-f]{24})\/([a-z]+)$/)) && req.method === 'POST') {
        const d = state.deals.get(m[1]);
        if (!d || !actions[m[2]]) return err(res, 404, 'not_found', 'No such deal or action.');
        const result = actions[m[2]](d, data || {});
        if (form) return redirect(res, data.back || '/sim');
        return json(res, 200, { result, deal: d.view });
      }
      if (p === '/sim/api/settings' && req.method === 'POST') {
        if ('stagedMoney' in data) state.stagedMoney = data.stagedMoney === true || data.stagedMoney === 'on';
        for (const d of state.deals.values()) d.view.ready_to_send = state.stagedMoney;
        save();
        return form ? redirect(res, '/sim') : json(res, 200, { stagedMoney: state.stagedMoney });
      }
      if ((m = p.match(/^\/platform\/connect\/(pls_[0-9a-f]{32})$/))) {
        const s = state.sessions.get(m[1]);
        if (!s) return html(res, 404, page('Not found', '<p>This link has expired.</p>'));
        if (req.method === 'POST') {
          if (data.decision === 'approve') approveLink(s.id);
          else s.status = 'cancelled';
          return redirect(res, `${s.return_url}${s.return_url.includes('?') ? '&' : '?'}session_id=${s.id}&status=${s.status === 'completed' ? 'connected' : 'cancelled'}`);
        }
        return html(res, 200, page(`Connect ${esc(s.business_name)} to ${esc(state.platformName)}`, `
          <p><b>${esc(state.platformName)}</b> wants to manage <b>${esc(s.business_name)}</b> on Clik.</p>
          <ul class="scopes">${s.scopes.map((x) => `<li>${esc(SCOPE_WORDS[x] || x)}</li>`).join('')}</ul>
          <p class="muted">You'll be signed in as the business owner (test). ${esc(state.platformName)} gets its own key for this business; you can disconnect it at any time.</p>
          <form method="post" class="row"><button name="decision" value="approve" class="btn">Approve</button><button name="decision" value="cancel" class="btn ghost">Cancel</button></form>`));
      }
      if ((m = p.match(/^\/connect\/(cs_[0-9a-f]{32})$/))) {
        const s = state.connects.get(m[1]);
        if (!s) return html(res, 404, page('Not found', '<p>This link has expired.</p>'));
        const b = state.businesses.get(s.business);
        if (req.method === 'POST') {
          if (data.pid) {
            const c = customerFor(s.business, data.pid, s.fields);
            Object.assign(s, { status: 'completed', customer: c.id, completed_at: now() });
          } else s.status = 'cancelled';
          save();
          return redirect(res, `${s.return_url}${s.return_url.includes('?') ? '&' : '?'}session_id=${s.id}&status=${s.status === 'completed' ? 'connected' : 'cancelled'}`);
        }
        return html(res, 200, page(`${esc(b.name)} on Clik`, `<p><b>${esc(b.name)}</b> asks to see: ${s.fields.map(esc).join(', ')}.</p>${peoplePicker('Connect as')}`, { cobrand: b.name }));
      }
      if ((m = p.match(/^\/(commit|book)\/(lst_[0-9a-f]{24})$/))) {
        const entry = [...state.listings.entries()].find(([, l]) => l.id === m[2]);
        if (!entry) return html(res, 404, page('Not found', '<p>No such listing.</p>'));
        const [k, l] = entry;
        const biz = k.split(':')[0];
        const b = state.businesses.get(biz);
        if (req.method === 'POST') {
          const c = customerFor(biz, data.pid);
          const opts = m[1] === 'book' ? { check_in: data.check_in, check_out: data.check_out, guests: data.guests } : l.listing_class === 'long_rental' ? { start_date: data.start_date } : {};
          const { deal } = createDeal(biz, l, c.id, { via: 'customer', options: opts });
          return redirect(res, `/deals/${deal.view.id}?as=${c.pid}`);
        }
        const verb = m[1] === 'book' ? 'Book' : l.listing_class === 'long_rental' ? 'Rent' : 'Commit';
        const extra = m[1] === 'book'
          ? `<label>Check in <input type="date" name="check_in" value="${day(now(), 14)}"></label><label>Check out <input type="date" name="check_out" value="${day(now(), 17)}"></label><label>Guests <input type="number" name="guests" value="2" min="1"></label>`
          : l.listing_class === 'long_rental' ? `<label>Move in <input type="date" name="start_date" value="${day(now(), 14)}"></label>` : '';
        return html(res, 200, page(`${verb} with Clik`, `
          <div class="card"><h2>${esc(l.title)}</h2><p class="muted">${esc(l.location || '')} · KES ${Number(l.price?.amount ?? l.price).toLocaleString('en-KE')}${l.listing_class === 'long_rental' ? ' a month' : l.listing_class === 'short_stay' ? ' a night' : ''}</p></div>
          <p>Clik drafts the ${l.listing_class === 'long_rental' ? 'lease' : l.listing_class === 'short_stay' ? 'booking' : 'sale agreement'} from ${esc(b.name)}'s terms. You agree in Clik, step by step; nothing is paid now.</p>
          ${peoplePicker(`Sign in and ${verb.toLowerCase()} as`, extra)}`, { cobrand: b.name }));
      }
      if ((m = p.match(/^\/deals\/(deal_[0-9a-f]{24})$/))) {
        const d = state.deals.get(m[1]);
        if (!d) return html(res, 404, page('Not found', '<p>No such deal.</p>'));
        return html(res, 200, dealPage(d, url.searchParams.get('as')));
      }

      // ---------- OIDC ----------
      if (p === '/.well-known/openid-configuration') {
        return json(res, 200, { issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, userinfo_endpoint: `${base}/oauth/userinfo`,
          jwks_uri: `${base}/oauth/jwks`, revocation_endpoint: `${base}/oauth/revoke`, response_types_supported: ['code'], response_modes_supported: ['query'],
          grant_types_supported: ['authorization_code', 'refresh_token'], subject_types_supported: ['pairwise'], id_token_signing_alg_values_supported: ['ES256'],
          scopes_supported: ['openid', 'profile', 'email', 'phone'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'], authorization_response_iss_parameter_supported: true }, { 'Access-Control-Allow-Origin': '*' });
      }
      if (p === '/oauth/jwks') return json(res, 200, { keys: [jwk] });
      if (p === '/oauth/authorize') {
        const q = req.method === 'POST' ? new URLSearchParams(data) : url.searchParams;
        const client = state.clients.get(q.get('client_id'));
        if (!client || client.status !== 'active' || !client.redirect_uris.includes(q.get('redirect_uri'))) return html(res, 400, page('Sign in with Clik', '<p>This site is not set up for Sign in with Clik (unknown client or redirect address).</p>'));
        const back = (params) => redirect(res, `${q.get('redirect_uri')}?${new URLSearchParams({ ...params, ...(q.get('state') && { state: q.get('state') }), iss: base })}`);
        if (q.get('response_type') !== 'code' || !/(^| )openid( |$)/.test(q.get('scope') || '')) return back({ error: 'invalid_request' });
        if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') || '')) return back({ error: 'invalid_request', error_description: 'PKCE S256 is required' });
        if (req.method === 'POST') {
          if (!q.get('pid')) return back({ error: 'access_denied' });
          if (state.suspended.has(q.get('pid'))) return back({ error: 'access_denied', error_description: 'This account cannot sign in right now.' });
          const scope = q.get('scope').split(' ').filter((s) => client.scopes.includes(s)).join(' ');
          const fields = { profile: 'name', email: 'email', phone: 'phone' };
          const c = customerFor(client.business, q.get('pid'), scope.split(' ').map((s) => fields[s]).filter(Boolean));
          const code = 'clik_ac_' + hex(32);
          state.codes.set(code, { client: client.client_id, cus: c.id, redirect_uri: q.get('redirect_uri'), challenge: q.get('code_challenge'), nonce: q.get('nonce'), scope, exp: Date.now() + 60e3 });
          return back({ code });
        }
        const b = state.businesses.get(client.business);
        const hidden = [...q.entries()].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
        return html(res, 200, page(`Sign in to ${esc(client.name)}`, `
          <p><b>${esc(client.name)}</b> asks to sign you in with Clik and see your ${q.get('scope').split(' ').filter((s) => s !== 'openid').map((s) => ({ profile: 'name', email: 'email', phone: 'phone number' })[s]).filter(Boolean).join(', ') || 'Clik id'}.</p>
          <form method="post" action="/oauth/authorize">${hidden}${simPeople('person')}
          <button class="btn ghost" name="pid" value="">Cancel</button></form>`, { cobrand: b?.name }));
      }
      if (p === '/oauth/token' && req.method === 'POST') {
        const f = data || {};
        const c = state.codes.get(f.code);
        const fail = (error, d = '') => json(res, error === 'invalid_client' ? 401 : 400, { error, error_description: d });
        if (f.grant_type !== 'authorization_code') return fail('unsupported_grant_type');
        if (!c || c.exp < Date.now() || c.client !== f.client_id || c.redirect_uri !== f.redirect_uri) return fail('invalid_grant', 'The code is unknown, used or expired.');
        state.codes.delete(f.code);
        if (b64url(crypto.createHash('sha256').update(String(f.code_verifier || '')).digest()) !== c.challenge) return fail('invalid_grant', 'PKCE verification failed.');
        const at = 'clik_at_' + hex(32);
        state.tokens.set(at, { client: c.client, cus: c.cus, scope: c.scope, exp: Date.now() + 900e3 });
        const rt = 'clik_rt_' + hex(32);
        state.refreshTokens.set(rt, { client: c.client, cus: c.cus, revoked: false });
        return json(res, 200, { access_token: at, token_type: 'Bearer', expires_in: 900, refresh_token: rt, id_token: idToken(c.client, c.cus, c.nonce, at), scope: c.scope });
      }
      if (p === '/oauth/revoke' && req.method === 'POST') {
        // RFC 7009: always 200; a token of another client is left alone.
        const f = data || {};
        const r = state.refreshTokens.get(f.token);
        if (r && r.client === f.client_id) r.revoked = true;
        const a = state.tokens.get(f.token);
        if (a && a.client === f.client_id) state.tokens.delete(f.token);
        return json(res, 200, {});
      }
      if (p === '/oauth/userinfo') {
        const t = state.tokens.get(auth);
        if (!t || t.exp < Date.now()) {
          res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"', 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_token' }));
        }
        return json(res, 200, claims(t.cus, t.scope));
      }

      // ---------- webhook endpoints by API (#694), with the platform's own key ----------
      if (p.startsWith('/api/v1/webhook-endpoints') && auth === state.platformKey) {
        if (!state.platformScopes.includes('webhooks:manage')) return err(res, 403, 'insufficient_scope', "This API key is missing the 'webhooks:manage' scope.");
        const pub = (e) => ({ id: e.id, object: 'webhook_endpoint', url: e.url, events: e.events, livemode: false, secret_hint: e.secret.slice(-4), created_at: e.created_at });
        if (p === '/api/v1/webhook-endpoints' && req.method === 'GET') return json(res, 200, { object: 'list', data: [...state.endpoints.values()].map(pub) });
        if (p === '/api/v1/webhook-endpoints' && req.method === 'POST') {
          const local = /^http:\/\/(([a-z0-9-]+\.)*localhost|127\.0\.0\.1)(:\d+)?\//.test(String(data?.url));
          if (!/^https:\/\/[^/?#@\s]+/.test(String(data?.url)) && !(localWebhooks && local)) return err(res, 400, 'invalid_url', '`url` must be an https:// URL.');
          if (/^https:\/\/(([a-z0-9-]+\.)*localhost|127\.0\.0\.1)/.test(String(data.url))) return err(res, 400, 'unsafe_url', '`url` must be a public host.');
          const events = data.events;
          if (!Array.isArray(events) || !events.length || new Set(events).size !== events.length) return err(res, 400, 'invalid_events', '`events` must be a non-empty list of distinct event types.');
          if (events.some((t) => state.unknownEvents.has(t))) return err(res, 400, 'unknown_events', 'One or more events are not Clik event types.');
          const cover = (t) => (t.startsWith('platform.') ? ['platform:manage'] : FAMILY.find(([f]) => t.startsWith(f))?.[1] || []).some((s) => state.platformScopes.includes(s));
          const bad = events.filter((t) => !cover(t));
          if (bad.length) return err(res, 403, 'event_not_permitted', "This API key's scopes don't cover one or more of these events.", { events: bad });
          if (state.endpoints.size >= 10) return err(res, 409, 'limit_reached', 'You already have 10 webhook endpoints in this environment.');
          const e = { id: 'we_' + hex(16), url: data.url, events, secret: 'whsec_' + hex(24), created_at: now(), connect: webhook?.connect };
          state.endpoints.set(e.id, e);
          return json(res, 201, { ...pub(e), secret: e.secret });
        }
        const e = state.endpoints.get((p.match(/^\/api\/v1\/webhook-endpoints\/(we_[0-9a-f]{32})/) || [])[1]);
        if (!e) return err(res, 404, 'not_found', 'No such webhook endpoint.');
        if (p.endsWith('/rotate-secret') && req.method === 'POST') {
          e.secret = 'whsec_' + hex(24);
          return json(res, 200, { ...pub(e), secret: e.secret });
        }
        if (req.method === 'DELETE') {
          state.endpoints.delete(e.id);
          return json(res, 200, { id: e.id, object: 'webhook_endpoint', deleted: true });
        }
        return json(res, 200, pub(e));
      }

      // ---------- platform (the platform's own key) ----------
      if (p.startsWith('/api/v1/platform/')) {
        if (auth !== state.platformKey) return err(res, 401, 'invalid_api_key', 'Invalid API key.');
        if (!state.platformScopes.includes('platform:manage')) return err(res, 403, 'insufficient_scope', 'This key lacks the platform:manage scope.');
        if (p === '/api/v1/platform/link-sessions' && req.method === 'POST') {
          if (!/^https:|^http:\/\/(([a-z0-9-]+\.)*localhost|127\.0\.0\.1)(:\d+)?\//.test(String(data.return_url))) return err(res, 400, 'invalid_return_url', 'return_url must be https.');
          const GRANTABLE = ['listings:read', 'listings:write', 'deals:read', 'deals:write', 'chat:read', 'chat:write', 'customers:connect', 'customers:read'];
          const scopes = Array.isArray(data.scopes) && data.scopes.length ? data.scopes : GRANTABLE;
          if (scopes.some((s) => !GRANTABLE.includes(s) && s !== 'identity:sign_in')) return err(res, 400, 'invalid_scopes', 'Unknown or ungrantable scope.');
          // Like Clik (0570): a business still linked to this platform can't be linked again until it is revoked.
          if ([...state.businesses.values()].some((x) => x.external_id === data.external_id && x.status !== 'revoked')) return err(res, 409, 'already_connected', 'This business is already linked to your platform.');
          for (const s of state.sessions.values()) if (s.external_id === data.external_id && s.status === 'open') s.status = 'cancelled';
          const id = 'pls_' + hex(16);
          state.sessions.set(id, { id, external_id: data.external_id, business_name: data.business_name, return_url: data.return_url, scopes, status: 'open', business: null, keyRead: false, expires_at: new Date(Date.now() + 3600e3).toISOString() });
          save();
          return json(res, 201, { id, object: 'platform_link_session', url: `${base}/platform/connect/${id}`, status: 'open', external_id: data.external_id, scopes, livemode: false, expires_at: state.sessions.get(id).expires_at });
        }
        if ((m = p.match(/^\/api\/v1\/platform\/link-sessions\/(pls_[0-9a-f]{32})$/))) {
          const s = state.sessions.get(m[1]);
          if (!s) return err(res, 404, 'not_found', 'No such link session.');
          const out = { id: s.id, object: 'platform_link_session', status: s.status, external_id: s.external_id, livemode: false, business: s.business, expires_at: s.expires_at, completed_at: s.completed_at || null };
          if (s.status === 'completed' && !s.keyRead) {
            s.keyRead = true;
            out.api_key = newKey(s.business);
            out.key_prefix = out.api_key.slice(0, 18);
          }
          return json(res, 200, out);
        }
        if (p === '/api/v1/platform/businesses') {
          const all = [...state.businesses.values()].filter((b) => !url.searchParams.get('status') || b.status === url.searchParams.get('status')).sort((a, b) => a.id.localeCompare(b.id));
          const after = url.searchParams.get('starting_after');
          const from = after ? all.findIndex((b) => b.id === after) + 1 : 0;
          const limit = Number(url.searchParams.get('limit') || 50);
          const rows = all.slice(from, from + Math.min(limit + 1, 100)); // the same cap as Clik (and its has_more bug at 100)
          return json(res, 200, { object: 'list', data: rows.slice(0, limit).map(bizView), has_more: rows.length > limit });
        }
        if (p === '/api/v1/platform/usage') {
          const per = period(url.searchParams);
          const all = [...state.businesses.values()].sort((a, b) => a.id.localeCompare(b.id));
          const rows = all.map((b) => usageRow(b, per.from, per.to));
          const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
          const byStatus = { active: 0, suspended: 0, revoked: 0 };
          for (const b of all) byStatus[b.status]++;
          const byClass = { land_sale: 0, property_sale: 0, long_rental: 0, short_stay: 0 };
          for (const r of rows) for (const k in byClass) byClass[k] += r.listings_by_class[k];
          return json(res, 200, { object: 'platform_usage', livemode: false, period: per,
            totals: { businesses: all.length, businesses_by_status: byStatus, withheld: { listings: 0, deals: 0 }, listings_active: sum('listings_active'), listings_by_class: byClass,
              deals_started: sum('deals_started'), deals_enacted: sum('deals_enacted'), deals_completed: sum('deals_completed') },
            businesses: rows, has_more: false });
        }
        if ((m = p.match(/^\/api\/v1\/platform\/businesses\/(biz_[0-9a-f]{24})(?:\/([a-z-]+))?(?:\/([a-z0-9_]+)\/([a-z-]+))?$/))) {
          const b = state.businesses.get(m[1]);
          if (!b) return err(res, 404, 'not_found', 'No such business on this platform.');
          const action = m[2];
          if (!action) return json(res, 200, bizView(b));
          if (action === 'usage') return json(res, 200, { object: 'platform_business_usage', livemode: false, period: period(url.searchParams), ...usageRow(b, period(url.searchParams).from, period(url.searchParams).to) });
          if (action === 'sign-in-clients') {
            if (req.method === 'GET') return json(res, 200, { object: 'list', data: [...state.clients.values()].filter((c) => c.business === b.id), has_more: false });
            if (!b.scopes.includes('identity:sign_in')) return err(res, 403, 'sign_in_not_granted', 'The business has not allowed this platform to add Sign in with Clik.');
            const uris = data.redirect_uris || [];
            if (!uris.length || uris.some((u) => !/^https:\/\/|^http:\/\/(([a-z0-9-]+\.)*localhost|127\.0\.0\.1)(:\d+)?\//.test(u))) return err(res, 400, 'invalid_request', 'redirect_uris must be https (or localhost for test clients).');
            if (String(data.name || '').length > 80) return err(res, 400, 'invalid_request', 'name: at most 80 characters.'); // like Clik (lib/oidc/clients.ts)
            const c = { object: 'sign_in_client', id: crypto.randomUUID(), client_id: 'oc_test_' + hex(12), name: String(data.name || b.name), livemode: false,
              redirect_uris: uris, scopes: ['openid', ...(data.scopes || []).filter((s) => ['profile', 'email', 'phone'].includes(s))], client_type: data.confidential ? 'confidential' : 'public',
              secret_prefix: null, status: 'active', registered_by: 'platform', platform: state.platformName, business: b.id, created_at: now(), revoked_at: null };
            state.clients.set(c.client_id, c);
            save();
            return json(res, 201, c);
          }
          if (action === 'rotate-key') {
            if (b.status === 'revoked') return err(res, 409, 'revoked', 'This link was revoked.');
            if (b.status === 'suspended') return err(res, 409, 'not_active', 'This link is suspended.');
            const k = newKey(b.id);
            return json(res, 200, { object: 'platform_business_key', business: b.id, api_key: k, key_prefix: k.slice(0, 18) });
          }
          if (action === 'suspend') Object.assign(b, { status: 'suspended', suspended_at: now() });
          else if (action === 'resume') Object.assign(b, { status: 'active', suspended_at: null });
          else if (action === 'revoke') {
            Object.assign(b, { status: 'revoked', revoked_at: now(), revoked_by: 'platform', key: null });
            for (const [k, v] of state.keys) if (v === b.id) state.keys.delete(k);
          } else return err(res, 404, 'not_found', 'Unknown action.');
          businessChanged(b, { suspend: 'suspended', resume: 'resumed', revoke: 'revoked' }[action]);
          save();
          return json(res, 200, bizView(b));
        }
        return err(res, 404, 'not_found', 'Not found');
      }

      // ---------- a business's own key ----------
      if (!p.startsWith('/api/v1/')) return html(res, 404, page('Not found', '<p>Nothing here.</p>'));
      const biz = state.keys.get(auth);
      if (!biz) return err(res, 401, 'invalid_api_key', 'Invalid API key.');
      const B = state.businesses.get(biz);
      if (B.status === 'suspended') return err(res, 401, 'suspended_key', 'This business is suspended.');
      B.last_used_at = now();
      if (p === '/api/v1/listings' && req.method === 'POST') {
        const items = Array.isArray(data) ? data : data.listings;
        if (items.length > 100) return err(res, 400, 'too_many_items', 'At most 100 listings per request.');
        const out = [];
        for (const l of items) {
          if (!l.title) {
            out.push({ external_id: l.external_id, result: 'error', error: '`title` is required.' });
            continue;
          }
          const k = `${biz}:${l.external_id}`;
          const prev = state.listings.get(k);
          if (prev && prev.listing_class !== l.listing_class) {
            out.push({ external_id: l.external_id, id: prev.id, result: 'error', error: '`listing_class` cannot change; use a new external_id.' });
            continue;
          }
          const id = prev?.id || 'lst_' + hex(12);
          // #695 / #697: media and return_url never reject a listing; what can't be used is skipped with a warning.
          const warnings = [];
          const okMedia = (u) => /^https:\/\/[a-z0-9.-]+\.[a-z][a-z0-9-]*(?::\d+)?(\/|$)/i.test(String(u)) && !/localhost/i.test(String(u));
          const media = Array.isArray(l.media) ? l.media.filter((x) => okMedia(x?.url) && ['photo', 'tour', 'plan'].includes(x?.kind)).slice(0, 30) : [];
          if (Array.isArray(l.media) && media.length < l.media.length) warnings.push(`media: ${l.media.length - media.length} item(s) skipped (not an https web address, or kind not photo, tour or plan).`);
          let returnUrl = null;
          if (l.return_url) {
            if (/^https:\/\/|^http:\/\/(([a-z0-9-]+\.)*localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(String(l.return_url))) returnUrl = String(l.return_url);
            else warnings.push('return_url: not used (must be https; http only to localhost for test listings).');
          }
          const commit = ['land_sale', 'long_rental', ...(state.propertySale ? ['property_sale'] : [])].includes(l.listing_class);
          const book = l.listing_class === 'short_stay';
          const status = prev?.kept_sold ? 'sold' : l.status || 'available';
          const next = { ...l, media, return_url: returnUrl, object: 'listing', id, status, kept_sold: prev?.kept_sold, price: typeof l.price === 'object' ? l.price : { amount: l.price, currency: l.currency || 'KES', unit: { long_rental: 'month', short_stay: 'night' }[l.listing_class] || 'total' },
            livemode: false, commit_url: commit ? `${base}/commit/${id}` : null, book_url: book ? `${base}/book/${id}` : null };
          const same = prev && JSON.stringify({ ...prev, updated_at: 0 }) === JSON.stringify({ ...next, updated_at: 0 });
          state.listings.set(k, next);
          out.push({ external_id: l.external_id, id, result: !prev ? 'created' : same ? 'unchanged' : 'updated', ...(warnings.length && { warnings }) });
          if (!same) emit(biz, prev ? 'listing.updated' : 'listing.created', { object: 'listing', id, external_id: l.external_id, status });
        }
        save();
        return json(res, 200, { object: 'list', livemode: false, data: out });
      }
      if (p === '/api/v1/listings') {
        const rows = [...state.listings.entries()].filter(([k]) => k.startsWith(biz + ':')).map(([, v]) => v).sort((a, b) => a.id.localeCompare(b.id));
        const after = url.searchParams.get('starting_after');
        const from = after ? rows.findIndex((l) => l.id === after) + 1 : 0;
        const limit = Math.min(100, Number(url.searchParams.get('limit') || 50));
        return json(res, 200, { object: 'list', data: rows.slice(from, from + limit), has_more: rows.length > from + limit });
      }
      const findListing = (ref) => [...state.listings.entries()].find(([k, v]) => k.startsWith(biz + ':') && (v.id === ref || v.external_id === ref))?.[1];
      if ((m = p.match(/^\/api\/v1\/listings\/([A-Za-z0-9._:-]{1,100})(\/deals)?$/))) {
        const l = findListing(decodeURIComponent(m[1]));
        if (!l) return err(res, 404, 'not_found', 'No such listing.');
        if (m[2]) return json(res, 200, { object: 'list', data: [...state.deals.values()].filter((d) => d.business === biz && d.view.listing === l.id).map((d) => d.view), has_more: false });
        return json(res, 200, l);
      }
      if (p === '/api/v1/connect-sessions' && req.method === 'POST') {
        const fields = data.fields || [];
        if (!fields.length) return err(res, 400, 'invalid_request', 'Ask for at least one field.');
        const id = 'cs_' + hex(16);
        state.connects.set(id, { id, business: biz, fields, required_fields: data.required_fields || [], return_url: data.return_url, status: 'open', expires_at: new Date(Date.now() + 1800e3).toISOString() });
        return json(res, 201, { id, object: 'connect_session', url: `${base}/connect/${id}`, status: 'open', fields, required_fields: data.required_fields || [], expires_at: state.connects.get(id).expires_at, livemode: false });
      }
      if ((m = p.match(/^\/api\/v1\/connect-sessions\/(cs_[0-9a-f]{32})$/))) {
        const s = state.connects.get(m[1]);
        if (!s || s.business !== biz) return err(res, 404, 'not_found', 'No such session.');
        return json(res, 200, { id: s.id, object: 'connect_session', livemode: false, status: s.status, fields: s.fields, required_fields: s.required_fields, customer: s.customer || null, expires_at: s.expires_at, completed_at: s.completed_at || null });
      }
      if (p === '/api/v1/customers') {
        const rows = [...state.customers.values()].filter((c) => c.business === biz && c.status === 'active').map(customerView);
        return json(res, 200, { object: 'list', data: rows, has_more: false });
      }
      if ((m = p.match(/^\/api\/v1\/customers\/(cus_[0-9a-f]{24})$/))) {
        const c = state.customers.get(m[1]);
        return c && c.business === biz ? json(res, 200, customerView(c)) : err(res, 404, 'not_found', 'No such customer.');
      }
      if (p === '/api/v1/deals' && req.method === 'POST') {
        const l = findListing(String(data.listing || ''));
        const c = state.customers.get(String(data.customer || ''));
        if (!l || !c || c.business !== biz || c.status !== 'active') return err(res, 404, 'not_found', 'No such listing, or the customer is not connected.');
        if (l.status !== 'available') return err(res, 409, 'not_available', 'This listing is not available.');
        if (['land_sale', 'property_sale'].includes(l.listing_class) && !l.lr_number) return err(res, 409, l.listing_class === 'land_sale' ? 'missing_lr_number' : 'missing_title_number', 'The listing needs its title number first.');
        const { deal, created } = createDeal(biz, l, c.id, { via: 'api', options: data.options || {} });
        if (created && data.drafting_mode) deal.view.drafting_mode = data.drafting_mode;
        return json(res, created ? 201 : 200, deal.view);
      }
      if ((m = p.match(/^\/api\/v1\/deals\/(deal_[0-9a-f]{24})(?:\/(send|withdraw|messages|timeline))?$/))) {
        const d = state.deals.get(m[1]);
        if (!d || d.business !== biz) return err(res, 404, 'not_found', 'No such deal.');
        const v = d.view;
        if (!m[2]) return json(res, 200, v);
        if (m[2] === 'timeline') {
          const all = d.log || [];
          const after = url.searchParams.get('starting_after');
          if (after && !/^tle_[0-9a-f]{24}$/.test(after)) return err(res, 400, 'invalid_cursor', '`starting_after` must be a timeline entry id.');
          const from = after ? all.findIndex((e) => e.id === after) + 1 : 0;
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
          return json(res, 200, { object: 'list', data: all.slice(from, from + limit), has_more: all.length > from + limit });
        }
        if (m[2] === 'send') {
          if (v.withdrawn_at) return err(res, 409, 'withdrawn', 'This deal was withdrawn.');
          if (!state.stagedMoney) return err(res, 409, 'not_ready', 'This deal can not be sent yet.', { problems: ['staged deal money (money.legs / money.payer_kind) is not switched on yet'] });
          if (v.state === 'in_review') return json(res, 200, v);
          if (v.state !== 'draft') return err(res, 409, 'not_a_draft', 'Only a draft can be sent.');
          actions.approve(d, { side: 'business' });
          emit(biz, 'deal.sent', { object: 'deal', id: v.id });
          return json(res, 200, v);
        }
        if (m[2] === 'withdraw') {
          if (['agreed', 'active', 'completed'].includes(v.state)) return err(res, 409, 'already_agreed', 'The deal is already agreed.');
          if (!v.withdrawn_at) {
            Object.assign(v, { state: 'withdrawn', withdrawn_at: now(), terms_status: 'withdrawn' });
            log(d, 'deal.withdrawn', 'business');
            if (v.booking) v.booking.held = false;
            emit(biz, 'deal.withdrawn', { object: 'deal', id: v.id });
            save();
          }
          return json(res, 200, v);
        }
        const c = state.customers.get(v.customer);
        if (!c || c.status !== 'active') return err(res, 404, 'not_found', 'No chat for this deal.');
        if (req.method === 'POST') {
          // #698: JSON { text?, attachment_url?, attachment_name? } or multipart { text?, file } (an image or a PDF, up to 10 MB).
          let text = String(data?.text || '').trim();
          let attachment = null;
          if (multipart) {
            const form = await new Response(buf, { headers: { 'content-type': req.headers['content-type'] } }).formData();
            text = String(form.get('text') || '').trim();
            const f = form.get('file');
            if (f && typeof f === 'object') {
              if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'].includes(f.type)) return err(res, 415, 'unsupported_file', 'Send an image or a PDF.');
              if (f.size > 10 * 1048576) return err(res, 413, 'file_too_large', 'Files go up to 10 MB.');
              attachment = { name: f.name, mime: f.type, size: f.size };
            }
          } else if (data?.attachment_url) {
            if (!/^https:\/\//.test(String(data.attachment_url)) || /localhost|127\.0\.0\.1/.test(String(data.attachment_url))) return err(res, 400, 'unsafe_url', 'attachment_url must be a public https address.');
            return err(res, 422, 'attachment_unreachable', 'The sandbox does not fetch files; upload it as multipart `file`.');
          }
          if ((!text && !attachment) || text.length > 4000) return err(res, 400, 'invalid_request', 'Send text, a file, or both.');
          return json(res, 201, postMessage(d, { text, from: 'business', via_api: true, attachment }));
        }
        const before = url.searchParams.get('before');
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        const all = (state.messages.get(d.thread) || []).filter((x) => x.created_at >= v.created_at && (!before || x.created_at < before)).reverse();
        return json(res, 200, { object: 'list', data: all.slice(0, limit), has_more: all.length > limit });
      }
      return err(res, 404, 'not_found', 'Not found');
    } catch (e) {
      console.error('[clik sim]', e);
      return err(res, 500, 'server_error', e.message);
    }
  });

  function approveLink(sessionId) {
    const s = state.sessions.get(sessionId);
    let b = [...state.businesses.values()].find((x) => x.external_id === s.external_id);
    if (!b) {
      b = { id: 'biz_' + hex(12), external_id: s.external_id, name: s.business_name, status: 'active', key: null, scopes: s.scopes || [], connected_at: now() };
      state.businesses.set(b.id, b);
    }
    Object.assign(b, { status: 'active', scopes: s.scopes || b.scopes, connected_at: now(), revoked_at: null, revoked_by: null });
    Object.assign(s, { status: 'completed', business: b.id, completed_at: now() });
    businessChanged(b, 'linked', 'business');
    save();
    return b.id;
  }

  const SCOPE_WORDS = { 'listings:read': 'See your listings', 'listings:write': 'List your plots and homes', 'deals:read': 'See your deals', 'deals:write': 'Offer deals for you',
    'chat:read': 'Read deal chats', 'chat:write': 'Reply in deal chats (shown as via ' + state.platformName + ')', 'customers:connect': 'Ask customers to connect', 'customers:read': 'See what customers share',
    'identity:sign_in': 'Add Sign in with Clik to your site' };
  // The simulator has no real accounts or phone sign-in, so it stands in for "the customer signs in with the Clik app" with a
  // list of made-up test people. Real Clik never lists other people: it shows only the signed-in customer's own details.
  const SIM_PICKER_NOTE = {
    buyer: 'Simulator only: choose a test buyer (on Clik, the buyer signs in with the Clik app)',
    person: 'Simulator only: choose a test person (on Clik, each person signs in with the Clik app)',
  };
  const simPeople = (who = 'buyer') => `<div class="sim-only"><p class="sim-note">${esc(SIM_PICKER_NOTE[who])}</p>
    <div class="people">${PEOPLE.map((x) => `<button class="person" name="pid" value="${x.pid}"><b>${esc(x.name)}</b></button>`).join('')}</div></div>`;
  const peoplePicker = (label, extra = '') => `<form method="post" class="stack">${extra}<p class="muted">${esc(label)} the signed-in buyer.</p>${simPeople()}</form>`;

  function dealPage(d, as) {
    const v = d.view;
    const b = state.businesses.get(d.business);
    const msgs = (state.messages.get(d.thread) || []).filter((x) => x.created_at >= v.created_at);
    const back = `/deals/${v.id}${as ? `?as=${as}` : ''}`;
    const act = (name, label, extra = '') => `<form method="post" action="/sim/api/deals/${v.id}/${name}"><input type="hidden" name="back" value="${back}">${extra}<button class="btn">${label}</button></form>`;
    return page(`Your deal with ${esc(b.name)}`, `
      <div class="card"><div class="muted">${esc(v.template)} · terms v${v.terms_version} (${esc(v.terms_status)})</div><h2>${esc(listingOf(d)?.title || v.listing)}</h2>
        <p>State: <b>${esc(v.state)}</b> · KES ${v.price.amount.toLocaleString('en-KE')}</p>
        <ol class="stages">${v.stages.map((s) => `<li class="${s.status}">${esc(s.key.replace(/_/g, ' '))} <span class="muted">${esc(s.status.replace('_', ' '))}</span></li>`).join('')}</ol>
        <div class="row">${v.approvals.parties.find((x) => x.side === 'customer')?.approved || ['active', 'completed', 'withdrawn', 'cancelled'].includes(v.state) ? '' : act('approve', 'Agree to these terms')}
          ${['draft', 'in_review'].includes(v.state) ? act('propose', 'Ask for a lower price', `<input type="hidden" name="price" value="${Math.round(v.price.amount * 0.95)}">`) : ''}</div>
        ${listingOf(d)?.return_url ? (() => { const u = new URL(listingOf(d).return_url); u.searchParams.set('clik_deal', v.id); u.searchParams.set('clik_status', 'started'); return `<p><a class="btn" href="${esc(u.toString())}">← Back to ${esc(b.name)}</a></p>`; })() : ''}</div>
      <h3>Chat with ${esc(b.name)}</h3>
      <div class="chat">${msgs.map((x) => `<div class="msg ${x.from}"><b>${x.from === 'customer' ? 'You' : esc(b.name)}</b>${x.via ? ` <span class="muted">via ${esc(x.via)}</span>` : ''}<div>${esc(x.text || '')}</div></div>`).join('') || '<p class="muted">No messages yet.</p>'}</div>
      <form method="post" action="/sim/api/deals/${v.id}/message" class="row"><input type="hidden" name="back" value="${back}"><input name="text" placeholder="Write to ${esc(b.name)}" required style="flex:1"><button class="btn">Send</button></form>`, { cobrand: b.name });
  }

  function consolePage() {
    const deals = [...state.deals.values()].reverse();
    const row = (d) => {
      const v = d.view;
      const b = state.businesses.get(d.business);
      const c = state.customers.get(v.customer);
      const btn = (a, label, extra = '') => `<form method="post" action="/sim/api/deals/${v.id}/${a}">${extra}<button class="btn sm">${label}</button></form>`;
      return `<tr><td><a href="/deals/${v.id}?as=${c?.pid || ''}">${esc(v.id.slice(0, 13))}…</a><div class="muted">${esc(b?.name || '')}</div></td><td>${esc(listingOf(d)?.title || '')}<div class="muted">${esc(person(c?.pid)?.name || v.customer)}</div></td>
        <td><b>${esc(v.state)}</b><div class="muted">terms v${v.terms_version} ${esc(v.terms_status)}</div></td><td>${v.stages.map((s) => `<span class="pill ${s.status}">${esc(s.key)}</span>`).join(' ')}</td>
        <td class="acts">${btn('approve', 'Customer agrees')}${btn('approve', 'Business agrees', '<input type="hidden" name="side" value="business">')}${btn('propose', 'Customer asks −5%', `<input type="hidden" name="price" value="${Math.round(v.price.amount * 0.95)}">`)}
          ${btn('search', 'Record search')}${btn('pay', 'Pay what is due')}${btn('document', 'Add a document')}${btn('advance', 'Complete stage')}${btn('cancel', 'Cancel')}
          ${btn('message', 'Customer: “Is it still available?”', '<input type="hidden" name="text" value="Hello, is it still available? Can I visit on Saturday?">')}</td></tr>`;
    };
    return page('Clik sandbox console', `
      <p class="muted">Play Clik's side of the demo: the customer and the business owner in Clik. Every change sends Kweli a signed platform webhook${webhook?.url ? ` (${esc(webhook.url)})` : ' (no webhook URL set)'}.</p>
      <form method="post" action="/sim/api/settings" class="row"><label><input type="checkbox" name="stagedMoney" ${state.stagedMoney ? 'checked' : ''} onchange="this.form.submit()"> Staged money on (live Clik: off, so deals stay drafts)</label></form>
      <h3>Businesses</h3><table><tr><th>Business</th><th>Status</th><th>Listings</th><th>Scopes</th></tr>${[...state.businesses.values()].map((b) => `<tr><td>${esc(b.name)}<div class="muted">${b.id} · ${esc(b.external_id)}</div></td><td>${esc(b.status)}</td><td>${[...state.listings.keys()].filter((k) => k.startsWith(b.id)).length}</td><td class="muted">${esc((b.scopes || []).join(' '))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">None linked yet</td></tr>'}</table>
      <h3>Deals</h3><table class="deals"><tr><th>Deal</th><th>Listing and customer</th><th>State</th><th>Stages</th><th>Play</th></tr>${deals.map(row).join('') || '<tr><td colspan="5" class="muted">No deals yet. Press Commit, Rent or Book with Clik on a Kweli site.</td></tr>'}</table>
      <h3>Last webhooks</h3><table>${state.events.slice(-12).reverse().map((e) => `<tr><td class="muted">${esc(e.occurred_at.slice(11, 19))}</td><td>${esc(e.type)}</td><td class="muted">${esc(e.data.reason || e.data.payment || '')}</td><td>${e.delivered || '…'}</td></tr>`).join('')}</table>`, { wide: true });
  }

  await new Promise((r) => server.listen(port, host, r));
  const url = `http://${host}:${server.address().port}`;
  base ||= url;

  return {
    url,
    get base() { return base; },
    state,
    platformKey: state.platformKey,
    actions: Object.fromEntries(Object.keys(actions).map((k) => [k, (dealId, o) => actions[k](state.deals.get(dealId), o)])),
    approve: approveLink,
    listingFor: (biz, externalId) => state.listings.get(`${biz}:${externalId}`),
    customerFor: (biz, pid, fields) => customerFor(biz, pid, fields),
    /** A deal a customer started on Clik (tests). */
    addDeal(biz, listing, { state: st = 'draft', customerName = 'Clik Buyer (test)', pid } = {}) {
      let c;
      if (pid) c = customerFor(biz, pid);
      else {
        const extra = { pid: 'x' + hex(4), name: customerName, email: '', phone: '' };
        PEOPLE.push(extra);
        c = customerFor(biz, extra.pid, ['name']);
      }
      const { deal } = createDeal(biz, listing, c.id, { via: 'customer' });
      deal.view.state = st;
      return deal.view;
    },
    setDeal(id, fields) {
      Object.assign(state.deals.get(id).view, fields);
    },
    events: () => state.events,
    /** A customer disconnects from a business on Clik (customer.revoked). */
    revokeCustomer: (id) => revokeCustomer(id),
    /** A person's Clik access is suspended (frozen) or restored: customer.access_suspended|access_restored. */
    suspendPerson: (pid) => setPersonAccess(pid, true),
    restorePerson: (pid) => setPersonAccess(pid, false),
    endpoints: () => [...state.endpoints.values()],
    /** Act as an older Clik that doesn't know these event types yet. */
    setUnknownEvents(list) {
      state.unknownEvents = new Set(list);
    },
    /** The platform key's own scopes (Clik checks an API endpoint's events against them). */
    setPlatformScopes(s) {
      state.platformScopes = s;
    },
    /** Where to send signed webhooks: { url, secret, connect? (an address to connect to instead of the URL's host) }. */
    setWebhook(w) {
      webhook = w;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

// Only the business data survives a restart (for a demo that stops and starts); OIDC codes and tokens don't.
function dump(state, safe = false) {
  const m = (map) => [...map.entries()];
  return {
    platformKey: safe ? undefined : state.platformKey, stagedMoney: state.stagedMoney, propertySale: state.propertySale,
    sessions: m(state.sessions), businesses: safe ? m(state.businesses).map(([k, b]) => [k, { ...b, key: b.key ? b.key.slice(0, 18) + '…' : null }]) : m(state.businesses),
    keys: safe ? undefined : m(state.keys), listings: m(state.listings), deals: m(state.deals), customers: m(state.customers), connects: m(state.connects),
    messages: m(state.messages), clients: m(state.clients), events: safe ? state.events.slice(-50) : [],
  };
}
function restore(state, d) {
  for (const k of ['sessions', 'businesses', 'keys', 'listings', 'deals', 'customers', 'connects', 'messages', 'clients']) if (d[k]) state[k] = new Map(d[k]);
  if (d.platformKey) state.platformKey = d.platformKey;
  if ('stagedMoney' in d) state.stagedMoney = d.stagedMoney;
  if ('propertySale' in d) state.propertySale = d.propertySale;
}

/** Sign a webhook body the way Clik does: Clik-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">. */
export function signWebhook(body, secret, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}
