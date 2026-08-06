const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const MIGRATION_LOCK_ID = 1190872561;

async function readMigrations(directory) {
  const names = (await fs.readdir(directory))
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort();
  return Promise.all(names.map(async (name) => {
    const sql = await fs.readFile(path.join(directory, name), 'utf8');
    return {
      name,
      sql,
      checksum: crypto.createHash('sha256').update(sql).digest('hex'),
    };
  }));
}

async function runMigrations(pool, options = {}) {
  const directory = options.directory || path.join(__dirname, '..', 'migrations');
  const logger = options.logger || console;
  const migrations = await readMigrations(directory);
  const client = await pool.connect();
  const noticeHandler = (notice) => logger.info(`[migration] ${notice.message}`);
  if (typeof client.on === 'function') client.on('notice', noticeHandler);

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const applied = await client.query('SELECT name, checksum FROM schema_migrations');
    const checksums = new Map(applied.rows.map((row) => [row.name, row.checksum]));

    for (const migration of migrations) {
      const oldChecksum = checksums.get(migration.name);
      if (oldChecksum && oldChecksum !== migration.checksum) {
        throw new Error(`Migration checksum mismatch: ${migration.name}`);
      }
      if (oldChecksum) continue;

      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)',
          [migration.name, migration.checksum],
        );
        await client.query('COMMIT');
        logger.info(`[migration] applied ${migration.name}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    } finally {
      if (typeof client.off === 'function') client.off('notice', noticeHandler);
      client.release();
    }
  }
}

module.exports = { MIGRATION_LOCK_ID, readMigrations, runMigrations };
