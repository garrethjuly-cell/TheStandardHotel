'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const {
  applyConversationMigration, appendIncomingMessage, appendOutgoingMessage, appendManualWhatsAppMessage
} = require('../enquiry-conversations');

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'reception-a');
    CREATE TABLE enquiries(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'website',
      sender_phone TEXT,
      sender_name TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      whatsapp_message_timestamp INTEGER,
      whatsapp_message_at TEXT,
      whatsapp_message_at_harare TEXT,
      conversation_id INTEGER
    );
  `);
  applyConversationMigration(db);
  return db;
}

test('incoming enquiries from one phone share a conversation but keep separate enquiry numbers', () => {
  const db = makeDb();
  try {
    const insert = db.prepare('INSERT INTO enquiries(message,source,sender_phone,sender_name) VALUES(?,?,?,?)');
    const first = Number(insert.run('Website enquiry', 'website', '+263771234567', 'Guest').lastInsertRowid);
    const second = Number(insert.run('WhatsApp follow-up', 'whatsapp_business', '+263771234567', 'Guest').lastInsertRowid);
    const firstMessage = appendIncomingMessage(db, {
      enquiryId: first, phone: '+263771234567', displayName: 'Guest',
      channel: 'website', body: 'Website enquiry', sentAt: '2026-12-08T00:00:00.000Z'
    });
    const secondMessage = appendIncomingMessage(db, {
      enquiryId: second, phone: '+263771234567', displayName: 'Guest',
      channel: 'whatsapp_business', body: 'WhatsApp follow-up',
      providerMessageId: 'instance:message-2', providerTimestamp: 1796688000,
      sentAt: '2026-12-08T00:10:00.000Z'
    });
    assert.equal(firstMessage.conversationId, secondMessage.conversationId);
    assert.notEqual(first, second);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM enquiries').get().count, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM enquiry_messages WHERE conversation_id=?').get(firstMessage.conversationId).count, 2);
  } finally { db.close(); }
});

test('manual hotel phone reply is stored with exact text, original timestamp and sender label', () => {
  const db = makeDb();
  try {
    const enquiryId = Number(db.prepare('INSERT INTO enquiries(message,source,sender_phone,sender_name) VALUES(?,?,?,?)')
      .run('Please confirm my booking', 'whatsapp_business', '+263771234567', 'Guest').lastInsertRowid);
    const conversation = appendIncomingMessage(db, {
      enquiryId, phone: '+263771234567', displayName: 'Guest',
      channel: 'whatsapp_business', body: 'Please confirm my booking',
      providerMessageId: 'incoming-1', sentAt: '2026-12-08T00:00:00.000Z'
    });
    const saved = appendManualWhatsAppMessage(db, {
      phone: '+263771234567', body: 'Your booking is confirmed.',
      providerMessageId: 'outgoing-1', providerTimestamp: 1796688600,
      sentAtHarare: '2026-12-08 00:10:00 GMT+2'
    });
    assert.equal(saved.saved, true);
    assert.equal(saved.conversationId, conversation.conversationId);
    const message = db.prepare("SELECT * FROM enquiry_messages WHERE direction='outgoing'").get();
    assert.equal(message.body, 'Your booking is confirmed.');
    assert.equal(message.sender_label, 'Main Hotel WhatsApp Business Phone');
    assert.equal(message.provider_timestamp, 1796688600);
    assert.equal(message.sent_at_harare, '2026-12-08 00:10:00 GMT+2');
    const duplicate = appendManualWhatsAppMessage(db, {
      phone: '+263771234567', body: 'Your booking is confirmed.',
      providerMessageId: 'outgoing-1', providerTimestamp: 1796688600
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM enquiry_messages WHERE direction=\'outgoing\'').get().count, 1);
  } finally { db.close(); }
});

test('staff replies and their Evolution phone echoes remain one message with staff attribution', () => {
  const db = makeDb();
  try {
    const enquiryId = Number(db.prepare('INSERT INTO enquiries(message,source,sender_phone,sender_name) VALUES(?,?,?,?)')
      .run('Can you confirm?', 'whatsapp_business', '+263771234567', 'Guest').lastInsertRowid);
    appendIncomingMessage(db, {
      enquiryId, phone: '+263771234567', displayName: 'Guest',
      channel: 'whatsapp_business', body: 'Can you confirm?', providerMessageId: 'inbound-echo-test'
    });
    const manualFirst = appendManualWhatsAppMessage(db, {
      phone: '+263771234567', body: 'Yes, confirmed.',
      providerMessageId: 'main-account:echo-1', providerTimestamp: 1796688600
    });
    assert.equal(manualFirst.saved, true);
    appendOutgoingMessage(db, {
      enquiryId, phone: '+263771234567', channel: 'whatsapp_business',
      body: 'Yes, confirmed.', senderLabel: 'reception-a',
      staffId: 1, staffUsername: 'reception-a',
      providerMessageId: 'main-account:echo-1',
      sentAt: '2026-12-08T00:10:00.000Z'
    });
    const outgoing = db.prepare("SELECT * FROM enquiry_messages WHERE direction='outgoing'").all();
    assert.equal(outgoing.length, 1);
    assert.equal(outgoing[0].sender_label, 'reception-a');
    assert.equal(outgoing[0].staff_id, 1);
  } finally { db.close(); }
});

test('backfill is idempotent for enquiries without a phone number across server restarts', () => {
  const db = makeDb();
  try {
    const enquiryId = Number(db.prepare('INSERT INTO enquiries(message,source,sender_name) VALUES(?,?,?)')
      .run('Guest did not provide a phone', 'website', 'Walk-in Guest').lastInsertRowid);
    applyConversationMigration(db);
    const first = db.prepare('SELECT conversation_id FROM enquiries WHERE id=?').get(enquiryId).conversation_id;
    applyConversationMigration(db);
    const second = db.prepare('SELECT conversation_id FROM enquiries WHERE id=?').get(enquiryId).conversation_id;
    assert.equal(second, first);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM enquiry_conversations').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM enquiry_messages WHERE enquiry_id=?').get(enquiryId).count, 1);
  } finally { db.close(); }
});
