-- tbactivity schema. Applied once by src/db.js (schema_migrations).

-- One row per event. Partitioned by month so retention is a DROP of old partitions (src/retention.js).
CREATE TABLE IF NOT EXISTS events (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  ts           timestamptz NOT NULL DEFAULT now(),   -- server time (truth)
  client_ts    timestamptz,                           -- browser time (orders offline events)
  app          text        NOT NULL,                  -- www | cloud | run | sync (user sync)
  product      text,                                  -- AB | TB | CB
  host         text,
  app_version  text,
  event        text        NOT NULL,                  -- see EVENT_NAMES in src/events.js
  user_id      text,                                  -- Strapi user id (numeric, as text)
  email        text,
  customer_id  text,                                  -- tenant; every report filters on it
  primary_role text,
  session_id   text,
  path         text,
  title        text,
  duration_ms  integer,
  props        jsonb,
  ua           text,                                  -- browser family only
  ip_hash      text,                                  -- salted hash, never the raw address
  PRIMARY KEY (id, ts)
) PARTITION BY RANGE (ts);

CREATE INDEX IF NOT EXISTS events_customer_ts ON events (customer_id, ts);
CREATE INDEX IF NOT EXISTS events_user_ts     ON events (user_id, ts);
CREATE INDEX IF NOT EXISTS events_event_ts    ON events (event, ts);
CREATE INDEX IF NOT EXISTS events_app_ts      ON events (app, ts);

-- Strapi users as last read (hourly sync). Feeds the Accounts report and account_created.
CREATE TABLE IF NOT EXISTS users_seen (
  user_id      text        PRIMARY KEY,
  email        text,
  username     text,
  customer_id  text,
  primary_role text,
  created_at   timestamptz,
  first_seen   timestamptz NOT NULL DEFAULT now(),
  last_synced  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS users_seen_customer ON users_seen (customer_id);

-- Small key/value store for the sync cursor.
CREATE TABLE IF NOT EXISTS state (
  key   text PRIMARY KEY,
  value text NOT NULL
);
