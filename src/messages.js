// Messages to buyers and tenants by SMS (or WhatsApp) and email, for each stage of a deal: from a
// question on the site, through the visit, reservation, deposit and installments, to the title, and
// for tenancies (rent and repairs). Every company edits its own templates (text, email subject, email
// as text or HTML), the look of its emails, and which provider sends them (src/providers.js).
//
// Every message goes to the outbox first. It is only really sent when the server sets
// KWELI_MESSAGES_LIVE=1 and the company switched its provider on; otherwise it stays "simulated".
import crypto from 'node:crypto';
import { db } from './db.js';
import { SalesError, dealSummary, logEvent } from './sales.js';
import * as providers from './providers.js';
import * as mpesa from './mpesa.js';
import { wrap, cleanHtml, fillHtml, htmlToText, DEFAULT_LAYOUT } from './email-layout.js';

export const MODE = 'simulate'; // the default when nothing is live
export const GROUPS = {
  lead: 'Questions and site visits',
  reserve: 'Reservation',
  pay: 'Deposit and installments',
  title: 'Title and handover',
  let: 'Lettings',
};
export const KINDS = {
  enquiry: { group: 'lead', label: 'Question received', when: 'When someone asks a question on the site' },
  visit_booked: { group: 'lead', label: 'Site visit booked', when: 'When a site visit is booked' },
  visit_tomorrow: { group: 'lead', label: 'Site visit tomorrow', when: 'The day before a booked site visit' },
  reservation_made: { group: 'reserve', label: 'Reservation confirmed', when: 'When the booking fee is paid and the unit is held' },
  reservation_ending: { group: 'reserve', label: 'Deposit deadline near', when: '2 days before a reservation runs out with the deposit unpaid' },
  reservation_lapsed: { group: 'reserve', label: 'Reservation lapsed', when: 'When a reservation runs out because the deposit was not paid' },
  payment_received: { group: 'pay', label: 'Payment received', when: 'When a payment comes in (not the ones that complete a stage below)' },
  deposit_paid: { group: 'pay', label: 'Deposit complete', when: 'When the deposit is fully paid and installments start' },
  due_soon: { group: 'pay', label: 'Installment due soon', when: '3 days before each installment is due' },
  overdue: { group: 'pay', label: 'Overdue', when: 'When a buyer falls behind, then once a week while they are' },
  paid_in_full: { group: 'pay', label: 'Paid in full', when: 'When the last payment comes in' },
  title_processing: { group: 'title', label: 'Title being processed', when: 'When the title transfer starts' },
  title_issued: { group: 'title', label: 'Title ready', when: 'When the title is issued' },
  tenancy_started: { group: 'let', label: 'Welcome, new tenant', when: 'When a tenancy starts' },
  rent_due: { group: 'let', label: 'Rent due soon', when: '3 days before rent is due, if not already paid' },
  rent_overdue: { group: 'let', label: 'Rent overdue', when: 'When rent is late, then once a week while it is' },
  rent_received: { group: 'let', label: 'Rent received', when: 'When rent paid is recorded' },
  repair_update: { group: 'let', label: 'Repair update', when: 'When a repair is being fixed or is done' },
};
const LETTING = new Set(Object.keys(KINDS).filter((k) => KINDS[k].group === 'let'));
// First drafts, for each company to change. {fields} are filled in per buyer or tenant.
const T = (sms, subject, email) => ({ sms, subject, email, html: '' });
export const DEFAULT_TEMPLATES = {
  enquiry: T('{company}: thank you for your question about {project}. We will call you back soon.',
    'Thank you for your question about {project}',
    'Dear {name},\n\nThank you for your question about {project}. Someone from our team will call you back soon.\n\n{company}'),
  visit_booked: T('{company}: your site visit to {project} is booked for {date}. Pickup: {pickup}. Reference {ref}.',
    'Your site visit to {project} on {date}',
    'Dear {name},\n\nYour free site visit to {project} is booked for {date}.\n\nPickup: {pickup}.\n\nYour reference is {ref}. To change the day, reply to this email or call us.\n\n{company}'),
  visit_tomorrow: T('{company}: a reminder of your site visit to {project} tomorrow, {date}. Pickup: {pickup}.',
    'Your site visit to {project} tomorrow',
    'Dear {name},\n\nA reminder of your site visit to {project} tomorrow, {date}.\n\nPickup: {pickup}.\n\nSee you there,\n{company}'),
  reservation_made: T('{company}: {unit} at {project} is reserved for you ({ref}). Pay the deposit of KES {deposit} by {deadline} to keep it. {howToPay}',
    '{unit} at {project} is reserved for you',
    'Dear {name},\n\nThank you: we have received your booking fee, and {unit} at {project} is now reserved for you (booking reference {ref}).\n\nTo keep it, please pay the deposit of KES {deposit} by {deadline}.\n\n{howToPay}\n\n{company}'),
  reservation_ending: T('{company}: hi {name}, your reservation of {unit} ends on {deadline}. Pay KES {deposit} to keep it. {howToPay}',
    'Your reservation of {unit} ends on {deadline}',
    'Dear {name},\n\nYour reservation of {unit} at {project} (booking reference {ref}) ends on {deadline}. To keep it, please pay the remaining deposit of KES {deposit} before then.\n\n{howToPay}\n\nIf you need more time, call us before the deadline.\n\n{company}'),
  reservation_lapsed: T('{company}: hi {name}, your reservation of {unit} ({ref}) has ended because the deposit was not paid. Call us if you still want it.',
    'Your reservation of {unit} has ended',
    'Dear {name},\n\nYour reservation of {unit} at {project} (booking reference {ref}) has ended because the deposit was not paid by the deadline. The unit may now be offered to others.\n\nIf you still want it, or want to ask about your booking fee, please call us.\n\n{company}'),
  payment_received: T('{company}: we have received KES {amount} for {ref} on {date}. Balance KES {balance}. Thank you, {name}.',
    'Payment received: KES {amount} for {ref}',
    'Dear {name},\n\nThank you. We have received KES {amount} for {unit} at {project} (booking reference {ref}) on {date}.\n\nYour balance is now KES {balance}. You can see your statement and receipts on your account page.\n\n{company}'),
  deposit_paid: T('{company}: thank you {name}, your deposit for {ref} is complete. Balance KES {balance}; next installment KES {nextAmount} on {due}.',
    'Your deposit for {unit} is complete',
    'Dear {name},\n\nThank you: the deposit for {unit} at {project} (booking reference {ref}) is complete, and {unit} is yours on the agreed plan.\n\nBalance: KES {balance}. Your next installment is KES {nextAmount}, due on {due}. Your full schedule is on your account page.\n\n{company}'),
  due_soon: T('{company}: hi {name}, KES {amount} for {ref} is due on {due}. {howToPay}',
    'Your installment of KES {amount} is due on {due}',
    'Dear {name},\n\nA reminder that KES {amount} for {unit} at {project} (booking reference {ref}) is due on {due}.\n\n{howToPay}\n\nIf you have already paid, thank you, and please ignore this message.\n\n{company}'),
  overdue: T('{company}: hi {name}, KES {amount} for {ref} is now overdue. {howToPay} Call us if you need help.',
    'KES {amount} is overdue on {ref}',
    'Dear {name},\n\nOur records show KES {amount} overdue for {unit} at {project} (booking reference {ref}).\n\n{howToPay}\n\nIf something has changed, please call us so we can agree a way forward.\n\n{company}'),
  paid_in_full: T('{company}: congratulations {name}! {unit} ({ref}) is paid in full. We will start the title next and keep you posted.',
    'Congratulations: {unit} is paid in full',
    'Dear {name},\n\nCongratulations: {unit} at {project} (booking reference {ref}) is now paid in full, KES {total} in all. Thank you.\n\nWe will start the title next and let you know at each step. Your receipts and statement are on your account page.\n\n{company}'),
  title_processing: T('{company}: the title for {unit} ({ref}) is now being processed. We will tell you when it is ready.',
    'The title for {unit} is being processed',
    'Dear {name},\n\nThe title for {unit} at {project} (booking reference {ref}) is now being processed. We will tell you as soon as it is ready to collect.\n\n{company}'),
  title_issued: T('{company}: good news {name}, the title for {unit} ({ref}) is ready. Call us to arrange collection; bring your ID.',
    'Your title for {unit} is ready',
    'Dear {name},\n\nGood news: the title for {unit} at {project} (booking reference {ref}) is ready.\n\nPlease call us to arrange collection, and bring your national ID or passport.\n\n{company}'),
  tenancy_started: T('{company}: welcome to {unit}, {name}. Rent KES {rent} is due on day {dueDay} each month. Your tenancy reference is {ref}.',
    'Welcome to {unit}',
    'Dear {name},\n\nWelcome to {unit} at {project}. Your tenancy reference is {ref}.\n\nRent is KES {rent} a month, due on day {dueDay} of each month. {howToPay}\n\nTo report a repair or see your rent, open your account with your reference and phone number.\n\n{company}'),
  rent_due: T('{company}: hi {name}, rent of KES {amount} for {unit} is due on {due}. {howToPay}',
    'Rent of KES {amount} is due on {due}',
    'Dear {name},\n\nA reminder that rent of KES {amount} for {unit} at {project} is due on {due}.\n\n{howToPay}\n\nIf you have already paid, thank you.\n\n{company}'),
  rent_overdue: T('{company}: hi {name}, rent of KES {amount} for {unit} is overdue. {howToPay} Call us if you need help.',
    'Rent of KES {amount} is overdue',
    'Dear {name},\n\nOur records show rent of KES {amount} overdue for {unit} at {project} (tenancy {ref}).\n\n{howToPay}\n\nIf something has changed, please call us.\n\n{company}'),
  rent_received: T('{company}: we have received KES {amount} rent for {unit} on {date}. Balance KES {balance}. Thank you, {name}.',
    'Rent received: KES {amount}',
    'Dear {name},\n\nThank you. We have received KES {amount} rent for {unit} at {project} on {date}.\n\nYour balance is now KES {balance}.\n\n{company}'),
  repair_update: T('{company}: your repair "{repair}" at {unit} is {repairStatus}.',
    'Repair update: {repair}',
    'Dear {name},\n\nAn update on the repair you reported at {unit}: "{repair}" is {repairStatus}.\n\n{repairNote}\n\n{company}'),
};
export const FIELDS = ['name', 'company', 'ref', 'amount', 'balance', 'total', 'date', 'due', 'nextAmount', 'deposit', 'deadline', 'project', 'unit', 'pickup', 'howToPay', 'link',
  'rent', 'dueDay', 'repair', 'repairStatus', 'repairNote'];
