// tbactivity: user activity logging for Timebars (tbwww, Timebars Cloud, tbrun).
//
//   POST /ev        browser events from tbrun (via its nginx /ev/), Strapi login token in Authorization
//   POST /ingest    server events from tbwww and helpapp (X-Activity-Key), with the user they established
//   GET  /read/:report   events | pages | functions | accounts | export — helpapp's report pages only (X-Activity-Key)
//   POST /clear     { customer_id } or { scope: 'all' } — helpapp, GLOBAL_ADMIN only (X-Activity-Key)
//   POST /usage/add      { customer_id, kind, email, count, tokens } — helpapp counts AI credits, texts, messages
//   GET  /usage/read     ?customer_id= | ?scope=all, &month=YYYY-MM — helpapp Usage page (X-Activity-Key)
//   POST /usage/ai-call  { customer_id, email, route, model, input_tokens, output_tokens } — helpapp, after each AI call
//   GET  /usage/ai-calls ?customer_id= | ?scope=all, &month=YYYY-MM — tokens by organisation, route and model
//   POST /usage/extra    { customer_id, kind, month, extra, note, set_by } — helpapp, GLOBAL_ADMIN only
//   GET  /status    is the add-on list loaded, and if not, why (X-Activity-Key; the Cloud Activity page shows it)
//   GET  /health
//
// Events are stored only for organisations with the Activity Logging add-on (src/addonGate.js).
//
// Nothing here may slow down or break an app: callers fire and forget, and this service never holds
// events on disk outside Postgres.

import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createPool, migrate, insertEvents } from './db.js';
import { normaliseEvent, identityFromServer, MAX_EVENTS_PER_BATCH } from './events.js';
import { createIdentityResolver } from './identity.js';
import { maintainPartitions } from './retention.js';
import { syncUsers } from './userSync.js';
import { REPORTS, ReadError, clearEvents } from './reads.js';
import { addUsage, readUsage, setUsageExtra } from './usage.js';
import { addAiCall, readAiCalls, pruneAiCalls } from './aiCalls.js';
import { createActivityGate } from './addonGate.js';

const MAX_BODY = 64 * 1024;

export function createRateLimiter(perMinute, now = () => Date.now()) {
  const hits = new Map();
  return function allow(key) {
    const t = now();
    const h = hits.get(key);
    if (!h || t - h.start >= 60000) {
      if (hits.size > 20000) hits.clear();
      hits.set(key, { start: t, n: 1 });
      return true;
    }
    h.n++;
    return h.n <= perMinute;
  };
}

