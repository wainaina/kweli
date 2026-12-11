// Test harness: an in-memory Postgres (PGlite), the two demo tenants, and the app on a random port.
// Requests pick their tenant with the Host header, exactly as browsers do.
import http from 'node:http';

process.env.KWELI_DB = 'memory';
process.env.MPESA_MODE = 'simulate';
process.env.DEMO_STAFF_PASSWORD = 'test-password-123';
delete process.env.CLIK_URL;
delete process.env.CLIK_API_KEY;
delete process.env.CLIK_PLATFORM_KEY;
delete process.env.DATABASE_URL;

export const PASSWORD = process.env.DEMO_STAFF_PASSWORD;
export const SUPER = 'super-secret-for-tests';

export async function start() {
  const { init } = await import('../src/db.js');
  const db = await init();
  const { seed } = await import('../src/seed.js');
  await seed();
  const { createApp } = await import('../src/app.js');
  const server = http.createServer(createApp({ superPassword: SUPER }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  /** request(host, method, path, { body, token }) → { status, body } */
  const request = (host, method, path, { body, token, headers = {}, raw } = {}) =>
    new Promise((resolve, reject) => {
      const data = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, method, path, headers: {
        Host: `${host}:${port}`,
        ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), // raw: give your own Content-Type
        ...(token && { Authorization: `Bearer ${token}` }),
        ...headers,
      } }, (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let parsed = buf;
          try { parsed = JSON.parse(buf); } catch {}
          resolve({ status: res.statusCode, body: parsed, headers: res.headers });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  const login = async (host, email, password = PASSWORD) => {
    const r = await request(host, 'POST', '/api/admin/login', { body: { email, password } });
    if (r.status !== 200) throw new Error(`login ${email}@${host}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token;
  };
  return { port, request, login, db, close: () => new Promise((r) => server.close(r)) };
}
