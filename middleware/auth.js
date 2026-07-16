const jwt = require('jsonwebtoken');

// Verify JWT Token
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) return res.status(401).json({ error: 'Access token required.' });

  jwt.verify(token, process.env.JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid or expired token.' });
    req.user = user;
    next();
  });
};

// Restrict access by Role Name
const requireRole = (roleName) => {
  return (req, res, next) => {
    if (req.user.role !== roleName) {
      return res.status(403).json({ error: `Requires ${roleName} permissions.` });
    }
    next();
  };
};

module.exports = { authenticateToken, requireRole };
