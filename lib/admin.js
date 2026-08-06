const bcrypt = require('bcryptjs');
const { withTransaction } = require('../db');

const ADMIN_LOCK_ID = 1190872562;

function validateAdminInput({ name, email, password }) {
  if (!name || !String(name).trim() || String(name).trim().length > 200) {
    throw new Error('ADMIN_NAME is required and must not exceed 200 characters');
  }
  if (!email || String(email).trim().length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
    throw new Error('ADMIN_EMAIL must be a valid email address');
  }
  if (
    typeof password !== 'string'
    || password.length < 12
    || Buffer.byteLength(password, 'utf8') > 72
    || !/[a-z]/.test(password)
    || !/[A-Z]/.test(password)
    || !/\d/.test(password)
  ) {
    throw new Error('ADMIN_PASSWORD must be at least 12 characters, at most 72 bytes, and include upper, lower, and numeric characters');
  }
}

async function createAdmin(pool, input) {
  validateAdminInput(input);
  const normalizedEmail = input.email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(input.password, 12);

  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_LOCK_ID]);
    const existing = await client.query(`
      SELECT 1 FROM users u JOIN roles r ON r.id = u.role_id
      WHERE r.name = 'admin' LIMIT 1
    `);
    if (existing.rowCount) throw new Error('An administrator already exists');

    const role = await client.query("SELECT id FROM roles WHERE name = 'admin'");
    if (!role.rowCount) throw new Error('Admin role is missing; run migrations first');

    const inserted = await client.query(`
      INSERT INTO users (name, email, password_hash, role_id)
      VALUES ($1, $2, $3, $4)
      RETURNING id, name, email
    `, [input.name.trim(), normalizedEmail, passwordHash, role.rows[0].id]);
    await client.query(
      'INSERT INTO audit_logs (user_id, action, details) VALUES ($1, $2, $3)',
      [inserted.rows[0].id, 'BOOTSTRAP_ADMIN', 'Initial administrator created by deployment CLI'],
    );
    return inserted.rows[0];
  });
}

module.exports = { ADMIN_LOCK_ID, createAdmin, validateAdminInput };