const LIMITS = { sms: 480, subject: 150, email: 4000, html: 20000 };

const nairobiDay = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
const nice = (d) => new Date(d).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' });
const money = (n) => Math.round(Number(n) || 0).toLocaleString('en-KE');
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const multiLine = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
const EMAIL_RE = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;

const raw = async (tenantId) => JSON.parse((await db.get('SELECT messaging FROM tenants WHERE id = ?', [tenantId]))?.messaging || '{}');
const saveRaw = (tenantId, s) => db.run('UPDATE tenants SET messaging = ? WHERE id = ?', [JSON.stringify(s), tenantId]);
const channelOf = (ch) => (ch === 'email' ? 'email' : 'sms');
/** Whether this company's messages on a channel really go out now. `s` is the stored settings. */
const isLiveRaw = (s, ch) => providers.liveOnServer() && Boolean(s.providers?.[channelOf(ch)]?.enabled) && s.providers[channelOf(ch)].type !== 'none';
export const isLive = (s, ch) => (ch === 'email' ? s.live.email : s.live.text);

export async function settings(tenantId) {
  const s = await raw(tenantId);
  const prov = { email: providers.masked(tenantId, s.providers?.email), sms: providers.masked(tenantId, s.providers?.sms) };
  const live = { email: isLiveRaw(s, 'email'), text: isLiveRaw(s, 'sms') };
  return {
    mode: live.email || live.text ? 'live' : MODE,
    live,
    liveOnServer: providers.liveOnServer(),
    textVia: s.textVia === 'whatsapp' ? 'whatsapp' : 'sms',
    channels: { text: s.channels?.text ?? true, email: s.channels?.email ?? true },
    auto: Object.fromEntries(Object.keys(KINDS).map((k) => [k, s.auto?.[k] ?? true])),
    templates: Object.fromEntries(Object.keys(KINDS).map((k) => [k, { ...DEFAULT_TEMPLATES[k], ...(s.templates?.[k] || {}) }])),
    email: { fromName: s.email?.fromName || '', replyTo: s.email?.replyTo || '', layout: { ...DEFAULT_LAYOUT, ...(s.email?.layout || {}) } },
    providers: prov,
    catalogue: Object.fromEntries(Object.entries(providers.PROVIDERS).map(([ch, list]) => [ch, Object.fromEntries(Object.entries(list).map(([k, v]) => [k, { label: v.label, fields: v.fields }]))])),
    whatsappOk: [...providers.WHATSAPP_OK],
    defaults: DEFAULT_TEMPLATES,
    defaultLayout: DEFAULT_LAYOUT,
    kinds: KINDS,
    groups: GROUPS,
    fields: FIELDS,
  };
}

