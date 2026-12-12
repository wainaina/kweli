// Email and SMS providers, chosen per company (like Auth0's email and SMS provider settings).
// Each adapter turns one message into one HTTPS request to the provider; secrets (API keys, tokens,
// passwords) are encrypted per company with src/secrets.js and never sent back to the browser.
//
// Nothing really goes out unless the server sets KWELI_MESSAGES_LIVE=1 AND the company has
// switched its provider on. Otherwise messages stay "simulated" in the outbox.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import https from 'node:https';
import { seal, open, hint } from './secrets.js';

export const liveOnServer = () => process.env.KWELI_MESSAGES_LIVE === '1';

const f = (name, label, o = {}) => ({ name, label, ...o });
const SECRET = { secret: true, required: true };

/** What each provider needs. `secret` fields are encrypted; `options` makes a select. */
export const PROVIDERS = {
  email: {
    sendgrid: { label: 'SendGrid', fields: [f('apiKey', 'API key', SECRET)] },
    mailgun: { label: 'Mailgun', fields: [f('domain', 'Sending domain', { required: true, placeholder: 'mg.example.co.ke' }), f('region', 'Region', { options: ['us', 'eu'] }), f('apiKey', 'API key', SECRET)] },
    ses: { label: 'Amazon SES', fields: [f('region', 'AWS region', { required: true, placeholder: 'eu-west-1' }), f('accessKeyId', 'Access key ID', { required: true }), f('secretAccessKey', 'Secret access key', SECRET)] },
    postmark: { label: 'Postmark', fields: [f('serverToken', 'Server token', SECRET), f('stream', 'Message stream', { placeholder: 'outbound' })] },
    resend: { label: 'Resend', fields: [f('apiKey', 'API key', SECRET)] },
    smtp: { label: 'SMTP (any mail server)', fields: [f('host', 'Host', { required: true, placeholder: 'smtp.example.co.ke' }), f('port', 'Port', { placeholder: '587' }), f('secure', 'Connection', { options: ['starttls', 'tls'] }), f('user', 'User name'), f('password', 'Password', { secret: true })] },
    webhook: { label: 'Your own service (webhook)', fields: [f('url', 'HTTPS address', { required: true, placeholder: 'https://mail.example.co.ke/send' }), f('signingSecret', 'Signing secret', SECRET)] },
  },
  sms: {
    africastalking: { label: "Africa's Talking (recommended in Kenya)", fields: [f('username', 'User name', { required: true, placeholder: 'sandbox for testing' }), f('apiKey', 'API key', SECRET)] },
    twilio: { label: 'Twilio', fields: [f('accountSid', 'Account SID', { required: true }), f('authToken', 'Auth token', SECRET), f('messagingServiceSid', 'Messaging service SID (optional)')] },
    vonage: { label: 'Vonage', fields: [f('apiKey', 'API key', { required: true }), f('apiSecret', 'API secret', SECRET)] },
    infobip: { label: 'Infobip', fields: [f('baseUrl', 'Base URL', { required: true, placeholder: 'xxxxx.api.infobip.com' }), f('apiKey', 'API key', SECRET)] },
    webhook: { label: 'Your own service (webhook)', fields: [f('url', 'HTTPS address', { required: true, placeholder: 'https://sms.example.co.ke/send' }), f('signingSecret', 'Signing secret', SECRET)] },
  },
};
export const WHATSAPP_OK = new Set(['twilio', 'webhook']); // providers here that can also send WhatsApp

class ProviderError extends Error {
  constructor(msg, { status = 400, retry = false } = {}) { super(msg); this.status = status; this.retry = retry; }
}

