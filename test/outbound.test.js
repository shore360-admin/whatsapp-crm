const test = require('node:test');
const assert = require('node:assert/strict');
const { sendIdempotently } = require('../lib/outbound');

class OutboundPool {
  constructor() {
    this.row = null;
    this.networkTransactionOpen = false;
    this.failAcceptanceUpdates = false;
    this.failFailureUpdates = false;
  }

  async connect() {
    let transactionOpen = false;
    return {
      query: async (sql, values = []) => {
        if (sql === 'BEGIN') { transactionOpen = true; return { rows: [] }; }
        if (sql === 'COMMIT' || sql === 'ROLLBACK') { transactionOpen = false; return { rows: [] }; }
        if (sql.includes('INSERT INTO customers')) return { rowCount: 1, rows: [] };
        if (sql.includes('SELECT id, name FROM customers')) return { rowCount: 1, rows: [{ id: 7, name: 'Lead' }] };
        if (sql.includes('INSERT INTO messages')) {
          if (this.row) return { rowCount: 0, rows: [] };
          this.row = {
            id: 8, customer_id: 7, direction: 'outbound', content: values[1],
            client_request_id: values[2], send_status: 'pending', created_at: new Date(), updated_at: new Date(),
          };
          return { rowCount: 1, rows: [{ ...this.row }] };
        }
        if (sql.includes('pg_advisory_xact_lock')) return { rowCount: 1, rows: [{}] };
        if (sql.includes("meta_message_id = $2") && sql.includes("send_status = 'sent'")) {
          if (this.failAcceptanceUpdates) throw new Error('database connection dropped');
          this.row.meta_message_id = values[1];
          this.row.send_status = 'sent';
          return { rowCount: 1, rows: [{ ...this.row }] };
        }
        if (sql.includes("client_request_id = $1 AND direction = 'outbound'")) {
          return { rowCount: this.row ? 1 : 0, rows: this.row ? [{ ...this.row }] : [] };
        }
        if (sql.includes("send_status = 'unknown'")) {
          this.row.send_status = 'unknown';
          this.row.meta_message_id = values[2] || this.row.meta_message_id;
          return { rowCount: 1, rows: [{ ...this.row }] };
        }
        if (sql.includes('FROM message_status_events')) return { rowCount: 0, rows: [] };
        throw new Error(`Unexpected transaction query: ${sql}`);
      },
      release: () => { this.networkTransactionOpen ||= transactionOpen; },
    };
  }

