'use strict';

const crypto = require('crypto');
const { ensureReplyLockSchema, getActiveReplyLock, installReplyLockRoutes } = require('./reply-locks');

function normalizeWhatsAppPhone(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || /@(lid|g\.us|broadcast)$/i.test(raw)) return null;
  const digits = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function buildWhatsAppFallbackUrl(phone, message) {
  const normalized = normalizeWhatsAppPhone(phone);
  if (!normalized) return null;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`;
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

async function sendEvolutionText({ phone, message, env = process.env, fetchImpl = global.fetch }) {
  const normalizedPhone = normalizeWhatsAppPhone(phone);
  const fallbackUrl = buildWhatsAppFallbackUrl(normalizedPhone || phone, message);
  if (!normalizedPhone) return { sent: false, fallbackUrl: null, ambiguous: false, reason: 'A valid WhatsApp phone number is not available.' };
  const config = getEvolutionConfig(env);
  if (!config) return { sent: false, fallbackUrl, ambiguous: false, reason: 'Evolution outbound API is not fully configured.' };
  if (typeof fetchImpl !== 'function') return { sent: false, fallbackUrl, ambiguous: false, reason: 'Server HTTP client is unavailable.' };

  try {
    const response = await fetchImpl(
      `${config.baseUrl}/message/sendText/${encodeURIComponent(config.instance)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: config.apiKey },
        body: JSON.stringify({ number: normalizedPhone, text: message, linkPreview: false }),
        signal: AbortSignal.timeout(15000)
      }
    );
    if (!response.ok) {
      if (response.status >= 500) return { sent: false, fallbackUrl: null, ambiguous: true, reason: `Evolution API returned HTTP ${response.status}.` };
      return { sent: false, fallbackUrl, ambiguous: false, reason: `Evolution API rejected the reply (HTTP ${response.status}).` };
    }
    const payload = await response.json().catch(() => ({}));
    const providerMessageId = payload?.key?.id || payload?.message?.key?.id || payload?.data?.key?.id || null;
    return { sent: true, providerMessageId };
  } catch (error) {
    return { sent: false, fallbackUrl: null, ambiguous: true, reason: error?.name === 'TimeoutError' ? 'Evolution API request timed out; delivery is uncertain.' : 'Evolution API connection failed; delivery is uncertain.' };
  }
}

