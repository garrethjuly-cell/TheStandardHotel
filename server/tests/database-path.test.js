'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDatabasePath } = require('../database-path');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSQLiteHeader(file) {
  fs.writeFileSync(file, Buffer.from('SQLite format 3\\0', 'utf8'));
}

test('production refuses to start when the expected database is missing', () => {
  const volume = tempDir('standard-hotel-volume-');
  try {
    assert.throws(
      () => resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume }),
      /Refusing to create, replace, or initialize a database/
    );
    assert.equal(fs.existsSync(path.join(volume, 'hotel.db')), false);
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});

test('production requires an explicit Railway persistent-volume mount path', () => {
  assert.throws(
    () => resolveDatabasePath({ NODE_ENV: 'production', DATABASE_PATH: '/app/data/hotel.db' }),
    /RAILWAY_VOLUME_MOUNT_PATH is required/
  );
});

test('production accepts an existing SQLite database file inside the mounted volume', () => {
  const volume = tempDir('standard-hotel-volume-');
  const databasePath = path.join(volume, 'hotel.db');
  try {
    writeSQLiteHeader(databasePath);
    assert.equal(
      resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume }),
      fs.realpathSync(databasePath)
    );
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});

test('production accepts a configured database in a subdirectory of the mounted volume', () => {
  const volume = tempDir('standard-hotel-volume-');
  const nested = path.join(volume, 'database');
  fs.mkdirSync(nested);
  const databasePath = path.join(nested, 'hotel.db');
  try {
    writeSQLiteHeader(databasePath);
    assert.equal(
      resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume, DATABASE_PATH: databasePath }),
      fs.realpathSync(databasePath)
    );
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});

test('production refuses a configured database outside the mounted volume', () => {
  const volume = tempDir('standard-hotel-volume-');
  const outside = tempDir('standard-hotel-outside-');
  const databasePath = path.join(outside, 'hotel.db');
  try {
    writeSQLiteHeader(databasePath);
    assert.throws(
      () => resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume, DATABASE_PATH: databasePath }),
      /outside RAILWAY_VOLUME_MOUNT_PATH/
    );
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('production refuses a database symlink that resolves outside the mounted volume', () => {
  const volume = tempDir('standard-hotel-volume-');
  const outside = tempDir('standard-hotel-outside-');
  const outsideFile = path.join(outside, 'hotel.db');
  const linkedFile = path.join(volume, 'hotel.db');
  try {
    writeSQLiteHeader(outsideFile);
    fs.symlinkSync(outsideFile, linkedFile);
    assert.throws(
      () => resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume }),
      /outside RAILWAY_VOLUME_MOUNT_PATH/
    );
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('production rejects a non-SQLite file inside the mounted volume', () => {
  const volume = tempDir('standard-hotel-volume-');
  const databasePath = path.join(volume, 'hotel.db');
  try {
    fs.writeFileSync(databasePath, 'not a database file');
    assert.throws(
      () => resolveDatabasePath({ NODE_ENV: 'production', RAILWAY_VOLUME_MOUNT_PATH: volume, DATABASE_PATH: databasePath }),
      /invalid SQLite database header/
    );
  } finally {
    fs.rmSync(volume, { recursive: true, force: true });
  }
});

test('development retains the existing server/data/hotel.db default', () => {
  const result = resolveDatabasePath({ NODE_ENV: 'development' }, '/srv/server');
  assert.equal(result, path.join('/srv/server', 'data', 'hotel.db'));
});
