const crypto = require('node:crypto');
const { withTransaction } = require('../db');

const PLACEHOLDER_NAME = 'New Outbound Lead';
const STATUS_RANK = { sent: 10, delivered: 20, read: 30, failed: 40, deleted: 50 };
const MEDIA_TYPES = new Set(['image', 'audio', 'voice', 'video', 'document', 'sticker']);

function shouldApplyStatus(currentStatus, currentAt, incomingStatus, incomingAt) {
  if (!(incomingStatus in STATUS_RANK)) return false;
  if ((currentStatus === 'read' && ['sent', 'delivered'].includes(incomingStatus))
      || (currentStatus === 'delivered' && incomingStatus === 'sent')) return false;
  if (!currentAt) return true;
  const currentTime = new Date(currentAt).getTime();
  const incomingTime = new Date(incomingAt).getTime();
  if (incomingTime !== currentTime) return incomingTime > currentTime;
  return STATUS_RANK[incomingStatus] > (STATUS_RANK[currentStatus] || 0);
}

function validWebhookSignature(rawBody, header, appSecret) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(header)) {
    return false;
  }
  const received = Buffer.from(header.slice(7), 'hex');
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

function mediaFields(message) {
  const type = message.type === 'voice' ? 'audio' : message.type;
  if (!MEDIA_TYPES.has(message.type)) return {};
  const media = message[message.type] || message[type] || {};
  return {
    messageType: type,
    mediaId: media.id || null,
    mediaMimeType: media.mime_type || null,
    mediaFilename: media.filename || null,
    mediaCaption: media.caption || null,
    mediaSha256: media.sha256 || null,
  };
}

function messageContent(message) {
  if (message.type === 'text') return message.text?.body || '';
  const labels = {
    image: '[Received an image]',
    document: '[Received a document]',
    audio: '[Received an audio file]',
    voice: '[Received an audio file]',
    video: '[Received a video file]',
    sticker: '[Received a sticker]',
  };
  return labels[message.type] || `[Received an unsupported message type: ${message.type || 'unknown'}]`;
}

function profileName(value, phone) {
  const contact = value.contacts?.find((item) => item.wa_id === phone) || value.contacts?.[0];
  return contact?.profile?.name?.trim() || PLACEHOLDER_NAME;
}

async function findOrCreateCustomer(client, phone, name) {
  await client.query(
    'INSERT INTO customers (phone_number, name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [phone, name],
  );
  const found = await client.query(`
    SELECT id, name FROM customers
    WHERE regexp_replace(phone_number, '\\D', '', 'g') = regexp_replace($1, '\\D', '', 'g')
    LIMIT 1
  `, [phone]);
  if (!found.rowCount) throw new Error('Customer upsert did not return a row');
  if (name !== PLACEHOLDER_NAME && [PLACEHOLDER_NAME, 'Unknown Contact', ''].includes(found.rows[0].name || '')) {
    await client.query('UPDATE customers SET name = $1 WHERE id = $2', [name, found.rows[0].id]);
  }
  return found.rows[0].id;
}

async function storeInboundMessage(pool, value, message) {
  if (!message?.id || !message?.from) throw new Error('Inbound event is missing its ID or sender');
  return withTransaction(pool, async (client) => {
    const customerId = await findOrCreateCustomer(client, message.from, profileName(value, message.from));
    const media = mediaFields(message);
    const inserted = await client.query(`
      INSERT INTO messages (
        customer_id, direction, content, meta_message_id, message_type,
        media_id, media_mime_type, media_filename, media_caption, media_sha256
      ) VALUES ($1, 'inbound', $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT DO NOTHING
      RETURNING id
    `, [
      customerId,
      messageContent(message),
      message.id,
      media.messageType || message.type || 'unknown',
      media.mediaId || null,
      media.mediaMimeType || null,
      media.mediaFilename || null,
      media.mediaCaption || null,
      media.mediaSha256 || null,
    ]);
    return { duplicate: !inserted.rowCount, id: message.id };
  });
}

function cleanStatusError(status) {
  if (!Array.isArray(status.errors)) return null;
  return status.errors.slice(0, 5).map((item) => ({
    code: item?.code,
    title: typeof item?.title === 'string' ? item.title.slice(0, 200) : undefined,
    message: typeof item?.message === 'string' ? item.message.slice(0, 500) : undefined,
  }));
}

function parseStatus(status) {
  if (!status?.id || !(status.status in STATUS_RANK)) throw new Error('Unsupported or malformed status event');
  const seconds = Number(status.timestamp);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Status event has an invalid timestamp');
  return {
    id: status.id,
    status: status.status,
    occurredAt: new Date(seconds * 1000),
    incomingRank: STATUS_RANK[status.status],
    metaError: status.status === 'failed' ? cleanStatusError(status) : null,
  };
}

