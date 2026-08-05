const crypto = require('node:crypto');

const config = Object.freeze({
  port: 3000,
  trustProxyHops: 1,
  jwtSecret: 'test-jwt-secret-that-is-not-used-in-production',
  db: {},
  phoneNumberId: '123456789',
  whatsappToken: 'test-meta-token',
  verifyToken: 'test-verify-token',
  metaAppSecret: 'test-app-secret',
  metaGraphApiVersion: 'v25.0',
});

const quietLogger = { info() {}, warn() {}, error() {} };

function signature(raw, secret = config.metaAppSecret) {
  return `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
}

module.exports = { config, quietLogger, signature };