/** The stored form: plain fields as typed, secrets sealed. Keeps saved secrets that were left blank. */
export function store(tenantId, channel, input = {}, current = {}) {
  const spec = PROVIDERS[channel]?.[input.type];
  if (!input.type || input.type === 'none') return { type: 'none' };
  if (!spec) throw new ProviderError('Pick a provider');
  const out = { type: input.type, enabled: Boolean(input.enabled), from: String(input.from ?? '').trim().slice(0, 120), config: {}, secrets: {} };
  const same = current.type === input.type;
  for (const fld of spec.fields) {
    const v = String(input.config?.[fld.name] ?? '').trim().slice(0, 2000);
    if (fld.secret) {
      if (v) out.secrets[fld.name] = seal(tenantId, v);
      else if (same && current.secrets?.[fld.name]) out.secrets[fld.name] = current.secrets[fld.name];
      else if (fld.required) throw new ProviderError(`Enter the ${fld.label}`);
    } else {
      if (fld.options && v && !fld.options.includes(v)) throw new ProviderError(`Pick the ${fld.label}`);
      if (fld.required && !v) throw new ProviderError(`Enter the ${fld.label}`);
      out.config[fld.name] = v;
    }
  }
  if (channel === 'email' && !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(out.from)) throw new ProviderError('Enter the address emails come from, e.g. hello@example.co.ke');
  // Africa's Talking can send from its shared short code until the company's own sender ID is approved.
  if (channel === 'sms' && !out.from && !['webhook', 'africastalking'].includes(input.type) && !(input.type === 'twilio' && out.config.messagingServiceSid)) throw new ProviderError('Enter the sender ID or number texts come from');
  // Africa's Talking posts delivery reports to an address with this company's own unguessable token.
  if (input.type === 'africastalking') out.deliveryToken = same && current.deliveryToken ? current.deliveryToken : crypto.randomBytes(18).toString('base64url');
  if (out.config.url) checkUrl(out.config.url);
  // Regions become part of the provider's host name: only real region names.
  if (input.type === 'ses' && !/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/.test(out.config.region || '')) throw new ProviderError('Enter an AWS region such as eu-west-1');
  if (input.type === 'mailgun' && out.config.region && !['us', 'eu'].includes(out.config.region)) throw new ProviderError('Pick the Mailgun region');
  if (input.type === 'smtp' && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(out.config.host || '')) throw new ProviderError('Enter the mail server name, e.g. smtp.example.co.ke');
  if (out.config.baseUrl && !/^[a-z0-9.-]+\.infobip\.com$/i.test(out.config.baseUrl.replace(/^https:\/\//, ''))) throw new ProviderError('The Infobip base URL looks like xxxxx.api.infobip.com');
  return out;
}

/** For the browser: no secrets, only that one is saved and a hint of it. */
export function masked(tenantId, p = {}) {
  if (!p.type || p.type === 'none') return { type: 'none' };
  const saved = {};
  for (const [k, v] of Object.entries(p.secrets || {})) {
    // Never enough to rebuild it: the last 4 characters of a long key, nothing of a short secret.
    try { const v2 = open(tenantId, v); saved[k] = v2.length >= 16 ? `saved (…${v2.slice(-4)})` : 'saved'; } catch { saved[k] = 'saved (unreadable: enter it again)'; }
  }
  return { type: p.type, enabled: Boolean(p.enabled), from: p.from || '', config: p.config || {}, saved, ...(p.deliveryToken ? { deliveryPath: `/api/messages/delivery/africastalking/${encodeURIComponent(tenantId)}/${p.deliveryToken}` } : {}) };
}

const unseal = (tenantId, p) => Object.fromEntries(Object.entries(p.secrets || {}).map(([k, v]) => [k, open(tenantId, v)]));

function checkUrl(u) {
  let url;
  try { url = new URL(u); } catch { throw new ProviderError('Enter a full web address starting with https://'); }
  const local = /^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(local && process.env.NODE_ENV !== 'production')) throw new ProviderError('The address must start with https://');
  return url;
}

/** No requests to private networks from a company-supplied address (outside development). */
const BLOCKED = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) BLOCKED.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2002::', 16]]) BLOCKED.addSubnet(a, n, 'ipv6');
export function isPrivate(addr) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped) return BLOCKED.check(mapped[1], 'ipv4');
  return net.isIPv6(addr) ? BLOCKED.check(addr, 'ipv6') : BLOCKED.check(addr, 'ipv4');
}

