import type { Migration } from "../migrator.js";

/**
 * Webhook deliveries get their own queue, so slow or dead endpoints never hold
 * up the DNS sync of the outbox. One row per endpoint and event; the delivery
 * log keeps every attempt and now also why no response arrived.
 */
export const migration: Migration = {
  id: 3,
  name: "webhook-queue",
  sql: `
CREATE TABLE webhook_queue (
  webhook_id      INTEGER NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
  event_id        TEXT NOT NULL REFERENCES outbox_events (id) ON DELETE CASCADE,
  state           TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'given_up')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (webhook_id, event_id)
) STRICT;
CREATE INDEX webhook_queue_due ON webhook_queue (state, next_attempt_at);
CREATE INDEX webhook_queue_event ON webhook_queue (event_id);

ALTER TABLE webhook_deliveries ADD COLUMN error TEXT;
CREATE UNIQUE INDEX webhook_deliveries_attempt ON webhook_deliveries (webhook_id, event_id, attempt);
`,
};
