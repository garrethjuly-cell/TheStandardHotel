'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const {
  applyClientIdentityMigration,
  ensureClientIdentitySchema,
  findOrCreateClient
} = require('../client-identity');

function setupLegacyClients() {
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE clients (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    'name TEXT NOT NULL,' +
    'phone TEXT NOT NULL UNIQUE,' +
    'created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'
  );
  db.exec(
    'CREATE TABLE enquiries (' +
    'id INTEGER PRIMARY KEY,' +
    'source TEXT NOT NULL,' +
    'sender_phone TEXT,' +
    'sender_name TEXT,' +
    'created_at TEXT,' +
    'client_id TEXT)'
  );
  db.prepare('INSERT INTO clients(name, phone) VALUES (?, ?)').run('Existing Guest', '+263771111111');
  db.prepare(
    'INSERT INTO enquiries(id, source, sender_phone, sender_name, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(1, 'whatsapp_business', '263772222222', 'New Guest', '2026-11-01T10:00:00.000Z');
  return db;
}

test('legacy required name and phone columns are populated without replacing existing client rows', () => {
  const db = setupLegacyClients();
  const before = db.prepare('SELECT rowid, name, phone FROM clients').get();
  const result = applyClientIdentityMigration(db);
  const after = db.prepare('SELECT rowid, name, phone FROM clients WHERE phone = ?').get(before.phone);
  assert.equal(after.rowid, before.rowid);
  assert.equal(after.name, before.name);
  assert.equal(after.phone, before.phone);
  assert.equal(result.clients, 2);
  const migrated = db.prepare('SELECT id, name, phone, phone_normalized, client_id FROM clients WHERE phone_normalized = ?').get('263772222222');
  assert.equal(migrated.name, 'New Guest');
  assert.equal(migrated.phone, '+263772222222');
  assert.match(migrated.client_id, /^SHR-\d+$/);
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id = 1').get().client_id, String(migrated.id));
  db.close();
});

test('legacy migration is idempotent and does not duplicate clients', () => {
  const db = setupLegacyClients();
  applyClientIdentityMigration(db);
  applyClientIdentityMigration(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM clients').get().count, 2);
  db.close();
});

test('legacy table with an unsupported required field fails clearly instead of INSERT OR IGNORE masking it', () => {
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE clients (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    'name TEXT NOT NULL,' +
    'phone TEXT NOT NULL UNIQUE,' +
    'email TEXT NOT NULL)'
  );
  db.exec(
    'CREATE TABLE enquiries (' +
    'id INTEGER PRIMARY KEY, source TEXT NOT NULL, sender_phone TEXT, sender_name TEXT, created_at TEXT, client_id TEXT)'
  );
  db.prepare('INSERT INTO clients(name, phone, email) VALUES (?, ?, ?)').run('Existing', '+263771111111', 'existing@example.test');
  ensureClientIdentitySchema(db);
  assert.throws(
    () => findOrCreateClient(db, '263772222222', 'Guest'),
    /required columns.*email/
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM clients').get().count, 1);
  db.close();
});

test('fresh clients table still supports normal identity creation', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE enquiries(id INTEGER PRIMARY KEY, client_id TEXT)');
  ensureClientIdentitySchema(db);
  const client = findOrCreateClient(db, '263771234567', 'Guest');
  assert.equal(client.phone, '+263771234567');
  assert.match(client.clientId, /^SHR-\d+$/);
  db.close();
});
