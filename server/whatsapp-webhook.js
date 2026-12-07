'use strict';

const crypto = require('crypto');
const express = require('express');
const { applyEnquiryAccountabilityMigration } = require('./enquiry-accountability-migration');

function safeBearerMatch(header, expected) {
  if (typeof header !== 'string' || typeof expected !== 'string' || !expected) return false;
  const supplied = Buffer.from(header.replace(/^Bearer\s+/i, '').trim());
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && crypto.timingSafeEqual(supplied, wanted);
}

function unwrapMessage(message) {
  let current = message || {};
  for (let depth = 0; depth < 4; depth++) {
    const nested = current.ephemeralMessage?.message
      || current.viewOnceMessage?.message
      || current.viewOnceMessageV2?.message
      || current.documentWithCaptionMessage?.message;
    if (!nested) break;
    current = nested;
  }
  return current;
}

function extractMessage(data, envelopeSender = null) {
  const key = data && data.key;
  if (!key || key.fromMe === true || String(key.fromMe).toLowerCase() === 'true') return null;
  const remoteJid = String(key.remoteJid || '');
  if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') return null;
  const message = unwrapMessage(data.message);
  const text = message.conversation
    || message.extendedTextMessage?.text
    || message.imageMessage?.caption
    || message.videoMessage?.caption
    || message.documentMessage?.caption
    || message.buttonsResponseMessage?.selectedDisplayText
    || message.listResponseMessage?.title
    || message.templateButtonReplyMessage?.selectedDisplayText;
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) return null;
  const phoneCandidates = [
    key.senderPn, key.remoteJidAlt, key.participantPn, key.participant,
    data.senderPn, data.remoteJidAlt, data.sender, data.participant,
    envelopeSender, remoteJid
  ];
  let senderPhone = null;
  for (const candidate of phoneCandidates) {
    if (typeof candidate !== 'string' || !candidate.trim() || /@(lid|g\.us|broadcast)$/i.test(candidate.trim())) continue;
    const userPart = candidate.trim().split('@')[0].split(':')[0];
    const digits = userPart.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) { senderPhone = digits; break; }
  }
  return {
    eventId: String(key.id || ''),
    remoteJid,
    sender: remoteJid.replace(/@s\.whatsapp\.net$/, ''),
    senderPhone,
    senderName: String(data.pushName || data.pushname || data.notifyName || data.senderName || '').trim().slice(0, 160) || null,
    senderJid: remoteJid.slice(0, 200),
    message: body.slice(0, 2000),
    timestamp: data.messageTimestamp || data.messageTimestamp?.low || null
  };
}

function normalizeMetaMessage(message, contacts = []) {
  if (!message || typeof message !== 'object' || !message.id || !message.from) return null;
  const contact = contacts.find(item => item?.wa_id === message.from);
  let body = '';
  if (message.type === 'text') body = message.text?.body || '';
  else if (message.type === 'button') body = message.button?.text || '';
  else if (message.type === 'interactive') {
    body = message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || '';
  } else if (message.type === 'image') body = message.image?.caption || '';
  else if (message.type === 'video') body = message.video?.caption || '';
  else if (message.type === 'document') body = message.document?.caption || message.document?.filename || '';
  else if (message.type === 'location') {
    const location = message.location || {};
    body = [location.name, location.address, location.latitude, location.longitude].filter(value => value !== undefined && value !== null && value !== '').join(' — ');
  }
  if (!String(body).trim()) return null;
  return {
    key: { id: String(message.id), fromMe: false, remoteJid: `${message.from}@s.whatsapp.net` },
    pushName: contact?.profile?.name || null,
    message: { conversation: String(body) },
    messageTimestamp: message.timestamp || null,
    sender: message.from
  };
}

