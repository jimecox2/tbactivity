// Hourly read of Strapi users (read-only API token, Users: find): every user changed since the last run
// (updatedAt), so a new customer_id or role is picked up too. A user seen for the first time gets an
// `account_created` event dated their Strapi createdAt, when that is inside the retention window.
// tbbe is not changed.

import { getState, setState, insertEvents } from './db.js';
import { userFromStrapi } from './identity.js';
import { oldestKeptMonth } from './retention.js';

const PAGE = 100;
const CURSOR = 'user_sync_updated_after';

async function fetchPage({ strapiUrl, token, fetchImpl }, after, start) {
  const q = new URLSearchParams({
    'filters[updatedAt][$gt]': after,
    sort: 'updatedAt:asc',
    start: String(start),
    limit: String(PAGE),
  });
  const res = await fetchImpl(`${strapiUrl}/users?${q}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Strapi /users answered ${res.status}`);
  const body = await res.json();
  return Array.isArray(body) ? body : (body?.data ?? []);
}

export async function syncUsers(pool, cfg, { fetchImpl = fetch, now = new Date(), gate = null } = {}) {
  if (!cfg.strapiReadToken) return { skipped: 'no STRAPI_READ_TOKEN' };
  const ctx = { strapiUrl: cfg.strapiUrl, token: cfg.strapiReadToken, fetchImpl };
  const after = (await getState(pool, CURSOR)) || '1970-01-01T00:00:00.000Z';
  const keptFrom = oldestKeptMonth(cfg.retentionMonths, now).getTime();
  let newest = after;
  let seen = 0;
  let created = 0;

  for (let start = 0; ; start += PAGE) {
    const users = await fetchPage(ctx, after, start);
    for (const raw of users) {
      const who = userFromStrapi(raw);
      if (!who) continue;
      seen++;
      const upd = raw.updatedAt ? new Date(raw.updatedAt) : null;
      if (upd && !Number.isNaN(upd.getTime()) && upd > new Date(newest)) newest = upd.toISOString();
      const createdAt = raw.createdAt ? new Date(raw.createdAt) : null;
      const r = await pool.query(
        `INSERT INTO users_seen (user_id, email, username, customer_id, primary_role, created_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email, username = EXCLUDED.username,
           customer_id = EXCLUDED.customer_id, primary_role = EXCLUDED.primary_role, last_synced = now()
         RETURNING (xmax = 0) AS inserted`,
        [who.userId, who.email, raw.username ?? null, who.customerId, who.primaryRole, createdAt]);
      // account_created is an event too: only for organisations with the Activity Logging add-on
      if (r.rows[0]?.inserted && createdAt && createdAt.getTime() >= keptFrom && (!gate || await gate.allows(who))) {
        created += await insertEvents(pool, [{
          ts: createdAt.toISOString(), app: 'sync', event: 'account_created',
          user_id: who.userId, email: who.email, customer_id: who.customerId, primary_role: who.primaryRole,
          props: { provider: raw.provider ? String(raw.provider).slice(0, 40) : null },
        }]);
      }
    }
    if (users.length < PAGE) break;
  }
  // Saved only after every page was read; a failed run starts again from the old cursor (upserts are idempotent).
  if (newest !== after) await setState(pool, CURSOR, newest);
  return { seen, created };
}
