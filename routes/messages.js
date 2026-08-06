const express = require('express');
const { pipeline } = require('node:stream/promises');
const { authenticateToken } = require('../middleware/auth');
const {
  UUID_PATTERN,
  getOutbound,
  publicOutbound,
  sendIdempotently,
} = require('../lib/outbound');
const {
  contentDisposition,
  sanitizeFilename,
  sizeLimiter,
  validateMedia,
} = require('../lib/media');

function createMessageRouter({ pool, config, metaClient }) {
  const router = express.Router();
  const auth = authenticateToken(config.jwtSecret);

  router.use(auth);

  router.post('/send', async (req, res) => {
    const key = req.get('Idempotency-Key');
    const to = String(req.body?.to || '').replace(/\D/g, '');
    const content = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!key || !UUID_PATTERN.test(key)) {
      return res.status(400).json({ error: 'Idempotency-Key must be a UUID.' });
    }
    if (!/^\d{7,15}$/.test(to) || !content || content.length > 4096) {
      return res.status(400).json({ error: 'A valid phone number and message (1-4096 characters) are required.' });
    }

    try {
      const outcome = await sendIdempotently({ pool, metaClient, key, to, content });
      return res.status(outcome.status).json({
        success: outcome.status === 200,
        reused: Boolean(outcome.reused),
        outcome_unknown: Boolean(outcome.uncertain),
        data: publicOutbound(outcome.row),
      });
    } catch (error) {
      if (error.status === 409) return res.status(409).json({ error: error.message });
      console.error(`[outbound] key=${key} category=state_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/outbound/:idempotencyKey', async (req, res) => {
    if (!UUID_PATTERN.test(req.params.idempotencyKey)) return res.status(400).json({ error: 'Invalid idempotency key.' });
    try {
      const row = await getOutbound(pool, req.params.idempotencyKey);
      if (!row) return res.status(404).json({ error: 'Outbound request not found.' });
      return res.json({ data: publicOutbound(row) });
    } catch (error) {
      console.error(`[outbound] category=lookup_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Database error' });
    }
  });

  router.get('/customers', async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT c.id, c.phone_number, c.name,
               latest.content AS last_message, latest.created_at AS last_message_time
        FROM customers c
        LEFT JOIN LATERAL (
          SELECT content, created_at FROM messages
          WHERE customer_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) latest ON TRUE
        ORDER BY latest.created_at DESC NULLS LAST, c.id
      `);
      return res.json(result.rows);
    } catch (error) {
      console.error(`[messages] category=customer_list_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Database error' });
    }
  });

  router.get('/history/:customerId', async (req, res) => {
    if (!/^\d+$/.test(req.params.customerId)) return res.status(400).json({ error: 'Invalid customer ID.' });
    try {
      const result = await pool.query(`
        SELECT id, customer_id, direction, content, meta_message_id, client_request_id,
               send_status, delivery_status, delivery_status_at, message_type,
               media_id IS NOT NULL AS has_media, media_filename, media_caption,
               created_at, updated_at
        FROM messages WHERE customer_id = $1 ORDER BY created_at ASC, id ASC
      `, [req.params.customerId]);
      return res.json(result.rows);
    } catch (error) {
      console.error(`[messages] category=history_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Database error' });
    }
  });

  router.put('/customers/:id', async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!/^\d+$/.test(req.params.id) || !name || name.length > 200) {
      return res.status(400).json({ error: 'A valid customer ID and name are required.' });
    }
    try {
      const result = await pool.query('UPDATE customers SET name = $1 WHERE id = $2 RETURNING *', [name, req.params.id]);
      if (!result.rowCount) return res.status(404).json({ error: 'Customer not found.' });
      return res.json({ success: true, customer: result.rows[0] });
    } catch (error) {
      console.error(`[messages] category=customer_update_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Database error' });
    }
  });

  router.get('/:messageId/media', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!/^\d+$/.test(req.params.messageId)) return res.status(400).json({ error: 'Invalid message ID.' });
    let message;
    try {
      const found = await pool.query(`
        SELECT id, message_type, media_id, media_mime_type, media_filename, media_sha256
        FROM messages WHERE id = $1 AND direction = 'inbound' AND media_id IS NOT NULL
      `, [req.params.messageId]);
      message = found.rows[0];
    } catch (error) {
      console.error(`[media] message=${req.params.messageId} category=lookup_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!message) return res.status(404).json({ error: 'Media message not found.' });

    try {
      const metadata = await metaClient.getMediaMetadata(message.media_id);
      if (message.media_sha256 && metadata.sha256 && message.media_sha256 !== metadata.sha256) {
        return res.status(502).json({ error: 'Meta returned inconsistent media metadata.' });
      }
      const download = await metaClient.getMediaStream(metadata.url);
      const checked = validateMedia(message, metadata, download.headers);
      const filename = sanitizeFilename(message.media_filename, checked.type);
      res.set({
        'Cache-Control': 'no-store',
        'Content-Type': checked.mime,
        'Content-Disposition': contentDisposition(filename),
        'X-Content-Type-Options': 'nosniff',
      });
      await pipeline(download.stream, sizeLimiter(checked.limit), res);
      return undefined;
    } catch (error) {
      console.error(`[media] message=${message.id} category=proxy_error status=${error.status || 502}`);
      if (!res.headersSent) return res.status(error.status || (error.code === 'MEDIA_TOO_LARGE' ? 413 : 502)).json({ error: error.message });
      res.destroy(error);
      return undefined;
    }
  });

  return router;
}

module.exports = { createMessageRouter };
