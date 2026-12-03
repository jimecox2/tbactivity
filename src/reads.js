// Read API for the Cloud report pages (helpapp server only, with ACTIVITY_INGEST_KEY).
// Tenancy: every call must say its scope. `customer_id=<id>` limits it to that tenant; `scope=all` is
// the only way to read every tenant, and helpapp sends it only for GLOBAL_ADMIN users. A call with
// neither is refused, so a forgotten filter can never show another customer's rows.

const MAX_LIMIT = 1000;
export const MAX_EXPORT = 100000;   // rows in one Excel download
const MAX_RANGE_DAYS = 400;

export class ReadError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const str = (v, max = 200) => (v === undefined || v === null || v === '' ? null : String(v).slice(0, max));

function day(v, fallback) {
  if (!v) return fallback;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ReadError(`bad date: ${v}`);
  return d;
}

/** Parses the shared filters. Returns { where: string[], params: any[], limit, offset }. */
export function buildFilters(q, { tsColumn = 'ts', now = new Date(), maxLimit = MAX_LIMIT } = {}) {
  const where = [];
  const params = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };

  const scopeAll = q.scope === 'all';
  const customer = str(q.customer_id, 40);
  if (!scopeAll && !customer) throw new ReadError('customer_id or scope=all is required', 403);
  if (customer) add('customer_id = ?', customer);          // with scope=all: an optional customer filter

  const to = day(q.to, now);
  const from = day(q.from, new Date(to.getTime() - 30 * 86400000));
  if (from > to) throw new ReadError('from is after to');
  if ((to - from) / 86400000 > MAX_RANGE_DAYS) throw new ReadError(`range is longer than ${MAX_RANGE_DAYS} days`);
  add(`${tsColumn} >= ?`, from.toISOString());
  add(`${tsColumn} < ?`, to.toISOString());

  if (str(q.app)) add('app = ?', str(q.app, 10));
  if (str(q.product)) add('product = ?', str(q.product, 4).toUpperCase());
  if (str(q.event)) add('event = ?', str(q.event, 40));
  if (str(q.user_id)) add('user_id = ?', str(q.user_id, 64));
  if (str(q.email)) add('email ILIKE ?', `%${str(q.email, 200).replace(/[%_\\]/g, '\\$&')}%`);
  if (str(q.path)) add('path ILIKE ?', `%${str(q.path, 300).replace(/[%_\\]/g, '\\$&')}%`);

  const limit = Math.min(maxLimit, Math.max(1, Number.parseInt(q.limit, 10) || 200));
  const offset = Math.max(0, Number.parseInt(q.offset, 10) || 0);
  return { where, params, limit, offset };
}

const whereSql = (w) => (w.length ? `WHERE ${w.join(' AND ')}` : '');

export const REPORTS = {
  /** Raw events, newest first: Logins report and User timeline. */
  async events(pool, q) {
    const f = buildFilters(q);
    const sql = `SELECT ts, client_ts, app, product, host, event, user_id, email, customer_id, primary_role,
                        session_id, path, title, duration_ms, props, ua
                 FROM events ${whereSql(f.where)} ORDER BY ts DESC LIMIT ${f.limit} OFFSET ${f.offset}`;
    return (await pool.query(sql, f.params)).rows;
  },

  /** Raw events for the Excel download: same filters, oldest first, up to MAX_EXPORT rows. */
  async export(pool, q) {
    const f = buildFilters({ ...q, limit: q.limit || MAX_EXPORT }, { maxLimit: MAX_EXPORT + 1 });   // +1: the caller can tell the range had more
    const sql = `SELECT ts, client_ts, app, product, host, event, user_id, email, customer_id, primary_role,
                        path, title, duration_ms, props, ua
                 FROM events ${whereSql(f.where)} ORDER BY ts LIMIT ${f.limit}`;
    return (await pool.query(sql, f.params)).rows;
  },

  /** Pages: views, distinct users, total and average visible time, per customer (Jim, 3 Dec 2026). */
  async pages(pool, q) {
    const f = buildFilters({ ...q, event: undefined });
    f.where.push("event IN ('page_view','page_time')");
    const sql = `SELECT customer_id, app, path,
                        count(*) FILTER (WHERE event = 'page_view')            AS views,
                        count(DISTINCT user_id)                                AS users,
                        coalesce(sum(duration_ms) FILTER (WHERE event = 'page_time'), 0)::bigint AS total_ms,
                        coalesce(avg(duration_ms) FILTER (WHERE event = 'page_time'), 0)::bigint AS avg_ms
                 FROM events ${whereSql(f.where)}
                 GROUP BY customer_id, app, path ORDER BY customer_id NULLS LAST, views DESC LIMIT ${f.limit} OFFSET ${f.offset}`;
    return (await pool.query(sql, f.params)).rows;
  },

  /** Functions (tbrun): calls summed from batched counts, distinct users, by file type where sent. */
  async functions(pool, q) {
    const f = buildFilters({ ...q, event: 'fn_call' });
    const sql = `SELECT app, props->>'fn' AS fn, props->>'fileType' AS file_type,
                        sum(coalesce((props->>'count')::int, 1))::bigint AS calls,
                        count(DISTINCT user_id) AS users
                 FROM events ${whereSql(f.where)}
                 GROUP BY 1, 2, 3 ORDER BY calls DESC LIMIT ${f.limit} OFFSET ${f.offset}`;
    return (await pool.query(sql, f.params)).rows;
  },

  /** Accounts: every user of the tenant, created date, last login and logins in the range. */
  async accounts(pool, q) {
    // Same scope and date rules; the date range applies to the logins counted, not to the users listed.
    const f = buildFilters({ scope: q.scope, customer_id: q.customer_id, from: q.from, to: q.to, limit: q.limit, offset: q.offset },
      { tsColumn: 'e.ts' });
    const params = f.params;
    const userWhere = [];
    const loginWhere = [];
    for (const w of f.where) (w.startsWith('customer_id') ? userWhere : loginWhere).push(w);
    userWhere[0] &&= `u.${userWhere[0]}`;
    if (str(q.email)) {
      params.push(`%${str(q.email, 200).replace(/[%_\\]/g, '\\$&')}%`);
      userWhere.push(`u.email ILIKE $${params.length}`);
    }
    const sql = `SELECT u.user_id, u.email, u.username, u.customer_id, u.primary_role, u.created_at,
                        max(e.ts) AS last_login, count(e.ts) AS logins
                 FROM users_seen u
                 LEFT JOIN events e ON e.user_id = u.user_id AND e.event = 'login' AND ${loginWhere.join(' AND ')}
                 ${whereSql(userWhere)}
                 GROUP BY u.user_id ORDER BY last_login DESC NULLS LAST, u.created_at DESC
                 LIMIT ${f.limit} OFFSET ${f.offset}`;
    return (await pool.query(sql, params)).rows;
  },
};

/**
 * Clears logs (GLOBAL_ADMIN only, enforced by helpapp): { customer_id } deletes that tenant's events,
 * { scope: 'all' } deletes every event (failed sign-ins without a customer included). The account list
 * (users_seen) stays: it mirrors Strapi and the hourly sync would only rebuild it.
 */
export async function clearEvents(pool, body) {
  const customer = str(body?.customer_id, 40);
  if (body?.scope === 'all' && !customer) {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM events');
    await pool.query('TRUNCATE events');
    return { deleted: rows[0].n, scope: 'all' };
  }
  if (!customer) throw new ReadError('customer_id or scope=all is required', 403);
  const r = await pool.query('DELETE FROM events WHERE customer_id = $1', [customer]);
  return { deleted: r.rowCount, customer_id: customer };
}
