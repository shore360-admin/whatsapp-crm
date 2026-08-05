require('dotenv').config();
const { loadConfig } = require('../config');
const { createPool } = require('../db');
const { runMigrations } = require('../lib/migrations');

async function main() {
  const config = loadConfig();
  const pool = createPool(config);
  try {
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`[migration] ${error.message}`);
  process.exitCode = 1;
});
