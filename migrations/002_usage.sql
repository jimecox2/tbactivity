-- Usage counters for the add-on allowances (Jim, 21 Dec 2026). helpapp adds to them (POST /usage/add)
-- and reads them (GET /usage/read); the allowances themselves come from Strapi Product rows.
-- One row per organisation, month, kind and person, so the Usage page can show who used what.
-- Kept for good (small: a few rows per person per month); not part of the event retention.
CREATE TABLE IF NOT EXISTS usage (
  customer_id text        NOT NULL,
  month       text        NOT NULL,                 -- YYYY-MM (UTC)
  kind        text        NOT NULL,                 -- ai | texts | messages
  email       text        NOT NULL DEFAULT '',      -- who caused it ('' = the scheduled alert run)
  count       integer     NOT NULL DEFAULT 0,       -- AI credits, texts or messages
  tokens      bigint      NOT NULL DEFAULT 0,       -- AI tokens (for Timebars Ltd.'s own cost view)
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, month, kind, email)
);
CREATE INDEX IF NOT EXISTS usage_month ON usage (month);

-- Extra allowance for one organisation for one month, given by Timebars Ltd. staff (GLOBAL_ADMIN)
-- after a customer asked for more ("contact us"; a Stripe top-up is a later todo).
CREATE TABLE IF NOT EXISTS usage_extra (
  customer_id text        NOT NULL,
  month       text        NOT NULL,
  kind        text        NOT NULL,
  extra       integer     NOT NULL DEFAULT 0,
  note        text,
  set_by      text,
  set_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, month, kind)
);
