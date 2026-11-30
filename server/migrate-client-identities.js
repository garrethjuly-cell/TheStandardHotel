'use strict';

require('dotenv').config();
const path = require('path');
const Database = require('./sqlite-adapter');
const { resolveDatabasePath } = require('./database-path');
const { applyClientIdentityMigration } = require('./client-identity');

// The Railway start command runs this migration before railway-start.js.
// Resolve the confirmed mount here too, so the migration and app cannot select
// different SQLite files when Railway omits the injected mount variable.
if (process.env.NODE_ENV === 'production') {
  const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH || '/app/data';
  process.env.RAILWAY_VOLUME_MOUNT_PATH = volumePath;
  process.env.DATABASE_PATH = process.env.DATABASE_PATH || path.join(volumePath, 'hotel.db');
}

function validateMigrationSource(db) {
  // Keep this first pass strictly read-only. Do not let a wrong/empty SQLite
  // file acquire tables or columns merely because the migration was launched.
  db.pragma('query_only = ON');
  try {
    const integrity = db.pragma('quick_check');
    if (!Array.isArray(integrity) || integrity.length !== 1 || integrity[0].quick_check !== 'ok') {
      throw new Error('SQLite quick_check failed; refusing client-identity migration.');
    }

    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name)
    );
    const required = {
      staff: ['id', 'username', 'password_hash', 'role', 'active'],
      rooms: ['id', 'name'],
      bookings: ['id', 'reference'],
      site_settings: ['key', 'value'],
      enquiries: ['id', 'source', 'sender_phone', 'sender_name', 'created_at']
    };
    const problems = [];
    for (const [table, columns] of Object.entries(required)) {
      if (!tables.has(table)) {
        problems.push(`missing table ${table}`);
        continue;
      }
      const actual = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(row => row.name));
      for (const column of columns) {
        if (!actual.has(column)) problems.push(`missing column ${table}.${column}`);
      }
    }
    if (problems.length) {
      throw new Error(`Existing database failed migration preflight: ${problems.join('; ')}. No changes were made.`);
    }
  } finally {
    db.pragma('query_only = OFF');
  }
}

const databasePath = resolveDatabasePath();
const db = new Database(databasePath);
try {
  validateMigrationSource(db);
  db.pragma('foreign_keys = ON');
  const result = applyClientIdentityMigration(db);
  console.log(JSON.stringify({ success: true, database: databasePath, ...result }));
} catch (error) {
  console.error('[Client identity migration] Failed:', error.message);
  process.exitCode = 1;
} finally {
  db.close();
}
