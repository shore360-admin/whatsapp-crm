const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../../app');
const { config, quietLogger, signature } = require('../helpers');

class WebhookPool {
  constructor() {
    this.messages = new Set();
    this.statuses = [];
    this.statusEvents = new Set();
    this.queryCount = 0;
    this.failOnceId = null;
  }

  async connect() {
    return {
      query: async (sql, values = []) => {
        this.queryCount += 1;
        if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rowCount: null, rows: [] };
        if (sql.includes('INSERT INTO customers')) return { rowCount: 1, rows: [] };
        if (sql.includes('SELECT id, name FROM customers')) {
          return { rowCount: 1, rows: [{ id: 1, name: 'New Outbound Lead' }] };
        }
        if (sql.includes('UPDATE customers SET name')) return { rowCount: 1, rows: [] };
        if (sql.includes('pg_advisory_xact_lock')) return { rowCount: 1, rows: [{}] };
        if (sql.includes('INSERT INTO message_status_events')) {
          const key = `${values[0]}:${values[1]}:${new Date(values[2]).toISOString()}`;
          if (this.statusEvents.has(key)) return { rowCount: 0, rows: [] };
          this.statusEvents.add(key);
          return { rowCount: 1, rows: [{ id: this.statusEvents.size }] };
        }
        if (sql.includes('UPDATE message_status_events')) return { rowCount: 1, rows: [] };
        if (sql.includes('INSERT INTO messages')) {
          const id = values[2];
          if (this.failOnceId === id) {
            this.failOnceId = null;
            throw Object.assign(new Error('simulated storage failure'), { code: 'XX001' });
          }
          if (this.messages.has(id)) return { rowCount: 0, rows: [] };
          this.messages.add(id);
          return { rowCount: 1, rows: [{ id: this.messages.size }] };
        }
        if (sql.includes('UPDATE messages') && sql.includes('delivery_status')) {
          this.statuses.push(values[1]);
          return { rowCount: 1, rows: [{ id: 1 }] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      release() {},
    };
  }

  async query() {
    this.queryCount += 1;
    throw new Error('Unexpected pool query');
  }
}

function bodyWith(ids) {
  return {
    object: 'whatsapp_business_account',
    entry: ids.map((id) => ({
      changes: [{ value: {
        contacts: [{ wa_id: '15551234567', profile: { name: '<img src=x onerror=alert(1)>' } }],
        messages: [{ id, from: '15551234567', type: 'text', text: { body: '<script>alert(1)</script>' } }],
      } }],
    })),
  };
}

test('webhook rejects missing, malformed, and incorrect signatures before database access', async () => {
  for (const header of [undefined, 'sha256=nope', `sha256=${'0'.repeat(64)}`]) {
    const pool = new WebhookPool();
    const app = createApp({ pool, config, logger: quietLogger, fetchImpl: async () => assert.fail('Meta called') });
    const raw = JSON.stringify(bodyWith(['wamid.1']));
    let call = request(app).post('/webhook').type('json');
    if (header) call = call.set('X-Hub-Signature-256', header);
    const response = await call.send(raw);
    assert.equal(response.status, 401);
    assert.equal(pool.queryCount, 0);
  }
});

test('webhook rejects a non-JSON unsigned body before database access', async () => {
  const pool = new WebhookPool();
  const app = createApp({ pool, config, logger: quietLogger });
  const response = await request(app).post('/webhook').type('text').send('{}');
  assert.equal(response.status, 401);
  assert.equal(pool.queryCount, 0);
});

test('signed webhook stores every event and makes retries successful no-ops', async () => {
  const pool = new WebhookPool();
  const app = createApp({ pool, config, logger: quietLogger });
  const raw = JSON.stringify(bodyWith(['wamid.1', 'wamid.2']));
  const first = await request(app).post('/webhook').type('json').set('X-Hub-Signature-256', signature(raw)).send(raw);
  const retry = await request(app).post('/webhook').type('json').set('X-Hub-Signature-256', signature(raw)).send(raw);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.deepEqual([...pool.messages], ['wamid.1', 'wamid.2']);
});

test('partial batch failure returns 500 and a retry preserves committed progress', async () => {
  const pool = new WebhookPool();
  pool.failOnceId = 'wamid.2';
  const app = createApp({ pool, config, logger: quietLogger });
  const raw = JSON.stringify(bodyWith(['wamid.1', 'wamid.2']));
  const first = await request(app).post('/webhook').type('json').set('X-Hub-Signature-256', signature(raw)).send(raw);
  const retry = await request(app).post('/webhook').type('json').set('X-Hub-Signature-256', signature(raw)).send(raw);
  assert.equal(first.status, 500);
  assert.equal(retry.status, 200);
  assert.deepEqual([...pool.messages], ['wamid.1', 'wamid.2']);
});

test('webhook processes every supported status object in a change', async () => {
  const pool = new WebhookPool();
  const app = createApp({ pool, config, logger: quietLogger });
  const body = {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { statuses: ['sent', 'delivered', 'read', 'failed', 'deleted'].map((status, index) => ({
      id: `wamid.status.${index}`,
      status,
      timestamp: String(1_800_000_000 + index),
      errors: status === 'failed' ? [{ code: 131000, title: 'Failure' }] : undefined,
    })) } }] }],
  };
  const raw = JSON.stringify(body);
  const response = await request(app).post('/webhook').type('json').set('X-Hub-Signature-256', signature(raw)).send(raw);
  assert.equal(response.status, 200);
  assert.deepEqual(pool.statuses, ['sent', 'delivered', 'read', 'failed', 'deleted']);
});
