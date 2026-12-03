// Who sent a browser event: the Strapi login token is checked against Strapi /users/me (read only, the
// user's own token). Answers are cached per token so a busy page does not call Strapi for every batch.

const GOOD_TTL_MS = 10 * 60 * 1000;
const BAD_TTL_MS = 60 * 1000;
const MAX_ENTRIES = 5000;

export function userFromStrapi(u) {
  if (!u || typeof u !== 'object' || (u.id == null && !u.documentId)) return null;
  return {
    userId: String(u.id ?? u.documentId),   // numeric Strapi id: what tbwww and helpapp sessions carry
    email: u.email ? String(u.email).toLowerCase() : null,
    customerId: u.customer_id ? String(u.customer_id) : null,
    primaryRole: u.primary_role ? String(u.primary_role) : null,
  };
}

export function createIdentityResolver({ strapiUrl, fetchImpl = fetch, now = () => Date.now() }) {
  const cache = new Map();

  return async function resolve(authorization) {
    const m = /^Bearer\s+(\S{10,2000})$/i.exec(String(authorization || ''));
    if (!m) return null;
    const token = m[1];
    const hit = cache.get(token);
    if (hit && hit.until > now()) return hit.who;

    let who = null;
    try {
      const res = await fetchImpl(`${strapiUrl}/users/me`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) who = userFromStrapi(await res.json());
      else if (res.status >= 500) return null;   // Strapi trouble: do not cache, event is kept without a user
    } catch {
      return null;
    }
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(token, { who, until: now() + (who ? GOOD_TTL_MS : BAD_TTL_MS) });
    return who;
  };
}
