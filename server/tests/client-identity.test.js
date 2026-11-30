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
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=1').get().client_id, 'SHR-1');
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=2').get().client_id, 'SHR-1');
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=3').get().client_id, 'SHR-2');
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=4').get().client_id, null);
  assert.equal(applyClientIdentityMigration(db).clients, 2);
  const returning = findOrCreateClient(db, '263771111111', 'Returning Guest');
  assert.equal(returning.clientId, 'SHR-1');
  assert.equal(db.prepare('SELECT display_name FROM clients WHERE client_id=?').get('SHR-1').display_name, 'Returning Guest');
  db.close();
});

test('adds display_name to an existing legacy clients table without replacing its records', () => {
  const db = database();
  db.exec(`
    CREATE TABLE clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id TEXT NOT NULL UNIQUE,
      phone_normalized TEXT NOT NULL UNIQUE,
      phone_display TEXT NOT NULL,
      first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO clients(client_id,phone_normalized,phone_display)
      VALUES('SHR-LEGACY','263779999999','+263779999999');
  `);
  const result = applyClientIdentityMigration(db);
  assert.equal(result.clients, 3);
  assert.equal(db.prepare('SELECT client_id FROM clients WHERE phone_normalized=?').get('263779999999').client_id, 'SHR-LEGACY');
  assert.equal(db.prepare('SELECT display_name FROM clients WHERE client_id=?').get('SHR-LEGACY').display_name, null);
  assert.equal(db.prepare('SELECT client_id FROM enquiries WHERE id=1').get().client_id, 'SHR-2');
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
