// A read token without Order: find (Strapi 403) stops all logging. It must say so, and logging must come back by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';
import { createActivityGate } from '../src/addonGate.js';

test('add-on list refused by Strapi: 503 and a reason, then normal once the token is right', async (t) => {
  let allowed = false;
  const fetchImpl = async () => (allowed
    ? { ok: true, json: async () => ({ data: [{ id: 1, customer_id: 'TB-YES', owner: 'a@yes.co' }] }) }
    : { ok: false, status: 403 });
  const gate = createActivityGate({ strapiUrl: 'http://s', token: 'r', fetchImpl, log: { error() {} } });
  const users = { 'Bearer yes': { userId: '1', email: 'm@yes.co', customerId: 'TB-YES' }, 'Bearer no': { userId: '2', email: 'x@no.co', customerId: 'TB-NO' } };
  const app = createApp({
    cfg: { ingestKey: 'k', ipSalt: 's', rateLimitPerMinute: 100 }, gate,
    pool: { query: async () => ({ rows: [], rowCount: 1 }) }, resolveUser: async (h) => users[h] ?? null,
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = { 'X-Activity-Key': 'k' };
  const ev = (who) => fetch(`${base}/ev`, { method: 'POST', headers: { Authorization: who }, body: JSON.stringify({ events: [{ event: 'page_view', path: '/x' }] }) });
  const ingest = () => fetch(`${base}/ingest`, { method: 'POST', headers: key, body: JSON.stringify({ events: [{ event: 'login', app: 'www', user: { user_id: '1', customer_id: 'TB-YES' } }] }) });
  const status = async () => (await (await fetch(`${base}/status`, { headers: key })).json()).addon_list;

  assert.equal((await ev('Bearer yes')).status, 503);
  assert.equal((await ingest()).status, 503);
  assert.equal((await fetch(`${base}/status`)).status, 401);
  let s = await status();
  assert.equal(s.check, 'failed');
  assert.match(s.error, /403.*Order: find/);

  allowed = true;                                          // Order: find ticked in Strapi: no restart needed
  assert.equal((await (await ev('Bearer yes')).json()).stored, 1);
  assert.equal((await ingest()).status, 202);
  const r = await ev('Bearer no');                         // no add-on is a normal answer, not a fault
  assert.equal(r.status, 202);
  assert.equal((await r.json()).stored, 0);
  s = await status();
  assert.equal(s.check, 'ok');
  assert.equal(s.organisations, 1);
});
