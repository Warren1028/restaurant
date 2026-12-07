// Applies supabase/schema.sql to the database in .env. Safe to run again: every statement is idempotent.
// Usage: npm run db:setup
const fs = require('node:fs');
const path = require('node:path');
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* use real env vars */ }
const { openDb } = require('../src/db');

(async () => {
  const db = openDb();
  try {
    await db.pool.query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'schema.sql'), 'utf8'));
    console.log('Database schema and starter data are up to date.');
  } finally {
    await db.close();
  }
})().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
