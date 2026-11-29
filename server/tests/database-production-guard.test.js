'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Database = require('../sqlite-adapter');
const { DatabaseSync } = require('node:sqlite');
const { createRequiredSchema } = require('./database-schema-fixture');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'standard-hotel-prod-db-'));
}

function runProductionDatabase(databasePath, volumePath) {
  return spawnSync(process.execPath, ['-e', "const db = require('./database'); db.close();"], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      RAILWAY_VOLUME_MOUNT_PATH: volumePath,
      DATABASE_PATH: databasePath
    }
  });
}


test('SQLite production read-write mode does not create a missing database path', () => {
  const volume = tempDir();
  const missingPath = path.join(volume, 'missing.db');
  try {
    assert.throws(
      () => new Database(`${pathToFileURL(missingPath).href.replace(/^file:\/\/\//, 'file:/')}?mode=rw`),
      /unable to open database file/
    );
    assert.equal(fs.existsSync(missingPath), false);
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});

test('production refuses an existing but empty SQLite file without initializing it', () => {
  const volume = tempDir();
  const databasePath = path.join(volume, 'hotel.db');
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE fixture_to_remove (id INTEGER PRIMARY KEY); DROP TABLE fixture_to_remove;');
  db.close();

  try {
    const result = runProductionDatabase(databasePath, volume);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing table staff/);

    const check = new DatabaseSync(databasePath, { readOnly: true });
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    check.close();
    assert.deepEqual(tables, []);
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});

test('production opens a complete schema without creating tables, migrating, or seeding rows', () => {
  const volume = tempDir();
  const databasePath = path.join(volume, 'hotel.db');
  const db = new DatabaseSync(databasePath);
  createRequiredSchema(db);
  const schemaBefore = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const rowCountsBefore = Object.keys(require('../database-schema').REQUIRED_SCHEMA).map(table => ({
    table,
    count: db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count
  }));
  db.close();

  try {
    const result = runProductionDatabase(databasePath, volume);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const check = new DatabaseSync(databasePath, { readOnly: true });
    const schemaAfter = check.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
    const rowCountsAfter = Object.keys(require('../database-schema').REQUIRED_SCHEMA).map(table => ({
      table,
      count: check.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count
    }));
    check.close();

    assert.deepEqual(schemaAfter, schemaBefore);
    assert.deepEqual(rowCountsAfter, rowCountsBefore);
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});
