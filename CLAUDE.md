# CLAUDE.md – tbactivity

User activity logging for Timebars: tbwww, Timebars Cloud (helpapp) and tbrun send events here; Cloud reads
them for its Activity reports. One Postgres database (`tbactivity`) on the shared Postgres server. Plan:
"User Activity Logging – Plan v2" (Jim, 3 Dec 2026).

| Route | Caller | Auth |
|---|---|---|
| `POST /ev` | tbrun browser, through its nginx `/ev/` | Strapi login token (`Authorization: Bearer`), checked with Strapi `/users/me`; no login = nothing stored |
| `POST /ingest` | tbwww and helpapp servers | `X-Activity-Key: $ACTIVITY_INGEST_KEY`; the caller sends the user it established |
| `GET /read/events\|pages\|functions\|accounts\|export` | helpapp report pages and Excel download (server) | `X-Activity-Key`; every call needs `customer_id=<tenant>` or `scope=all` |
| `POST /clear` | helpapp, GLOBAL_ADMIN only | `X-Activity-Key`; body `{ customer_id }` or `{ scope: 'all' }`; the account list stays |
| `POST /usage/add`, `GET /usage/read`, `POST /usage/extra` | helpapp (allowances, Usage page) | `X-Activity-Key`; reads need `customer_id` or `scope=all`; `extra` is GLOBAL_ADMIN only (helpapp checks) |
| `POST /usage/ai-call`, `GET /usage/ai-calls` | helpapp (tokens of each AI call; staff part of the Usage page) | `X-Activity-Key`; reads need `customer_id` or `scope=all` |
| `GET /status` | helpapp Activity page (staff) | `X-Activity-Key`; whether the add-on list is loaded, and why not |
| `GET /health` | Docker, deploy.sh | none |

- Body `{ "events": [ { "event": "page_view", "path": "/...", ... } ] }`, at most 50 events, 64 KB.
  Events: `account_created`, `login`, `login_failed`, `logout`, `page_view`, `page_time`, `fn_call`, `error`
  (`account_created` and `login_failed` only from `/ingest` or the user sync).
- Identity is always set here, never taken from an event. Query strings are cut from paths; user agents are
  reduced to browser/OS; IPs are stored only as salted hashes.
- Hourly user sync reads Strapi `/users` (read-only token): `users_seen`, plus `account_created` for new users.
  tbbe is not changed.
- `events` is partitioned by month; partitions older than `ACTIVITY_RETENTION_MONTHS` (3 = this month and the two before) are
  dropped daily. No archive.
- The apps never wait on this service: if it is down they drop events (browser queues are capped).

```bash
npm install
npm test                                   # unit tests
TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test   # + database test (own temp database)
npm run dev                                # reads .env.local (copy .env.example)
./deploy-push-to-hub-secure.sh             # jimecox807/tbactivity:<date tag> and :latest
```

Server files (`docker-compose.yml`, `deploy.sh`) are in the tbown package, `templates/tbactivity/`.

## Add-ons and allowances (Jim, 21 Dec 2026)

- **Activity Logging is an add-on**: events (from `/ev`, `/ingest` and the sync's `account_created`) are stored only for
  organisations with a live order that has `addon_activity` (or a self-managed contract). `src/addonGate.js` reads
  Strapi `/orders` with `STRAPI_READ_TOKEN` (needs **Order: find**) every `ADDON_REFRESH_MINUTES` (5). No token = gate
  off (everything logged, warning at start); a failed first read = nothing stored,
  `/ev` and `/ingest` answer 503 and `/status` says why (Jim, 30 Dec 2026: a token without Order: find stopped all logging unseen). `users_seen` is still synced.
- **Usage counters** (`migrations/002_usage.sql`, `src/usage.js`): `usage` = one row per organisation, month, kind
  (`ai` | `texts` | `messages`) and person; `usage_extra` = extra allowance staff gave one organisation for a month.
  helpapp owns the rules (allowances, weights, limits); this service only counts. Usage rows are kept for good.

- **Tokens per AI call** (Jim, 22 Dec 2026; `migrations/003_ai_calls.sql`, `src/aiCalls.js`): `ai_calls` = one row per call
  (organisation, route, model, input and output tokens), removed after `ACTIVITY_RETENTION_MONTHS`. Never add an email or
  user id to it: who did what is Activity Logging, an add-on. The person's monthly tokens are in `usage.tokens` (kept).

## Rules

- No secrets in code or in the image; settings only from the environment (`src/config.js`).
- Tenancy: never add a read without the `buildFilters()` scope check (`src/reads.js`).
- Never trust identity fields from a browser event; never store raw IPs, full user agents, query strings or project data.
- Schema changes are new files in `migrations/` (applied once, in name order); never edit an applied one.
- The event JSON is shared with the tracker files in tbwww, helpapp and tbrunp: change all sides together.
