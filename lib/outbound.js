const { withTransaction } = require('../db');
const { findOrCreateCustomer } = require('./webhook');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STALE_SENDING_MINUTES = 5;

function publicOutbound(row) {
  return {
    id: row.id,
    client_request_id: row.client_request_id,
    customer_id: row.customer_id,
    direction: row.direction,
    content: row.content,
    send_status: row.send_status,
    delivery_status: row.delivery_status,
    delivery_status_at: row.delivery_status_at,
    meta_message_id: row.meta_message_id,
    meta_error: row.meta_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function httpStatusFor(row) {
  if (row.send_status === 'sent') return 200;
  if (row.send_status === 'failed') return 502;
  return 202;
}

async function getOutbound(pool, key) {
  const result = await pool.query(
    "SELECT * FROM messages WHERE client_request_id = $1 AND direction = 'outbound'",
    [key],
  );
  return result.rows[0] || null;
}

async function createPending(pool, key, to, content) {
  return withTransaction(pool, async (client) => {
    const customerId = await findOrCreateCustomer(client, to, 'New Outbound Lead');
    const inserted = await client.query(`
      INSERT INTO messages (
        customer_id, direction, content, client_request_id, send_status, message_type
      ) VALUES ($1, 'outbound', $2, $3, 'pending', 'text')
      ON CONFLICT DO NOTHING
      RETURNING *
    `, [customerId, content, key]);
    return inserted.rows[0] || null;
  });
}

async function claimPending(pool, key) {
  const result = await pool.query(`
    UPDATE messages SET send_status = 'sending', updated_at = NOW()
    WHERE client_request_id = $1 AND send_status = 'pending'
    RETURNING *
  `, [key]);
  return result.rows[0] || null;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function persistAccepted(pool, key, metaMessageId, options = {}) {
  const delays = options.delays || [25, 100, 250];
  const sleeper = options.sleep || wait;
  let lastError;
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    try {
      const result = await pool.query(`
        UPDATE messages
           SET meta_message_id = $2, send_status = 'sent', meta_error = NULL, updated_at = NOW()
         WHERE client_request_id = $1 AND send_status = 'sending'
        RETURNING *
      `, [key, metaMessageId]);
      if (result.rowCount) return result.rows[0];
      return getOutbound(pool, key);
    } catch (error) {
      lastError = error;
      if (attempt + 1 < delays.length) await sleeper(delays[attempt]);
    }
  }
  throw lastError;
}

async function persistRejected(pool, key, metaError, options = {}) {
  const delays = options.delays || [25, 100, 250];
  const sleeper = options.sleep || wait;
  let lastError;
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    try {
      const result = await pool.query(`
        UPDATE messages
           SET send_status = 'failed', meta_error = $2::jsonb, updated_at = NOW()
         WHERE client_request_id = $1 AND send_status = 'sending'
        RETURNING *
      `, [key, JSON.stringify(metaError)]);
      if (result.rowCount) return result.rows[0];
      return getOutbound(pool, key);
    } catch (error) {
      lastError = error;
      if (attempt + 1 < delays.length) await sleeper(delays[attempt]);
    }
  }
  throw lastError;
}

async function markUnknown(pool, key, error) {
  const detail = error ? { category: 'delivery_outcome_unknown' } : null;
  try {
    const result = await pool.query(`
      UPDATE messages SET send_status = 'unknown', meta_error = $2::jsonb, updated_at = NOW()
      WHERE client_request_id = $1 AND send_status = 'sending'
      RETURNING *
    `, [key, JSON.stringify(detail)]);
    return result.rows[0] || getOutbound(pool, key);
  } catch {
    return null;
  }
}

async function sendIdempotently({ pool, metaClient, key, to, content, persistenceOptions }) {
  let row = await createPending(pool, key, to, content);
  if (!row) {
    row = await getOutbound(pool, key);
    return { status: httpStatusFor(row), row, reused: true };
  }

  const claimed = await claimPending(pool, key);
  if (!claimed) {
    row = await getOutbound(pool, key);
    return { status: httpStatusFor(row), row, reused: true };
  }

  let metaResult;
  try {
    metaResult = await metaClient.sendText(to, content);
  } catch (error) {
    row = await markUnknown(pool, key, error);
    return { status: 202, row: row || { ...claimed, send_status: 'unknown' }, uncertain: true };
  }

  if (!metaResult.accepted) {
    try {
      row = await persistRejected(pool, key, metaResult.error, persistenceOptions);
      return { status: row?.send_status === 'failed' ? 502 : 202, row: row || claimed };
    } catch (error) {
      row = await markUnknown(pool, key, error);
      return {
        status: 202,
        row: row || { ...claimed, send_status: 'unknown' },
        uncertain: true,
      };
    }
  }

  try {
    row = await persistAccepted(pool, key, metaResult.id, persistenceOptions);
    return { status: row?.send_status === 'sent' ? 200 : 202, row: row || claimed };
  } catch (error) {
    row = await markUnknown(pool, key, error);
    return {
      status: 202,
      row: row || { ...claimed, send_status: 'unknown', meta_message_id: metaResult.id },
      uncertain: true,
    };
  }
}

async function recoverStaleSends(pool, minutes = STALE_SENDING_MINUTES) {
  const result = await pool.query(`
    UPDATE messages
       SET send_status = 'unknown',
           meta_error = '{"category":"stale_sending_recovered"}'::jsonb,
           updated_at = NOW()
     WHERE send_status = 'sending'
       AND updated_at < NOW() - ($1::text || ' minutes')::interval
    RETURNING id
  `, [minutes]);
  return result.rowCount;
}

module.exports = {
  STALE_SENDING_MINUTES,
  UUID_PATTERN,
  claimPending,
  createPending,
  getOutbound,
  httpStatusFor,
  persistAccepted,
  persistRejected,
  publicOutbound,
  recoverStaleSends,
  sendIdempotently,
};