/** The one public address a company-supplied host resolves to; refuses private networks (outside development). */
async function publicAddress(hostname) {
  const addrs = net.isIP(hostname) ? [{ address: hostname, family: net.isIP(hostname) }] : await dns.lookup(hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivate(a.address))) throw new ProviderError('That address points to a private network');
  return addrs[0];
}

/** POST to the address that was checked, so DNS can't change between the check and the request. */
function pinnedPost(url, { headers, body }, addr) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, timeout: 15000,
      lookup: (_h, opts, cb) => (opts?.all ? cb(null, [addr]) : cb(null, addr.address, addr.family)) }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (data.length < 65536) data += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: async () => data }));
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

const plus = (phone) => `+${String(phone).replace(/\D/g, '')}`;
const digits = (phone) => String(phone).replace(/\D/g, '');
const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')).toString();
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
const fromHeader = (name, addr) => (name ? `"${String(name).replace(/["\\\r\n]/g, '')}" <${addr}>` : addr);

function sign(secret, body) {
  const ts = String(Math.floor(Date.now() / 1000));
  return { 'X-Kweli-Timestamp': ts, 'X-Kweli-Signature': `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` };
}

/** AWS Signature Version 4 for one SES v2 request. */
function sigv4({ region, accessKeyId, secretAccessKey, host, path, body, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const h = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
  const headers = { 'content-type': 'application/json', host, 'x-amz-date': amzDate };
  const names = Object.keys(headers).sort();
  const canonical = ['POST', path, '', ...names.map((n) => `${n}:${headers[n]}`), '', names.join(';'), h(body)].join('\n');
  const scope = `${day}/${region}/ses/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, h(canonical)].join('\n');
  const kSign = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), 'ses'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSign).update(toSign).digest('hex');
  return { 'Content-Type': 'application/json', 'X-Amz-Date': amzDate, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

/**
 * The HTTPS request for one message. msg: { channel: 'email'|'sms'|'whatsapp', to, subject, text, html,
 * fromName, replyTo, kind, ref }. Pure apart from the clock, so tests can check every provider's shape.
 */
export function buildRequest(p, s, msg) {
  const c = p.config || {};
  const t = p.type;
  if (msg.channel === 'email') {
    const from = p.from;
    switch (t) {
      case 'sendgrid': return { url: 'https://api.sendgrid.com/v3/mail/send', headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ personalizations: [{ to: [{ email: msg.to }] }], from: { email: from, name: msg.fromName || undefined }, reply_to: msg.replyTo ? { email: msg.replyTo } : undefined, subject: msg.subject,
          content: [{ type: 'text/plain', value: msg.text }, ...(msg.html ? [{ type: 'text/html', value: msg.html }] : [])] }) };
      case 'mailgun': return { url: `https://api${c.region === 'eu' ? '.eu' : ''}.mailgun.net/v3/${encodeURIComponent(c.domain)}/messages`, headers: { Authorization: basic('api', s.apiKey), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form({ from: fromHeader(msg.fromName, from), to: msg.to, subject: msg.subject, text: msg.text, html: msg.html, 'h:Reply-To': msg.replyTo }) };
      case 'postmark': return { url: 'https://api.postmarkapp.com/email', headers: { 'X-Postmark-Server-Token': s.serverToken, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ From: fromHeader(msg.fromName, from), To: msg.to, Subject: msg.subject, TextBody: msg.text, HtmlBody: msg.html || undefined, ReplyTo: msg.replyTo || undefined, MessageStream: c.stream || 'outbound' }) };
      case 'resend': return { url: 'https://api.resend.com/emails', headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: fromHeader(msg.fromName, from), to: [msg.to], subject: msg.subject, text: msg.text, html: msg.html || undefined, reply_to: msg.replyTo || undefined }) };
      case 'ses': {
        const host = `email.${c.region}.amazonaws.com`;
        const path = '/v2/email/outbound-emails';
        const body = JSON.stringify({ FromEmailAddress: fromHeader(msg.fromName, from), Destination: { ToAddresses: [msg.to] }, ReplyToAddresses: msg.replyTo ? [msg.replyTo] : undefined,
          Content: { Simple: { Subject: { Data: msg.subject, Charset: 'UTF-8' }, Body: { Text: { Data: msg.text, Charset: 'UTF-8' }, ...(msg.html ? { Html: { Data: msg.html, Charset: 'UTF-8' } } : {}) } } } });
        return { url: `https://${host}${path}`, headers: sigv4({ region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: s.secretAccessKey, host, path, body }), body };
      }
      case 'webhook': {
        const body = JSON.stringify({ channel: 'email', to: msg.to, from, fromName: msg.fromName, replyTo: msg.replyTo, subject: msg.subject, text: msg.text, html: msg.html, kind: msg.kind, ref: msg.ref });
        return { url: c.url, headers: { 'Content-Type': 'application/json', ...sign(s.signingSecret, body) }, body };
      }
      default: throw new ProviderError(`${t} can't send email here`);
    }
  }
  const wa = msg.channel === 'whatsapp';
  if (wa && !WHATSAPP_OK.has(t)) throw new ProviderError(`${PROVIDERS.sms[t]?.label || t} is set up for SMS only here: pick Twilio or your own service for WhatsApp`);
  switch (t) {
    case 'africastalking': return { url: c.username === 'sandbox' ? 'https://api.sandbox.africastalking.com/version1/messaging' : 'https://api.africastalking.com/version1/messaging',
      headers: { apiKey: s.apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ username: c.username, to: plus(msg.to), message: msg.text, from: p.from }) };
    case 'twilio': return { url: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(c.accountSid)}/Messages.json`, headers: { Authorization: basic(c.accountSid, s.authToken), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ To: `${wa ? 'whatsapp:' : ''}${plus(msg.to)}`, From: c.messagingServiceSid ? undefined : `${wa ? 'whatsapp:' : ''}${p.from}`, MessagingServiceSid: c.messagingServiceSid, Body: msg.text }) };
    case 'vonage': return { url: 'https://rest.nexmo.com/sms/json', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ api_key: c.apiKey, api_secret: s.apiSecret, from: p.from, to: digits(msg.to), text: msg.text, type: /[^\x00-\x7f]/.test(msg.text) ? 'unicode' : undefined }) };
    case 'infobip': return { url: `https://${c.baseUrl.replace(/^https:\/\//, '')}/sms/2/text/advanced`, headers: { Authorization: `App ${s.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ messages: [{ destinations: [{ to: digits(msg.to) }], from: p.from, text: msg.text }] }) };
    case 'webhook': {
      const body = JSON.stringify({ channel: msg.channel, to: plus(msg.to), from: p.from, text: msg.text, kind: msg.kind, ref: msg.ref });
      return { url: c.url, headers: { 'Content-Type': 'application/json', ...sign(s.signingSecret, body) }, body };
    }
    default: throw new ProviderError(`${t} can't send texts here`);
  }
}

