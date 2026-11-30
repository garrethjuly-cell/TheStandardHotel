'use strict';

function normalizePhone(value) {
  if (typeof value !== 'string') return null;
  const digits = value.trim().split('@')[0].split(':')[0].replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function getEvolutionConfig(env = process.env) {
  const baseUrl = String(env.EVOLUTION_API_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env.EVOLUTION_API_KEY || '').trim();
  const instance = String(env.EVOLUTION_INSTANCE || '').trim();
  if (!baseUrl || !apiKey || !instance) return null;
  let parsed;
  try { parsed = new URL(baseUrl); } catch { return null; }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) return null;
  return { baseUrl, apiKey, instance };
}

function installAndroidCompatibility(app, db, requireRole, writeAudit, fetchImpl = global.fetch) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_reply_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enquiry_id INTEGER NOT NULL REFERENCES enquiries(id) ON DELETE CASCADE,
      staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
      staff_username TEXT NOT NULL,
      message TEXT NOT NULL,
      delivery_status TEXT NOT NULL CHECK(delivery_status IN ('sent', 'handoff')),
      delivery_provider TEXT NOT NULL,
      provider_message_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_reply_messages_enquiry
      ON whatsapp_reply_messages(enquiry_id, delivery_status, id DESC);
    CREATE TABLE IF NOT EXISTS enquiry_staff_reads (
      enquiry_id INTEGER NOT NULL REFERENCES enquiries(id) ON DELETE CASCADE,
      staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
      read_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(enquiry_id, staff_id)
    );
  `);
  const replyColumns = new Set(db.prepare('PRAGMA table_info(whatsapp_reply_messages)').all().map(row => row.name));
  if (!replyColumns.has('provider_message_id')) db.exec('ALTER TABLE whatsapp_reply_messages ADD COLUMN provider_message_id TEXT');

  app.get('/api/staff/resolved-enquiries',
    requireRole('developer', 'administrator', 'reception', 'read_only'),
    (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const enquiries = db.prepare(`
          SELECT archive_id, original_enquiry_id, original_message, source, received_at,
            guest_name, guest_phone, reply_text, replying_staff_id, replying_staff_username,
            reply_at, resolution_at, resolved_by_username, inbound_message_id, COALESCE((SELECT c.client_id FROM clients c WHERE c.id = CAST(resolved_enquiries.client_id AS INTEGER)), client_id) AS client_id,
            whatsapp_message_timestamp, whatsapp_message_at, whatsapp_message_at_harare
          FROM resolved_enquiries
          ORDER BY resolution_at DESC, archive_id DESC
          LIMIT 500
        `).all();
        return res.json({ success: true, enquiries });
      } catch (error) {
        console.error('[Android API] Resolved enquiry archive failed:', error.message);
        return res.status(500).json({ success: false, error: 'Unable to load resolved enquiry history.' });
      }
    }
  );

  app.get('/api/staff/resolved-enquiries/:id',
    requireRole('developer', 'administrator', 'reception', 'read_only'),
    (req, res) => {
      res.set('Cache-Control', 'no-store');
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
      try {
        const enquiry = db.prepare(`
          SELECT archive_id, original_enquiry_id, original_message, source, received_at,
            guest_name, guest_phone, guest_jid, inbound_message_id, reply_text,
            replying_staff_id, replying_staff_username, reply_at, resolution_at, resolved_by_username,
            COALESCE((SELECT c.client_id FROM clients c WHERE c.id = CAST(resolved_enquiries.client_id AS INTEGER)), client_id) AS client_id, whatsapp_message_timestamp, whatsapp_message_at, whatsapp_message_at_harare
          FROM resolved_enquiries
          WHERE original_enquiry_id = ?
          ORDER BY archive_id DESC LIMIT 1
        `).get(id);
        if (!enquiry) return res.status(404).json({ success: false, error: 'Resolved enquiry archive record not found.' });
        const replyHistory = db.prepare(`SELECT staff_id,staff_username,message,delivery_status,delivery_provider,provider_message_id,created_at
          FROM resolved_enquiry_replies WHERE archive_id=? ORDER BY id`).all(enquiry.archive_id);
        return res.json({ success: true, enquiry: { ...enquiry, reply_history: replyHistory } });
      } catch (error) {
        console.error('[Android API] Resolved enquiry detail failed:', error.message);
        return res.status(500).json({ success: false, error: 'Unable to load resolved enquiry details.' });
      }
    }
  );

  app.post('/api/staff/enquiries/:id/read',
    requireRole('developer', 'administrator', 'reception', 'read_only'),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
      try {
        const enquiry = db.prepare(`
          SELECT e.id, e.source, e.sender_jid, w.event_id
          FROM enquiries e
          LEFT JOIN whatsapp_webhook_events w ON w.enquiry_id = e.id
          WHERE e.id = ?
          ORDER BY w.received_at DESC LIMIT 1
        `).get(id);
        if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
        db.prepare(`
          INSERT INTO enquiry_staff_reads(enquiry_id, staff_id, read_at)
          VALUES (?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(enquiry_id, staff_id) DO UPDATE SET read_at = CURRENT_TIMESTAMP
        `).run(id, req.session.staff.id);

        let whatsappRead = false;
        const config = getEvolutionConfig();
        if (enquiry.source === 'whatsapp_business' && enquiry.sender_jid && enquiry.event_id && config && typeof fetchImpl === 'function') {
          const separator = enquiry.event_id.indexOf(':');
          const messageId = separator >= 0 ? enquiry.event_id.slice(separator + 1) : '';
          if (messageId) {
            try {
              const response = await fetchImpl(
                `${config.baseUrl}/chat/markMessageAsRead/${encodeURIComponent(config.instance)}`,
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', apikey: config.apiKey },
                  body: JSON.stringify({ readMessages: [{ remoteJid: enquiry.sender_jid, fromMe: false, id: messageId }] }),
                  signal: AbortSignal.timeout(8000)
                }
              );
              whatsappRead = response.ok;
            } catch (error) {
              console.warn('[Android API] WhatsApp read receipt unavailable:', error.code || error.name || 'request_failed');
            }
          }
        }
        writeAudit(req.session.staff.id, 'enquiry.read', 'enquiry', id, { whatsapp_read_receipt_sent: whatsappRead });
        return res.json({ success: true, read: true, whatsapp_read_receipt_sent: whatsappRead });
      } catch (error) {
        console.error('[Android API] Mark enquiry read failed:', error.message);
        return res.status(500).json({ success: false, error: 'Unable to mark this enquiry as read.' });
      }
    }
  );

  app.post('/api/staff/enquiries/:id/presence',
    requireRole('developer', 'administrator', 'reception'),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const id = Number(req.params.id);
      const presence = req.body && req.body.presence;
      if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
      if (!['composing', 'paused'].includes(presence)) return res.status(400).json({ success: false, error: 'Presence must be composing or paused.' });
      const enquiry = db.prepare('SELECT source, sender_phone FROM enquiries WHERE id = ?').get(id);
      if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
      if (enquiry.source !== 'whatsapp_business') return res.status(422).json({ success: false, error: 'Typing presence is available only for WhatsApp enquiries.' });
      const number = normalizePhone(enquiry.sender_phone);
      const config = getEvolutionConfig();
      if (!number || !config || typeof fetchImpl !== 'function') {
        return res.status(503).json({ success: false, error: 'WhatsApp typing presence is not configured for this connection.' });
      }
      try {
        const response = await fetchImpl(
          `${config.baseUrl}/chat/sendPresence/${encodeURIComponent(config.instance)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', apikey: config.apiKey },
            body: JSON.stringify({ number, presence, delay: 1000 }),
            signal: AbortSignal.timeout(8000)
          }
        );
        if (!response.ok) return res.status(502).json({ success: false, error: 'WhatsApp provider did not accept the typing-presence update.' });
        return res.json({ success: true, presence });
      } catch (error) {
        console.warn('[Android API] WhatsApp presence unavailable:', error.code || error.name || 'request_failed');
        return res.status(502).json({ success: false, error: 'WhatsApp typing presence is temporarily unavailable.' });
      }
    }
  );
}

module.exports = { installAndroidCompatibility, normalizePhone, getEvolutionConfig };
