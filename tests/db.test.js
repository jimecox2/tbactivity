// Integration test against a real Postgres. Skipped unless TEST_DATABASE_URL is set, e.g.
//   TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test
// It creates and drops its own database.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import { migrate, insertEvents } from '../src/db.js';
import { maintainPartitions } from '../src/retention.js';
import { syncUsers } from '../src/userSync.js';
import { createApp } from '../src/server.js';

const url = process.env.TEST_DATABASE_URL;
const DB = `tbactivity_test_${process.pid}`;

test('database: migrate, ingest, read, sync, retention', { skip: !url && 'TEST_DATABASE_URL not set' }, async (t) => {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB}`);
  const u = new URL(url);
  u.pathname = `/${DB}`;
  const pool = new pg.Pool({ connectionString: u.toString() });
  t.after(async () => { await pool.end(); await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`); await admin.end(); });

  await migrate(pool);
  await migrate(pool);                                     // second run is a no-op
  const now = new Date();
  await maintainPartitions(pool, 6, now);

  const cfg = { ingestKey: 'k'.repeat(32), ipSalt: 's', rateLimitPerMinute: 1000, retentionMonths: 6, strapiUrl: 'http://s', strapiReadToken: 'r' };
  const users = { 'Bearer tokentoken-a': { userId: 'ua', email: 'a@x.y', customerId: 'TB-A', primaryRole: 'Administrator' } };
  const app = createApp({ cfg, pool, resolveUser: async (h) => users[h] ?? null });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const read = (q) => fetch(`${base}/read/${q}`, { headers: { 'X-Activity-Key': cfg.ingestKey } });

  // browser: signed in -> stored, not signed in -> nothing
  let r = await post('/ev', { events: [{ event: 'page_view', path: '/report:AllDrilldown' }, { event: 'fn_call', props: { fn: 'loadTimebarApp', count: 3 } }, { event: 'account_created' }] }, { Authorization: 'Bearer tokentoken-a' });
  assert.deepEqual(await r.json(), { stored: 2, dropped: 1 });
  r = await post('/ev', { events: [{ event: 'page_view' }] });
  assert.equal((await r.json()).stored, 0);

  // server: needs the key; carries its own user
  r = await post('/ingest', { events: [{ event: 'login', app: 'www', user: { user_id: 'ub', email: 'b@x.y', customer_id: 'TB-B' } }] });
  assert.equal(r.status, 401);
  r = await post('/ingest', { events: [
    { event: 'login', app: 'www', user: { user_id: 'ub', email: 'b@x.y', customer_id: 'TB-B' }, ip: '9.9.9.9' },
    { event: 'login_failed', app: 'cloud', user: { email: 'c@x.y' } },
  ] }, { 'X-Activity-Key': cfg.ingestKey });
  assert.equal((await r.json()).stored, 2);

  // reads: tenant A sees only its rows; scope=all sees every tenant; no scope refused
  r = await read('events?customer_id=TB-A');
  const a = (await r.json()).rows;
  assert.equal(a.length, 2);
  assert.ok(a.every((x) => x.customer_id === 'TB-A'));
  assert.equal((await read('events?scope=all')).status, 200);
  assert.equal((await (await read('events?scope=all')).json()).rows.length, 4);
  assert.equal((await read('events')).status, 403);
  const fns = (await (await read('functions?customer_id=TB-A')).json()).rows;
  assert.equal(fns[0].fn, 'loadTimebarApp');
  assert.equal(Number(fns[0].calls), 3);
  const pages = (await (await read('pages?customer_id=TB-A')).json()).rows;
  assert.equal(pages[0].path, '/report:AllDrilldown');
  assert.equal(pages[0].customer_id, 'TB-A');
  const exp = (await (await read('export?scope=all')).json()).rows;
  assert.equal(exp.length, 4);
  assert.ok(exp[0].ts <= exp[3].ts);                       // oldest first

  // user sync: first sight -> account_created (inside retention only), cursor saved, second run idempotent
  const recent = new Date(now.getTime() - 86400000).toISOString();
  const strapiUsers = [
    { id: 'ua', documentId: 'x1', email: 'a@x.y', username: 'a', customer_id: 'TB-A', primary_role: 'Administrator', createdAt: recent, updatedAt: recent, provider: 'local' },
    { id: 'old', documentId: 'x2', email: 'o@x.y', username: 'o', customer_id: 'TB-A', createdAt: '2020-01-01T00:00:00Z', updatedAt: '2020-01-02T00:00:00Z' },
  ];
  const fetchImpl = async (u2) => {
    const after = new URL(u2).searchParams.get('filters[updatedAt][$gt]');
    return { ok: true, json: async () => strapiUsers.filter((x) => x.updatedAt > after) };
  };
  assert.deepEqual(await syncUsers(pool, cfg, { fetchImpl, now }), { seen: 2, created: 1 });
  assert.deepEqual(await syncUsers(pool, cfg, { fetchImpl, now }), { seen: 0, created: 0 });
  const acc = (await (await read('accounts?customer_id=TB-A')).json()).rows;
  assert.equal(acc.length, 2);
  assert.equal((await (await read('accounts?customer_id=TB-B')).json()).rows.length, 0);

  // retention: a partition older than the window is dropped
  await pool.query("CREATE TABLE events_2019_01 PARTITION OF events FOR VALUES FROM ('2019-01-01') TO ('2019-02-01')");
  await insertEvents(pool, [{ ts: '2019-01-05T00:00:00Z', app: 'run', event: 'page_view' }]);
  const { dropped } = await maintainPartitions(pool, 6, now);
  assert.deepEqual(dropped, ['events_2019_01']);

  // clear: refused without the key or a scope; by customer; then everything
  assert.equal((await post('/clear', { scope: 'all' })).status, 401);
  const clear = (b) => post('/clear', b, { 'X-Activity-Key': cfg.ingestKey });
  assert.equal((await clear({})).status, 403);
  assert.deepEqual(await (await clear({ customer_id: 'TB-A' })).json(), { deleted: 3, customer_id: 'TB-A' });
  assert.equal((await (await read('events?customer_id=TB-A')).json()).rows.length, 0);
  assert.ok((await (await read('events?scope=all')).json()).rows.length > 0);
  await clear({ scope: 'all' });
  assert.equal((await (await read('events?scope=all')).json()).rows.length, 0);
  assert.equal((await (await read('accounts?customer_id=TB-A')).json()).rows.length, 2);   // account list stays

  assert.equal((await fetch(`${base}/health`)).status, 200);
});