function checkFields(tpl, name) {
  const unknown = [...tpl.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((f) => !FIELDS.includes(f));
  if (unknown.length) throw new SalesError(`The ${name} uses {${unknown[0]}}, which isn't one of: ${FIELDS.map((f) => `{${f}}`).join(' ')}`);
}

export async function saveSettings(tenantId, input = {}) {
  const cur = await settings(tenantId);
  const prev = await raw(tenantId);
  const next = {
    ...prev,
    textVia: ['sms', 'whatsapp'].includes(input.textVia) ? input.textVia : cur.textVia,
    channels: { text: Boolean(input.channels?.text ?? cur.channels.text), email: Boolean(input.channels?.email ?? cur.channels.email) },
    auto: { ...cur.auto },
    templates: {},
  };
  const smsType = prev.providers?.sms?.type;
  if (next.textVia === 'whatsapp' && smsType && smsType !== 'none' && !providers.WHATSAPP_OK.has(smsType)) throw new SalesError(`${providers.PROVIDERS.sms[smsType].label} is set up for SMS only: pick another text provider before switching to WhatsApp`);
  for (const k of Object.keys(KINDS)) {
    if (input.auto && k in input.auto) next.auto[k] = Boolean(input.auto[k]);
    const own = {};
    for (const part of ['sms', 'subject', 'email', 'html']) {
      const given = input.templates?.[k]?.[part];
      const tpl = given === undefined ? cur.templates[k][part] : part === 'email' ? multiLine(given) : part === 'html' ? cleanHtml(String(given)).trim() : oneLine(given);
      const name = `"${KINDS[k].label}" ${{ sms: 'text message', subject: 'email subject', email: 'email', html: 'email HTML' }[part]}`;
      if (!tpl && part !== 'html') throw new SalesError(`Write the ${name}`);
      if (tpl.length > LIMITS[part]) throw new SalesError(`The ${name} is too long (up to ${LIMITS[part]} characters)`);
      checkFields(tpl, name);
      if (tpl !== DEFAULT_TEMPLATES[k][part]) own[part] = tpl;
    }
    if (Object.keys(own).length) next.templates[k] = own;
  }
  if (input.email) {
    const e = input.email;
    const fromName = oneLine(e.fromName ?? cur.email.fromName).replace(/["<>]/g, '').slice(0, 80);
    const replyTo = oneLine(e.replyTo ?? cur.email.replyTo);
    if (replyTo && !EMAIL_RE.test(replyTo)) throw new SalesError('Enter a valid reply-to address');
    const L = { ...cur.email.layout, ...(e.layout || {}) };
    const layout = {};
    if (L.accent && !/^#[0-9a-f]{6}$/i.test(L.accent)) throw new SalesError('The email colour must look like #1f7a4d');
    for (const [k, max] of [['accent', 7], ['header', 120], ['footer', 600], ['button', 40]]) {
      const v = k === 'footer' ? multiLine(L[k]) : oneLine(L[k]);
      if (v.length > max) throw new SalesError(`The email ${k} is too long`);
      checkFields(v, `email ${k}`);
      if (v !== DEFAULT_LAYOUT[k]) layout[k] = v;
    }
    next.email = { fromName, replyTo, layout };
  }
  await saveRaw(tenantId, next);
  return settings(tenantId);
}

/** Set the email or SMS provider. Saved secrets stay unless a new one is typed. */
export async function saveProvider(tenantId, channel, input = {}) {
  if (!['email', 'sms'].includes(channel)) throw new SalesError('Pick email or sms', 404);
  const s = await raw(tenantId);
  let p;
  try { p = providers.store(tenantId, channel, input, s.providers?.[channel] || {}); } catch (e) { throw new SalesError(e.message, e.status || 400); }
  if (channel === 'sms' && s.textVia === 'whatsapp' && p.type !== 'none' && !providers.WHATSAPP_OK.has(p.type)) throw new SalesError('Texts go by WhatsApp: pick Twilio or your own service, or switch texts to SMS first');
  s.providers = { ...(s.providers || {}), [channel]: p };
  await saveRaw(tenantId, s);
  return settings(tenantId);
}

/** Fill {fields}. Unknown {fields} are left as typed. */
export function fill(tpl, v, { lines = false, max = LIMITS.sms } = {}) {
  const out = tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k] ?? '') : m));
  return (lines ? multiLine(out) : oneLine(out)).slice(0, max);
}

/** The company's name, brand, and the web address of its site (for links and the logo). */
async function brandOf(tenantId) {
  const t = await db.get('SELECT name, brand FROM tenants WHERE id = ?', [tenantId]);
  const h = await db.get("SELECT host FROM tenant_hosts WHERE tenant_id = ? ORDER BY (kind = 'custom' AND verified) DESC, host LIMIT 1", [tenantId]).catch(() => null);
  const base = h ? (/\.localhost$/.test(h.host) ? `http://${h.host}:${process.env.PORT || 4300}` : `https://${h.host}`) : '';
  const brand = { company: t.name, ...JSON.parse(t.brand || '{}'), base };
  brand.logo = brand.logoUrl && !brand.logoUrl.startsWith('data:') ? (brand.logoUrl.startsWith('/') ? base + brand.logoUrl : brand.logoUrl) : '';
  return brand;
}

// Where buyers can't pay through Kweli's M-Pesa (production: through Clik only), messages say so.
const howToPay = (brand, ref, tenantId) => (!mpesa.allowedFor({ id: tenantId }) ? 'Pay through Clik, or call us.'
  : brand.paybill ? `Pay with M-Pesa Paybill ${brand.paybill}, account ${ref}.` : 'Pay from your account page or call us.');
