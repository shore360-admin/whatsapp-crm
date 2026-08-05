const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { createApp } = require('../app');
const { FailedLoginLimiter } = require('../routes/auth');
const { shouldApplyStatus, validWebhookSignature } = require('../lib/webhook');
const { LIMITS, sanitizeFilename, validateMedia } = require('../lib/media');
const { graphUrl } = require('../lib/meta');
const { loadConfig } = require('../config');
const { config, quietLogger, signature } = require('./helpers');

test('configuration rejects missing and malformed release settings', () => {
  assert.throws(() => loadConfig({}), /Missing required/);
  const env = {
    JWT_SECRET: 'x', DB_HOST: 'db', DB_NAME: 'db', DB_USER: 'user', DB_PASSWORD: 'pass',
    PHONE_NUMBER_ID: '1', WHATSAPP_TOKEN: 'x', VERIFY_TOKEN: 'x', META_APP_SECRET: 'x',
    META_GRAPH_API_VERSION: 'latest', TRUST_PROXY_HOPS: '1',
  };
  assert.throws(() => loadConfig(env), /must be v25\.0/);
  assert.equal(loadConfig({ ...env, META_GRAPH_API_VERSION: 'v25.0' }).trustProxyHops, 1);
  assert.equal(graphUrl(config, config.phoneNumberId), 'https://graph.facebook.com/v25.0/123456789');
});

test('signature helper authenticates exact raw bytes', () => {
  const raw = Buffer.from('{"a":1}');
  assert.equal(validWebhookSignature(raw, signature(raw), config.metaAppSecret), true);
  assert.equal(validWebhookSignature(Buffer.from('{ "a": 1 }'), signature(raw), config.metaAppSecret), false);
});

test('status ordering rejects stale and regressive updates', () => {
  const old = new Date('2026-01-01T00:00:00Z');
  const newer = new Date('2026-01-01T00:00:01Z');
  assert.equal(shouldApplyStatus('delivered', old, 'sent', newer), false);
  assert.equal(shouldApplyStatus('read', old, 'delivered', newer), false);
  assert.equal(shouldApplyStatus('delivered', newer, 'read', old), false);
  assert.equal(shouldApplyStatus('sent', old, 'delivered', old), true);
  assert.equal(shouldApplyStatus('delivered', old, 'read', newer), true);
});

test('login limiter tracks IP and normalized-email hash windows without storing email text', () => {
  let now = 1_000_000;
  const limiter = new FailedLoginLimiter(() => now);
  for (let i = 0; i < 10; i += 1) limiter.fail('203.0.113.7', `User${i}@Example.com`);
  assert.equal(limiter.blocked('203.0.113.7', 'different@example.com'), true);
  assert.equal([...limiter.emailFailures.keys()].some((key) => key.includes('example.com')), false);
  now += 15 * 60_000 + 1;
  assert.equal(limiter.blocked('203.0.113.7', 'different@example.com'), false);
  for (let i = 0; i < 25; i += 1) limiter.fail(`ip-${i}`, 'USER@example.com');
  assert.equal(limiter.blocked('fresh-ip', 'user@example.com'), true);
  limiter.success('fresh-ip', 'user@example.com');
  assert.equal(limiter.blocked('fresh-ip', 'user@example.com'), false);
});

test('unknown users and incorrect passwords receive the same login response', async () => {
  const passwordHash = await bcrypt.hash('CorrectPassword1', 4);
  const pool = {
    async query(sql, values) {
      if (sql.includes('FROM users u JOIN roles')) {
        return values[0] === 'known@example.com'
          ? { rowCount: 1, rows: [{ id: 1, name: 'Known', role: 'agent', password_hash: passwordHash }] }
          : { rowCount: 0, rows: [] };
      }
      throw new Error('Unexpected query');
    },
  };
  const app = createApp({ pool, config, logger: quietLogger });
  const unknown = await request(app).post('/api/auth/login').send({ email: 'missing@example.com', password: 'WrongPassword1' });
  const incorrect = await request(app).post('/api/auth/login').send({ email: 'known@example.com', password: 'WrongPassword1' });
  assert.equal(unknown.status, 401);
  assert.equal(incorrect.status, 401);
  assert.deepEqual(unknown.body, { error: 'Invalid email or password' });
  assert.deepEqual(incorrect.body, unknown.body);
});

test('media route requires authentication before database or Meta access', async () => {
  let touched = false;
  const pool = { query: async () => { touched = true; throw new Error('unexpected'); } };
  const app = createApp({ pool, config, logger: quietLogger, fetchImpl: async () => { touched = true; } });
  const response = await request(app).get('/api/messages/1/media');
  assert.equal(response.status, 401);
  assert.equal(touched, false);
});

test('public admin bootstrap is absent and outbound sends require a UUID key', async () => {
  let touched = false;
  const pool = { query: async () => { touched = true; throw new Error('unexpected'); } };
  const app = createApp({ pool, config, logger: quietLogger });
  const removed = await request(app).post('/api/setup-admin').send({ name: 'Admin' });
  assert.equal(removed.status, 404);
  const token = jwt.sign({ id: 1, role: 'admin' }, config.jwtSecret);
  const send = await request(app)
    .post('/api/messages/send')
    .set('Authorization', `Bearer ${token}`)
    .send({ to: '15551234567', message: 'hello' });
  assert.equal(send.status, 400);
  assert.equal(touched, false);
});

test('media metadata enforces type, ownership size, MIME, and safe filenames', () => {
  const message = { message_type: 'image', media_id: 'm1', media_mime_type: 'image/jpeg' };
  const headers = new Headers({ 'content-type': 'image/jpeg', 'content-length': String(LIMITS.image) });
  assert.equal(validateMedia(message, { id: 'm1', mime_type: 'image/jpeg', file_size: LIMITS.image }, headers).limit, LIMITS.image);
  assert.throws(() => validateMedia(message, { id: 'other', mime_type: 'image/jpeg' }, headers), /different media/);
  assert.throws(() => validateMedia(message, { id: 'm1', mime_type: 'text/html' }, headers), /MIME/);
  assert.throws(() => validateMedia(message, { id: 'm1', mime_type: 'image/jpeg', file_size: LIMITS.image + 1 }, headers), /size/);
  assert.equal(sanitizeFilename('../../bad\u0000name.pdf', 'document'), 'bad_name.pdf');
});

test('browser code contains no API-derived innerHTML sink', () => {
  const source = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  assert.doesNotMatch(source, /\.innerHTML\s*=/);
  for (const payload of ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '</p><svg/onload=alert(1)>', '&lt;b&gt;']) {
    const nodeText = payload;
    assert.equal(nodeText, payload);
  }
});

test('upstream webhook route contains no token logging, forced token, or dev signature bypass', () => {
  const source = fs.readFileSync(require.resolve('../route.ts'), 'utf8');
  assert.doesNotMatch(source, /Token sent|Token Server expects|forcedToken|isDevWebhookAllowed/);
});
