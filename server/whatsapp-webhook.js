'use strict';

const crypto = require('crypto');
const express = require('express');
const { applyEnquiryAccountabilityMigration } = require('./enquiry-accountability-migration');
const { normalizeE164Phone } = require('./phone-normalization');
const { applyConversationMigration, appendIncomingMessage, appendManualWhatsAppMessage } = require('./enquiry-conversations');

function safeBearerMatch(header, expected) {
  if (typeof header !== 'string' || typeof expected !== 'string' || !expected) return false;
  const supplied = Buffer.from(header.replace(/^Bearer\s+/i, '').trim());
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && crypto.timingSafeEqual(supplied, wanted);
}

function unwrapMessage(message) {
  let current = message || {};
  for (let depth = 0; depth < 6; depth++) {
    const nested = current.ephemeralMessage?.message
      || current.viewOnceMessage?.message
      || current.viewOnceMessageV2?.message
      || current.viewOnceMessageV2Extension?.message
      || current.documentWithCaptionMessage?.message
      || current.editedMessage?.message;
    if (!nested) break;
    current = nested;
  }
  return current;
}

function toUnixSeconds(value) {
  if (value && typeof value === 'object') {
    value = value.low ?? value.seconds ?? value.toNumber?.() ?? null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value.trim());
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  const seconds = number > 100000000000 ? Math.floor(number / 1000) : Math.floor(number);
  return seconds > 0 && seconds < 4102444800 ? seconds : null;
}

function formatHarareTimestamp(seconds) {
  if (!seconds) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Harare',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(seconds * 1000));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + '-' + values.month + '-' + values.day + ' ' +
    values.hour + ':' + values.minute + ':' + values.second + ' GMT+2';
}

function phoneFromCandidate(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const raw = candidate.trim();
  if (/@(lid|g\.us|broadcast|newsletter)$/i.test(raw)) return null;
  const userPart = raw.split('@')[0].split(':')[0];
  const digits = userPart.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  return normalizeE164Phone('+' + digits);
}

function extractMessage(data, envelopeSender = null, includeOutbound = false) {
  const key = data && data.key;
  const fromMe = Boolean(key && (key.fromMe === true || String(key.fromMe).toLowerCase() === 'true'));
  if (!key || (fromMe && !includeOutbound)) return null;
  const remoteJid = String(key.remoteJid || '');
  if (!remoteJid || /@(g\.us|broadcast|newsletter)$/i.test(remoteJid) || remoteJid === 'status@broadcast') return null;
  const message = unwrapMessage(data.message);
  const text = message.conversation
    || message.extendedTextMessage?.text
    || message.imageMessage?.caption
    || message.videoMessage?.caption
    || message.documentMessage?.caption
    || message.buttonsResponseMessage?.selectedDisplayText
    || message.listResponseMessage?.title
    || message.templateButtonReplyMessage?.selectedDisplayText
    || message.interactiveResponseMessage?.body?.text;
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body.trim()) return null;

  // For messages sent by the hotel phone, remoteJid is the guest recipient.
  // Do not mistake senderPn (the hotel's own number) for the guest contact.
  const phoneCandidates = fromMe ? [
    key.remoteJidAlt, remoteJid, data.remoteJidAlt, data.recipient,
    data.remoteJid, envelopeSender
  ] : [
    key.senderPn, key.remoteJidAlt, key.participantPn, key.participant,
    data.senderPn, data.remoteJidAlt, data.sender, data.participant,
    envelopeSender, remoteJid
  ];
  let senderPhone = null;
  for (const candidate of phoneCandidates) {
    senderPhone = phoneFromCandidate(candidate);
    if (senderPhone) break;
  }

  const timestamp = toUnixSeconds(data.messageTimestamp ?? data.messageTimestamp?.low ?? data.messageTimestamp?.seconds);
  return {
    eventId: String(key.id || ''),
    remoteJid,
    sender: remoteJid.replace(/@s\.whatsapp\.net$/, ''),
    senderPhone,
    senderName: String(
      data.contact?.name || data.contact?.notify || data.name || data.pushName ||
      data.pushname || data.notifyName || data.senderName || data.verifiedBizName || ''
    ).trim().slice(0, 160) || null,
    senderJid: remoteJid.slice(0, 200),
    message: body.slice(0, 8000),
    timestamp,
    direction: fromMe ? 'outgoing' : 'incoming'
  };
}