const blank = Object.fromEntries(FIELDS.map((f) => [f, '']));
const CONTACT = 'SELECT name, phone, email, no_messages, consent_at FROM customers WHERE tenant_id = ? AND id = ?';

/** Values for a deal's templates, and the buyer's contacts. */
async function dealValues(deal, brand, extra = {}) {
  const c = await db.get(CONTACT, [deal.tenant_id, deal.customer_id]);
  const p = await db.get('SELECT name, kind FROM projects WHERE tenant_id = ? AND id = ?', [deal.tenant_id, deal.project_id]);
  const u = deal.plot_id ? await db.get('SELECT number FROM plots WHERE tenant_id = ? AND id = ?', [deal.tenant_id, deal.plot_id]) : null;
  const noun = { apartments: 'apartment', houses: 'house', commercial: 'unit' }[p?.kind] || 'plot';
  return {
    customer: c,
    v: { ...blank, name: String(c.name).split(/\s+/)[0], company: brand.company, ref: deal.ref, project: p?.name || '', unit: u ? `${noun} ${u.number}` : 'your booking',
      howToPay: howToPay(brand, deal.ref, deal.tenant_id), link: brand.base ? `${brand.base}/account.html` : '', date: nice(new Date()), ...extra },
  };
}

/** Money figures for a deal's messages. */
async function dealFigures(deal, kind) {
  if (!deal.plot_id) return {};
  const sum = await dealSummary(deal);
  const next = sum.nextDue ? Math.max(0, sum.nextDue.cumulative - sum.paid) : 0;
  const last = await db.get("SELECT amount FROM payments WHERE tenant_id = ? AND deal_id = ? AND status = 'success' AND amount > 0 ORDER BY completed_at DESC NULLS LAST, id DESC LIMIT 1", [deal.tenant_id, deal.id]);
  const depositLeft = Math.max(0, (sum.deposit || 0) - sum.paid);
  return {
    amount: money(kind === 'overdue' ? sum.arrears : kind === 'due_soon' ? next : last?.amount || 0),
    balance: money(sum.balance), total: money(sum.total ?? sum.price ?? 0), nextAmount: money(next), due: sum.nextDue ? nice(sum.nextDue.due) : '',
    deposit: money(depositLeft), deadline: deal.reserved_until ? nice(deal.reserved_until) : '',
  };
}

/** Values for a tenancy's templates, and the tenant's contacts. */
async function tenancyValues(ten, brand, extra = {}) {
  const c = await db.get(CONTACT, [ten.tenant_id, ten.customer_id]);
  const u = await db.get('SELECT pl.number, pr.name AS project FROM plots pl JOIN projects pr ON pr.tenant_id = pl.tenant_id AND pr.id = pl.project_id WHERE pl.tenant_id = ? AND pl.id = ?', [ten.tenant_id, ten.plot_id]);
  const bal = await db.get(`SELECT COALESCE((SELECT sum(amount) FROM rent_charges WHERE tenancy_id = ?), 0)::bigint - COALESCE((SELECT sum(amount) FROM rent_payments WHERE tenancy_id = ?), 0)::bigint AS balance`, [ten.id, ten.id]);
  return {
    customer: c,
    v: { ...blank, name: String(c.name).split(/\s+/)[0], company: brand.company, ref: ten.ref, project: u?.project || '', unit: u ? `unit ${u.number}` : 'your home',
      howToPay: howToPay(brand, ten.ref, ten.tenant_id), link: brand.base ? `${brand.base}/account.html` : '', date: nice(new Date()), rent: money(ten.rent), dueDay: String(ten.due_day),
      balance: money(bal?.balance), ...extra },
  };
}

/** Where someone can be reached: text (not for Clik-only or erased people), email if they gave one. */
const reach = (c, s) => ({
  text: s.channels.text && Boolean(c.phone) && !/^(clik|erased):/.test(String(c.phone)),
  email: s.channels.email && EMAIL_RE.test(c.email || ''),
});

/** The finished email for a template: subject, multipart body, using the company's layout. */
function renderEmail(s, brand, t, v) {
  const subject = fill(t.subject, v, { max: LIMITS.subject });
  const body = t.html ? { html: cleanHtml(fillHtml(t.html, v)) } : { text: fill(t.email, v, { lines: true, max: LIMITS.email }) };
  const out = wrap({ brand, layout: s.email.layout, body, values: { ...v, subject }, preheader: (body.text || htmlToText(body.html)).slice(0, 120) });
  return { subject, text: out.text, html: out.html };
}

/** Put one message in the outbox. Null when it was a repeat (same key) or the person opted out. */
async function queue(tenantId, s, about, c, { channel, kind, subject = '', body, html = '', key, by = '' }) {
  if (c.no_messages) return null;
  const to = channel === 'email' ? c.email : c.phone;
  const live = isLive(s, channel);
  const row = await db.get(
    `INSERT INTO outbox (tenant_id, deal_id, tenancy_id, channel, to_addr, kind, subject, body, html, status, dedupe, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, dedupe) DO NOTHING RETURNING id`,
    [tenantId, about.dealId ?? null, about.tenancyId ?? null, channel, to, kind, subject, body, html, live ? 'queued' : 'simulated', key ? `${key}:${channel}` : null, by]);
  if (!row) return null;
  if (about.dealId) {
    const label = { sms: 'SMS', whatsapp: 'WhatsApp', email: 'Email' }[channel];
    await logEvent(db, tenantId, about.dealId, 'message', `${label}${live ? '' : ' (simulated, not sent)'}: ${channel === 'email' ? subject : body}`);
  }
  return row.id;
}

