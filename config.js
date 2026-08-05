const REQUIRED = [
  'JWT_SECRET',
  'DB_HOST',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'PHONE_NUMBER_ID',
  'WHATSAPP_TOKEN',
  'VERIFY_TOKEN',
  'META_APP_SECRET',
  'META_GRAPH_API_VERSION',
  'TRUST_PROXY_HOPS',
];

function loadConfig(env = process.env) {
  const missing = REQUIRED.filter((name) => !env[name] || !String(env[name]).trim());
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  if (env.META_GRAPH_API_VERSION !== 'v25.0') {
    throw new Error('META_GRAPH_API_VERSION must be v25.0 for this release');
  }

  const trustProxyHops = Number(env.TRUST_PROXY_HOPS);
  if (!Number.isSafeInteger(trustProxyHops) || trustProxyHops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer');
  }

  const dbPort = Number(env.DB_PORT || 5432);
  if (!Number.isSafeInteger(dbPort) || dbPort < 1 || dbPort > 65535) {
    throw new Error('DB_PORT must be a valid TCP port');
  }

  const port = Number(env.PORT || 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid TCP port');
  }

  return Object.freeze({
    port,
    trustProxyHops,
    jwtSecret: env.JWT_SECRET,
    db: {
      user: env.DB_USER,
      host: env.DB_HOST,
      database: env.DB_NAME,
      password: env.DB_PASSWORD,
      port: dbPort,
    },
    phoneNumberId: env.PHONE_NUMBER_ID,
    whatsappToken: env.WHATSAPP_TOKEN,
    verifyToken: env.VERIFY_TOKEN,
    metaAppSecret: env.META_APP_SECRET,
    metaGraphApiVersion: env.META_GRAPH_API_VERSION,
  });
}

module.exports = { loadConfig, REQUIRED };
