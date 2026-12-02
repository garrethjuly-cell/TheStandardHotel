'use strict';

const { getActiveReplyLock, isRegisteredDevice } = require('./reply-locks');
const { normalizeE164Phone, toWhatsAppDigits } = require('./phone-normalization');

function normalizeWhatsAppPhone(value) {
  return toWhatsAppDigits(value);
}

function buildWhatsAppFallbackUrl(phone, message) {
  const normalized = normalizeWhatsAppPhone(phone);
  if (!normalized) return null;
  return 'https://wa.me/' + normalized + '?text=' + encodeURIComponent(message);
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
  const fallbackUrl = buildWhatsAppFallbackUrl(phone, message);
  if (!normalizedPhone || !fallbackUrl) {
    return { sent: false, fallbackUrl: null, reason: 'A valid international WhatsApp phone number is not available.' };
  }
  const config = getEvolutionConfig(env);
  if (!config) return { sent: false, fallbackUrl, reason: 'Evolution outbound API is not fully configured.' };
  if (typeof fetchImpl !== 'function') return { sent: false, fallbackUrl, reason: 'Server HTTP client is unavailable.' };

  try {
    const response = await fetchImpl(
      config.baseUrl + '/message/sendText/' + encodeURIComponent(config.instance),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: config.apiKey },
        body: JSON.stringify({ number: normalizedPhone, text: message, linkPreview: false }),
        signal: AbortSignal.timeout(15000)
      }
    );
    if (!response.ok) return { sent: false, fallbackUrl, reason: 'Evolution API returned HTTP ' + response.status + '.' };
    return { sent: true, fallbackUrl: null };
  } catch (error) {
    return { sent: false, fallbackUrl, reason: error?.name === 'TimeoutError' ? 'Evolution API request timed out.' : 'Evolution API could not be reached.' };
  }
}

function installWhatsAppReply(app, db, requireRole, writeAudit, sendText = sendEvolutionText) {
  app.post('/api/staff/enquiries/:id/reply', requireRole('developer', 'administrator', 'reception'), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.params.id);
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
    if (!message || message.length > 4000) return res.status(400).json({ success: false, error: 'Reply must contain 1 to 4000 characters.' });

    try {
      const enquiry = db.prepare('SELECT id, source, sender_phone FROM enquiries WHERE id = ?').get(id);
      if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
      const phone = normalizeE164Phone(enquiry.sender_phone || '');
      const isWebsiteContact = enquiry.source === 'website' && Boolean(phone);
      const isWhatsAppBusiness = enquiry.source === 'whatsapp_business';
      if (!isWebsiteContact && !isWhatsAppBusiness) {
        return res.status(422).json({ success: false, error: 'This enquiry does not have a valid WhatsApp reply destination.' });
      }
      if (!phone) return res.status(422).json({ success: false, error: 'This enquiry has no valid international WhatsApp phone number.' });

      // The staff website may reply without a device lock. Android sends both
      // lock fields for website and WhatsApp Business enquiries; when supplied,
      // validate them so a stale or foreign Android composer cannot bypass the lock.
      const lockToken = typeof req.body?.lock_token === 'string' ? req.body.lock_token : '';
      const deviceId = typeof req.body?.device_id === 'string' ? req.body.device_id : '';
      const lockRequested = Boolean(lockToken || deviceId);
      const lockRequired = !isWebsiteContact || lockRequested;
      if (lockRequired) {
        if (!lockToken || !deviceId) return res.status(409).json({ success: false, error: 'Acquire the shared reply lock before sending.', code: 'REPLY_LOCK_REQUIRED' });
        if (!isRegisteredDevice(db, req.session.staff.id, deviceId)) return res.status(403).json({ success: false, error: 'This device is not registered to your active staff account.', code: 'DEVICE_NOT_REGISTERED' });
        const activeLock = getActiveReplyLock(db, id, writeAudit);
        if (!activeLock || Number(activeLock.staff_id) !== Number(req.session.staff.id) || activeLock.lock_token !== lockToken) {
          return res.status(409).json({ success: false, error: 'This device no longer owns the reply lock. Reopen the reply composer.', code: 'REPLY_LOCKED' });
        }
      }

      const delivery = await sendText({ phone, message });
      if (delivery.sent) {
        if (lockRequired) {
          db.prepare('DELETE FROM enquiry_reply_locks WHERE enquiry_id=? AND staff_id=? AND lock_token=?').run(id, req.session.staff.id, lockToken);
          if (typeof writeAudit === 'function') writeAudit(req.session.staff.id, 'enquiry.reply_typing_finished', 'enquiry', id, { actor_username: req.session.staff.username, delivery: 'evolution_api' });
        }
        try {
          writeAudit(req.session.staff.id, 'enquiry.whatsapp_reply_sent', 'enquiry', id, {
            actor_username: req.session.staff.username, channel: 'evolution_api', message_length: message.length, reply_text: message
          });
        } catch (auditError) { console.error('[WhatsApp reply] Audit write failed:', auditError.message); }
        return res.json({ success: true, sent: true, delivery: 'evolution_api' });
      }

      if (lockRequired) {
        db.prepare('DELETE FROM enquiry_reply_locks WHERE enquiry_id=? AND staff_id=? AND lock_token=?').run(id, req.session.staff.id, lockToken);
        if (typeof writeAudit === 'function') writeAudit(req.session.staff.id, 'enquiry.reply_typing_stopped', 'enquiry', id, { actor_username: req.session.staff.username, reason: 'delivery_not_confirmed' });
      }
      if (!delivery.fallbackUrl) return res.status(422).json({ success: false, error: delivery.reason || 'No valid WhatsApp contact is available.' });
      try {
        writeAudit(req.session.staff.id, 'enquiry.whatsapp_reply_handoff', 'enquiry', id, { channel: 'whatsapp_app_fallback', message_length: message.length });
      } catch (auditError) { console.error('[WhatsApp reply] Audit write failed:', auditError.message); }
      return res.json({ success: true, sent: false, delivery: 'whatsapp_app_fallback', fallback_url: delivery.fallbackUrl, message: 'Evolution delivery was unavailable. Continue in WhatsApp and tap Send.' });
    } catch (error) {
      console.error('[WhatsApp reply] Failed:', error.code || error.message);
      return res.status(500).json({ success: false, error: 'Unable to process this WhatsApp reply.' });
    }
  });
}

module.exports = { normalizeWhatsAppPhone, normalizeE164Phone, buildWhatsAppFallbackUrl, getEvolutionConfig, sendEvolutionText, installWhatsAppReply };
