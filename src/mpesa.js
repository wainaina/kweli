// M-Pesa via Safaricom Daraja (STK Push + C2B Paybill), with a local simulator.
//
// MPESA_MODE=simulate (default): no network calls; the buyer page shows a simulated
//   phone prompt and approving it completes the payment through the same code path
//   a real Daraja callback uses.
// MPESA_MODE=sandbox | production: real Daraja calls. Needs MPESA_CONSUMER_KEY,
//   MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY and a public HTTPS
//   PUBLIC_BASE_URL that Safaricom can reach for callbacks.
import crypto from 'node:crypto';
import { db } from './db.js';
import { SalesError, addPendingPayment } from './sales.js';

// Per-transaction M-Pesa limit for customers (KES). Check Safaricom's current limits before going live.
export const MAX_PER_TRANSACTION = Number(process.env.MPESA_MAX_PER_TRANSACTION || 250000);
export const MODE =(process.env.MPESA_MODE || 'simulate').toLowerCase();
// In production buyers reserve and pay through Clik only (decision SC-1): Kweli never takes money through
// its own M-Pesa there. The simulator (a demo: no money moves) still works, and so does sandbox/live off
// production for development. Live M-Pesa set in production is switched off, loudly, rather than taking
// the site down: see the warning in server.js.
export const LIVE_ALLOWED = MODE === 'simulate' || process.env.NODE_ENV !== 'production';
// In production even the simulator is only for Kweli's own demo companies: on a real company's site it
// would let anyone hold real stock with a pretend payment.
const DEMO_IDS = new Set(String(process.env.KWELI_DEMO_TENANTS ?? 'savanna,mlima').split(',').map((s) => s.trim()).filter(Boolean));
/** May this company's buyers pay through Kweli's M-Pesa (or its simulator) at all? */
export const allowedFor = (tenant) => process.env.NODE_ENV !== 'production' || (MODE === 'simulate' && DEMO_IDS.has(tenant?.id));
/** …and is that the simulator (a demo: no money moves)? */
export const demoFor = (tenant) => MODE === 'simulate' && allowedFor(tenant);
export const CLIK_ONLY = 'Reserve with Clik: this company takes bookings and payments through Clik.';
const HOST = MODE === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
// Callback URLs carry a secret path segment: Daraja does not sign its callbacks.
export const CALLBACK_SECRET = process.env.MPESA_CALLBACK_SECRET || crypto.randomBytes(16).toString('hex');

let token = { value: '', expires: 0 };
async function accessToken() {
  if (token.value && Date.now() < token.expires) return token.value;
  const { MPESA_CONSUMER_KEY: key, MPESA_CONSUMER_SECRET: secret } = process.env;
  if (!key || !secret) throw new SalesError('M-Pesa is not configured (consumer key/secret missing)', 503);
  const res = await fetch(`${HOST}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64') },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new SalesError(`M-Pesa auth failed (${res.status})`, 502);
  const body = await res.json();
  token = { value: body.access_token, expires: Date.now() + (Number(body.expires_in) - 60) * 1000 };
  return token.value;
}

const timestamp = () => {
  // Daraja wants EAT (UTC+3) as yyyyMMddHHmmss.
  const d = new Date(Date.now() + 3 * 3600000).toISOString();
  return d.slice(0, 19).replace(/[-T:]/g, '');
};

/** Ask the buyer's phone for a payment. Returns the checkout id to track it. */
// Phase 1: one platform-wide Daraja account (or the simulator) for every tenant. Per-tenant Paybills are Phase 2.
export async function stkPush(tenantId, { dealId, ref, amount, phone, description }) {
  amount = Math.round(Number(amount));
  if (!(amount >= 1)) throw new SalesError('Enter an amount');
  if (amount > MAX_PER_TRANSACTION)
    throw new SalesError(`M-Pesa allows up to KES ${MAX_PER_TRANSACTION.toLocaleString()} per payment. Pay in parts, or by bank transfer.`);
  let checkoutId;
  if (MODE === 'simulate') {
    checkoutId = 'SIM_' + crypto.randomBytes(8).toString('hex');
  } else {
    const shortcode = process.env.MPESA_SHORTCODE;
    const ts = timestamp();
    const res = await fetch(`${HOST}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: Buffer.from(shortcode + process.env.MPESA_PASSKEY + ts).toString('base64'),
        Timestamp: ts,
        TransactionType: 'CustomerPayBillOnline',
        Amount: amount,
        PartyA: phone,
        PartyB: shortcode,
        PhoneNumber: phone,
        CallBackURL: `${process.env.PUBLIC_BASE_URL}/api/mpesa/callback/${CALLBACK_SECRET}`,
        AccountReference: ref.slice(0, 12),
        TransactionDesc: String(description || 'Land payment').slice(0, 13),
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ResponseCode !== '0') throw new SalesError(body.errorMessage || body.ResponseDescription || 'M-Pesa request failed', 502);
    checkoutId = body.CheckoutRequestID;
  }
  await addPendingPayment(tenantId, { dealId, amount, phone, checkoutId });
  return { checkoutId, simulated: MODE === 'simulate' };
}

/** Parse a Daraja STK callback body into a payment result. */
export function parseStkCallback(body) {
  const cb = body?.Body?.stkCallback;
  if (!cb?.CheckoutRequestID) throw new SalesError('Malformed callback');
  const items = Object.fromEntries((cb.CallbackMetadata?.Item || []).map((i) => [i.Name, i.Value]));
  return {
    checkoutId: cb.CheckoutRequestID,
    ok: Number(cb.ResultCode) === 0,
    receipt: items.MpesaReceiptNumber,
    amount: items.Amount != null ? Math.round(Number(items.Amount)) : undefined,
    phone: items.PhoneNumber != null ? String(items.PhoneNumber) : '',
    resultDesc: cb.ResultDesc,
  };
}

/** Build the callback the simulator "sends", in Daraja's own shape. */
export async function simulatedCallback(tenantId, checkoutId, approve) {
  const pay = await db.get('SELECT * FROM payments WHERE tenant_id = ? AND checkout_id = ?', [tenantId, String(checkoutId)]);
  if (!pay) throw new SalesError('Unknown payment request', 404);
  const receipt = 'SIM' + crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 7);
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: 'SIM',
        CheckoutRequestID: checkoutId,
        ResultCode: approve ? 0 : 1032,
        ResultDesc: approve ? 'The service request is processed successfully.' : 'Request cancelled by user',
        ...(approve && {
          CallbackMetadata: {
            Item: [
              { Name: 'Amount', Value: pay.amount },
              { Name: 'MpesaReceiptNumber', Value: receipt },
              { Name: 'PhoneNumber', Value: Number(pay.phone) },
            ],
          },
        }),
      },
    },
  };
}