async function applyStatusToMessage(client, event) {
  const updated = await client.query(`
    UPDATE messages
       SET delivery_status = $2,
           delivery_status_at = $3,
           meta_error = CASE WHEN $2 = 'failed' THEN $4::jsonb ELSE meta_error END,
           updated_at = NOW()
     WHERE meta_message_id = $1
       AND (
         delivery_status_at IS NULL
         OR $3 > delivery_status_at
         OR ($3 = delivery_status_at AND $5 > CASE delivery_status
           WHEN 'sent' THEN 10 WHEN 'delivered' THEN 20 WHEN 'read' THEN 30
           WHEN 'failed' THEN 40 WHEN 'deleted' THEN 50 ELSE 0 END)
       )
       AND NOT (
         delivery_status IN ('delivered', 'read') AND $2 = 'sent'
         OR delivery_status = 'read' AND $2 = 'delivered'
       )
    RETURNING id
  `, [event.id, event.status, event.occurredAt, JSON.stringify(event.metaError), event.incomingRank]);
  if (updated.rowCount) return { found: true, updated: true };
  const existing = await client.query('SELECT 1 FROM messages WHERE meta_message_id = $1 LIMIT 1', [event.id]);
  return { found: Boolean(existing.rowCount), updated: false };
}

async function markStatusEventApplied(client, event) {
  await client.query(`
    UPDATE message_status_events SET applied_at = COALESCE(applied_at, NOW())
    WHERE meta_message_id = $1 AND delivery_status = $2 AND delivery_status_at = $3
  `, [event.id, event.status, event.occurredAt]);
}

async function reconcileStoredStatuses(client, metaMessageId) {
  const pending = await client.query(`
    SELECT meta_message_id, delivery_status, delivery_status_at, meta_error
    FROM message_status_events
    WHERE meta_message_id = $1 AND applied_at IS NULL
    ORDER BY delivery_status_at ASC,
      CASE delivery_status
        WHEN 'sent' THEN 10 WHEN 'delivered' THEN 20 WHEN 'read' THEN 30
        WHEN 'failed' THEN 40 WHEN 'deleted' THEN 50 ELSE 0 END ASC,
      id ASC
  `, [metaMessageId]);
  let applied = 0;
  for (const row of pending.rows) {
    const event = {
      id: row.meta_message_id,
      status: row.delivery_status,
      occurredAt: row.delivery_status_at,
      incomingRank: STATUS_RANK[row.delivery_status],
      metaError: row.meta_error,
    };
    const result = await applyStatusToMessage(client, event);
    if (result.found) {
      await markStatusEventApplied(client, event);
      applied += 1;
    }
  }
  return applied;
}

async function storeStatus(pool, status) {
  const event = parseStatus(status);

  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [event.id]);
    const inserted = await client.query(`
      INSERT INTO message_status_events (
        meta_message_id, delivery_status, delivery_status_at, meta_error
      ) VALUES ($1, $2, $3, $4::jsonb)
      ON CONFLICT (meta_message_id, delivery_status, delivery_status_at) DO NOTHING
      RETURNING id
    `, [event.id, event.status, event.occurredAt, JSON.stringify(event.metaError)]);
    const result = await applyStatusToMessage(client, event);
    if (result.found) await markStatusEventApplied(client, event);
    return {
      updated: result.updated,
      stored: Boolean(inserted.rowCount),
      duplicate: !inserted.rowCount,
      pending: !result.found,
      id: event.id,
    };
  });
}

async function reconcileAllStoredStatuses(pool) {
  const pending = await pool.query(`
    SELECT DISTINCT e.meta_message_id
    FROM message_status_events e
    JOIN messages m ON m.meta_message_id = e.meta_message_id
    WHERE e.applied_at IS NULL
    ORDER BY e.meta_message_id
  `);
  let applied = 0;
  for (const row of pending.rows) {
    applied += await withTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [row.meta_message_id]);
      return reconcileStoredStatuses(client, row.meta_message_id);
    });
  }
  return applied;
}

async function processWebhook(pool, body, logger = console) {
  if (body?.object !== 'whatsapp_business_account') return { ignored: true, processed: 0 };
  let processed = 0;
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change?.value || {};
      for (const message of value.messages || []) {
        try {
          const result = await storeInboundMessage(pool, value, message);
          logger.info(`[webhook] message id=${message.id} result=${result.duplicate ? 'duplicate' : 'stored'}`);
          processed += 1;
        } catch (error) {
          logger.error(`[webhook] message id=${message?.id || 'missing'} category=storage_failed`);
          throw error;
        }
      }
      for (const status of value.statuses || []) {
        try {
          const result = await storeStatus(pool, status);
          const outcome = result.updated ? 'updated'
            : result.pending ? 'stored_pending'
              : result.duplicate ? 'duplicate'
                : 'stored_stale';
          logger.info(`[webhook] status id=${status.id} type=${status.status} result=${outcome}`);
          processed += 1;
        } catch (error) {
          logger.error(`[webhook] status id=${status?.id || 'missing'} category=storage_failed`);
          throw error;
        }
      }
    }
  }
  return { ignored: false, processed };
}

module.exports = {
  MEDIA_TYPES,
  STATUS_RANK,
  findOrCreateCustomer,
  mediaFields,
  reconcileAllStoredStatuses,
  reconcileStoredStatuses,
  processWebhook,
  shouldApplyStatus,
  storeInboundMessage,
  storeStatus,
  validWebhookSignature,
};
