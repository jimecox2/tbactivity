// Token counts per AI call (Jim, 22 Dec 2026). helpapp is the only caller (X-Activity-Key) and works out the cost.
// Every call is a row in `ai_calls` (no email) and adds to the person's monthly tokens in `usage`.

import { ReadError } from './reads.js';
import { addUsage, monthOf } from './usage.js';
import { oldestKeptMonth } from './retention.js';

const MAX_TOKENS = 10_000_000;
const tokens = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_TOKENS, n)) : 0;
};
const word = (v, max) => String(v ?? '').replace(/[^\w.:-]/g, '').slice(0, max);

/** body: { customer_id, email, route, model, input_tokens, output_tokens } */
export async function addAiCall(pool, body, now = new Date()) {
  const customer = String(body?.customer_id ?? '').slice(0, 40);
  const route = word(body?.route, 40);
  const model = word(body?.model, 60);
  if (!customer || !route || !model) throw new ReadError('customer_id, route and model are required');
  const input = tokens(body.input_tokens);
  const output = tokens(body.output_tokens);
  await pool.query(
    'INSERT INTO ai_calls (at, customer_id, route, model, input_tokens, output_tokens) VALUES ($1,$2,$3,$4,$5,$6)',
    [now, customer, route, model, input, output]);
  await addUsage(pool, { customer_id: customer, kind: 'ai', email: body.email, count: 0, tokens: input + output }, now);
  return { ok: true };
}

/** A month's calls, grouped by organisation, route and model. customer_id or scope=all, like every read. */
export async function readAiCalls(pool, q, now = new Date()) {
  const customer = q.customer_id ? String(q.customer_id).slice(0, 40) : null;
  if (q.scope !== 'all' && !customer) throw new ReadError('customer_id or scope=all is required', 403);
  const month = q.month ? String(q.month) : monthOf(now);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ReadError('month must be YYYY-MM');
  const [y, m] = month.split('-').map(Number);
  const r = await pool.query(
    `SELECT customer_id, route, model, COUNT(*)::int AS calls, SUM(input_tokens)::bigint AS input, SUM(output_tokens)::bigint AS output,
            MAX(input_tokens + output_tokens)::int AS largest
       FROM ai_calls WHERE at >= $1 AND at < $2 AND ($3::text IS NULL OR customer_id = $3)
      GROUP BY customer_id, route, model ORDER BY customer_id, route, model`,
    [new Date(Date.UTC(y, m - 1, 1)), new Date(Date.UTC(y, m, 1)), customer]);
  return { month, rows: r.rows.map((x) => ({ ...x, input: Number(x.input), output: Number(x.output) })) };
}

/** Daily: rows older than the retention window go, like the event partitions. */
export async function pruneAiCalls(pool, retentionMonths, now = new Date()) {
  const r = await pool.query('DELETE FROM ai_calls WHERE at < $1', [oldestKeptMonth(retentionMonths, now)]);
  if (r.rowCount) console.log(`retention: removed ${r.rowCount} AI call rows`);
  return r.rowCount;
}
