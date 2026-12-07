'use strict';

const { isEnquiryReplyClosed } = require('./reply-eligibility');
const { normalizeE164Phone, toWhatsAppDigits } = require('./phone-normalization');

function normalizeWhatsAppPhone(value) {
  return toWhatsAppDigits(value);
}

function buildWhatsAppFallbackUrl(phone, message) {
  const normalized = normalizeWhatsAppPhone(phone);
  if (!normalized) return null;
  return 'https://wa.me/' + normalized + '?text=' + encodeURIComponent(message);
}

function getEvolutionConfig(env = process.env, requestedInstance = null) {
  const baseUrl = String(env.EVOLUTION_API_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env.EVOLUTION_API_KEY || '').trim();
  const configuredInstances = [...new Set([
    ...String(env.EVOLUTION_INSTANCES || '').split(','),
    String(env.EVOLUTION_INSTANCE || '')
  ].map(value => value.trim()).filter(Boolean))];
  const legacyDefault = String(env.EVOLUTION_INSTANCE || '').trim();
  const defaultInstance = legacyDefault || configuredInstances[0] || '';
  const wantedInstance = String(requestedInstance || defaultInstance).trim();
  if (!baseUrl || !apiKey || !wantedInstance) return null;
  // A WhatsApp-origin reply must never silently fall back to another linked account.
  if (requestedInstance && (!configuredInstances.length || !configuredInstances.includes(wantedInstance))) return null;
  if (configuredInstances.length && !configuredInstances.includes(wantedInstance)) return null;
  let parsed;
  try { parsed = new URL(baseUrl); } catch { return null; }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) return null;
  return { baseUrl, apiKey, instance: wantedInstance };
}

async function sendEvolutionText({ phone, message, instance = null, env = process.env, fetchImpl = global.fetch }) {
  const normalizedPhone = normalizeWhatsAppPhone(phone);
  const fallbackUrl = buildWhatsAppFallbackUrl(phone, message);
  if (!normalizedPhone || !fallbackUrl) {
    return { sent: false, fallbackUrl: null, reason: 'A valid international WhatsApp phone number is not available.' };
  }
  const config = getEvolutionConfig(env, instance);
  if (!config) return { sent: false, fallbackUrl, reason: 'Evolution outbound API is not fully configured for the receiving WhatsApp account.' };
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
      const enquiry = db.prepare('SELECT id, source, sender_phone, status, whatsapp_instance FROM enquiries WHERE id = ?').get(id);
      if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
      const phone = normalizeE164Phone(enquiry.sender_phone || '');
      const isWebsiteContact = enquiry.source === 'website' && Boolean(phone);
      const isWhatsAppBusiness = enquiry.source === 'whatsapp_business';
      if (!isWebsiteContact && !isWhatsAppBusiness) {
        return res.status(422).json({ success: false, error: 'This enquiry does not have a valid WhatsApp reply destination.' });
      }
      if (!phone) return res.status(422).json({ success: false, error: 'This enquiry has no valid international WhatsApp phone number.' });
      if (enquiry.status === 'resolved' || isEnquiryReplyClosed(db, id)) {
        return res.status(409).json({ success: false, error: 'This enquiry has already been replied to or resolved. Further replies are closed.', code: 'ENQUIRY_REPLY_CLOSED' });
      }
      if (isWhatsAppBusiness && !String(enquiry.whatsapp_instance || '').trim()) {
        return res.status(503).json({ success: false, sent: false, code: 'WHATSAPP_RECEIVING_INSTANCE_MISSING', error: 'The receiving WhatsApp account was not saved with this enquiry. No reply was sent.' });
      }

      // For WhatsApp-origin enquiries, send through the same Baileys instance that
      // received the guest message. Website enquiries retain the legacy default.
      const delivery = await sendText({
        phone,
        message,
        instance: isWhatsAppBusiness ? (enquiry.whatsapp_instance || null) : null
      });
      if (delivery.sent) {
        try {
          writeAudit(req.session.staff.id, 'enquiry.whatsapp_reply_sent', 'enquiry', id, {
            actor_username: req.session.staff.username, channel: 'evolution_api', message_length: message.length, reply_text: message
          });
        } catch (auditError) { console.error('[WhatsApp reply] Audit write failed:', auditError.message); }
        return res.json({ success: true, sent: true, delivery: 'evolution_api' });
      }

      // API-linked WhatsApp enquiries must stay inside the Android reception app.
      // Do not hand them off to wa.me; leave the enquiry open and the draft intact.
      if (isWhatsAppBusiness) {
        return res.status(502).json({
          success: false,
          sent: false,
          code: 'WHATSAPP_DIRECT_DELIVERY_UNAVAILABLE',
          error: delivery.reason || 'The receiving WhatsApp account could not send this reply. No message was sent; your enquiry remains open.'
        });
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
