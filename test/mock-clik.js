// A stand-in Clik for tests, following the shapes in Clik PR #686 (/developers/platforms) and the
// partner API (listings, deals, customers). In memory; nothing leaves the machine.
import http from 'node:http';
import crypto from 'node:crypto';

const hex = (n) => crypto.randomBytes(n).toString('hex');
const PLATFORM_KEY = 'clik_test_platformkey_' + hex(8);

export async function startMockClik() {
  const state = {
    platformKey: PLATFORM_KEY,
    platformScopes: ['platform:manage'],
    sessions: new Map(),      // pls_ → { id, external_id, business_name, return_url, status, business, keyRead }
    businesses: new Map(),    // biz_ → { id, external_id, name, status, key }
    keys: new Map(),          // business key → biz_
    listings: new Map(),      // `${biz}:${lst}` → listing
    deals: new Map(),         // deal_ → deal (with .business)
    customers: new Map(),     // cus_ → { id, name }
    calls: [],
  };
  const err = (res, status, type, message) => json(res, status, { error: { type, message } });
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const bizView = (b) => ({ id: b.id, object: 'platform_business', external_id: b.external_id, name: b.name, status: b.status, livemode: false,
    verified: false, scopes: ['listings:read', 'listings:write', 'deals:read', 'deals:write'], key: { prefix: b.key ? b.key.slice(0, 18) : null, status: b.key ? 'active' : 'revoked' } });
  const newKey = (biz) => {
    const k = 'clik_test_' + hex(16);
    for (const [old, b] of state.keys) if (b === biz) state.keys.delete(old);
    state.keys.set(k, biz);
    state.businesses.get(biz).key = k;
    return k;
  };

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const data = body ? JSON.parse(body) : undefined;
    const url = new URL(req.url, 'http://x');
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
    state.calls.push(`${req.method} ${url.pathname}`);
    const p = url.pathname;
    let m;

    // ---------- platform (Kweli's own key) ----------
    if (p.startsWith('/api/v1/platform/')) {
      if (auth !== state.platformKey) return err(res, 401, 'invalid_key', 'Invalid API key.');
      if (!state.platformScopes.includes('platform:manage')) return err(res, 403, 'insufficient_scope', 'This key lacks the platform:manage scope.');
      if (p === '/api/v1/platform/link-sessions' && req.method === 'POST') {
        if (!/^https:|^http:\/\/([a-z0-9-]+\.)*localhost(:\d+)?\//.test(String(data.return_url))) return err(res, 400, 'invalid_return_url', 'return_url must be https.');
        const id = 'pls_' + hex(16);
        const s = { id, external_id: data.external_id, business_name: data.business_name, return_url: data.return_url, status: 'open', business: null, keyRead: false };
        state.sessions.set(id, s);
        return json(res, 201, { id, object: 'platform_link_session', url: `http://clik.test/platform/connect/${id}`, status: 'open', external_id: data.external_id, livemode: false, expires_at: new Date(Date.now() + 3600e3).toISOString() });
      }
      if ((m = p.match(/^\/api\/v1\/platform\/link-sessions\/(pls_[0-9a-f]{32})$/))) {
        const s = state.sessions.get(m[1]);
        if (!s) return err(res, 404, 'not_found', 'No such link session.');
        const out = { id: s.id, object: 'platform_link_session', status: s.status, external_id: s.external_id, livemode: false, business: s.business };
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
        const rows = all.slice(from, from + Math.min(limit + 1, 100)); // same cap as Clik
        return json(res, 200, { object: 'list', data: rows.slice(0, limit).map(bizView), has_more: rows.length > limit });
      }
      if ((m = p.match(/^\/api\/v1\/platform\/businesses\/(biz_[0-9a-f]{24})(?:\/([a-z-]+))?$/))) {
        const b = state.businesses.get(m[1]);
        if (!b) return err(res, 404, 'not_found', 'No such business on this platform.');
        const action = m[2];
        if (!action) return json(res, 200, bizView(b));
        if (action === 'rotate-key') {
          if (b.status === 'revoked') return err(res, 409, 'key_revoked', 'The owner revoked this key.');
          const k = newKey(b.id);
          return json(res, 200, { object: 'platform_business_key', business: b.id, api_key: k, key_prefix: k.slice(0, 18) });
        }
        if (action === 'suspend') b.status = 'suspended';
        else if (action === 'resume') b.status = 'active';
        else if (action === 'revoke') {
          b.status = 'revoked';
          for (const [k, v] of state.keys) if (v === b.id) state.keys.delete(k);
          b.key = null;
        } else return err(res, 404, 'not_found', 'Unknown action.');
        return json(res, 200, bizView(b));
      }
      return err(res, 404, 'not_found', 'Not found');
    }

    // ---------- a business's own key ----------
    const biz = state.keys.get(auth);
    if (!biz) return err(res, 401, 'invalid_key', 'Invalid API key.');
    if (state.businesses.get(biz).status === 'suspended') return err(res, 401, 'suspended_key', 'This business is suspended.');
    if (p === '/api/v1/listings' && req.method === 'POST') {
      const out = [];
      for (const l of data.listings) {
        const k = `${biz}:${l.external_id}`;
        const prev = state.listings.get(k);
        const id = prev?.id || 'lst_' + hex(12);
        const commit = ['land_sale', 'long_rental', ...(state.propertySale ? ['property_sale'] : [])].includes(l.listing_class);
        const book = l.listing_class === 'short_stay';
        state.listings.set(k, { ...l, id, commit_url: commit ? `http://clik.test/commit/${id}` : null, book_url: book ? `http://clik.test/book/${id}` : null });
        out.push({ external_id: l.external_id, id, result: prev ? 'unchanged' : 'created' });
      }
      return json(res, 200, { data: out });
    }
    if (p === '/api/v1/listings') {
      const rows = [...state.listings.entries()].filter(([k]) => k.startsWith(biz + ':')).map(([, v]) => v);
      return json(res, 200, { data: rows, has_more: false });
    }
    if ((m = p.match(/^\/api\/v1\/listings\/(lst_[0-9a-f]{24})$/))) {
      const l = [...state.listings.entries()].find(([k, v]) => k.startsWith(biz + ':') && v.id === m[1]);
      return l ? json(res, 200, l[1]) : err(res, 404, 'not_found', 'No such listing.');
    }
    if ((m = p.match(/^\/api\/v1\/deals\/(deal_[0-9a-f]{24})$/))) {
      const d = state.deals.get(m[1]);
      return d && d.business === biz ? json(res, 200, d.view) : err(res, 404, 'not_found', 'No such deal.');
    }
    if ((m = p.match(/^\/api\/v1\/customers\/(cus_[0-9a-f]{24})$/))) {
      const c = state.customers.get(m[1]);
      return c ? json(res, 200, c) : err(res, 404, 'not_found', 'No such customer.');
    }
    return err(res, 404, 'not_found', 'Not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    state,
    platformKey: PLATFORM_KEY,
    /** The owner approves a link session on Clik (creates the business the first time). */
    approve(sessionId) {
      const s = state.sessions.get(sessionId);
      let b = [...state.businesses.values()].find((x) => x.external_id === s.external_id);
      if (!b) {
        b = { id: 'biz_' + hex(12), external_id: s.external_id, name: s.business_name, status: 'active', key: null };
        state.businesses.set(b.id, b);
      }
      b.status = 'active';
      s.status = 'completed';
      s.business = b.id;
      return b.id;
    },
    listingFor(biz, externalId) {
      return state.listings.get(`${biz}:${externalId}`);
    },
    /** A deal a customer started on Clik. */
    addDeal(biz, listing, { state: st = 'draft', customerName = 'Clik Buyer (test)' } = {}) {
      const id = 'deal_' + hex(12);
      const cus = 'cus_' + hex(12);
      state.customers.set(cus, { id: cus, object: 'customer', name: customerName });
      const d = { business: biz, view: { id, object: 'deal', state: st, listing: listing.id, listing_external_id: listing.external_id, customer: cus, totals: { paid: 0, due_now: 0 } } };
      state.deals.set(id, d);
      return d.view;
    },
    setDeal(id, fields) {
      Object.assign(state.deals.get(id).view, fields);
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Sign a webhook body the way Clik does: Clik-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">. */
export function signWebhook(body, secret, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}