/** Send a kind of message on every channel the person can be reached on. */
async function sendKind(tenantId, about, kind, extra, { key, by, only, s } = {}) {
  s ||= await settings(tenantId);
  const brand = await brandOf(tenantId);
  const { customer: c, v } = about.tenancy ? await tenancyValues(about.tenancy, brand, extra) : await dealValues(about.deal, brand, extra);
  // Automatic messages to people who only asked a question or booked a visit need their consent on record.
  if (by === 'automatic' && KINDS[kind].group === 'lead' && !c.consent_at) return [];
  const r = reach(c, s);
  const t = s.templates[kind];
  const target = about.tenancy ? { tenancyId: about.tenancy.id } : { dealId: about.deal.id };
  const ids = [];
  if (r.text && (!only || only === 'text')) ids.push(await queue(tenantId, s, target, c, { channel: s.textVia, kind, body: fill(t.sms, v), key, by }));
  if (r.email && (!only || only === 'email')) {
    const m = renderEmail(s, brand, t, v);
    ids.push(await queue(tenantId, s, target, c, { channel: 'email', kind, subject: m.subject, body: m.text, html: m.html, key, by }));
  }
  return ids.filter(Boolean);
}

/** A message from staff: one of the templates, or their own words, by text or email. */
export async function sendOne(tenantId, dealId, { kind, channel = 'text', subject, text } = {}, by = '') {
  const deal = await db.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [tenantId, Number(dealId) || 0]);
  if (!deal) throw new SalesError('Deal not found', 404);
  if (!['text', 'email'].includes(channel)) throw new SalesError('Pick text or email');
  const s = await settings(tenantId);
  const c = await db.get(CONTACT, [tenantId, deal.customer_id]);
  if (c.no_messages) throw new SalesError('This buyer asked not to get messages');
  const r = reach(c, { channels: { text: true, email: true } });
  if (channel === 'text' && !r.text) throw new SalesError(String(c.phone).startsWith('clik:') ? 'This buyer is on Clik: message them in the Clik chat' : 'No phone number for this buyer');
  if (channel === 'email' && !r.email) throw new SalesError('No email address for this buyer');
  let ids;
  if (kind && kind !== 'custom') {
    if (!KINDS[kind] || LETTING.has(kind)) throw new SalesError('Pick a message');
    ids = await sendKind(tenantId, { deal }, kind, await dealFigures(deal, kind), { by, only: channel, s: { ...s, channels: { text: true, email: true } } });
  } else {
    const body = channel === 'email' ? multiLine(text) : oneLine(text);
    if (!body) throw new SalesError('Write the message');
    if (body.length > LIMITS[channel === 'email' ? 'email' : 'sms']) throw new SalesError('That message is too long');
    if (channel === 'email') {
      const brand = await brandOf(tenantId);
      const { v } = await dealValues(deal, brand);
      const subj = (oneLine(subject) || `A message from ${brand.company}`).slice(0, LIMITS.subject);
      const m = wrap({ brand, layout: s.email.layout, body: { text: body }, values: { ...v, subject: subj }, preheader: body.slice(0, 120) });
      ids = [await queue(tenantId, s, { dealId: deal.id }, c, { channel: 'email', kind: 'custom', subject: subj, body: m.text, html: m.html, by })];
    } else {
      ids = [await queue(tenantId, s, { dealId: deal.id }, c, { channel: s.textVia, kind: 'custom', body, by })];
    }
  }
  return { ids, mode: isLive(s, channel === 'email' ? 'email' : 'sms') ? 'live' : MODE };
}

export async function outbox(tenantId, { dealId, limit = 100 } = {}) {
  const n = Math.min(500, Number(limit) || 100);
  return db.all(
    `SELECT o.id, o.deal_id, o.tenancy_id, o.channel, o.to_addr, o.kind, o.subject, o.body, o.html <> '' AS has_html, o.status, o.error, o.provider, o.attempts, o.sent_at, o.delivery, o.delivery_note, o.delivered_at, o.created_at, o.created_by,
       COALESCE(d.ref, x.ref, '') AS ref, COALESCE(c.name, c2.name, 'Test') AS customer
     FROM outbox o LEFT JOIN deals d ON d.tenant_id = o.tenant_id AND d.id = o.deal_id LEFT JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id
       LEFT JOIN tenancies x ON x.tenant_id = o.tenant_id AND x.id = o.tenancy_id LEFT JOIN customers c2 ON c2.tenant_id = x.tenant_id AND c2.id = x.customer_id
     WHERE o.tenant_id = ? ${dealId ? 'AND o.deal_id = ?' : ''} ORDER BY o.id DESC LIMIT ?`,
    dealId ? [tenantId, Number(dealId), n] : [tenantId, n]);
}

/** One email as it was (or would be) sent, for "View" in the outbox. */
export async function outboxHtml(tenantId, id) {
  const r = await db.get("SELECT html, body FROM outbox WHERE tenant_id = ? AND id = ? AND channel = 'email'", [tenantId, Number(id) || 0]);
  if (!r) throw new SalesError('Message not found', 404);
  return r.html || `<pre style="font:15px/1.5 sans-serif;white-space:pre-wrap;padding:1rem">${r.body.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])}</pre>`;
}

/** Sample values for previews on the settings screen. */
export function sample(brand, tenantId) {
  return { name: 'Amani', company: brand.company, ref: 'SPX7K2QM', amount: '93,300', balance: '1,150,000', total: '2,450,000', date: nice(new Date()), due: nice(new Date(Date.now() + 3 * 864e5)),
    nextAmount: '93,300', deposit: '735,000', deadline: nice(new Date(Date.now() + 14 * 864e5)),
    project: 'Acacia Ridge Gardens', unit: 'plot AR014', pickup: 'At the property', howToPay: howToPay(brand, 'SPX7K2QM', tenantId), link: brand.base ? `${brand.base}/account.html` : 'https://example.co.ke/account.html',
    rent: '45,000', dueDay: '5', repair: 'Kitchen tap leaking', repairStatus: 'done', repairNote: 'The plumber replaced the washer.' };
}
export const sampleFor = async (tenantId) => sample(await brandOf(tenantId), tenantId);

