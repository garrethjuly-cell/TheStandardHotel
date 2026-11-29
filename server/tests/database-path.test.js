'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDatabasePath } = require('../database-path');

test('production refuses to start when the expected database is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standard-hotel-db-'));
  try {
    assert.throws(
      () => resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: dir }),
      /Refusing to create a blank database/
    );
    assert.equal(fs.existsSync(path.join(dir, 'hotel.db')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('production accepts an existing SQLite database file on the volume', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standard-hotel-db-'));
  const databasePath = path.join(dir, 'hotel.db');
  try {
    fs.writeFileSync(databasePath, Buffer.from('SQLite format 3\\0', 'utf8'));
    assert.equal(
      resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: dir }),
      databasePath
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('production rejects a non-SQLite file rather than opening it as a database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standard-hotel-db-'));
  const databasePath = path.join(dir, 'hotel.db');
  try {
    fs.writeFileSync(databasePath, 'not a database file');
    assert.throws(
      () => resolveDatabasePath({ NODE_ENV: 'production', DATABASE_PATH: databasePath }),
      /invalid SQLite database header/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('development retains the existing server/data/hotel.db default', () => {
  const result = resolveDatabasePath({ NODE_ENV: 'development' }, '/srv/server');
  assert.equal(result, path.join('/srv/server', 'data', 'hotel.db'));
});
