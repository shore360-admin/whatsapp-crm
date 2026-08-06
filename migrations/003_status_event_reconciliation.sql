CREATE TABLE IF NOT EXISTS message_status_events (
  id BIGSERIAL PRIMARY KEY,
  meta_message_id TEXT NOT NULL,
  delivery_status TEXT NOT NULL
    CHECK (delivery_status IN ('sent', 'delivered', 'read', 'failed', 'deleted')),
  delivery_status_at TIMESTAMPTZ NOT NULL,
  meta_error JSONB,
  applied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (meta_message_id, delivery_status, delivery_status_at)
);

CREATE INDEX IF NOT EXISTS message_status_events_pending_idx
  ON message_status_events (meta_message_id, delivery_status_at, id)
  WHERE applied_at IS NULL;
