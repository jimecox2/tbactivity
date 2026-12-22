-- One row per AI call (Jim, 22 Dec 2026): what each call cost Timebars Ltd., by feature and model.
-- No email here: a person's monthly token total is in `usage`; who called what and when is Activity Logging,
-- which an organisation may not have bought. Rows follow the event retention (ACTIVITY_RETENTION_MONTHS).
CREATE TABLE IF NOT EXISTS ai_calls (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  customer_id   text        NOT NULL,
  route         text        NOT NULL,                 -- the AI route: help, do, create-wbs, ...
  model         text        NOT NULL,
  input_tokens  integer     NOT NULL DEFAULT 0,
  output_tokens integer     NOT NULL DEFAULT 0        -- thinking tokens included
);
CREATE INDEX IF NOT EXISTS ai_calls_at ON ai_calls (at);
CREATE INDEX IF NOT EXISTS ai_calls_customer ON ai_calls (customer_id, at);
