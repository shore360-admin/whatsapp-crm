const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');

// 1. User Registration (Admin Only)
router.post('/register', authenticateToken, requireRole('admin'), async (req, res) => {
  const { name, email, password, roleName } = req.body;
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // Get role ID
    const roleRes = await db.query('SELECT id FROM roles WHERE name = $1', [roleName]);
    if (roleRes.rows.length === 0) return res.status(400).json({ error: 'Invalid role.' });
    const roleId = roleRes.rows[0].id;

    const newUser = await db.query(
      'INSERT INTO users (name, email, password_hash, role_id) VALUES ($1, $2, $3, $4) RETURNING id, name, email',
      [name, email, hashedPassword, roleId]
    );

    // Audit Log
    await db.query('INSERT INTO audit_logs (user_id, action, details) VALUES ($1, $2, $3)', 
      [req.user.id, 'CREATE_USER', `Created user ${email} with role ${roleName}`]);

    res.status(201).json(newUser.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. User Login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const userRes = await db.query(
      `SELECT u.id, u.name, u.password_hash, r.name as role 
       FROM users u 
       JOIN roles r ON u.role_id = r.id 
       WHERE u.email = $1`, 
      [email]
    );

    if (userRes.rows.length === 0) return res.status(400).json({ error: 'User not found.' });
    const user = userRes.rows[0];

    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) return res.status(400).json({ error: 'Invalid password.' });

    const token = jwt.sign(
      { id: user.id, name: user.name, role: user.role }, 
      process.env.JWT_SECRET, 
      { expiresIn: '12h' }
    );

    // Audit Log
    await db.query('INSERT INTO audit_logs (user_id, action, details) VALUES ($1, $2, $3)', 
      [user.id, 'LOGIN', 'User logged in successfully']);

    res.json({ token, user: { id: user.id, name: user.name, role: user.role } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
