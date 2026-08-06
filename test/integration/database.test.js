const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { runMigrations } = require('../../lib/migrations');
const { persistAccepted, sendIdempotently } = require('../../lib/outbound');
const { storeStatus } = require('../../lib/webhook');

const enabled = process.env.RUN_DB_TESTS === '1'
  && Boolean(process.env.DB_HOST && process.env.DB_NAME && process.env.DB_USER && process.env.DB_PASSWORD);
const db = enabled ? {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  connectionTimeoutMillis: 5_000,
} : null;
const pool = enabled ? new Pool(db) : null;

test.beforeEach(async () => {
  if (pool) {
    await pool.query('TRUNCATE message_status_events, messages, customers RESTART IDENTITY CASCADE');
  }
});

test.after(async () => {
  if (pool) await pool.end();
});

test('an early delivery status is durably reconciled when send acceptance is persisted', { skip: !enabled }, async () => {
  const metaMessageId = 'wamid.integration.early';
  const key = crypto.randomUUID();
  const status = await storeStatus(pool, {
    id: metaMessageId,
    status: 'read',
    timestamp: '1800000000',
  });
  assert.equal(status.pending, true);

  const customer = await pool.query(
    "INSERT INTO customers (phone_number, name) VALUES ('15551234567', 'Integration') RETURNING id",
  );
  await pool.query(`
    INSERT INTO messages (customer_id, direction, content, client_request_id, send_status)
    VALUES ($1, 'outbound', 'hello', $2, 'sending')
  `, [customer.rows[0].id, key]);

  const accepted = await persistAccepted(pool, key, metaMessageId, { delays: [0], sleep: async () => {} });
  assert.equal(accepted.send_status, 'sent');
  const message = await pool.query(
    'SELECT meta_message_id, delivery_status, delivery_status_at FROM messages WHERE client_request_id = $1',
    [key],
  );
  assert.equal(message.rows[0].meta_message_id, metaMessageId);
  assert.equal(message.rows[0].delivery_status, 'read');
  assert.equal(new Date(message.rows[0].delivery_status_at).toISOString(), '2027-01-15T08:00:00.000Z');
  const pending = await pool.query('SELECT COUNT(*)::int AS count FROM message_status_events WHERE applied_at IS NULL');
  assert.equal(pending.rows[0].count, 0);
});

test('database status ordering rejects stale and regressive updates', { skip: !enabled }, async () => {
  const customer = await pool.query(
    "INSERT INTO customers (phone_number, name) VALUES ('15551234568', 'Ordering') RETURNING id",
  );
  await pool.query(`
    INSERT INTO messages (customer_id, direction, content, meta_message_id, send_status)
    VALUES ($1, 'outbound', 'hello', 'wamid.integration.order', 'sent')
  `, [customer.rows[0].id]);

  await storeStatus(pool, { id: 'wamid.integration.order', status: 'read', timestamp: '1800000000' });
  await storeStatus(pool, { id: 'wamid.integration.order', status: 'delivered', timestamp: '1800000010' });
  await storeStatus(pool, { id: 'wamid.integration.order', status: 'failed', timestamp: '1799999990', errors: [{ code: 1 }] });
  const message = await pool.query(
    "SELECT delivery_status, delivery_status_at FROM messages WHERE meta_message_id = 'wamid.integration.order'",
  );
  assert.equal(message.rows[0].delivery_status, 'read');
  assert.equal(new Date(message.rows[0].delivery_status_at).toISOString(), '2027-01-15T08:00:00.000Z');
});

test('a same-key retry atomically reclaims an existing pending outbound row', { skip: !enabled }, async () => {
  const key = crypto.randomUUID();
  const customer = await pool.query(
    "INSERT INTO customers (phone_number, name) VALUES ('15551234569', 'Pending') RETURNING id",
  );
  await pool.query(`
    INSERT INTO messages (customer_id, direction, content, client_request_id, send_status)
    VALUES ($1, 'outbound', 'reclaim me', $2, 'pending')
  `, [customer.rows[0].id, key]);
  let metaCalls = 0;
  const result = await sendIdempotently({
    pool,
    key,
    to: '15551234569',
    content: 'reclaim me',
    metaClient: {
      async sendText(to, content) {
        metaCalls += 1;
        assert.equal(to, '15551234569');
        assert.equal(content, 'reclaim me');
        return { accepted: true, id: 'wamid.integration.reclaimed' };
      },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.row.send_status, 'sent');
  assert.equal(metaCalls, 1);

  await assert.rejects(
    sendIdempotently({
      pool,
      key,
      to: '15551234570',
      content: 'different payload',
      metaClient: { sendText: async () => assert.fail('Meta must not be called') },
    }),
    error => error.code === 'IDEMPOTENCY_KEY_REUSED',
  );
  const customerCount = await pool.query('SELECT COUNT(*)::int AS count FROM customers');
  assert.equal(customerCount.rows[0].count, 1, 'conflicting retries must roll back an orphan customer');
});

test('legacy duplicate data upgrades cleanly and emits affected-count notices', { skip: !enabled }, async () => {
  const schema = `crm_upgrade_${crypto.randomBytes(8).toString('hex')}`;
  const admin = new Pool(db);
  let upgradePool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    upgradePool = new Pool({ ...db, options: `-c search_path=${schema}` });
    await upgradePool.query(`
      CREATE TABLE roles (
        id BIGSERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      );
      CREATE TABLE users (
        id BIGSERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role_id BIGINT NOT NULL REFERENCES roles(id)
      );
      CREATE TABLE customers (
        id BIGSERIAL PRIMARY KEY,
        phone_number TEXT NOT NULL,
        name TEXT NOT NULL
      );
      CREATE TABLE messages (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL REFERENCES customers(id),
        direction TEXT NOT NULL,
        content TEXT,
        meta_message_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE audit_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT REFERENCES users(id),
        action TEXT NOT NULL,
        details TEXT
      );
      INSERT INTO customers (phone_number, name) VALUES
        ('+1 (555) 123-4567', 'New Outbound Lead'),
        ('15551234567', 'Alice');
      INSERT INTO messages (customer_id, direction, content, meta_message_id, created_at) VALUES
        (1, 'inbound', 'first', 'wamid.duplicate', '2026-01-01T00:00:00Z'),
        (2, 'inbound', 'later', 'wamid.duplicate', '2026-01-01T00:00:01Z');
    `);
    const notices = [];
    const logger = { info: message => notices.push(message) };
    await runMigrations(upgradePool, { logger });
    await runMigrations(upgradePool, { logger });

    const customers = await upgradePool.query('SELECT id, name FROM customers ORDER BY id');
    const messages = await upgradePool.query('SELECT customer_id, content FROM messages ORDER BY id');
    const migrations = await upgradePool.query('SELECT name FROM schema_migrations ORDER BY name');
    assert.deepEqual(customers.rows, [{ id: '1', name: 'Alice' }]);
    assert.deepEqual(messages.rows, [{ customer_id: '1', content: 'first' }]);
    assert.deepEqual(migrations.rows.map(row => row.name), [
      '001_baseline.sql',
      '002_v1_1_reliability.sql',
      '003_status_event_reconciliation.sql',
    ]);
    assert.ok(notices.some(message => message.includes('1 messages reassigned, 1 customers removed')));
    assert.ok(notices.some(message => message.includes('1 duplicate Meta messages removed')));
  } finally {
    if (upgradePool) await upgradePool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