/** The provider's own message id from its answer, and whether it really accepted the message. */
function accepted(t, status, data) {
  if (status === 429 || status >= 500) return { ok: false, retry: true };
  if (status < 200 || status >= 300) return { ok: false, retry: false };
  switch (t) {
    case 'africastalking': { const r = data?.SMSMessageData?.Recipients?.[0]; return r && [100, 101, 102].includes(r.statusCode) ? { ok: true, id: r.messageId } : { ok: false, retry: false, why: r?.status || data?.SMSMessageData?.Message }; }
    case 'vonage': { const m = data?.messages?.[0]; return m?.status === '0' ? { ok: true, id: m['message-id'] } : { ok: false, retry: m?.status === '1', why: m?.['error-text'] }; }
    case 'twilio': return { ok: true, id: data?.sid };
    case 'infobip': return { ok: true, id: data?.messages?.[0]?.messageId };
    case 'sendgrid': return { ok: true, id: '' };
    case 'mailgun': return { ok: true, id: data?.id };
    case 'postmark': return data?.ErrorCode ? { ok: false, retry: false, why: data.Message } : { ok: true, id: data?.MessageID };
    case 'resend': return { ok: true, id: data?.id };
    case 'ses': return { ok: true, id: data?.MessageId };
    default: return { ok: true, id: data?.id || '' };
  }
}

