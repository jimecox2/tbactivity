// Usage counters for the add-on allowances (Jim, 21 Dec 2026). helpapp is the only caller
// (X-Activity-Key): it decides what an allowance is and whether a call may go ahead; this file only counts.
// Tenancy: every read names one customer_id, or scope=all (helpapp sends that only for GLOBAL_ADMIN).

import { ReadError } from './reads.js';

export const USAGE_KINDS = ['ai', 'texts', 'messages'];
// snapshots are counted in the trend Strapi, but staff may still give an organisation extra room here
export const EXTRA_KINDS = [...USAGE_KINDS, 'snapshots'];

const str = (v, max) => (v === undefined || v === null || v === '' ? null : String(v).slice(0, max));

export function monthOf(d = new Date()) {
  return d.toISOString().slice(0, 7);
}

function kindOf(v, kinds = USAGE_KINDS) {
  const k = str(v, 20);
  if (!kinds.includes(k)) throw new ReadError(`kind must be one of ${kinds.join(', ')}`);
  return k;
}

function monthParam(v, now) {
  const m = str(v, 7) || monthOf(now);
  if (!/^\d{4}-\d{2}$/.test(m)) throw new ReadError('month must be YYYY-MM');
  return m;
}

function count(v, max) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : 0;
}

/** Adds to this month's counter. Returns the organisation's total for the month and its extra allowance. */
export async function addUsage(pool, body, now = new Date()) {
  const customer = str(body?.customer_id, 40);
  if (!customer) throw new ReadError('customer_id is required');
  const kind = kindOf(body.kind);
  const month = monthOf(now);
  const email = (str(body.email, 200) || '').toLowerCase();
  const n = count(body.count ?? 1, 1000);
  const tokens = count(body.tokens, 10_000_000);
  await pool.query(
    `INSERT INTO usage (customer_id, month, kind, email, count, tokens) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (customer_id, month, kind, email)
     DO UPDATE SET count = usage.count + EXCLUDED.count, tokens = usage.tokens + EXCLUDED.tokens, updated_at = now()`,
    [customer, month, kind, email, n, tokens]);
  const r = await pool.query(
    `SELECT COALESCE((SELECT SUM(count) FROM usage WHERE customer_id = $1 AND month = $2 AND kind = $3), 0)::int AS used,
            COALESCE((SELECT extra FROM usage_extra WHERE customer_id = $1 AND month = $2 AND kind = $3), 0)::int AS extra`,
    [customer, month, kind]);
  return { month, kind, used: r.rows[0].used, extra: r.rows[0].extra };
}

/**
 * This month's (or `month`'s) usage. One organisation: totals per kind, extra per kind and a row per person.
 * scope=all: totals per organisation and kind (the GLOBAL_ADMIN view).
 */
export async function readUsage(pool, q, now = new Date()) {
  const month = monthParam(q.month, now);
  const customer = str(q.customer_id, 40);
  if (q.scope !== 'all' && !customer) throw new ReadError('customer_id or scope=all is required', 403);
  if (customer) {
    const people = await pool.query(
      `SELECT kind, email, count::int, tokens::bigint FROM usage WHERE customer_id = $1 AND month = $2 ORDER BY kind, count DESC`,
      [customer, month]);
    const extra = await pool.query(`SELECT kind, extra, note, set_by, set_at FROM usage_extra WHERE customer_id = $1 AND month = $2`, [customer, month]);
    const totals = {};
    for (const k of EXTRA_KINDS) totals[k] = { used: 0, tokens: 0, extra: 0 };
    for (const p of people.rows) { totals[p.kind].used += p.count; totals[p.kind].tokens += Number(p.tokens); }
    for (const e of extra.rows) totals[e.kind].extra = e.extra;
    return { month, customer_id: customer, totals, people: people.rows.map((p) => ({ ...p, tokens: Number(p.tokens) })), extra: extra.rows };
  }
  const rows = await pool.query(
    `SELECT u.customer_id, u.kind, SUM(u.count)::int AS used, SUM(u.tokens)::bigint AS tokens,
            COALESCE(MAX(x.extra), 0)::int AS extra
       FROM usage u LEFT JOIN usage_extra x ON x.customer_id = u.customer_id AND x.month = u.month AND x.kind = u.kind
      WHERE u.month = $1 GROUP BY u.customer_id, u.kind ORDER BY u.customer_id, u.kind`, [month]);
  return { month, rows: rows.rows.map((r) => ({ ...r, tokens: Number(r.tokens) })) };
}

/** Sets (replaces) one organisation's extra allowance for one month. extra 0 removes it. */
export async function setUsageExtra(pool, body, now = new Date()) {
  const customer = str(body?.customer_id, 40);
  if (!customer) throw new ReadError('customer_id is required');
  const kind = kindOf(body.kind, EXTRA_KINDS);
  const month = monthParam(body.month, now);
  const extra = count(body.extra, 10_000_000);
  if (!extra) {
    await pool.query('DELETE FROM usage_extra WHERE customer_id = $1 AND month = $2 AND kind = $3', [customer, month, kind]);
  } else {
    await pool.query(
      `INSERT INTO usage_extra (customer_id, month, kind, extra, note, set_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (customer_id, month, kind) DO UPDATE SET extra = EXCLUDED.extra, note = EXCLUDED.note, set_by = EXCLUDED.set_by, set_at = now()`,
      [customer, month, kind, extra, str(body.note, 300), str(body.set_by, 200)]);
  }
  return { customer_id: customer, month, kind, extra };
}
