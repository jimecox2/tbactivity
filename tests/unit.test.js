import test from 'node:test';
import assert from 'node:assert/strict';
import { normaliseEvent, cleanPath, uaFamily, hashIp, identityFromServer } from '../src/events.js';
import { createIdentityResolver, userFromStrapi } from '../src/identity.js';
import { wantedPartitions, oldestKeptMonth } from '../src/retention.js';
import { buildFilters } from '../src/reads.js';
import { createRateLimiter } from '../src/server.js';

const who = { userId: 'u1', email: 'a@b.c', customerId: 'TB-1', primaryRole: 'Administrator' };
const ctx = { app: 'run', ip: '1.2.3.4', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0', salt: 's', now: Date.parse('2026-12-03T12:00:00Z'), server: false };

test('normaliseEvent keeps known fields and the server identity', () => {
  const row = normaliseEvent({ event: 'page_time', path: '/x?email=a@b.c#h', duration_ms: 1234.6, product: 'tb',
    props: { fn: 'publish', nested: { a: 1 }, n: 2 }, user_id: 'forged', customer_id: 'TB-OTHER' }, who, ctx);
  assert.equal(row.app, 'run');
  assert.equal(row.path, '/x');
  assert.equal(row.duration_ms, 1235);
  assert.equal(row.product, 'TB');
  assert.deepEqual(row.props, { fn: 'publish', n: 2 });
  assert.equal(row.user_id, 'u1');
  assert.equal(row.customer_id, 'TB-1');
  assert.equal(row.ua, 'Chrome/Windows');
  assert.equal(row.ip_hash, hashIp('1.2.3.4', 's'));
  assert.equal(row.ts, null);
});

test('normaliseEvent rejects unknown events, unknown apps and server-only events from a browser', () => {
  assert.equal(normaliseEvent({ event: 'hack' }, who, ctx), null);
  assert.equal(normaliseEvent({ event: 'page_view', app: 'evil' }, who, { ...ctx, app: undefined }), null);
  assert.equal(normaliseEvent({ event: 'account_created' }, who, ctx), null);
  assert.equal(normaliseEvent({ event: 'login_failed' }, who, ctx), null);
  assert.ok(normaliseEvent({ event: 'login_failed', app: 'www' }, who, { ...ctx, server: true }));
});

test('duration only on page_time, client time in the future dropped', () => {
  assert.equal(normaliseEvent({ event: 'page_view', duration_ms: 5 }, who, ctx).duration_ms, null);
  assert.equal(normaliseEvent({ event: 'page_view', client_ts: '2030-01-01T00:00:00Z' }, who, ctx).client_ts, null);
});

test('cleanPath and uaFamily', () => {
  assert.equal(cleanPath('https://x.com/a/b?q=1'), '/a/b');
  assert.equal(cleanPath(''), null);
  assert.equal(uaFamily('Mozilla/5.0 (Macintosh; Intel Mac OS X) Version/17 Safari/605'), 'Safari/macOS');
  assert.equal(uaFamily(''), null);
});

test('identityFromServer needs a user id or an email', () => {
  assert.equal(identityFromServer({}), null);
  assert.deepEqual(identityFromServer({ email: 'X@Y.Z' }), { userId: null, email: 'x@y.z', customerId: null, primaryRole: null });
});

test('identity resolver caches good answers and does not cache Strapi errors', async () => {
  let calls = 0;
  let status = 200;
  const fetchImpl = async () => { calls++; return { ok: status === 200, status, json: async () => ({ id: 7, documentId: 'd1', email: 'A@B.C', customer_id: 'TB-1', primary_role: 'Project Manager' }) }; };
  const resolve = createIdentityResolver({ strapiUrl: 'http://s', fetchImpl });
  assert.equal(await resolve(undefined), null);
  const a = await resolve('Bearer abcdefghijk');
  assert.deepEqual(a, { userId: '7', email: 'a@b.c', customerId: 'TB-1', primaryRole: 'Project Manager' });
  await resolve('Bearer abcdefghijk');
  assert.equal(calls, 1);
  status = 503;
  assert.equal(await resolve('Bearer zzzzzzzzzzzz'), null);
  assert.equal(await resolve('Bearer zzzzzzzzzzzz'), null);
  assert.equal(calls, 3);
  assert.equal(userFromStrapi({}), null);
});

test('partitions cover the retention window plus two months', () => {
  const now = new Date('2026-12-15T00:00:00Z');
  assert.equal(oldestKeptMonth(6, now).toISOString(), '2026-07-01T00:00:00.000Z');
  const p = wantedPartitions(6, now);
  assert.equal(p.length, 8);
  assert.equal(p[0].name, 'events_2026_07');
  assert.equal(p.at(-1).name, 'events_2027_02');
});

test('retention 3 keeps this month and the two before', () => {
  const p = wantedPartitions(3, new Date('2026-12-03T00:00:00Z'));
  assert.equal(p[0].name, 'events_2026_10');
  assert.equal(p.length, 5);
});

test('reads refuse a call without a tenant scope', () => {
  assert.throws(() => buildFilters({}), /customer_id or scope=all/);
  const f = buildFilters({ customer_id: 'TB-1', from: '2026-11-01', to: '2026-12-01', email: 'a%b' });
  assert.equal(f.where[0], 'customer_id = $1');
  assert.equal(f.params[3], '%a\\%b%');
  assert.ok(buildFilters({ scope: 'all' }).where.every((w) => !w.startsWith('customer_id')));
  assert.throws(() => buildFilters({ scope: 'all', from: '2020-01-01', to: '2026-01-01' }), /range/);
});

test('rate limiter', () => {
  let t = 0;
  const allow = createRateLimiter(2, () => t);
  assert.ok(allow('a') && allow('a'));
  assert.equal(allow('a'), false);
  t = 60001;
  assert.ok(allow('a'));
});

test('activity gate: off without a token, by Customer ID or owner email, keeps the last list on failure', async () => {
  const { createActivityGate } = await import('../src/addonGate.js');
  const quiet = { error: () => {} };
  assert.equal(await createActivityGate({ strapiUrl: 'http://s', token: '' }).allows(null), true);

  let t = 0;
  let fail = false;
  let calls = 0;
  const fetchImpl = async (u) => {
    calls++;
    if (fail) return { ok: false, status: 500 };
    const q = new URL(u).searchParams;
    assert.equal(q.get('filters[active_status][$eq]'), 'true');
    assert.equal(q.get('filters[$or][0][addon_activity][$eq]'), 'true');
    return { ok: true, json: async () => ({ data: [
      { id: 1, customer_id: 'TB-YES', owner: 'admin@yes.co' },
      { id: 2, attributes: { customer_id: null, owner: 'Solo@Me.co' } },
    ], meta: { pagination: { pageCount: 1 } } }) };
  };
  const gate = createActivityGate({ strapiUrl: 'http://s', token: 'r', fetchImpl, refreshMs: 1000, now: () => t, log: quiet });
  assert.equal(await gate.allows({ customerId: 'TB-YES', email: 'm@yes.co' }), true);
  assert.equal(await gate.allows({ customerId: 'TB-NO', email: 'solo@me.co' }), true);
  assert.equal(await gate.allows({ customerId: 'TB-NO', email: 'x@no.co' }), false);
  assert.equal(calls, 1);
  t = 5000; fail = true;
  assert.equal(await gate.allows({ customerId: 'TB-YES' }), true);      // refresh failed: last list kept

  const cold = createActivityGate({ strapiUrl: 'http://s', token: 'r', fetchImpl: async () => ({ ok: false, status: 403 }), log: quiet });
  assert.equal(await cold.allows({ customerId: 'TB-YES' }), false);     // never loaded: nothing stored
});
