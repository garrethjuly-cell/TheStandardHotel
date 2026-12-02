'use strict';

require('dotenv').config();
const Database = require('./sqlite-adapter');
const { resolveDatabasePath } = require('./database-path');
const { applyClientIdentityMigration } = require('./client-identity');

function runClientIdentityMigration() {
  const databasePath = resolveDatabasePath();
  const db = new Database(databasePath);
  try {
    db.pragma('foreign_keys = ON');
    const result = applyClientIdentityMigration(db);
    console.log(JSON.stringify({ success: true, database: databasePath, ...result }));
    return result;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    runClientIdentityMigration();
  } catch (error) {
    console.error('[Client identity migration] Failed:', error.message);
    process.exitCode = 1;
  }
}

module.exports = { runClientIdentityMigration };