async function smtpSend(p, s, msg) {
  let nodemailer;
  try { nodemailer = (await import('nodemailer')).default; } catch { throw new ProviderError('SMTP needs the nodemailer package installed on the server'); }
  const c = p.config;
  const port = Number(c.port) || (c.secure === 'tls' ? 465 : 587);
  const addr = process.env.NODE_ENV === 'production' ? await publicAddress(c.host) : null;
  const tr = nodemailer.createTransport({ host: addr ? addr.address : c.host, port, secure: c.secure === 'tls', requireTLS: c.secure !== 'tls', tls: { servername: c.host }, auth: c.user ? { user: c.user, pass: s.password } : undefined, connectionTimeout: 15000 });
  const r = await tr.sendMail({ from: fromHeader(msg.fromName, p.from), to: msg.to, replyTo: msg.replyTo || undefined, subject: msg.subject, text: msg.text, html: msg.html || undefined });
  return { id: r.messageId || '' };
}

/** Send one message through the company's provider. Throws ProviderError (with .retry) when it fails. */
export async function send(tenantId, p, msg, { fetchImpl = globalThis.fetch } = {}) {
  if (!p || p.type === 'none') throw new ProviderError('No provider set up');
  const s = unseal(tenantId, p);
  if (p.type === 'smtp') return { provider: 'smtp', ...(await smtpSend(p, s, msg)) };
  const req = buildRequest(p, s, msg);
  // A company's own address: checked to be public, then called at exactly that address (production).
  const pin = p.config?.url && process.env.NODE_ENV === 'production' && fetchImpl === globalThis.fetch ? await publicAddress(new URL(req.url).hostname) : null;
  let res;
  try {
    res = pin ? await pinnedPost(req.url, req, pin) : await fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: AbortSignal.timeout(15000), redirect: 'error' });
  } catch (e) {
    // A timeout may mean it went through: don't send it again on our own (staff can).
    const timeout = /timed? ?out|abort/i.test(`${e.name} ${e.message}`);
    throw new ProviderError(`Could not reach ${p.type}: ${timeout ? 'no answer in 15 seconds (it may have been sent)' : e.message}`, { retry: !timeout });
  }
  const raw = await res.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(raw); } catch { /* some answer in plain text */ }
  const r = accepted(p.type, res.status, data);
  if (!r.ok) throw new ProviderError(`${p.type} said ${res.status}${r.why ? `: ${r.why}` : raw ? `: ${raw.slice(0, 200)}` : ''}`, { retry: r.retry });
  return { provider: p.type, id: String(r.id || '') };
}

/** The request as staff may see it on a test: secrets replaced. */
export function preview(tenantId, p, msg) {
  if (p.type === 'smtp') return { url: `smtp://${p.config.host}:${p.config.port || 587}`, headers: {}, body: `From: ${p.from}\nTo: ${msg.to}\nSubject: ${msg.subject}` };
  const s = unseal(tenantId, p);
  const req = buildRequest(p, s, msg);
  let text = JSON.stringify(req);
  for (const v of Object.values(s)) if (v) text = text.split(v).join('•••');
  for (const v of Object.values(s)) if (v) text = text.split(Buffer.from(v).toString('base64')).join('•••');
  const out = JSON.parse(text);
  for (const k of Object.keys(out.headers)) if (/^authorization$/i.test(k)) out.headers[k] = `${out.headers[k].split(' ')[0]} •••`;
  return out;
}

export { ProviderError };
