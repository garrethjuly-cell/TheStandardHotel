'use strict';

const { normalizeE164Phone } = require('./phone-normalization');

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function applyConversationMigration(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enquiry_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT UNIQUE,
      display_name TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS enquiry_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES enquiry_conversations(id) ON DELETE CASCADE,
      enquiry_id INTEGER REFERENCES enquiries(id) ON DELETE SET NULL,
      direction TEXT NOT NULL CHECK(direction IN ('incoming','outgoing')),
      channel TEXT NOT NULL CHECK(channel IN ('website','whatsapp_business','email')),
      body TEXT NOT NULL,
      sender_label TEXT NOT NULL,
      staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
      staff_username TEXT,
      provider_message_id TEXT,
      provider_timestamp INTEGER,
      sent_at TEXT NOT NULL,
      sent_at_harare TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_enquiry_messages_conversation ON enquiry_messages(conversation_id, sent_at, id);
    CREATE INDEX IF NOT EXISTS idx_enquiry_messages_enquiry ON enquiry_messages(enquiry_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_enquiry_messages_provider_id
      ON enquiry_messages(channel, provider_message_id) WHERE provider_message_id IS NOT NULL;
  `);
  ensureColumn(db, 'enquiries', 'conversation_id', 'INTEGER REFERENCES enquiry_conversations(id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_enquiries_conversation ON enquiries(conversation_id, id)');
  const rows = db.prepare(`SELECT id, conversation_id, message, source, sender_phone, sender_name, created_at,
    whatsapp_message_timestamp, whatsapp_message_at, whatsapp_message_at_harare
    FROM enquiries ORDER BY id ASC`).all();
  const findConversation = db.prepare('SELECT id FROM enquiry_conversations WHERE phone = ?');
  const createConversation = db.prepare('INSERT INTO enquiry_conversations(phone,display_name) VALUES(?,?)');
  const createPrivateConversation = db.prepare('INSERT INTO enquiry_conversations(phone,display_name) VALUES(NULL,?)');
  const updateConversation = db.prepare('UPDATE enquiry_conversations SET display_name=COALESCE(display_name,?) WHERE id=?');
  const updateEnquiry = db.prepare('UPDATE enquiries SET conversation_id=? WHERE id=?');
  const existingMessage = db.prepare('SELECT id FROM enquiry_messages WHERE enquiry_id=? AND direction=? AND channel=?');
  const insertMessage = db.prepare(`INSERT INTO enquiry_messages(
    conversation_id,enquiry_id,direction,channel,body,sender_label,provider_message_id,
    provider_timestamp,sent_at,sent_at_harare
  ) VALUES(?,?,'incoming',?,?,?,?,?,?,?)`);
  const tx = db.transaction(() => {
    for (const row of rows) {
      const channel = row.source === 'whatsapp_business' ? 'whatsapp_business' : 'website';
      const phone = normalizeE164Phone(row.sender_phone || '');
      let conversation = row.conversation_id
        ? db.prepare('SELECT id FROM enquiry_conversations WHERE id=?').get(row.conversation_id)
        : null;
      if (!conversation && phone) {
        conversation = findConversation.get(phone);
        if (!conversation) {
          const created = createConversation.run(phone, row.sender_name || null);
          conversation = { id: Number(created.lastInsertRowid) };
        }
      } else if (!conversation) {
        const created = createPrivateConversation.run(row.sender_name || null);
        conversation = { id: Number(created.lastInsertRowid) };
      }
      updateConversation.run(row.sender_name || null, conversation.id);
      updateEnquiry.run(conversation.id, row.id);
      if (!existingMessage.get(row.id, 'incoming', channel)) {
        const sentAt = row.whatsapp_message_at || row.created_at || new Date().toISOString();
        insertMessage.run(conversation.id, row.id, channel, row.message,
          row.sender_name || (channel === 'whatsapp_business' ? 'WhatsApp Guest' : 'Website Guest'),
          channel === 'whatsapp_business' ? 'legacy-enquiry-' + row.id : null,
          row.whatsapp_message_timestamp || null, sentAt, row.whatsapp_message_at_harare || null);
      }
    }
  });
  tx.immediate();
}

function getOrCreateConversation(db, phoneValue, displayName = null) {
  const phone = normalizeE164Phone(phoneValue || '');
  if (phone) {
    let row = db.prepare('SELECT id FROM enquiry_conversations WHERE phone=?').get(phone);
    if (!row) {
      const result = db.prepare('INSERT INTO enquiry_conversations(phone,display_name) VALUES(?,?)').run(phone, displayName || null);
      row = { id: Number(result.lastInsertRowid) };
    } else if (displayName) {
      db.prepare('UPDATE enquiry_conversations SET display_name=COALESCE(display_name,?), updated_at=CURRENT_TIMESTAMP WHERE id=?').run(displayName, row.id);
    }
    return Number(row.id);
  }
  const result = db.prepare('INSERT INTO enquiry_conversations(phone,display_name) VALUES(NULL,?)').run(displayName || null);
  return Number(result.lastInsertRowid);
}

function appendIncomingMessage(db, { enquiryId, phone, displayName, channel, body, providerMessageId = null, providerTimestamp = null, sentAt = null, sentAtHarare = null }) {
  const conversationId = getOrCreateConversation(db, phone, displayName);
  db.prepare('UPDATE enquiries SET conversation_id=? WHERE id=?').run(conversationId, enquiryId);
  const senderLabel = displayName || (channel === 'whatsapp_business' ? 'WhatsApp Guest' : 'Website Guest');
  const timestamp = sentAt || (providerTimestamp ? new Date(providerTimestamp * 1000).toISOString() : new Date().toISOString());
  const result = db.prepare(`INSERT INTO enquiry_messages(
    conversation_id,enquiry_id,direction,channel,body,sender_label,provider_message_id,
    provider_timestamp,sent_at,sent_at_harare
  ) VALUES(?,?,'incoming',?,?,?,?,?,?,?)`).run(
    conversationId, enquiryId, channel, body, senderLabel, providerMessageId,
    providerTimestamp, timestamp, sentAtHarare
  );
  db.prepare('UPDATE enquiry_conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(conversationId);
  return { conversationId, messageId: Number(result.lastInsertRowid) };
}

function appendOutgoingMessage(db, { enquiryId, phone, channel = 'whatsapp_business', body, senderLabel, staffId = null, staffUsername = null, providerMessageId = null, providerTimestamp = null, sentAt = null, sentAtHarare = null }) {
  const enquiry = db.prepare('SELECT conversation_id, sender_name FROM enquiries WHERE id=?').get(enquiryId);
  const conversationId = Number(enquiry?.conversation_id || getOrCreateConversation(db, phone, enquiry?.sender_name || null));
  if (!enquiry?.conversation_id) db.prepare('UPDATE enquiries SET conversation_id=? WHERE id=?').run(conversationId, enquiryId);

  if (providerMessageId) {
    const exact = db.prepare('SELECT id, sender_label, staff_id FROM enquiry_messages WHERE channel=? AND provider_message_id=?').get(channel, providerMessageId);
    if (exact) {
      if (staffId != null && exact.staff_id == null && exact.sender_label === 'Main Hotel WhatsApp Business Phone') {
        db.prepare(`UPDATE enquiry_messages SET sender_label=?, staff_id=?, staff_username=? WHERE id=?`)
          .run(senderLabel, staffId, staffUsername, exact.id);
      }
      return { conversationId, messageId: Number(exact.id), reused: true };
    }
  }

  // Evolution may echo a send before the API request has returned. If that
  // happens, upgrade the phone-origin placeholder to the authenticated staff reply.
  const phoneEcho = staffId == null ? null : db.prepare(`
    SELECT id FROM enquiry_messages
    WHERE conversation_id=? AND direction='outgoing' AND channel=?
      AND body=? AND sender_label='Main Hotel WhatsApp Business Phone'
      AND staff_id IS NULL AND sent_at >= datetime('now','-5 minutes')
    ORDER BY id DESC LIMIT 1
  `).get(conversationId, channel, body);
  if (phoneEcho) {
    const timestamp = providerTimestamp ? new Date(providerTimestamp * 1000).toISOString() : sentAt;
    db.prepare(`
      UPDATE enquiry_messages SET sender_label=?, staff_id=?, staff_username=?,
        provider_message_id=COALESCE(provider_message_id,?), provider_timestamp=COALESCE(provider_timestamp,?),
        sent_at=COALESCE(?,sent_at), sent_at_harare=COALESCE(?,sent_at_harare)
      WHERE id=?
    `).run(senderLabel, staffId, staffUsername, providerMessageId, providerTimestamp, timestamp || null, sentAtHarare || null, phoneEcho.id);
    return { conversationId, messageId: Number(phoneEcho.id), reused: true };
  }

  const timestamp = sentAt || (providerTimestamp ? new Date(providerTimestamp * 1000).toISOString() : new Date().toISOString());
  const result = db.prepare(`INSERT INTO enquiry_messages(
    conversation_id,enquiry_id,direction,channel,body,sender_label,staff_id,staff_username,
    provider_message_id,provider_timestamp,sent_at,sent_at_harare
  ) VALUES(?,?,'outgoing',?,?,?,?,?,?,?,?,?)`).run(
    conversationId, enquiryId, channel, body, senderLabel, staffId, staffUsername,
    providerMessageId, providerTimestamp, timestamp, sentAtHarare
  );
  db.prepare('UPDATE enquiry_conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(conversationId);
  return { conversationId, messageId: Number(result.lastInsertRowid), reused: false };
}

function appendManualWhatsAppMessage(db, { phone, body, providerMessageId, providerTimestamp, sentAtHarare }) {
  const normalizedPhone = normalizeE164Phone(phone || '');
  if (!normalizedPhone || !providerMessageId) return { saved: false, reason: 'missing-contact-or-provider-id' };
  const conversation = db.prepare('SELECT id FROM enquiry_conversations WHERE phone=?').get(normalizedPhone);
  if (!conversation) return { saved: false, reason: 'conversation-not-found' };
  const latest = db.prepare('SELECT id FROM enquiries WHERE conversation_id=? ORDER BY id DESC LIMIT 1').get(conversation.id);
  if (!latest) return { saved: false, reason: 'enquiry-not-found' };

  const exact = db.prepare('SELECT id, conversation_id, enquiry_id FROM enquiry_messages WHERE channel=? AND provider_message_id=?').get('whatsapp_business', providerMessageId);
  if (exact) return { saved: true, duplicate: true, messageId: Number(exact.id), conversationId: Number(exact.conversation_id), enquiryId: Number(exact.enquiry_id || latest.id) };

  // If the staff reply was saved after Evolution emitted its echo, attach the
  // provider ID/timestamp to that staff record instead of creating a duplicate.
  const staffEcho = db.prepare(`
    SELECT id FROM enquiry_messages
    WHERE conversation_id=? AND direction='outgoing' AND channel='whatsapp_business'
      AND body=? AND staff_id IS NOT NULL AND provider_message_id IS NULL
      AND sent_at >= datetime('now','-5 minutes')
    ORDER BY id DESC LIMIT 1
  `).get(conversation.id, body);
  if (staffEcho) {
    const timestamp = providerTimestamp ? new Date(providerTimestamp * 1000).toISOString() : null;
    db.prepare(`
      UPDATE enquiry_messages SET provider_message_id=?, provider_timestamp=?,
        sent_at=COALESCE(?,sent_at), sent_at_harare=COALESCE(?,sent_at_harare)
      WHERE id=?
    `).run(providerMessageId, providerTimestamp, timestamp, sentAtHarare || null, staffEcho.id);
    return { saved: true, duplicate: true, messageId: Number(staffEcho.id), conversationId: Number(conversation.id), enquiryId: Number(latest.id) };
  }

  const result = appendOutgoingMessage(db, {
    enquiryId: Number(latest.id), phone: normalizedPhone, channel: 'whatsapp_business',
    body, senderLabel: 'Main Hotel WhatsApp Business Phone',
    providerMessageId, providerTimestamp, sentAtHarare
  });
  return { saved: true, duplicate: false, ...result, enquiryId: Number(latest.id) };
}

module.exports = {
  applyConversationMigration, getOrCreateConversation, appendIncomingMessage,
  appendOutgoingMessage, appendManualWhatsAppMessage
};
