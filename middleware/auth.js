const jwt = require('jsonwebtoken');

function authenticateToken(jwtSecret) {
  return (req, res, next) => {
    const authHeader = req.get('authorization');
    const [scheme, token] = authHeader ? authHeader.split(' ') : [];
    if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Access token required.' });
    try {
      req.user = jwt.verify(token, jwtSecret);
      return next();
    } catch {
      return res.status(403).json({ error: 'Invalid or expired token.' });
    }
  };
}

function requireRole(roleName) {
  return (req, res, next) => {
    if (req.user.role !== roleName) return res.status(403).json({ error: `Requires ${roleName} permissions.` });
    return next();
  };
}

module.exports = { authenticateToken, requireRole };
