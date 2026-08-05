require('dotenv').config();
const { loadConfig } = require('../config');
const { createPool } = require('../db');
const { createAdmin } = require('../lib/admin');

async function main() {
  const config = loadConfig();
  const pool = createPool(config);
  try {
    const admin = await createAdmin(pool, {
      name: process.env.ADMIN_NAME,
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
    });
    console.log(`Administrator created: ${admin.email}`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`[create-admin] ${error.message}`);
  process.exitCode = 1;
});