function getWebhookRecords(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data.messages)) return data.messages;
  if (data.key && data.message) return [data];
  if (data.data && typeof data.data === 'object') {
    if (Array.isArray(data.data)) return data.data;
    if (Array.isArray(data.data.messages)) return data.data.messages;
    if (data.data.key && data.data.message) return [data.data];
  }
  if (data.message?.key && data.message?.message) return [data.message];
  return [];
}

function getContactRecords(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data.contacts)) return data.contacts;
  if (Array.isArray(data.data)) return data.data;
  if (Array.isArray(data.data?.contacts)) return data.data.contacts;
  if (data.contact && typeof data.contact === 'object') return [data.contact];
  if (data.data?.contact && typeof data.data.contact === 'object') return [data.data.contact];
  if (data.id || data.jid || data.phoneNumber) return [data];
  return [];
}

function extractContact(data) {
  const phone = [
    data.phoneNumber, data.phone, data.number, data.id, data.jid,
    data.remoteJid, data.wid
  ].map(phoneFromCandidate).find(Boolean) || null;
  const name = String(
    data.name || data.notify || data.pushName || data.verifiedName ||
    data.displayName || data.short || ''
  ).trim().slice(0, 160);
  return phone && name ? { phone, name } : null;
}

function installWhatsAppWebhook(app, db, sendEnquiryNotifications, writeAudit) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enquiries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','acknowledged','resolved')),
      source TEXT NOT NULL DEFAULT 'website',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS enquiry_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL UNIQUE,
      staff_id INTEGER NOT NULL REFERENCES staff(id),
      fcm_token TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS enquiry_alarms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enquiry_id INTEGER NOT NULL REFERENCES enquiries(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      dismissed_at TEXT,
      dismissed_by_staff_id INTEGER REFERENCES staff(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(enquiry_id, device_id)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_webhook_events (
      event_id TEXT PRIMARY KEY,
      enquiry_id INTEGER NOT NULL REFERENCES enquiries(id),
      received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_enquiries_created ON enquiries(created_at);
    CREATE INDEX IF NOT EXISTS idx_enquiries_status ON enquiries(status);
    CREATE INDEX IF NOT EXISTS idx_enquiry_alarms_active ON enquiry_alarms(device_id, dismissed_at);
    CREATE INDEX IF NOT EXISTS idx_enquiry_devices_staff ON enquiry_devices(staff_id, active);
  `);
  applyEnquiryAccountabilityMigration(db);
  applyConversationMigration(db);

  const webhookJson = express.json({ limit: '1mb', strict: true });
  function webhookParserError(error, req, res, next) {
    if (!error) return next();
    if (error.type === 'entity.too.large' || error.status === 413) {
      console.warn('[WhatsApp webhook] Payload rejected: size limit exceeded; content-length=', req.get('content-length') || 'unknown');
      return res.status(413).json({ success: false, error: 'WhatsApp webhook payload exceeds the 1 MiB limit.' });
    }
    console.warn('[WhatsApp webhook] Payload rejected: invalid JSON; parser type=', error.type || 'unknown');
    return res.status(400).json({ success: false, error: 'Invalid WhatsApp webhook JSON.' });
  }

  app.post('/webhook/whatsapp', webhookJson, webhookParserError, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!safeBearerMatch(req.get('authorization'), process.env.EVOLUTION_WEBHOOK_TOKEN)) {
      return res.status(401).json({ success: false, error: 'Unauthorized webhook.' });
    }

    const eventName = String(req.body?.event || req.body?.eventType || '').toLowerCase().trim().replace(/_/g, '.');
    const instance = String(req.body?.instance || req.body?.data?.instance || req.body?.data?.instanceName || process.env.EVOLUTION_INSTANCE || '').trim();
    const allowedInstances = [...new Set([
      ...String(process.env.EVOLUTION_INSTANCES || '').split(','),
      String(process.env.EVOLUTION_INSTANCE || '')
    ].map(value => value.trim()).filter(Boolean))];
    if (allowedInstances.length && !allowedInstances.includes(instance)) {
      console.warn('[WhatsApp webhook] Ignored event for unexpected instance.');
      return res.status(202).json({ success: true, ignored: true, reason: 'Unexpected instance.' });
    }
    if (!instance) {
      console.warn('[WhatsApp webhook] Inbound event has no configured instance name.');
      return res.status(202).json({ success: true, ignored: true, reason: 'Missing instance name.' });
    }

    if (eventName === 'contacts.upsert' || eventName === 'contacts.update') {
      const contacts = getContactRecords(req.body?.data ?? req.body);
      let updated = 0;
      for (const record of contacts) {
        const contact = extractContact(record || {});
        if (!contact) continue;
        db.prepare(`
          INSERT INTO whatsapp_contacts(instance, phone, contact_name)
          VALUES(?,?,?)
          ON CONFLICT(instance,phone) DO UPDATE SET
            contact_name=excluded.contact_name, updated_at=CURRENT_TIMESTAMP
        `).run(instance, contact.phone, contact.name);
        updated++;
      }
      console.info('[WhatsApp webhook] Contact sync processed:', { instance, updated });
      return res.status(200).json({ success: true, contactsUpdated: updated });
    }

    if (eventName !== 'messages.upsert') {
      console.info('[WhatsApp webhook] Ignored event type:', eventName || '(missing)');
      return res.status(200).json({ success: true, ignored: true, reason: 'Event not used.' });
    }

    const records = getWebhookRecords(req.body?.data ?? req.body);
    if (!records.length) {
      console.warn('[WhatsApp webhook] messages.upsert contained no recognised message records; data type=', Array.isArray(req.body?.data) ? 'array' : typeof req.body?.data);
      return res.status(200).json({ success: true, processed: 0, outcomes: [], reason: 'No recognised message records.' });
    }

    const outcomes = [];
    for (const record of records) {
      const parsed = extractMessage(record, record?.sender || req.body?.sender || req.body?.data?.sender || null, true);
      if (!parsed) {
        const key = record?.key;
        const remoteJid = String(key?.remoteJid || '');
        const reason = !key ? 'missing-key' : key.fromMe === true || String(key.fromMe).toLowerCase() === 'true' ? 'outbound-message' :
          /@(g\.us|broadcast|newsletter)$/i.test(remoteJid) ? 'non-direct-chat' : 'unsupported-or-empty-message';
        console.info('[WhatsApp webhook] Message skipped:', reason);
        outcomes.push({ accepted: false, reason: 'No supported inbound text message.' });
        continue;
      }
      if (!parsed.eventId) {
        console.warn('[WhatsApp webhook] Message missing provider event ID; not saved to avoid duplicates.');
        outcomes.push({ accepted: false, reason: 'Missing message event ID.' });
        continue;
      }

      const eventId = (instance + ':' + parsed.eventId).slice(0, 300);
      try {
        if (parsed.direction === 'outgoing') {
          const outgoing = db.transaction(() => {
            const existing = db.prepare('SELECT enquiry_id FROM whatsapp_webhook_events WHERE event_id = ?').get(eventId);
            if (existing) return { duplicate: true, saved: true, enquiryId: Number(existing.enquiry_id) };
            const saved = appendManualWhatsAppMessage(db, {
              phone: parsed.senderPhone,
              body: parsed.message,
              providerMessageId: eventId,
              providerTimestamp: parsed.timestamp,
              sentAtHarare: formatHarareTimestamp(parsed.timestamp)
            });
            if (!saved.saved) return saved;
            db.prepare('INSERT INTO whatsapp_webhook_events(event_id,enquiry_id) VALUES(?,?)').run(eventId, saved.enquiryId);
            return { ...saved, duplicate: Boolean(saved.duplicate) };
          }).immediate();
          if (outgoing.saved) {
            console.info('[WhatsApp webhook] Recorded manual hotel-phone reply:', {
              instance, duplicate: outgoing.duplicate, hasOriginalTimestamp: Boolean(parsed.timestamp)
            });
            outcomes.push({ accepted: true, outgoing: true, duplicate: outgoing.duplicate, enquiryId: outgoing.enquiryId });
          } else {
            console.info('[WhatsApp webhook] Outgoing phone message not attached:', outgoing.reason || 'no matching conversation');
            outcomes.push({ accepted: false, outgoing: true, reason: 'No matching guest conversation.' });
          }
          continue;
        }

        const result = db.transaction(() => {
          const existing = db.prepare('SELECT enquiry_id FROM whatsapp_webhook_events WHERE event_id = ?').get(eventId);
          if (existing) return { duplicate: true, id: Number(existing.enquiry_id), deviceCount: 0 };
          const savedContact = parsed.senderPhone
            ? db.prepare('SELECT contact_name FROM whatsapp_contacts WHERE instance=? AND phone=?').get(instance, parsed.senderPhone)
            : null;
          const senderName = savedContact?.contact_name || parsed.senderName || null;
          const messageAt = parsed.timestamp ? new Date(parsed.timestamp * 1000).toISOString() : null;
          const messageAtHarare = formatHarareTimestamp(parsed.timestamp);
          const created = db.prepare(`
            INSERT INTO enquiries(
              message,status,source,sender_name,sender_phone,sender_jid,whatsapp_instance,
              whatsapp_message_timestamp,whatsapp_message_at,whatsapp_message_at_harare
            ) VALUES(?,'new','whatsapp_business',?,?,?,?,?,?,?)
          `).run(
            parsed.message, senderName, parsed.senderPhone, parsed.senderJid, instance,
            parsed.timestamp, messageAt, messageAtHarare
          );
          const enquiryId = Number(created.lastInsertRowid);
          const conversation = appendIncomingMessage(db, {
            enquiryId, phone: parsed.senderPhone, displayName: senderName,
            channel: 'whatsapp_business', body: parsed.message,
            providerMessageId: eventId, providerTimestamp: parsed.timestamp,
            sentAt: messageAt, sentAtHarare: messageAtHarare
          });
          const devices = db.prepare('SELECT device_id FROM enquiry_devices WHERE active = 1').all();
          const addAlarm = db.prepare('INSERT OR IGNORE INTO enquiry_alarms(enquiry_id,device_id) VALUES(?,?)');
          for (const device of devices) addAlarm.run(enquiryId, device.device_id);
          db.prepare('INSERT INTO whatsapp_webhook_events(event_id,enquiry_id) VALUES(?,?)').run(eventId, enquiryId);
          if (typeof writeAudit === 'function') writeAudit(null, 'enquiry.created', 'enquiry', enquiryId, {
            source: 'whatsapp_business', whatsapp_instance: instance,
            has_sender_phone: Boolean(parsed.senderPhone), has_original_timestamp: Boolean(parsed.timestamp)
          });
          return { duplicate: false, id: enquiryId, conversationId: conversation.conversationId, deviceCount: devices.length, senderName, senderPhone: parsed.senderPhone };
        }).immediate();

        if (!result.duplicate) {
          console.info('[WhatsApp webhook] Saved inbound enquiry:', {
            instance, enquiryId: result.id,
            hasSenderName: Boolean(result.senderName),
            hasSenderPhone: Boolean(result.senderPhone),
            hasOriginalTimestamp: Boolean(parsed.timestamp),
            registeredDevices: result.deviceCount
          });
          try {
            const tokens = db.prepare('SELECT fcm_token FROM enquiry_devices WHERE active = 1').all().map(row => row.fcm_token);
            const delivery = await sendEnquiryNotifications(tokens, {
              id: result.id, message: parsed.message, status: 'new',
              senderName: result.senderName, senderPhone: result.senderPhone
            });
            for (const token of delivery.invalidTokens || []) {
              db.prepare('UPDATE enquiry_devices SET active=0, updated_at=CURRENT_TIMESTAMP WHERE fcm_token=?').run(token);
            }
            if (delivery.skipped) console.info('[WhatsApp webhook] Enquiry saved without push delivery:', delivery.reason || 'no registered device tokens');
            else console.info('[WhatsApp webhook] Push delivery summary:', { enquiryId: result.id, successCount: delivery.successCount, failureCount: delivery.failureCount });
          } catch (error) {
            console.error('[WhatsApp webhook] FCM delivery failed for enquiry', result.id, error.code || error.message);
          }
        }
        outcomes.push({ accepted: true, duplicate: result.duplicate, enquiryId: result.id });
      } catch (error) {
        console.error('[WhatsApp webhook] Message processing failed:', error.message);
        outcomes.push({ accepted: false, reason: 'Message could not be saved.' });
      }
    }

    return res.status(200).json({ success: true, processed: outcomes.length, outcomes });
  });
}

module.exports = {
  installWhatsAppWebhook, extractMessage, getWebhookRecords,
  getContactRecords, extractContact, toUnixSeconds, formatHarareTimestamp
};
