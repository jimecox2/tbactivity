// Event validation and clean-up. Everything a browser sends passes through normaliseEvent(); unknown
// fields are dropped, text is capped, query strings are cut from paths (they can carry emails or ids).

import crypto from 'node:crypto';

export const EVENT_NAMES = new Set([
  'account_created', 'login', 'login_failed', 'logout',
  'page_view', 'page_time', 'fn_call', 'error',
]);
// Events only a server may send (a browser could otherwise fake a sign-up or a failed login).
export const SERVER_ONLY_EVENTS = new Set(['account_created', 'login_failed']);

export const APPS = new Set(['www', 'cloud', 'run']);   // 'sync' is written only by src/userSync.js
export const PRODUCTS = new Set(['AB', 'TB', 'CB']);

export const MAX_EVENTS_PER_BATCH = 50;
export const MAX_PROPS_BYTES = 2048;
const MAX_DURATION_MS = 24 * 3600 * 1000;
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;

const text = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};

/** Path only: no scheme/host, no query string, no fragment. */
export function cleanPath(v) {
  const s = text(v, 2000);
  if (!s) return null;
  let p = s;
  try { if (/^https?:\/\//i.test(p)) p = new URL(p).pathname; } catch { /* keep as is */ }
  p = p.split(/[?#]/)[0];
  return p.slice(0, 300) || null;
}

/** Browser family only, never the full user agent string. */
export function uaFamily(ua) {
  const s = String(ua || '');
  if (!s) return null;
  const os = /Windows/i.test(s) ? 'Windows' : /iPhone|iPad|iOS/i.test(s) ? 'iOS' : /Android/i.test(s) ? 'Android'
    : /Mac OS X|Macintosh/i.test(s) ? 'macOS' : /Linux/i.test(s) ? 'Linux' : 'Other';
  const br = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : /node|curl|bot|crawl|spider/i.test(s) ? 'Bot' : 'Other';
  return `${br}/${os}`;
}

export function hashIp(ip, salt) {
  if (!ip) return null;
  return crypto.createHash('sha256').update(`${salt}|${ip}`).digest('hex').slice(0, 32);
}

function cleanProps(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  for (const [k, v] of Object.entries(p).slice(0, 20)) {
    const key = text(k, 40);
    if (!key) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    else if (typeof v === 'boolean') out[key] = v;
    else if (v !== null && v !== undefined && typeof v !== 'object') out[key] = text(v, 200);
  }
  if (!Object.keys(out).length) return null;
  return Buffer.byteLength(JSON.stringify(out)) <= MAX_PROPS_BYTES ? out : null;
}

function clientTime(v, now) {
  if (v === undefined || v === null || v === '') return null;
  const t = new Date(typeof v === 'number' ? v : String(v));
  if (Number.isNaN(t.getTime())) return null;
  if (t.getTime() > now + MAX_CLOCK_SKEW_MS) return null;
  return t.toISOString();
}

/**
 * One raw event -> a row for insertEvents(), or null when it is rejected.
 * `who` is the identity the SERVER established (never taken from the event itself).
 * `ctx`: { app?, ip, ua, salt, now, server } — `server` true for /ingest (trusted callers).
 */
export function normaliseEvent(raw, who, ctx) {
  if (!raw || typeof raw !== 'object') return null;
  const event = text(raw.event, 40);
  if (!event || !EVENT_NAMES.has(event)) return null;
  if (!ctx.server && SERVER_ONLY_EVENTS.has(event)) return null;
  const app = text(raw.app || ctx.app, 10);
  if (!app || !APPS.has(app)) return null;
  const product = text(raw.product, 4);
  const now = ctx.now ?? Date.now();
  let duration = raw.duration_ms ?? raw.durationMs;
  duration = Number.isFinite(Number(duration)) ? Math.max(0, Math.min(MAX_DURATION_MS, Math.round(Number(duration)))) : null;
  return {
    ts: ctx.server && raw.ts ? clientTime(raw.ts, now) : null,       // null -> now() in the database
    client_ts: clientTime(raw.client_ts ?? raw.clientTs, now),
    app,
    product: product && PRODUCTS.has(product.toUpperCase()) ? product.toUpperCase() : null,
    host: text(raw.host, 120),
    app_version: text(raw.app_version ?? raw.appVersion, 40),
    event,
    user_id: who?.userId ?? null,
    email: who?.email ?? null,
    customer_id: who?.customerId ?? null,
    primary_role: who?.primaryRole ?? null,
    session_id: text(raw.session_id ?? raw.sessionId, 64),
    path: cleanPath(raw.path),
    title: text(raw.title, 200),
    duration_ms: event === 'page_time' ? duration : null,
    props: cleanProps(raw.props),
    ua: uaFamily(ctx.ua),
    ip_hash: hashIp(ctx.ip, ctx.salt),
  };
}

/** The identity a trusted server sends with /ingest events. */
export function identityFromServer(u) {
  if (!u || typeof u !== 'object') return null;
  const userId = text(u.user_id ?? u.userId, 64);
  const email = text(u.email, 200)?.toLowerCase() ?? null;
  if (!userId && !email) return null;
  return {
    userId,
    email,
    customerId: text(u.customer_id ?? u.customerId, 40),
    primaryRole: text(u.primary_role ?? u.primaryRole, 60),
  };
}