  async query(sql, values = []) {
    if (sql.includes("send_status = 'sending'") && sql.includes("send_status = 'pending'")) {
      if (this.row.send_status !== 'pending') return { rowCount: 0, rows: [] };
      this.row.send_status = 'sending';
      return { rowCount: 1, rows: [{ ...this.row, recipient_phone: '15551234567' }] };
    }
    if (sql.includes("m.client_request_id = $1") && sql.includes("m.direction = 'outbound'")) {
      return {
        rowCount: this.row ? 1 : 0,
        rows: this.row ? [{ ...this.row, recipient_phone: '15551234567' }] : [],
      };
    }
    if (sql.includes("send_status = 'unknown'")) {
      this.row.send_status = 'unknown';
      this.row.meta_message_id = values[2] || this.row.meta_message_id;
      return { rowCount: 1, rows: [{ ...this.row }] };
    }
    if (sql.includes("send_status = 'failed'")) {
      if (this.failFailureUpdates) throw new Error('database connection dropped');
      this.row.send_status = 'failed';
      this.row.meta_error = JSON.parse(values[1]);
      return { rowCount: 1, rows: [{ ...this.row }] };
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  }
}

const input = { key: '60c83f3e-6dde-4cf7-b68f-6ba9fa22ff3e', to: '15551234567', content: 'hello' };

test('concurrent requests call Meta once and never keep a transaction open over the request', async () => {
  const pool = new OutboundPool();
  let calls = 0;
  let releaseMeta;
  const gate = new Promise((resolve) => { releaseMeta = resolve; });
  const metaClient = { sendText: async () => { calls += 1; await gate; return { accepted: true, id: 'wamid.out' }; } };
  const first = sendIdempotently({ pool, metaClient, ...input });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await sendIdempotently({ pool, metaClient, ...input });
  releaseMeta();
  const accepted = await first;
  assert.equal(calls, 1);
  assert.equal(second.status, 202);
  assert.equal(accepted.status, 200);
  assert.equal(pool.networkTransactionOpen, false);
});

test('a network uncertainty is persisted as unknown and never retried automatically', async () => {
  const pool = new OutboundPool();
  let calls = 0;
  const metaClient = { sendText: async () => { calls += 1; throw new Error('connection reset'); } };
  const first = await sendIdempotently({ pool, metaClient, ...input });
  const retry = await sendIdempotently({ pool, metaClient, ...input });
  assert.equal(first.status, 202);
  assert.equal(first.row.send_status, 'unknown');
  assert.equal(retry.status, 202);
  assert.equal(calls, 1);
});

test('a retry reclaims a pending row left before the Meta request', async () => {
  const pool = new OutboundPool();
  pool.row = {
    id: 8, customer_id: 7, direction: 'outbound', content: input.content,
    client_request_id: input.key, send_status: 'pending', created_at: new Date(), updated_at: new Date(),
  };
  let calls = 0;
  const metaClient = { sendText: async () => { calls += 1; return { accepted: true, id: 'wamid.reclaimed' }; } };
  const result = await sendIdempotently({ pool, metaClient, ...input });
  assert.equal(result.status, 200);
  assert.equal(result.row.meta_message_id, 'wamid.reclaimed');
  assert.equal(calls, 1);
});

test('an idempotency key cannot be reused with a different payload', async () => {
  const pool = new OutboundPool();
  pool.row = {
    id: 8, customer_id: 7, direction: 'outbound', content: 'original',
    client_request_id: input.key, send_status: 'sent', created_at: new Date(), updated_at: new Date(),
  };
  const metaClient = { sendText: async () => assert.fail('Meta must not be called') };
  await assert.rejects(
    sendIdempotently({ pool, metaClient, ...input }),
    error => error.code === 'IDEMPOTENCY_KEY_REUSED' && error.status === 409,
  );
});

test('accepted send with uncertain final persistence returns 202 and becomes unknown', async () => {
  const pool = new OutboundPool();
  pool.failAcceptanceUpdates = true;
  const metaClient = { sendText: async () => ({ accepted: true, id: 'wamid.accepted' }) };
  const result = await sendIdempotently({
    pool,
    metaClient,
    ...input,
    persistenceOptions: { delays: [0, 0], sleep: async () => {} },
  });
  assert.equal(result.status, 202);
  assert.equal(result.uncertain, true);
  assert.equal(result.row.send_status, 'unknown');
  assert.equal(result.row.meta_message_id, 'wamid.accepted');
});

test('definite Meta rejection is persisted and returned as 502', async () => {
  const pool = new OutboundPool();
  const metaClient = { sendText: async () => ({ accepted: false, error: { http_status: 400, code: 131000 } }) };
  const result = await sendIdempotently({ pool, metaClient, ...input });
  assert.equal(result.status, 502);
  assert.equal(result.row.send_status, 'failed');
});

test('a rejection is not reported as 502 until failed state is durably persisted', async () => {
  const pool = new OutboundPool();
  pool.failFailureUpdates = true;
  const metaClient = { sendText: async () => ({ accepted: false, error: { http_status: 400 } }) };
  const result = await sendIdempotently({
    pool,
    metaClient,
    ...input,
    persistenceOptions: { delays: [0, 0], sleep: async () => {} },
  });
  assert.equal(result.status, 202);
  assert.equal(result.row.send_status, 'unknown');
});
