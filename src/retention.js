// Monthly partitions of `events`: keep the retention window plus two months ahead; drop older ones.
// Partition names: events_YYYY_MM.

const pad = (n) => String(n).padStart(2, '0');
const monthStart = (y, m) => new Date(Date.UTC(y, m, 1));
const nameOf = (d) => `events_${d.getUTCFullYear()}_${pad(d.getUTCMonth() + 1)}`;

/** First day (UTC) of the oldest month kept. */
export function oldestKeptMonth(retentionMonths, now = new Date()) {
  return monthStart(now.getUTCFullYear(), now.getUTCMonth() - (retentionMonths - 1));
}

/** The partitions that should exist: oldest kept month .. two months ahead. */
export function wantedPartitions(retentionMonths, now = new Date()) {
  const out = [];
  const first = oldestKeptMonth(retentionMonths, now);
  for (let i = 0; i < retentionMonths + 2; i++) {
    const from = monthStart(first.getUTCFullYear(), first.getUTCMonth() + i);
    const to = monthStart(first.getUTCFullYear(), first.getUTCMonth() + i + 1);
    out.push({ name: nameOf(from), from: from.toISOString(), to: to.toISOString() });
  }
  return out;
}

export async function maintainPartitions(pool, retentionMonths, now = new Date()) {
  const wanted = wantedPartitions(retentionMonths, now);
  for (const p of wanted) {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${p.name} PARTITION OF events FOR VALUES FROM ('${p.from}') TO ('${p.to}')`);
  }
  const keep = new Set(wanted.map((p) => p.name));
  const oldest = wanted[0].name;
  const { rows } = await pool.query(
    "SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'events'");
  const dropped = [];
  for (const { relname } of rows) {
    if (!keep.has(relname) && /^events_\d{4}_\d{2}$/.test(relname) && relname < oldest) {
      await pool.query(`DROP TABLE IF EXISTS ${relname}`);
      dropped.push(relname);
    }
  }
  if (dropped.length) console.log(`retention: dropped ${dropped.join(', ')}`);
  return { created: wanted.map((p) => p.name), dropped };
}
