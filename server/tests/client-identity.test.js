'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const { normalizeInternationalPhone, applyClientIdentityMigration, findOrCreateClient } = require('../client-identity');
const { extractMessage, formatHarareTimestamp } = require('../whatsapp-webhook');

function database() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE enquiries(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      source TEXT NOT NULL,
      sender_phone TEXT,
      sender_name TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO enquiries(message,source,sender_phone,sender_name,created_at) VALUES
      ('First','whatsapp_business','+263 77 111 1111','Guest A','2026-01-01 10:00:00'),
      ('Second','whatsapp_business','263771111111','Guest A','2026-01-02 10:00:00'),
      ('Third','whatsapp_business','263772222222','Guest B','2026-01-03 10:00:00'),
      ('Website','website',NULL,NULL,'2026-01-04 10:00:00');
  `);
  return db;
}

test('normalizes only valid international WhatsApp phone identifiers', () => {
  assert.equal(normalizeInternationalPhone('+263 77 123 4567'), '263771234567');
  assert.equal(normalizeInternationalPhone('263771234567@s.whatsapp.net'), '263771234567');
  assert.equal(normalizeInternationalPhone('12345'), null);
  assert.equal(normalizeInternationalPhone('123456789@lid'), null);
});

test('backfills deterministic SHR IDs once per normalized phone and retains them', () => {
  const db = database();
  const first = applyClientIdentityMigration(db);
  assert.equal(first.clients, 2);
  const rows = db.prepare('SELECT id, client_id, phone_normalized FROM clients ORDER BY id').all();
  assert.deepEqual(rows.map(row => row.client_id), ['SHR-1', 'SHR-2']);
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=1').get().client_id, '1');
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=2').get().client_id, '1');
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=3').get().client_id, '2');
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=4').get().client_id, null);
  assert.equal(applyClientIdentityMigration(db).clients, 2);
  const returning = findOrCreateClient(db, '263771111111', 'Returning Guest');
  assert.equal(returning.clientId, 'SHR-1');
  assert.equal(db.prepare('SELECT display_name FROM clients WHERE client_id=?').get('SHR-1').display_name, 'Returning Guest');
  db.close();
});

test('repairs a legacy clients table in place and preserves its existing row', () => {
  const db = database();
  db.exec(`
    CREATE TABLE clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone_number TEXT,
      name TEXT,
      created_at TEXT
    );
    INSERT INTO clients(phone_number,name,created_at)
      VALUES('263779999999','Existing Guest','2025-01-01 10:00:00');
  `);
  const result = applyClientIdentityMigration(db);
  assert.equal(result.clients, 3);
  const legacy = db.prepare('SELECT client_id,phone_normalized,phone_display,display_name,created_at FROM clients WHERE id=1').get();
  assert.deepEqual({ ...legacy }, {
    client_id: 'SHR-1',
    phone_normalized: '263779999999',
    phone_display: '+263779999999',
    display_name: 'Existing Guest',
    created_at: '2025-01-01 10:00:00'
  });
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=1').get().client_id, '2');
  assert.equal(applyClientIdentityMigration(db).clients, 3);
  db.close();
});

test('preserves legacy integer enquiry client foreign keys', () => {
  const db = database();
  db.exec(`
    ALTER TABLE enquiries ADD COLUMN client_id INTEGER;
    CREATE TABLE clients (
      id INTEGER PRIMARY KEY,
      phone_number TEXT,
      name TEXT,
      created_at TEXT
    );
    INSERT INTO clients(id,phone_number,name,created_at)
      VALUES(7,'263779999999','Existing Guest','2025-01-01 10:00:00');
    UPDATE enquiries SET client_id=7 WHERE id=1;
  `);
  applyClientIdentityMigration(db);
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=1').get().client_id, 7);
  assert.equal(db.prepare('SELECT client_id FROM clients WHERE id=7').get().client_id, 'SHR-1');
  db.close();
});

test('allocates sequential unique SHR IDs for new phone numbers', () => {
  const db = database();
  applyClientIdentityMigration(db);
  const a = findOrCreateClient(db, '263773333333', 'Guest C');
  const b = findOrCreateClient(db, '263774444444', 'Guest D');
  assert.equal(a.clientId, 'SHR-3');
  assert.equal(b.clientId, 'SHR-4');
  db.close();
});

test('filters non-direct WhatsApp events and preserves exact text and Harare time', () => {
  assert.equal(extractMessage({ key: { id: 'group', remoteJid: '123@g.us', fromMe: false }, message: { conversation: 'ignore' } }), null);
  assert.equal(extractMessage({ key: { id: 'channel', remoteJid: 'abc@newsletter', fromMe: false }, message: { conversation: 'ignore' } }), null);
  assert.equal(extractMessage({ key: { id: 'self', remoteJid: '263771234567@s.whatsapp.net', fromMe: true }, message: { conversation: 'ignore' } }), null);
  const parsed = extractMessage({
    key: { id: 'direct', remoteJid: '263771234567@s.whatsapp.net', fromMe: false },
    pushName: 'Guest',
    messageTimestamp: 1796032800,
    message: { conversation: '  Hello hotel  ' }
  });
  assert.equal(parsed.message, '  Hello hotel  ');
  assert.equal(parsed.senderPhone, '263771234567');
  assert.equal(parsed.timestamp, 1796032800);
  assert.match(formatHarareTimestamp(parsed.timestamp), /^2026-/);
});