function keyMatches(given, expected) {
  if (!expected || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || String(req.headers['x-real-ip'] || '') || req.socket.remoteAddress || '';
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('bad JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const batchOf = (body) => (Array.isArray(body) ? body : Array.isArray(body?.events) ? body.events : body?.event ? [body] : []);

const ALLOW_ALL = { allows: async () => true, ready: true, status: () => ({ check: 'off' }) };
const NOT_READY = { stored: 0, error: 'the Activity Logging add-on list has not loaded' };

export function createApp({ cfg, pool, resolveUser, gate = ALLOW_ALL, now = () => Date.now() }) {
  const allow = createRateLimiter(cfg.rateLimitPerMinute, now);
  const state = { dbOk: true };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://local');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && path === '/health') {
      try { await pool.query('SELECT 1'); state.dbOk = true; } catch { state.dbOk = false; }
      return send(res, state.dbOk ? 200 : 503, { ok: state.dbOk });
    }

    // --- browser events (tbrun) ------------------------------------------------------------------
    if (path === '/ev') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      const ip = clientIp(req);
      if (!allow(`ip:${ip}`)) return send(res, 429, { error: 'too many requests' });
      const body = await readBody(req);
      const batch = batchOf(body).slice(0, MAX_EVENTS_PER_BATCH);
      // Signed-in users only (Jim, 3 Dec 2026): no valid Strapi login, nothing is stored.
      const who = await resolveUser(req.headers.authorization);
      if (!who) return send(res, 202, { stored: 0, reason: 'not signed in' });
      if (!(await gate.allows(who))) {
        if (gate.ready === false) return send(res, 503, NOT_READY);   // not "no add-on": tbrun keeps the events and sends them later
        return send(res, 202, { stored: 0, reason: 'no Activity Logging add-on' });
      }
      const ctx = { app: 'run', ip, ua: req.headers['user-agent'], salt: cfg.ipSalt, now: now(), server: false };
      const rows = batch.map((e) => normaliseEvent(e, who, ctx)).filter(Boolean);
      const stored = await insertEvents(pool, rows);
      return send(res, 202, { stored, dropped: batch.length - stored });
    }

    // --- server events (tbwww, helpapp) ----------------------------------------------------------
    if (path === '/ingest') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      if (!keyMatches(req.headers['x-activity-key'], cfg.ingestKey)) return send(res, 401, { error: 'bad key' });
      const body = await readBody(req);
      const batch = batchOf(body).slice(0, MAX_EVENTS_PER_BATCH);
      const rows = [];
      for (const e of batch) {
        // login_failed has no user yet: keep only the email that was tried
        const who = identityFromServer(e.user) ?? (e.event === 'login_failed' ? identityFromServer({ email: e.user?.email ?? e.email }) : null);
        if (!who || !(await gate.allows(who))) continue;
        const ctx = { ip: e.ip ? String(e.ip) : '', ua: e.ua, salt: cfg.ipSalt, now: now(), server: true };
        const row = normaliseEvent(e, who, ctx);
        if (row) rows.push(row);
      }
      if (batch.length && !rows.length && gate.ready === false) return send(res, 503, NOT_READY);
      const stored = await insertEvents(pool, rows);
      return send(res, 202, { stored, dropped: batch.length - stored });
    }

    if (path === '/status') {
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
      if (!keyMatches(req.headers['x-activity-key'], cfg.ingestKey)) return send(res, 401, { error: 'bad key' });
      if (gate.refresh && !gate.ready) await gate.refresh();
      return send(res, 200, { addon_list: gate.status() });
    }

    // --- reads (helpapp report pages) ------------------------------------------------------------
    const m = /^\/read\/([a-z]+)$/.exec(path);
    if (m) {
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
      if (!keyMatches(req.headers['x-activity-key'], cfg.ingestKey)) return send(res, 401, { error: 'bad key' });
      const report = REPORTS[m[1]];
      if (!report) return send(res, 404, { error: 'no such report' });
      const rows = await report(pool, Object.fromEntries(url.searchParams));
      return send(res, 200, { rows });
    }

    // --- clear logs (helpapp, GLOBAL_ADMIN only) ---------------------------------------------------
    if (path === '/clear') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      if (!keyMatches(req.headers['x-activity-key'], cfg.ingestKey)) return send(res, 401, { error: 'bad key' });
      const result = await clearEvents(pool, await readBody(req));
      console.log(`clear: ${result.deleted} events (${result.scope || result.customer_id})`);
      return send(res, 200, result);
    }

    // --- usage counters (helpapp allowances) --------------------------------------------------------
    if (path.startsWith('/usage/')) {
      if (!keyMatches(req.headers['x-activity-key'], cfg.ingestKey)) return send(res, 401, { error: 'bad key' });
      if (path === '/usage/add' && req.method === 'POST') return send(res, 200, await addUsage(pool, await readBody(req), new Date(now())));
      if (path === '/usage/read' && req.method === 'GET') return send(res, 200, await readUsage(pool, Object.fromEntries(url.searchParams), new Date(now())));
      if (path === '/usage/extra' && req.method === 'POST') return send(res, 200, await setUsageExtra(pool, await readBody(req), new Date(now())));
      if (path === '/usage/ai-call' && req.method === 'POST') return send(res, 200, await addAiCall(pool, await readBody(req), new Date(now())));
      if (path === '/usage/ai-calls' && req.method === 'GET') return send(res, 200, await readAiCalls(pool, Object.fromEntries(url.searchParams), new Date(now())));
      return send(res, 404, { error: 'not found' });
    }

    return send(res, 404, { error: 'not found' });
  }

  return async (req, res) => {
    try {
      await handle(req, res);
    } catch (e) {
      if (e instanceof ReadError) return send(res, e.status, { error: e.message });
      if (e.status) return send(res, e.status, { error: e.message });
      console.error('request failed:', e.message);
      send(res, 500, { error: 'server error' });
    }
  };
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.ingestKey) console.warn('ACTIVITY_INGEST_KEY is not set: /ingest and /read are closed');
  if (!cfg.ipSalt) console.warn('ACTIVITY_IP_SALT is not set: IP hashes are unsalted');
  const pool = createPool(cfg.db);

  // The database may start after us: retry instead of exiting.
  for (let i = 1; ; i++) {
    try { await migrate(pool); await maintainPartitions(pool, cfg.retentionMonths); await pruneAiCalls(pool, cfg.retentionMonths); break; } catch (e) {
      console.error(`database not ready (${e.message}), retry ${i} in 5 s`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  const resolveUser = createIdentityResolver({ strapiUrl: cfg.strapiUrl });
  const gate = createActivityGate({ strapiUrl: cfg.strapiUrl, token: cfg.strapiReadToken, refreshMs: cfg.addonRefreshMinutes * 60000 });
  if (!gate.enabled) console.warn('STRAPI_READ_TOKEN is not set: the Activity Logging add-on is not checked, every signed-in user is logged');
  else gate.refresh();
  const server = http.createServer(createApp({ cfg, pool, resolveUser, gate }));
  server.requestTimeout = 15000;
  server.listen(cfg.port, cfg.host, () => console.log(`tbactivity listening on ${cfg.host}:${cfg.port}, retention ${cfg.retentionMonths} months`));

  const daily = () => maintainPartitions(pool, cfg.retentionMonths)
    .then(() => pruneAiCalls(pool, cfg.retentionMonths))
    .catch((e) => console.error('retention:', e.message));
  setInterval(daily, 24 * 3600 * 1000).unref();

  if (cfg.userSyncMinutes > 0) {
    const sync = () => syncUsers(pool, cfg, { gate })
      .then((r) => r.skipped ? console.warn(`user sync skipped: ${r.skipped}`) : (r.seen && console.log(`user sync: ${r.seen} users, ${r.created} new`)))
      .catch((e) => console.error('user sync:', e.message));
    setTimeout(sync, 10000).unref();
    setInterval(sync, cfg.userSyncMinutes * 60000).unref();
  }

  const stop = () => server.close(() => pool.end().finally(() => process.exit(0)));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
