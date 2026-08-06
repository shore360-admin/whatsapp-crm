require('dotenv').config();
const { loadConfig } = require('./config');
const { createPool } = require('./db');
const { createApp } = require('./app');
const { recoverStaleSends } = require('./lib/outbound');
const { reconcileAllStoredStatuses } = require('./lib/webhook');

async function start() {
  const config = loadConfig();
  const pool = createPool(config);
  await pool.query('SELECT 1');
  const recovered = await recoverStaleSends(pool);
  if (recovered) console.warn(`[outbound] recovered_stale_sending count=${recovered}`);
  const reconciled = await reconcileAllStoredStatuses(pool);
  if (reconciled) console.log(`[webhook] reconciled_stored_statuses count=${reconciled}`);
  const app = createApp({ pool, config });
  const server = app.listen(config.port, () => {
    console.log(`CRM backend running on port ${config.port} (Graph ${config.metaGraphApiVersion})`);
  });

  async function shutdown(signal) {
    console.log(`[server] received ${signal}; shutting down`);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return { app, pool, server };
}

if (require.main === module) {
  start().catch((error) => {
    console.error(`[startup] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { start };
