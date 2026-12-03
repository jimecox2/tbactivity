import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export function createPool(dbConfig) {
  const pool = new pg.Pool({ ...dbConfig, max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 });
  pool.on('error', (e) => console.error('db pool error:', e.message));
  return pool;
}

/** Applies migrations/*.sql in name order, each once, inside a transaction. */
export async function migrate(pool) {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (done.has(file)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`migration applied: ${file}`);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw new Error(`migration ${file} failed: ${e.message}`);
    } finally {
      client.release();
    }
  }
}

export async function getState(pool, key) {
  const r = await pool.query('SELECT value FROM state WHERE key = $1', [key]);
  return r.rows[0]?.value ?? null;
}

export async function setState(pool, key, value) {
  await pool.query('INSERT INTO state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, String(value)]);
}

const COLUMNS = ['ts', 'client_ts', 'app', 'product', 'host', 'app_version', 'event', 'user_id', 'email', 'customer_id',
  'primary_role', 'session_id', 'path', 'title', 'duration_ms', 'props', 'ua', 'ip_hash'];

/** Inserts normalised events (src/events.js) in one statement. Returns the number written. */
export async function insertEvents(pool, events) {
  if (!events.length) return 0;
  const values = [];
  const rows = events.map((e, i) => {
    COLUMNS.forEach((c) => values.push(c === 'props' && e.props ? JSON.stringify(e.props) : (e[c] ?? null)));
    return `(${COLUMNS.map((_, j) => `$${i * COLUMNS.length + j + 1}`).join(',')})`;
  });
  // ts defaults to now() when null
  const sql = `INSERT INTO events (${COLUMNS.join(',')}) VALUES ${rows.join(',')}`.replace(/\$(\d+)/g, (m, n) => {
    const idx = Number(n) - 1;
    return idx % COLUMNS.length === 0 ? `COALESCE($${n}::timestamptz, now())` : m;
  });
  const r = await pool.query(sql, values);
  return r.rowCount;
}