function getWebhookRecords(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  // Meta WhatsApp Cloud API webhook: object -> entry[] -> changes[] -> value.messages[].
  if (Array.isArray(data.entry)) {
    return data.entry.flatMap(entry => (entry?.changes || []).flatMap(change => {
      const value = change?.value || {};
      return (value.messages || []).map(message => normalizeMetaMessage(message, value.contacts || [])).filter(Boolean);
    }));
  }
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

function isMetaWhatsAppWebhook(body) {
  return body?.object === 'whatsapp_business_account' && Array.isArray(body?.entry);
}

function safeMetaSignature(rawBody, signature, appSecret) {
  if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(signature) ||
      typeof appSecret !== 'string' || !appSecret) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const suppliedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return suppliedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

function installWhatsAppWebhook(app, db, sendEnquiryNotifications, writeAudit) {
  // Idempotent schema setup: preserves all existing hotel, staff and enquiry rows.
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

  // Evolution may include message metadata/media payloads larger than ordinary API JSON.
  // Keep this parser isolated to the webhook and cap it at 1 MiB.
  const webhookJson = express.json({ limit: '1mb', strict: true, verify(req, res, buffer) { req.rawBody = Buffer.from(buffer); } });
  function webhookParserError(error, req, res, next) {
    if (!error) return next();
    if (error.type === 'entity.too.large' || error.status === 413) {
      console.warn('[WhatsApp webhook] Payload rejected: size limit exceeded; content-length=', req.get('content-length') || 'unknown');
      return res.status(413).json({ success: false, error: 'WhatsApp webhook payload exceeds the 1 MiB limit.' });
    }
    console.warn('[WhatsApp webhook] Payload rejected: invalid JSON; parser type=', error.type || 'unknown');
    return res.status(400).json({ success: false, error: 'Invalid WhatsApp webhook JSON.' });
  }

  // Meta verification handshake for WhatsApp Cloud API webhooks.
  app.get('/webhook/whatsapp', (req, res) => {
    const verifyToken = process.env.META_WHATSAPP_VERIFY_TOKEN;
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (verifyToken && mode === 'subscribe' && token === verifyToken && typeof challenge === 'string') {
      return res.status(200).type('text/plain').send(challenge);
    }
    return res.sendStatus(403);
  });

  app.post('/webhook/whatsapp', webhookJson, webhookParserError, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const isMeta = isMetaWhatsAppWebhook(req.body);
    if (isMeta) {
      const rawBody = req.rawBody;
      // Express JSON normally consumes the stream; the raw body is captured below by verify.
      if (!safeMetaSignature(rawBody || Buffer.alloc(0), req.get('x-hub-signature-256'), process.env.META_WHATSAPP_APP_SECRET)) {
        return res.status(401).json({ success: false, error: 'Unauthorized WhatsApp Cloud API webhook.' });
      }
    } else {
      const secret = process.env.EVOLUTION_WEBHOOK_TOKEN;
      if (!safeBearerMatch(req.get('authorization'), secret)) {
        return res.status(401).json({ success: false, error: 'Unauthorized webhook.' });
      }
    }

    const eventName = String(req.body?.event || '').toLowerCase().trim();
    if (!isMeta && eventName !== 'messages.upsert' && eventName !== 'messages_upsert') {
      console.info('[WhatsApp webhook] Ignored event type:', eventName || '(missing)');
      return res.status(200).json({ success: true, ignored: true, reason: 'Event not used.' });
    }

    const instance = String(req.body?.instance || req.body?.data?.instance || process.env.EVOLUTION_INSTANCE || '');
    const allowedInstances = String(process.env.EVOLUTION_INSTANCES || process.env.EVOLUTION_INSTANCE || '')
      .split(',').map(value => value.trim()).filter(Boolean);
    if (!isMeta && allowedInstances.length && !allowedInstances.includes(instance)) {
      console.warn('[WhatsApp webhook] Ignored event for unexpected instance.');
      return res.status(202).json({ success: true, ignored: true, reason: 'Unexpected instance.' });
    }
    const records = getWebhookRecords(isMeta ? req.body : req.body?.data);
    if (!records.length) {
      console.warn('[WhatsApp webhook] messages.upsert contained no recognised message records; data type=', Array.isArray(req.body?.data) ? 'array' : typeof req.body?.data);
      return res.status(200).json({ success: true, processed: 0, outcomes: [], reason: 'No recognised message records.' });
    }

    const outcomes = [];
    for (const record of records) {
      const parsed = extractMessage(record, record?.sender || req.body?.sender || req.body?.data?.sender || null);
      if (!parsed) {
        // Do not log message text, sender identifiers, or the raw provider payload.
        const key = record?.key;
        const reason = !key ? 'missing-key' : key.fromMe === true ? 'outbound-message' :
          String(key.remoteJid || '').endsWith('@g.us') ? 'group-message' : 'unsupported-or-empty-message';
        console.info('[WhatsApp webhook] Message skipped:', reason);
        outcomes.push({ accepted: false, reason: 'No supported inbound text message.' });
        continue;
      }
      if (!parsed.eventId) {
        console.warn('[WhatsApp webhook] Inbound text message missing provider event ID; not saved to avoid duplicate enquiries.');
        outcomes.push({ accepted: false, reason: 'Missing message event ID.' });
        continue;
      }

      const eventId = `${instance}:${parsed.eventId}`.slice(0, 300);
      try {
        const result = db.transaction(() => {
          const existing = db.prepare('SELECT enquiry_id FROM whatsapp_webhook_events WHERE event_id = ?').get(eventId);
          if (existing) return { duplicate: true, id: Number(existing.enquiry_id), deviceCount: 0 };
          const created = db.prepare(`INSERT INTO enquiries(message,status,source,sender_name,sender_phone,sender_jid) VALUES(?,'new','whatsapp_business',?,?,?)`).run(parsed.message, parsed.senderName || null, parsed.senderPhone || null, parsed.senderJid || null);
          const enquiryId = Number(created.lastInsertRowid);
          const devices = db.prepare('SELECT device_id FROM enquiry_devices WHERE active = 1').all();
          const addAlarm = db.prepare('INSERT OR IGNORE INTO enquiry_alarms(enquiry_id,device_id) VALUES(?,?)');
          for (const device of devices) addAlarm.run(enquiryId, device.device_id);
          db.prepare('INSERT INTO whatsapp_webhook_events(event_id,enquiry_id) VALUES(?,?)').run(eventId, enquiryId);
          if (typeof writeAudit === 'function') writeAudit(null, 'enquiry.created', 'enquiry', enquiryId, { source: 'whatsapp_business' });
          return { duplicate: false, id: enquiryId, deviceCount: devices.length };
        }).immediate();

        if (!result.duplicate) {
          try {
            const tokens = db.prepare('SELECT fcm_token FROM enquiry_devices WHERE active = 1').all().map(row => row.fcm_token);
            const delivery = await sendEnquiryNotifications(tokens, { id: result.id, message: parsed.message, status: 'new', senderName: parsed.senderName, senderPhone: parsed.senderPhone });
            for (const token of delivery.invalidTokens || []) {
              db.prepare('UPDATE enquiry_devices SET active=0, updated_at=CURRENT_TIMESTAMP WHERE fcm_token=?').run(token);
            }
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

module.exports = { installWhatsAppWebhook, extractMessage, getWebhookRecords, isMetaWhatsAppWebhook, normalizeMetaMessage, safeMetaSignature };
