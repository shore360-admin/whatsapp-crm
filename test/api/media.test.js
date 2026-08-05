const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../../app');
const { config, quietLogger } = require('../helpers');

function mediaPool() {
  return {
    async query(sql) {
      assert.match(sql, /direction = 'inbound'/);
      return {
        rowCount: 1,
        rows: [{
          id: 44,
          message_type: 'document',
          media_id: 'media-123',
          media_mime_type: 'application/pdf',
          media_filename: '../../invoice.pdf',
          media_sha256: 'sha-value',
        }],
      };
    },
  };
}

test('media proxy verifies ownership, authorizes both Meta calls, and streams no-store content', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), authorization: options.headers.Authorization });
    if (calls.length === 1) {
      return new Response(JSON.stringify({
        id: 'media-123',
        url: 'https://lookaside.facebook.test/five-minute-object',
        mime_type: 'application/pdf',
        file_size: 9,
        sha256: 'sha-value',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(Buffer.from('pdf-bytes'), {
      status: 200,
      headers: { 'content-type': 'application/pdf', 'content-length': '9' },
    });
  };
  const app = createApp({ pool: mediaPool(), config, fetchImpl, logger: quietLogger });
  const token = jwt.sign({ id: 1, role: 'agent' }, config.jwtSecret);
  const response = await request(app).get('/api/messages/44/media').set('Authorization', `Bearer ${token}`);

  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(response.headers['content-disposition'], /filename="invoice\.pdf"/);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v25\.0\/media-123\?/);
  assert.match(calls[0].url, /phone_number_id=123456789/);
  assert.equal(calls[0].authorization, `Bearer ${config.whatsappToken}`);
  assert.equal(calls[1].authorization, `Bearer ${config.whatsappToken}`);
  assert.doesNotMatch(JSON.stringify(response.headers), /five-minute-object|test-meta-token/);
});

test('media removed by Meta returns a clear 410 without exposing upstream details', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'expired' } }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
  const app = createApp({ pool: mediaPool(), config, fetchImpl, logger: quietLogger });
  const token = jwt.sign({ id: 1, role: 'agent' }, config.jwtSecret);
  const response = await request(app).get('/api/messages/44/media').set('Authorization', `Bearer ${token}`);
  assert.equal(response.status, 410);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.body, { error: 'Media is no longer available from Meta' });
});