function installWhatsAppReply(app, db, requireRole, writeAudit, options = {}) {
  const sendText = options.sendText || sendEvolutionText;
  ensureReplyLockSchema(db);
  installReplyLockRoutes(app, db, requireRole);
  const notifyAlarmDismissal = options.notifyAlarmDismissal || (() => Promise.resolve());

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
      ON whatsapp_reply_messages(enquiry_id, id DESC);
    CREATE TABLE IF NOT EXISTS whatsapp_reply_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key TEXT NOT NULL UNIQUE,
      enquiry_id INTEGER NOT NULL,
      staff_id INTEGER NOT NULL,
      request_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('sending', 'sent', 'handoff', 'failed', 'outcome_unknown')),
      fallback_url TEXT,
      provider_message_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_reply_active_lock
      ON whatsapp_reply_attempts(enquiry_id)
      WHERE state IN ('sending', 'outcome_unknown');
    CREATE TABLE IF NOT EXISTS resolved_enquiries (
      archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_enquiry_id INTEGER NOT NULL,
      original_message TEXT NOT NULL,
      source TEXT NOT NULL,
      received_at TEXT NOT NULL,
      guest_name TEXT,
      guest_phone TEXT,
      guest_jid TEXT,
      inbound_message_id TEXT,
      reply_text TEXT NOT NULL,
      replying_staff_id INTEGER,
      replying_staff_username TEXT NOT NULL,
      reply_at TEXT NOT NULL,
      resolution_at TEXT NOT NULL,
      resolved_by_username TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_resolved_enquiries_original
      ON resolved_enquiries(original_enquiry_id, archive_id DESC);
    CREATE TABLE IF NOT EXISTS resolved_enquiry_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      archive_id INTEGER NOT NULL REFERENCES resolved_enquiries(archive_id) ON DELETE CASCADE,
      staff_id INTEGER,
      staff_username TEXT NOT NULL,
      message TEXT NOT NULL,
      delivery_status TEXT NOT NULL,
      delivery_provider TEXT NOT NULL,
      provider_message_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_resolved_enquiry_replies_archive
      ON resolved_enquiry_replies(archive_id, id);
  `);
  const archiveColumns = new Set(db.prepare('PRAGMA table_info(resolved_enquiries)').all().map(row => row.name));
  for (const [column, definition] of [['client_id','TEXT'],['whatsapp_message_timestamp','INTEGER'],['whatsapp_message_at','TEXT'],['whatsapp_message_at_harare','TEXT']]) {
    if (!archiveColumns.has(column)) db.exec(`ALTER TABLE resolved_enquiries ADD COLUMN ${column} ${definition}`);
  }

  app.post(
    '/api/staff/enquiries/:id/reply',
    requireRole('developer', 'administrator', 'reception'),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const id = Number(req.params.id);
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
      if (!message || message.length > 4000) return res.status(400).json({ success: false, error: 'Reply must contain 1 to 4000 characters.' });

      const suppliedKey = req.get?.('Idempotency-Key') || req.body?.request_key;
      const idempotencyKey = suppliedKey == null || suppliedKey === '' ? crypto.randomUUID() : String(suppliedKey);
      if (!/^[A-Za-z0-9._:-]{8,200}$/.test(idempotencyKey)) return res.status(400).json({ success: false, error: 'Invalid idempotency key.' });
      const requestHash = crypto.createHash('sha256').update(`${id}\0${message}`).digest('hex');

      try {
        const existingAttempt = db.prepare('SELECT * FROM whatsapp_reply_attempts WHERE idempotency_key = ?').get(idempotencyKey);
        if (existingAttempt) {
          if (existingAttempt.request_hash !== requestHash || Number(existingAttempt.staff_id) !== Number(req.session.staff.id)) {
            return res.status(409).json({ success: false, error: 'Idempotency key was already used for a different request.' });
          }
          if (existingAttempt.state === 'sent') {
            const archive = db.prepare('SELECT archive_id, resolution_at FROM resolved_enquiries WHERE idempotency_key = ?').get(idempotencyKey);
            return res.json({ success: true, sent: true, delivery: 'evolution_api', status: 'resolved', archive_id: archive?.archive_id, resolved_at: archive?.resolution_at, duplicate: true });
          }
          if (existingAttempt.state === 'outcome_unknown' || existingAttempt.state === 'sending') {
            return res.status(409).json({ success: false, error: 'A reply attempt is already in progress or has an uncertain outcome. Reconcile the WhatsApp conversation before retrying.', code: 'REPLY_IN_PROGRESS' });
          }
          if (existingAttempt.state === 'handoff') {
            return res.json({ success: true, sent: false, delivery: 'whatsapp_app_fallback', fallback_url: existingAttempt.fallback_url, message: 'This reply was handed off to WhatsApp. Review it and tap Send; it has not been recorded as delivered.' });
          }
          return res.status(409).json({ success: false, error: 'This idempotency key has already been used. Use a new key for a deliberate retry.' });
        }

        const enquiry = db.prepare('SELECT id, message, status, source, created_at, sender_name, sender_phone, sender_jid FROM enquiries WHERE id = ?').get(id);
        if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
        const replyableSource = enquiry.source === 'whatsapp_business' ||
          (enquiry.source === 'website' && Boolean(normalizeWhatsAppPhone(enquiry.sender_phone || '')));
        if (!replyableSource) return res.status(422).json({ success: false, error: 'Replies require a WhatsApp enquiry or a website enquiry with a valid guest phone number.' });
        if (enquiry.status === 'resolved') return res.status(409).json({ success: false, error: 'This enquiry is already resolved.' });
        const phone = normalizeWhatsAppPhone(enquiry.sender_phone || '');
        if (!phone) return res.status(422).json({ success: false, error: 'This enquiry has no valid WhatsApp phone number. The reply cannot be addressed.' });

        const claim = db.transaction(() => {
          const activeLock = getActiveReplyLock(db, id);
          const suppliedLockToken = typeof req.body?.lock_token === 'string' ? req.body.lock_token : '';
          const suppliedDeviceId = typeof req.body?.device_id === 'string' ? req.body.device_id : '';
          if (activeLock && !(Number(activeLock.staff_id) === Number(req.session.staff.id) &&
              activeLock.device_id === suppliedDeviceId && activeLock.lock_token === suppliedLockToken)) {
            return { blocked: true, locked_by_username: activeLock.staff_username || 'Another staff member', expires_at: activeLock.expires_at };
          }
          try {
            db.prepare(`INSERT INTO whatsapp_reply_attempts(idempotency_key,enquiry_id,staff_id,request_hash,state) VALUES(?,?,?,?, 'sending')`)
              .run(idempotencyKey, id, req.session.staff.id, requestHash);
          } catch (error) {
            if (String(error.code || '').includes('SQLITE_CONSTRAINT') || /UNIQUE constraint failed/i.test(error.message || '')) return { inProgress: true };
            throw error;
          }
          if (activeLock) db.prepare('DELETE FROM enquiry_reply_locks WHERE enquiry_id=? AND lock_token=?').run(id, activeLock.lock_token);
          return { claimed: true };
        }).immediate();
        if (claim.blocked) return res.status(409).json({ success: false, error: 'Another staff member is currently composing a reply.', code: 'REPLY_LOCKED', locked_by_username: claim.locked_by_username, expires_at: claim.expires_at });
        if (claim.inProgress) return res.status(409).json({ success: false, error: 'Another staff member is already replying to this enquiry.', code: 'REPLY_IN_PROGRESS' });

        const delivery = await sendText({ phone, message });
        if (delivery.ambiguous) {
          db.prepare(`UPDATE whatsapp_reply_attempts SET state='outcome_unknown', updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=?`).run(idempotencyKey);
          return res.status(502).json({ success: false, error: 'WhatsApp delivery outcome is uncertain. Check the WhatsApp conversation before retrying.', code: 'OUTCOME_UNKNOWN' });
        }
        if (!delivery.sent) {
          if (delivery.fallbackUrl) {
            db.prepare(`INSERT INTO whatsapp_reply_messages(enquiry_id,staff_id,staff_username,message,delivery_status,delivery_provider)
              VALUES(?,?,?,?,'handoff','whatsapp_app_fallback')`)
              .run(id, req.session.staff.id, req.session.staff.username, message);
            db.prepare(`UPDATE whatsapp_reply_attempts SET state='handoff', fallback_url=?, updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=?`)
              .run(delivery.fallbackUrl, idempotencyKey);
            writeAudit(req.session.staff.id, 'enquiry.whatsapp_reply_handoff', 'enquiry', id, { channel: 'whatsapp_app_fallback', message_length: message.length });
            return res.json({ success: true, sent: false, delivery: 'whatsapp_app_fallback', fallback_url: delivery.fallbackUrl, message: 'Evolution delivery was unavailable. Continue in WhatsApp and tap Send; this handoff is not recorded as a successful reply.' });
          }
          db.prepare(`UPDATE whatsapp_reply_attempts SET state='failed', updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=?`).run(idempotencyKey);
          return res.status(422).json({ success: false, error: delivery.reason || 'No valid WhatsApp contact is available.' });
        }

        let archive;
        let affectedDeviceIds = [];
        try {
          const finalize = db.transaction(() => {
            const current = db.prepare('SELECT id, message, source, created_at, sender_name, sender_phone, sender_jid, client_id, whatsapp_message_timestamp, whatsapp_message_at, whatsapp_message_at_harare, status FROM enquiries WHERE id=?').get(id);
            if (!current) throw new Error('Enquiry disappeared after WhatsApp delivery.');
            const replyAt = db.prepare('SELECT CURRENT_TIMESTAMP AS value').get().value;
            const resolutionAt = replyAt;
            db.prepare(`INSERT INTO whatsapp_reply_messages
              (enquiry_id,staff_id,staff_username,message,delivery_status,delivery_provider,provider_message_id)
              VALUES(?,?,?,?,'sent','evolution_api',?)`)
              .run(id, req.session.staff.id, req.session.staff.username, message, delivery.providerMessageId || null);
            const pending = db.prepare('SELECT device_id FROM enquiry_alarms WHERE enquiry_id=? AND dismissed_at IS NULL ORDER BY device_id').all(id);
            affectedDeviceIds = pending.map(row => row.device_id);
            db.prepare(`UPDATE enquiries SET status='resolved', updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(id);
            for (const row of pending) {
              db.prepare(`UPDATE enquiry_alarms SET dismissed_at=CURRENT_TIMESTAMP, dismissed_by_staff_id=?, dismissed_by_username=?
                WHERE enquiry_id=? AND device_id=? AND dismissed_at IS NULL`)
                .run(req.session.staff.id, req.session.staff.username, id, row.device_id);
              writeAudit(req.session.staff.id, 'enquiry.alarm_dismissed', 'enquiry', id, { actor_username: req.session.staff.username, device_id: row.device_id, reason: 'resolved_by_whatsapp_reply' });
            }
            writeAudit(req.session.staff.id, 'enquiry.status_updated', 'enquiry', id, { actor_username: req.session.staff.username, from: current.status, to: 'resolved', reason: 'whatsapp_reply_sent' });
            const inbound = db.prepare('SELECT event_id FROM whatsapp_webhook_events WHERE enquiry_id=? ORDER BY received_at DESC LIMIT 1').get(id);
            const inboundMessageId = inbound?.event_id ? inbound.event_id.slice(inbound.event_id.indexOf(':') + 1) : null;
            const result = db.prepare(`INSERT INTO resolved_enquiries
              (original_enquiry_id,original_message,source,received_at,guest_name,guest_phone,guest_jid,inbound_message_id,
               reply_text,replying_staff_id,replying_staff_username,reply_at,resolution_at,resolved_by_username,idempotency_key,
               client_id,whatsapp_message_timestamp,whatsapp_message_at,whatsapp_message_at_harare)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
              .run(current.id,current.message,current.source,current.created_at,current.sender_name,current.sender_phone,current.sender_jid,
                inboundMessageId,message,req.session.staff.id,req.session.staff.username,replyAt,resolutionAt,req.session.staff.username,idempotencyKey,
                current.client_id,current.whatsapp_message_timestamp,current.whatsapp_message_at,current.whatsapp_message_at_harare);
            const archiveId = Number(result.lastInsertRowid);
            db.prepare(`INSERT INTO resolved_enquiry_replies(archive_id,staff_id,staff_username,message,delivery_status,delivery_provider,provider_message_id,created_at)
              SELECT ?,staff_id,staff_username,message,delivery_status,delivery_provider,provider_message_id,created_at
              FROM whatsapp_reply_messages WHERE enquiry_id=? ORDER BY id`).run(archiveId,id);
            db.prepare(`UPDATE whatsapp_reply_attempts SET state='sent',provider_message_id=?,updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=?`)
              .run(delivery.providerMessageId || null,idempotencyKey);
            return { archive_id: archiveId, resolved_at: resolutionAt };
          });
          archive = finalize.immediate();
        } catch (finalizeError) {
          console.error('[WhatsApp reply] Delivery succeeded but local finalization failed:', finalizeError.message);
          try { db.prepare(`UPDATE whatsapp_reply_attempts SET state='outcome_unknown',updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=?`).run(idempotencyKey); } catch {}
          return res.status(503).json({ success: false, error: 'WhatsApp may have delivered the reply, but local recording failed. Reconcile before retrying.', code: 'OUTCOME_UNKNOWN' });
        }

        if (affectedDeviceIds.length) {
          Promise.resolve(notifyAlarmDismissal(id, affectedDeviceIds, 'resolved')).catch(error =>
            console.error('[FCM] Resolved enquiry alarm-stop delivery failed:', error.code || error.message)
          );
        }
        try { writeAudit(req.session.staff.id, 'enquiry.whatsapp_reply_sent', 'enquiry', id, { channel: 'evolution_api', message_length: message.length, archive_id: archive.archive_id }); }
        catch (error) { console.error('[WhatsApp reply] Post-finalization audit write failed:', error.message); }
        return res.json({ success: true, sent: true, delivery: 'evolution_api', status: 'resolved', archive_id: archive.archive_id, resolved_at: archive.resolved_at });
      } catch (error) {
        console.error('[WhatsApp reply] Failed:', error.code || error.message);
        return res.status(500).json({ success: false, error: 'Unable to process this WhatsApp reply.' });
      }
    }
  );
}

module.exports = { normalizeWhatsAppPhone, buildWhatsAppFallbackUrl, getEvolutionConfig, sendEvolutionText, installWhatsAppReply };
