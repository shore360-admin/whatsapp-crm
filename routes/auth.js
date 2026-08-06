const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { withTransaction } = require('../db');

const DUMMY_PASSWORD_HASH = '$2b$12$KIXxHcmrK5koeTAHd1oWFeQ1oWcxmYwM7mQex1wL7UKgYXxLgn1QK';

class FailedLoginLimiter {
  constructor(now = Date.now, options = {}) {
    this.now = now;
    this.maxEntries = options.maxEntries || 50_000;
    this.sweepIntervalMs = options.sweepIntervalMs || 60_000;
    this.lastSweepAt = this.now();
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
    if (!map.has(key) && map.size >= this.maxEntries) {
      map.delete(map.keys().next().value);
    }
    map.set(key, attempts);
  }

  sweep(force = false) {
    const now = this.now();
    if (!force && now - this.lastSweepAt < this.sweepIntervalMs) return;
    this.lastSweepAt = now;
    for (const [map, windowMs] of [
      [this.ipFailures, 15 * 60_000],
      [this.emailFailures, 60 * 60_000],
    ]) {
      const cutoff = now - windowMs;
      for (const [key, attempts] of map) {
        const active = attempts.filter((timestamp) => timestamp > cutoff);
        if (active.length) map.set(key, active);
        else map.delete(key);
      }
    }
  }

  count(map, key, windowMs) {
    const cutoff = this.now() - windowMs;
    const attempts = (map.get(key) || []).filter((timestamp) => timestamp > cutoff);
    if (attempts.length) map.set(key, attempts);
    else map.delete(key);
    return attempts.length;
  }

  blocked(ip, email) {
    this.sweep();
    return this.count(this.ipFailures, ip, 15 * 60_000) >= 10
      || this.count(this.emailFailures, FailedLoginLimiter.emailKey(email), 60 * 60_000) >= 25;
  }

  fail(ip, email) {
    this.sweep();
    this.record(this.ipFailures, ip, 15 * 60_000);
    this.record(this.emailFailures, FailedLoginLimiter.emailKey(email), 60 * 60_000);
  }

  success(ip, email) {
    this.ipFailures.delete(ip);
    this.emailFailures.delete(FailedLoginLimiter.emailKey(email));
  }
}

function normalizeRegistration(body = {}) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const roleName = typeof body.roleName === 'string' ? body.roleName.trim().toLowerCase() : '';
  const strongPassword = password.length >= 12
    && Buffer.byteLength(password, 'utf8') <= 72
    && /[a-z]/.test(password)
    && /[A-Z]/.test(password)
    && /\d/.test(password);
  if (!name || name.length > 200
      || !email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || !strongPassword || !roleName || roleName.length > 100) {
    return null;
  }
  return { name, email, password, roleName };
}

function createAuthRouter({ pool, config, limiter = new FailedLoginLimiter() }) {
  const router = express.Router();
  const auth = authenticateToken(config.jwtSecret);

  router.post('/register', auth, requireRole('admin'), async (req, res) => {
    const registration = normalizeRegistration(req.body);
    if (!registration) {
      return res.status(400).json({
        error: 'Valid name, email, role, and a 12-72 byte password with upper, lower, and numeric characters are required.',
      });
    }
    try {
      const hashedPassword = await bcrypt.hash(registration.password, 12);
      const newUser = await withTransaction(pool, async (client) => {
        const roleRes = await client.query('SELECT id FROM roles WHERE name = $1', [registration.roleName]);
        if (!roleRes.rowCount) {
          const error = new Error('Invalid role');
          error.code = 'INVALID_ROLE';
          throw error;
        }
        const inserted = await client.query(`
          INSERT INTO users (name, email, password_hash, role_id)
          VALUES ($1, $2, $3, $4)
          RETURNING id, name, email
        `, [registration.name, registration.email, hashedPassword, roleRes.rows[0].id]);
        await client.query(
          'INSERT INTO audit_logs (user_id, action, details) VALUES ($1, $2, $3)',
          [req.user.id, 'CREATE_USER', `Created user ${inserted.rows[0].id} with role ${registration.roleName}`],
        );
        return inserted.rows[0];
      });
      return res.status(201).json(newUser);
    } catch (error) {
      if (error.code === 'INVALID_ROLE') return res.status(400).json({ error: 'Invalid role.' });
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
      const passwordWithinLimit = Buffer.byteLength(password, 'utf8') <= 72;
      const validPassword = passwordWithinLimit
        && await bcrypt.compare(password, user?.password_hash || DUMMY_PASSWORD_HASH);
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

module.exports = { DUMMY_PASSWORD_HASH, FailedLoginLimiter, createAuthRouter, normalizeRegistration };