/** A sample email for the settings preview, with this company's layout (template and layout as typed). */
export async function previewEmail(tenantId, { template = {}, layout } = {}) {
  const s = await settings(tenantId);
  const brand = await brandOf(tenantId);
  const v = sample(brand, tenantId);
  const t = { subject: oneLine(template.subject) || 'Sample', email: multiLine(template.email) || ' ', html: template.html ? cleanHtml(String(template.html)) : '' };
  const subject = fill(t.subject, v, { max: LIMITS.subject });
  const body = t.html ? { html: cleanHtml(fillHtml(t.html, v)) } : { text: fill(t.email, v, { lines: true, max: LIMITS.email }) };
  const L = { ...s.email.layout };
  for (const k of ['accent', 'header', 'footer', 'button']) if (layout && typeof layout[k] === 'string') L[k] = layout[k].slice(0, 600);
  if (L.accent && !/^#[0-9a-f]{6}$/i.test(L.accent)) L.accent = '';
  return { subject, ...wrap({ brand, layout: L, body, values: { ...v, subject } }) };
}

/**
 * A test from the settings screen: one message of a kind, with sample details, to an address the owner
 * types. Really sent only when live; otherwise it shows the request that would go to the provider.
 */
export async function sendTest(tenantId, { channel, to, kind = 'payment_received' } = {}, by = '') {
  if (!['email', 'text'].includes(channel)) throw new SalesError('Pick email or text');
  if (!KINDS[kind]) throw new SalesError('Pick a message');
  const s = await settings(tenantId);
  const rawS = await raw(tenantId);
  const brand = await brandOf(tenantId);
  const v = sample(brand, tenantId);
  const t = s.templates[kind];
  let msg;
  if (channel === 'email') {
    to = oneLine(to);
    if (!EMAIL_RE.test(to)) throw new SalesError('Enter the email address to send the test to');
    const m = renderEmail(s, brand, t, v);
    msg = { channel: 'email', to, subject: `[Test] ${m.subject}`, text: m.text, html: m.html, fromName: s.email.fromName || brand.company, replyTo: s.email.replyTo, kind, ref: 'TEST' };
  } else {
    const digits = String(to || '').replace(/\D/g, '').replace(/^0/, '254');
    if (!/^\d{10,15}$/.test(digits)) throw new SalesError('Enter the phone number to send the test to');
    msg = { channel: s.textVia, to: digits, text: `[Test] ${fill(t.sms, v)}`, kind, ref: 'TEST' };
  }
  const p = rawS.providers?.[channelOf(msg.channel)];
  const live = isLive(s, msg.channel);
  const ins = (status, extra = {}) => db.get(
    `INSERT INTO outbox (tenant_id, channel, to_addr, kind, subject, body, html, status, provider, provider_id, error, sent_at, created_by)
     VALUES (?, ?, ?, 'test', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [tenantId, msg.channel, msg.to, msg.subject || '', msg.text, msg.html || '', status, extra.provider || '', extra.id || '', extra.error || '', status === 'sent' ? new Date().toISOString() : null, by]);
  if (!live) {
    let request = null;
    if (p && p.type !== 'none') { try { request = providers.preview(tenantId, p, msg); } catch (e) { throw new SalesError(e.message); } }
    await ins('simulated');
    return { sent: false, request, why: !p || p.type === 'none' ? 'No provider is set up yet' : !providers.liveOnServer() ? 'Live sending is off on this server' : 'The provider is switched off' };
  }
  try {
    const r = await providers.send(tenantId, p, msg);
    await ins('sent', r);
    return { sent: true, provider: r.provider, id: r.id };
  } catch (e) {
    await ins('failed', { provider: p.type, error: e.message });
    throw new SalesError(`The test failed: ${e.message}`);
  }
}

/**
 * A buyer's sign-in code (src/buyer-auth.js): sent at once, not queued, and kept in the outbox with the
 * code blanked out, so nobody reading the outbox can sign in as the buyer.
 */
export async function sendCode(tenantId, phone, text) {
  const s = await raw(tenantId);
  const set = await settings(tenantId);
  const channel = set.textVia;
  const p = s.providers?.[channelOf(channel)];
  if (!isLiveRaw(s, channel)) throw new SalesError('Codes by text are not switched on for this site. Sign in with Clik instead.', 409);
  try {
    const r = await providers.send(tenantId, p, { channel, to: phone, text, kind: 'code', ref: '' });
    await logCode(tenantId, phone, 'sent', { provider: r.provider, id: r.id, channel });
  } catch (e) {
    await logCode(tenantId, phone, 'failed', { provider: p?.type, error: e.message, channel });
    throw new SalesError("We couldn't text the code just now. Please try again, or sign in with Clik.", 502);
  }
}
export async function logCode(tenantId, phone, status, { provider = '', id = '', error = '', channel = 'sms' } = {}) {
  await db.run(`INSERT INTO outbox (tenant_id, channel, to_addr, kind, subject, body, status, provider, provider_id, error, sent_at, created_by)
    VALUES (?, ?, ?, 'code', '', ?, ?, ?, ?, ?, ?, 'sign-in')`,
  [tenantId, channel, phone, 'Sign-in code: ••••••', status, provider, id, String(error).slice(0, 500), status === 'sent' ? new Date().toISOString() : null]);
}

/** Hand queued messages to each company's provider. Failures are tried again later, up to 4 times. */
export async function deliver({ fetchImpl } = {}) {
  let sent = 0;
  // Claimed but never finished (the server stopped mid-send): we can't know if it went, so staff decide.
  await db.run(`UPDATE outbox SET status = 'failed', error = 'The server stopped while sending: check with the person before trying again'
    WHERE status = 'sending' AND COALESCE(next_try_at, created_at) < now() - interval '10 minutes'`);
  const rows = await db.all("SELECT * FROM outbox WHERE status = 'queued' AND (next_try_at IS NULL OR next_try_at <= now()) ORDER BY id LIMIT 50");
  const cache = new Map();
  for (const m of rows) {
    const claimed = await db.get("UPDATE outbox SET status = 'sending', attempts = attempts + 1, next_try_at = now() WHERE id = ? AND status = 'queued' RETURNING attempts", [m.id]);
    if (!claimed) continue;
    if (!cache.has(m.tenant_id)) cache.set(m.tenant_id, { s: await raw(m.tenant_id), brand: await brandOf(m.tenant_id) });
    const { s, brand } = cache.get(m.tenant_id);
    const p = s.providers?.[channelOf(m.channel)];
    if (!isLiveRaw(s, m.channel)) {
      await db.run("UPDATE outbox SET status = 'simulated', error = 'Live sending was switched off before it went' WHERE id = ?", [m.id]);
      continue;
    }
    // They may have opted out after it was queued.
    const who = m.deal_id ? 'SELECT c.no_messages FROM deals d JOIN customers c ON c.id = d.customer_id WHERE d.id = ?' : m.tenancy_id ? 'SELECT c.no_messages FROM tenancies t JOIN customers c ON c.id = t.customer_id WHERE t.id = ?' : null;
    if (who && (await db.get(who, [m.deal_id || m.tenancy_id]))?.no_messages) {
      await db.run("UPDATE outbox SET status = 'simulated', error = 'Not sent: the person asked not to get messages' WHERE id = ?", [m.id]);
      continue;
    }
    const ref = m.deal_id ? (await db.get('SELECT ref FROM deals WHERE id = ?', [m.deal_id]))?.ref : m.tenancy_id ? (await db.get('SELECT ref FROM tenancies WHERE id = ?', [m.tenancy_id]))?.ref : '';
    try {
      const r = await providers.send(m.tenant_id, p, { channel: m.channel, to: m.to_addr, subject: m.subject, text: m.body, html: m.html, fromName: s.email?.fromName || brand.company, replyTo: s.email?.replyTo || '', kind: m.kind, ref }, { fetchImpl });
      await db.run("UPDATE outbox SET status = 'sent', provider = ?, provider_id = ?, error = '', sent_at = now() WHERE id = ?", [r.provider, r.id, m.id]);
      sent++;
    } catch (e) {
      const again = e.retry && claimed.attempts < 4;
      await db.run(`UPDATE outbox SET status = ?, provider = ?, error = ?, next_try_at = now() + (? || ' minutes')::interval WHERE id = ?`,
        [again ? 'queued' : 'failed', p.type, String(e.message).slice(0, 500), String([1, 5, 30][claimed.attempts - 1] || 60), m.id]);
    }
  }
  return sent;
}

// Africa's Talking's delivery statuses, in words staff understand.
const AT_DELIVERY = { Success: 'delivered', Failed: 'failed', Rejected: 'failed', AbsentSubscriber: 'failed', Expired: 'failed', Sent: 'pending', Submitted: 'pending', Buffered: 'pending' };
const AT_REASON = { InsufficientCredit: 'Not enough airtime', InvalidLinkId: 'Invalid link', UserIsInactive: 'Phone inactive', UserInBlackList: 'The person blocked these messages', UserAccountSuspended: 'Account suspended',
  NotNetworkSubcriber: 'Not on that network', UserNotSubscribedToProduct: 'Not subscribed', UserDoesNotExist: 'No such number', DeliveryFailure: 'Could not be delivered', DNDReject: 'The person opted out of promotional texts' };

/**
 * A delivery report from Africa's Talking. The address carries the company's own token (Africa's Talking
 * does not sign its reports), so only the company's account can report on its messages.
 */
export async function deliveryReport(tenantId, token, body = {}) {
  const s = await raw(tenantId).catch(() => ({}));
  const want = s.providers?.sms?.type === 'africastalking' ? String(s.providers.sms.deliveryToken || '') : '';
  const a = Buffer.from(String(token || ''));
  const b = Buffer.from(want);
  if (!want || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
  const state = AT_DELIVERY[body.status];
  if (!state || !body.id) return { ok: true };
  const note = state === 'failed' ? (AT_REASON[body.failureReason] || String(body.failureReason || body.status)).slice(0, 200) : '';
  await db.run(`UPDATE outbox SET delivery = ?, delivery_note = ?, delivered_at = CASE WHEN ? = 'delivered' THEN now() ELSE delivered_at END
    WHERE tenant_id = ? AND provider = 'africastalking' AND provider_id = ? AND delivery <> 'delivered'`, [state, note, state, tenantId, String(body.id).slice(0, 100)]);
  return { ok: true };
}

/** Try a failed message again (staff). */
export async function retry(tenantId, id) {
  const r = await db.get("UPDATE outbox SET status = 'queued', next_try_at = NULL, attempts = 0 WHERE tenant_id = ? AND id = ? AND status = 'failed' RETURNING id", [tenantId, Number(id) || 0]);
  if (!r) throw new SalesError('Only a failed message can be tried again', 404);
  return { ok: true };
}

// Stage changes that send a message, keyed by the stage a deal moved to.
const STAGE_KIND = { reserved: 'reservation_made', deposit_paid: 'deposit_paid', paid_in_full: 'paid_in_full', title_processing: 'title_processing', title_issued: 'title_issued' };

/** The automatic messages, for every company (run every few minutes). Each goes once per channel (dedupe key). */
export async function run({ now = new Date() } = {}) {
  let n = 0;
  const today = nairobiDay(now);
  const tomorrow = nairobiDay(new Date(now.getTime() + 864e5));
  const soon = nairobiDay(new Date(now.getTime() + 3 * 864e5));
  const week = Math.floor(Date.parse(`${today}T00:00:00Z`) / (7 * 864e5));
  const getDeal = (t, id) => db.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [t, id]);
  for (const t of await db.all("SELECT id FROM tenants WHERE status = 'active'")) {
    const s = await settings(t.id);
    if (!s.channels.text && !s.channels.email) continue;
    const send = async (about, kind, key, extra = {}) => { if (s.auto[kind]) n += (await sendKind(t.id, about, kind, extra, { key, by: 'automatic', s })).length; };

    // Stage milestones: reservation, deposit, paid in full, title; a reservation that ran out.
    const moves = await db.all("SELECT id, deal_id, note FROM events WHERE tenant_id = ? AND kind = 'stage' AND created_at > now() - interval '2 days' ORDER BY id", [t.id]);
    for (const e of moves) {
      const to = (String(e.note).split('→')[1] || '').split(':')[0].trim();
      const kind = STAGE_KIND[to] || (to === 'lost' && /reservation expired/.test(e.note) ? 'reservation_lapsed' : null);
      if (!kind || !s.auto[kind]) continue;
      const deal = await getDeal(t.id, e.deal_id);
      if (deal) await send({ deal }, kind, `stage:${e.id}`, await dealFigures(deal, kind));
    }
    // A payment that did not complete a stage (those have their own message above).
    if (s.auto.payment_received) {
      const pays = await db.all(`SELECT p.id, p.amount, p.completed_at, p.deal_id FROM payments p WHERE p.tenant_id = ? AND p.status = 'success' AND p.amount > 0
        AND p.completed_at > now() - interval '2 days' AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.tenant_id = p.tenant_id AND o.dedupe LIKE 'pay:' || p.id || ':%')
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.tenant_id = p.tenant_id AND e.deal_id = p.deal_id AND e.kind = 'stage'
          AND (e.note LIKE '%→ reserved%' OR e.note LIKE '%→ deposit_paid%' OR e.note LIKE '%→ paid_in_full%') AND e.created_at BETWEEN p.completed_at - interval '10 minutes' AND p.completed_at + interval '10 minutes')`, [t.id]);
      for (const p of pays) {
        const deal = await getDeal(t.id, p.deal_id);
        const f = await dealFigures(deal, 'payment_received');
        await send({ deal }, 'payment_received', `pay:${p.id}`, { ...f, amount: money(p.amount), date: nice(p.completed_at) });
      }
    }
    // Deposit deadline near.
    if (s.auto.reservation_ending) {
      const ending = await db.all("SELECT * FROM deals WHERE tenant_id = ? AND stage = 'reserved' AND reserved_until > now() AND reserved_until <= now() + interval '2 days'", [t.id]);
      for (const deal of ending) await send({ deal }, 'reservation_ending', `resend:${deal.id}:${nairobiDay(deal.reserved_until)}`, await dealFigures(deal, 'reservation_ending'));
    }
    // Installments: overdue (weekly) or due in the next 3 days.
    if (s.auto.due_soon || s.auto.overdue) {
      const deals = await db.all("SELECT * FROM deals WHERE tenant_id = ? AND stage IN ('reserved', 'deposit_paid') AND plan_months IS NOT NULL", [t.id]);
      for (const deal of deals) {
        const sum = await dealSummary(deal);
        if (sum.arrears > 0) {
          if (s.auto.overdue) await send({ deal }, 'overdue', `overdue:${deal.id}:${week}`, { ...(await dealFigures(deal, 'overdue')), amount: money(sum.arrears) });
        } else if (s.auto.due_soon) {
          const row = sum.schedule.find((r) => r.status !== 'paid' && nairobiDay(r.due) > today && nairobiDay(r.due) <= soon);
          if (row) await send({ deal }, 'due_soon', `due:${deal.id}:${nairobiDay(row.due)}`, { ...(await dealFigures(deal, 'due_soon')), amount: money(Math.max(0, row.cumulative - sum.paid)), due: nice(row.due) });
        }
      }
    }
    // Site visits: booked, and the day before.
    for (const vis of await db.all("SELECT id, pickup, visit_date AS day, deal_id, created_at FROM site_visits WHERE tenant_id = ? AND status = 'booked' AND (created_at > now() - interval '1 day' OR visit_date = ?)", [t.id, tomorrow])) {
      const deal = await getDeal(t.id, vis.deal_id);
      if (!deal) continue;
      const extra = { date: nice(`${vis.day}T09:00:00+03:00`), pickup: vis.pickup || 'At the property' };
      if (new Date(vis.created_at) > new Date(now.getTime() - 864e5)) await send({ deal }, 'visit_booked', `visitbook:${vis.id}`, extra);
      if (vis.day === tomorrow) await send({ deal }, 'visit_tomorrow', `visit:${vis.id}`, extra);
    }
    if (s.auto.enquiry) {
      for (const deal of await db.all("SELECT * FROM deals WHERE tenant_id = ? AND source = 'enquiry_form' AND created_at > now() - interval '1 day'", [t.id])) await send({ deal }, 'enquiry', `enquiry:${deal.id}`);
    }

    // Lettings.
    const tenancy = (id) => db.get('SELECT * FROM tenancies WHERE tenant_id = ? AND id = ?', [t.id, id]);
    for (const x of await db.all("SELECT * FROM tenancies WHERE tenant_id = ? AND status = 'active' AND created_at > now() - interval '1 day'", [t.id])) await send({ tenancy: x }, 'tenancy_started', `ten:${x.id}`);
    for (const p of await db.all("SELECT id, tenancy_id, amount, to_char(paid_on, 'YYYY-MM-DD') AS day FROM rent_payments WHERE tenant_id = ? AND created_at > now() - interval '2 days'", [t.id])) {
      await send({ tenancy: await tenancy(p.tenancy_id) }, 'rent_received', `rentpay:${p.id}`, { amount: money(p.amount), date: nice(`${p.day}T09:00:00+03:00`) });
    }
    if (s.auto.rent_due || s.auto.rent_overdue) {
      const owing = await db.all(`SELECT x.*, COALESCE((SELECT sum(amount) FROM rent_charges r WHERE r.tenancy_id = x.id AND r.due_on <= ?::date), 0)::bigint AS due_now,
          COALESCE((SELECT sum(amount) FROM rent_payments p WHERE p.tenancy_id = x.id), 0)::bigint AS paid
        FROM tenancies x WHERE x.tenant_id = ? AND x.status = 'active'`, [today, t.id]);
      for (const x of owing) {
        const late = Number(x.due_now) - Number(x.paid);
        if (late > 0) { await send({ tenancy: x }, 'rent_overdue', `rentlate:${x.id}:${week}`, { amount: money(late) }); continue; }
        const next = await db.get("SELECT id, amount, to_char(due_on, 'YYYY-MM-DD') AS due FROM rent_charges WHERE tenancy_id = ? AND due_on > ?::date AND due_on <= ?::date ORDER BY due_on LIMIT 1", [x.id, today, soon]);
        // Only if what is charged up to then is more than what is paid (a tenant who paid ahead gets no reminder).
        const short = next ? Number(x.due_now) + next.amount - Number(x.paid) : 0;
        if (short > 0) await send({ tenancy: x }, 'rent_due', `rentdue:${next.id}`, { amount: money(Math.min(next.amount, short)), due: nice(`${next.due}T09:00:00+03:00`) });
      }
    }
    if (s.auto.repair_update) {
      for (const r of await db.all("SELECT id, tenancy_id, title, status, note FROM repairs WHERE tenant_id = ? AND tenancy_id IS NOT NULL AND status <> 'open' AND updated_at > now() - interval '1 day'", [t.id])) {
        const x = await tenancy(r.tenancy_id);
        if (x?.status === 'active') await send({ tenancy: x }, 'repair_update', `repair:${r.id}:${r.status}`, { repair: r.title, repairStatus: r.status === 'done' ? 'done' : 'being fixed', repairNote: r.note });
      }
    }
  }
  return n;
}
