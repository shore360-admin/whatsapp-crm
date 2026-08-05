const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { authenticateToken, requireRole } = require('../middleware/auth');

const DUMMY_PASSWORD_HASH = '$2b$12$KIXxHcmrK5koeTAHd1oWFeQ1oWcxmYwM7mQex1wL7UKgYXxLgn1QK';

class FailedLoginLimiter {
  constructor(now = Date.now) {
    this.now = now;
    this.ipFailures = new Map();
    this.emailFailures = new Map();
  }

  static emailKey(email) {
    return crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex');
  }

  record(map, key, windowMs) {
    const cutoff = this.now() - windowMs;
    const attempts = (map.get(key) || []).filter((timestamp) => timestamp > cutoff);
    attempts.push(this.now());
    map.set(key, attempts);
  }

  count(map, key, windowMs) {
    const cutoff = this.now() - windowMs;
    const attempts = (map.get(key) || []).filter((timestamp) => timestamp > cutoff);
    if (attempts.length) map.set(key, attempts);
    else map.delete(key);
    return attempts.length;
  }

  blocked(ip, email) {
    return this.count(this.ipFailures, ip, 15 * 60_000) >= 10
      || this.count(this.emailFailures, FailedLoginLimiter.emailKey(email), 60 * 60_000) >= 25;
  }

  fail(ip, email) {
    this.record(this.ipFailures, ip, 15 * 60_000);
    this.record(this.emailFailures, FailedLoginLimiter.emailKey(email), 60 * 60_000);
  }

  success(ip, email) {
    this.ipFailures.delete(ip);
    this.emailFailures.delete(FailedLoginLimiter.emailKey(email));
  }
}

function createAuthRouter({ pool, config, limiter = new FailedLoginLimiter() }) {
  const router = express.Router();
  const auth = authenticateToken(config.jwtSecret);

  router.post('/register', auth, requireRole('admin'), async (req, res) => {
    const { name, email, password, roleName } = req.body || {};
    if (!name || !email || typeof password !== 'string' || password.length < 12) {
      return res.status(400).json({ error: 'Name, valid email, and a password of at least 12 characters are required.' });
    }
    try {
      const hashedPassword = await bcrypt.hash(password, 12);
      const roleRes = await pool.query('SELECT id FROM roles WHERE name = $1', [roleName]);
      if (!roleRes.rowCount) return res.status(400).json({ error: 'Invalid role.' });
      const newUser = await pool.query(`
        INSERT INTO users (name, email, password_hash, role_id)
        VALUES ($1, LOWER(BTRIM($2)), $3, $4)
        RETURNING id, name, email
      `, [name.trim(), email, hashedPassword, roleRes.rows[0].id]);
      await pool.query(
        'INSERT INTO audit_logs (user_id, action, details) VALUES ($1, $2, $3)',
        [req.user.id, 'CREATE_USER', `Created user ${newUser.rows[0].id} with role ${roleName}`],
      );
      return res.status(201).json(newUser.rows[0]);
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'A user with that email already exists.' });
      console.error(`[auth] registration category=database_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/login', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (limiter.blocked(ip, email)) {
      return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
    }

    try {
      const userRes = await pool.query(`
        SELECT u.id, u.name, u.password_hash, r.name AS role
        FROM users u JOIN roles r ON u.role_id = r.id
        WHERE LOWER(BTRIM(u.email)) = $1
      `, [email]);
      const user = userRes.rows[0];
      const validPassword = await bcrypt.compare(password, user?.password_hash || DUMMY_PASSWORD_HASH);
      if (!user || !validPassword) {
        limiter.fail(ip, email);
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      limiter.success(ip, email);
      const token = jwt.sign(
        { id: user.id, name: user.name, role: user.role },
        config.jwtSecret,
        { expiresIn: '12h' },
      );
      await pool.query(
        'INSERT INTO audit_logs (user_id, action, details) VALUES ($1, $2, $3)',
        [user.id, 'LOGIN', 'User logged in successfully'],
      );
      return res.json({ token, user: { id: user.id, name: user.name, role: user.role } });
    } catch (error) {
      console.error(`[auth] login category=database_error code=${error.code || 'unknown'}`);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}

module.exports = { DUMMY_PASSWORD_HASH, FailedLoginLimiter, createAuthRouter };
