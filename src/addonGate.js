// Activity Logging is an add-on (Jim, 21 Dec 2026): an organisation that has not bought it is never
// logged, not even sign-ins. Buying it later turns logging on within a few minutes.
//
// Who has it: a live order (active_status true) with addon_activity true, or a self-managed contract
// (checkout_session 'self-managed', which carries every add-on). Seat orders copy their contract's flags
// and carry the company's customer_id, so a Customer ID on any such order covers the whole organisation;
// the order's owner email covers a person without a Customer ID.
//
// The list is read from Strapi with the read-only token (Order: find) and refreshed every few minutes.
// No STRAPI_READ_TOKEN: the gate is off and everything is logged (a warning at start). A failed refresh keeps
// the last list; before the first good read nothing is stored.
// Expiry is not checked here: helpapp sets an order inactive at sign-in once its grace has passed.

const PAGE = 100;

function rowOf(r) {
  return r?.attributes ? { id: r.id, ...r.attributes } : r;
}

export function createActivityGate({ strapiUrl, token, fetchImpl = fetch, refreshMs = 5 * 60 * 1000, now = () => Date.now(), log = console }) {
  const state = { customers: new Set(), emails: new Set(), loadedAt: 0, ok: false, inflight: null };

  async function load() {
    const customers = new Set();
    const emails = new Set();
    for (let page = 1; page < 1000; page++) {
      const q = new URLSearchParams({
        'filters[active_status][$eq]': 'true',
        'filters[$or][0][addon_activity][$eq]': 'true',
        'filters[$or][1][checkout_session][$eq]': 'self-managed',
        'fields[0]': 'customer_id',
        'fields[1]': 'owner',
        'pagination[page]': String(page),
        'pagination[pageSize]': String(PAGE),
      });
      const res = await fetchImpl(`${strapiUrl}/orders?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`Strapi /orders answered ${res.status}${res.status === 403 ? ' (give the read token Order: find)' : ''}`);
      const body = await res.json();
      const rows = (body?.data ?? []).map(rowOf);
      for (const o of rows) {
        if (o?.customer_id) customers.add(String(o.customer_id));
        if (o?.owner) emails.add(String(o.owner).toLowerCase());
      }
      const pc = body?.meta?.pagination?.pageCount;
      if (rows.length < PAGE || (pc && page >= pc)) break;
    }
    state.customers = customers;
    state.emails = emails;
    state.loadedAt = now();
    state.ok = true;
  }

  async function refresh() {
    if (!token) return;
    if (state.inflight) return state.inflight;
    state.inflight = load()
      .catch((e) => log.error(`activity add-on list: ${e.message}${state.ok ? ' (keeping the last list)' : ' (nothing is logged until it loads)'}`))
      .finally(() => { state.inflight = null; });
    return state.inflight;
  }

  /** true when this person's organisation (or the person) has Activity Logging. */
  async function allows(who) {
    if (!token) return true;
    if (!state.ok || now() - state.loadedAt > refreshMs) await refresh();
    if (!state.ok || !who) return false;
    if (who.customerId && state.customers.has(String(who.customerId))) return true;
    return Boolean(who.email && state.emails.has(String(who.email).toLowerCase()));
  }

  return { allows, refresh, get enabled() { return Boolean(token); }, _state: state };
}
