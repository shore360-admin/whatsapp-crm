const test = require('node:test');
const assert = require('node:assert/strict');
const { ADMIN_LOCK_ID, createAdmin, validateAdminInput } = require('../lib/admin');

test('admin input requires a strong environment-provided password', () => {
  assert.throws(() => validateAdminInput({ name: 'Admin', email: 'a@example.com', password: 'short' }), /at least 12/);
  assert.doesNotThrow(() => validateAdminInput({ name: 'Admin', email: 'a@example.com', password: 'StrongPassword1' }));
});

test('admin creation takes a transaction advisory lock and writes an audit record', async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("r.name = 'admin'")) return { rowCount: 0, rows: [] };
      if (sql.includes("SELECT id FROM roles")) return { rowCount: 1, rows: [{ id: 2 }] };
      if (sql.includes('INSERT INTO users')) return { rowCount: 1, rows: [{ id: 3, name: 'Admin', email: 'admin@example.com' }] };
      return { rowCount: 1, rows: [] };
    },
    release() {},
  };
  const result = await createAdmin({ connect: async () => client }, {
    name: 'Admin', email: 'ADMIN@example.com', password: 'StrongPassword1',
  });
  assert.equal(result.email, 'admin@example.com');
  assert.ok(calls.some(({ sql, values }) => sql.includes('pg_advisory_xact_lock') && values[0] === ADMIN_LOCK_ID));
  assert.ok(calls.some(({ sql }) => sql.includes('INSERT INTO audit_logs')));
  assert.equal(calls[0].sql, 'BEGIN');
  assert.equal(calls.at(-1).sql, 'COMMIT');
});
