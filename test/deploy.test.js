// Packaging and the worker split: roles, /health and /ready, the schema version table, job locks.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
const { start } = await import('./helpers.js');
const { open, migrate, schemaVersion, SCHEMA_VERSION, STEPS } = await import('../src/db.js');
const { resolveRole, servesWeb, runsJobs } = await import('../src/roles.js');
const jobs = await import('../src/jobs.js');

let h;
before(async () => (h = await start()));
after(() => h.close());

test('role: all by default; web or worker only with a Postgres DATABASE_URL; anything else refused', () => {
  const PG = 'postgres://kweli@db:5432/kweli';
  assert.deepEqual(resolveRole({}), { role: 'all', note: '' });
  assert.deepEqual(resolveRole({ KWELI_ROLE: 'web', DATABASE_URL: PG }), { role: 'web', note: '' });
  assert.deepEqual(resolveRole({ KWELI_ROLE: ' Worker ', DATABASE_URL: PG }), { role: 'worker', note: '' });
  assert.deepEqual(resolveRole({ KWELI_ROLE: 'all', DATABASE_URL: PG }), { role: 'all', note: '' });
  // The embedded database is one process: keep today's behaviour and say why.
  const dev = resolveRole({ KWELI_ROLE: 'worker' });
  assert.equal(dev.role, 'all');
  assert.match(dev.note, /DATABASE_URL/);
  assert.throws(() => resolveRole({ KWELI_ROLE: 'cron', DATABASE_URL: PG }), /not one of web, worker, all/);
  assert.equal(servesWeb('web') && servesWeb('all') && !servesWeb('worker'), true);
  assert.equal(runsJobs('worker') && runsJobs('all') && !runsJobs('web'), true);
});

test('/health and /ready answer on any host, before tenant resolution', async () => {
  for (const host of ['savanna.localhost', 'kweli.localhost', 'no-such-company.example.com', '10.0.0.5']) {
    const r = await h.request(host, 'GET', '/health');
    assert.equal(r.status, 200, host);
    assert.equal(r.body.ok, true);
    assert.equal(r.headers['cache-control'], 'no-store');
    const ready = await h.request(host, 'GET', '/ready');
    assert.equal(ready.status, 200, host);
    assert.deepEqual(ready.body, { ok: true, schema: SCHEMA_VERSION, want: SCHEMA_VERSION });
  }
});

test('/ready is 503 while the schema is behind this code', async () => {
  const saved = await h.db.all('SELECT version, name FROM schema_versions');
  await h.db.run('DELETE FROM schema_versions');
  try {
    const r = await h.request('savanna.localhost', 'GET', '/ready');
    assert.equal(r.status, 503);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.reason, 'schema behind');
    assert.equal((await h.request('savanna.localhost', 'GET', '/health')).status, 200);   // still alive
  } finally {
    for (const v of saved) await h.db.run('INSERT INTO schema_versions (version, name) VALUES (?, ?)', [v.version, v.name]);
  }
  assert.equal((await h.request('savanna.localhost', 'GET', '/ready')).status, 200);
});

test('schema versions: step 1 is recorded, later steps run once and in order', async () => {
  assert.equal(STEPS[0].version, 1);
  assert.equal(await schemaVersion(h.db), SCHEMA_VERSION);
  const d = await open('memory');
  try {
    assert.deepEqual((await d.all('SELECT version FROM schema_versions ORDER BY version')).map((r) => r.version), STEPS.map((s) => s.version));
    const N = SCHEMA_VERSION;
    const steps = [...STEPS,
      { version: N + 1, name: 'test: a column', sql: "ALTER TABLE tenants ADD COLUMN test_note TEXT NOT NULL DEFAULT ''" },
      { version: N + 2, name: 'test: a table', sql: 'CREATE TABLE test_things (id INTEGER PRIMARY KEY)' }];
    assert.deepEqual(await migrate(d, steps), [N + 1, N + 2]);
    assert.equal(await schemaVersion(d), N + 2);
    // A second start finds nothing to do (the table step would fail if it ran again: the table exists).
    assert.deepEqual(await migrate(d, steps), []);
    assert.ok(await d.get("SELECT 1 FROM information_schema.columns WHERE table_name = 'tenants' AND column_name = 'test_note'"));
    // A failing step leaves nothing half done and is not recorded.
    await assert.rejects(migrate(d, [...steps, { version: N + 3, name: 'test: broken', sql: 'CREATE TABLE test_x (id INTEGER); SELECT no_such_column FROM test_x' }]));
    assert.equal(await schemaVersion(d), N + 2);
    assert.equal(await d.get("SELECT 1 AS x FROM information_schema.tables WHERE table_name = 'test_x'"), undefined);
    await assert.rejects(migrate(d, [...steps, { version: N + 2, name: 'dup', sql: 'SELECT 1' }]), /out of order/);
  } finally {
    await d.close();
  }
});

test('jobs: the ten timers plus the link finisher, each under its own lock, one pass at a time', async () => {
  assert.deepEqual(jobs.JOBS.map((j) => j.name), ['hold-sweep', 'clik-webhook-drain', 'rent-charges', 'message-delivery',
    'automatic-messages', 'billing', 'clik-listing-sync', 'clik-deal-poll', 'clik-link-refresh', 'clik-link-finish', 'gpu-dispatcher']);
  let release;
  let runs = 0;
  const slow = { name: 'test-slow', every: 1e9, run: () => { runs++; return new Promise((r) => (release = r)); } };
  const first = jobs.runOnce(slow, h.db);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await jobs.runOnce(slow, h.db), { ran: false });   // still running: this pass is skipped
  release('done');
  assert.deepEqual(await first, { ran: true, value: 'done' });
  assert.equal(runs, 1);
  // A failing job is logged, not thrown, and its lock is free again.
  const broken = { name: 'test-broken', every: 1e9, run: async () => { throw new Error('boom (test)'); } };
  const r = await jobs.runOnce(broken, h.db);
  assert.equal(r.ran, false);
  assert.equal(r.error, 'boom (test)');
  assert.deepEqual(await jobs.runOnce({ ...broken, run: async () => 'ok' }, h.db), { ran: true, value: 'ok' });
});

test('jobs.start runs a job with `first` straight away and stops cleanly', async () => {
  let n = 0;
  const stop = jobs.start({ jobs: [{ name: 'test-tick', every: 1e9, first: 0, run: async () => n++ }], d: h.db });
  await new Promise((r) => setTimeout(r, 20));
  stop();
  assert.equal(n, 1);
});

// Against a real Postgres (two connections, as two processes would have): set KWELI_TEST_DATABASE_URL to an
// empty, throwaway database. Skipped otherwise (CI and dev use the embedded database).
const PG = process.env.KWELI_TEST_DATABASE_URL;
test('Postgres: two processes migrate together without racing, and a job lock is held across connections', { skip: !PG && 'KWELI_TEST_DATABASE_URL not set' }, async () => {
  const [a, b] = await Promise.all([open(PG), open(PG)]);
  try {
    assert.equal(await schemaVersion(a), SCHEMA_VERSION);
    assert.equal((await a.get('SELECT count(*) AS n FROM schema_versions WHERE version = 1')).n, 1);
    let release;
    const holding = a.tryLock('job:test-pg', () => new Promise((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await b.tryLock('job:test-pg', async () => 'b ran'), { ran: false });
    release('a ran');
    assert.deepEqual(await holding, { ran: true, value: 'a ran' });
    assert.deepEqual(await b.tryLock('job:test-pg', async () => 'b ran'), { ran: true, value: 'b ran' });
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
