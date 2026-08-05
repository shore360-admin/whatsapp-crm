ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE customers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE messages ADD COLUMN IF NOT EXISTS client_request_id UUID;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS send_status TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivery_status TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivery_status_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS message_type TEXT NOT NULL DEFAULT 'text';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_id TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_mime_type TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_filename TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_caption TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_sha256 TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS meta_error JSONB;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Merge duplicate normalized phone numbers into their lowest customer ID.
DO $$
DECLARE
  reassigned_count BIGINT := 0;
  deleted_count BIGINT := 0;
BEGIN
  WITH normalized AS (
    SELECT id,
           regexp_replace(phone_number, '\D', '', 'g') AS phone_key,
           MIN(id) OVER (PARTITION BY regexp_replace(phone_number, '\D', '', 'g')) AS keep_id
    FROM customers
  ), moved AS (
    UPDATE messages m
       SET customer_id = n.keep_id,
           updated_at = NOW()
      FROM normalized n
     WHERE m.customer_id = n.id AND n.id <> n.keep_id
    RETURNING m.id
  )
  SELECT COUNT(*) INTO reassigned_count FROM moved;

  WITH preferred AS (
    SELECT DISTINCT ON (regexp_replace(phone_number, '\D', '', 'g'))
           regexp_replace(phone_number, '\D', '', 'g') AS phone_key,
           name
      FROM customers
     WHERE NULLIF(BTRIM(name), '') IS NOT NULL
       AND LOWER(BTRIM(name)) NOT IN ('new outbound lead', 'unknown contact')
     ORDER BY regexp_replace(phone_number, '\D', '', 'g'), id
  )
  UPDATE customers c
     SET name = p.name
    FROM preferred p
   WHERE c.id = (
     SELECT MIN(c2.id) FROM customers c2
      WHERE regexp_replace(c2.phone_number, '\D', '', 'g') = p.phone_key
   );

  WITH ranked AS (
    SELECT id,
           ROW_NUMBER() OVER (
             PARTITION BY regexp_replace(phone_number, '\D', '', 'g') ORDER BY id
           ) AS rn
      FROM customers
  ), removed AS (
    DELETE FROM customers c USING ranked r WHERE c.id = r.id AND r.rn > 1 RETURNING c.id
  )
  SELECT COUNT(*) INTO deleted_count FROM removed;

  RAISE NOTICE 'customer deduplication: % messages reassigned, % customers removed', reassigned_count, deleted_count;
END $$;

-- Keep the earliest row for duplicate Meta IDs before enforcing idempotency.
DO $$
DECLARE removed_count BIGINT := 0;
BEGIN
  WITH ranked AS (
    SELECT id,
           ROW_NUMBER() OVER (
             PARTITION BY meta_message_id ORDER BY created_at NULLS LAST, id
           ) AS rn
      FROM messages
     WHERE meta_message_id IS NOT NULL
  ), removed AS (
    DELETE FROM messages m USING ranked r WHERE m.id = r.id AND r.rn > 1 RETURNING m.id
  )
  SELECT COUNT(*) INTO removed_count FROM removed;
  RAISE NOTICE 'message deduplication: % duplicate Meta messages removed', removed_count;
END $$;

UPDATE users SET email = LOWER(BTRIM(email));

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM users GROUP BY LOWER(BTRIM(email)) HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'duplicate normalized user emails must be resolved before migration';
  END IF;
  IF EXISTS (
    SELECT 1 FROM messages m LEFT JOIN customers c ON c.id = m.customer_id WHERE c.id IS NULL
  ) THEN
    RAISE EXCEPTION 'unresolved message-to-customer references remain after deduplication';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS customers_phone_normalized_uidx
  ON customers ((regexp_replace(phone_number, '\D', '', 'g')));
CREATE UNIQUE INDEX IF NOT EXISTS users_email_normalized_uidx
  ON users ((LOWER(BTRIM(email))));
CREATE UNIQUE INDEX IF NOT EXISTS messages_meta_message_id_uidx
  ON messages (meta_message_id) WHERE meta_message_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS messages_client_request_id_uidx
  ON messages (client_request_id) WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_customer_created_idx ON messages (customer_id, created_at, id);
CREATE INDEX IF NOT EXISTS messages_stale_sending_idx ON messages (updated_at)
  WHERE send_status = 'sending';

ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_send_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_send_status_check
  CHECK (send_status IS NULL OR send_status IN ('pending', 'sending', 'sent', 'failed', 'unknown'));
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_delivery_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_delivery_status_check
  CHECK (delivery_status IS NULL OR delivery_status IN ('sent', 'delivered', 'read', 'failed', 'deleted'));
