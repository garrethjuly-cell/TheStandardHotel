'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

test('production refuses an existing but empty SQLite file without initializing it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standard-hotel-prod-db-'));
  const databasePath = path.join(dir, 'hotel.db');
  const db = new DatabaseSync(databasePath);
  // Force SQLite to write a valid database header/page, then remove the only
  // table. A freshly-created, untouched SQLite file can be zero bytes, which
  // exercises the missing-file/invalid-file guard instead of the schema guard.
  db.exec('CREATE TABLE fixture_to_remove (id INTEGER PRIMARY KEY); DROP TABLE fixture_to_remove;');
  db.close();

  try {
    const result = spawnSync(process.execPath, ['-e', "require('./database')"], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'production', DATABASE_PATH: databasePath }
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing required existing tables/);

    const check = new DatabaseSync(databasePath);
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    check.close();
    assert.deepEqual(tables, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
