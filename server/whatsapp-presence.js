'use strict';

const { normalizeE164Phone, toWhatsAppDigits } = require('./phone-normalization');

function getEvolutionPresenceConfig(env = process.env) {
  const baseUrl = String(env.EVOLUTION_API_URL || '').trim().replace(/\\/+$/, '');
  const apiKey = String(env.EVOLUTION_API_KEY || '').trim();
  const instance = String(env.EVOLUTION_INSTANCE || '').trim();
  if (!baseUrl || !apiKey || !instance) return null;
  let parsed;
  try { parsed = new URL(baseUrl); } catch { return null; }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) return null;
  return { baseUrl, apiKey, instance };
}

async function sendEvolutionPresence({ phone, presence, env = process.env, fetchImpl = global.fetch }) {
  if (!['composing', 'paused'].includes(presence)) return { success: false, reason: 'Unsupported presence state.' };
  const number = toWhatsAppDigits(normalizeE164Phone(phone));
  if (!number) return { success: false, reason: 'No valid WhatsApp destination.' };
  const config = getEvolutionPresenceConfig(env);
  if (!config || typeof fetchImpl !== 'function') return { success: false, reason: 'Evolution presence is not configured.' };
  try {
    const response = await fetchImpl(
      config.baseUrl + '/chat/sendPresence/' + encodeURIComponent(config.instance),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: config.apiKey },
        body: JSON.stringify({ number, options: { presence } }),
        signal: AbortSignal.timeout(5000)
      }
    );
    if (!response.ok) return { success: false, reason: 'Evolution API returned HTTP ' + response.status + '.' };
    return { success: true };
  } catch (error) {
    return { success: false, reason: error?.name === 'TimeoutError' ? 'Evolution presence timed out.' : 'Evolution presence is unavailable.' };
  }
}

function installWhatsAppPresence(app, db, requireRole, sendPresence = sendEvolutionPresence) {
  app.post('/api/staff/enquiries/:id/presence', requireRole('developer', 'administrator', 'reception'), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.params.id);
    const presence = String(req.body?.presence || '');
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
    if (!['composing', 'paused'].includes(presence)) return res.status(400).json({ success: false, error: 'Presence must be composing or paused.' });
    try {
      const enquiry = db.prepare('SELECT id, source, sender_phone, status FROM enquiries WHERE id=?').get(id);
      if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
      const phone = normalizeE164Phone(enquiry.sender_phone || '');
      if (!phone || !['whatsapp_business', 'website'].includes(enquiry.source)) {
        return res.status(422).json({ success: false, error: 'This enquiry has no valid WhatsApp reply destination.' });
      }
      // Presence is a best-effort hint only. It must never block or change reply delivery.
      const result = await sendPresence({ phone, presence });
      return res.json({ success: Boolean(result?.success), delivery: result?.success ? 'evolution_presence' : 'unavailable' });
    } catch (error) {
      console.error('[WhatsApp presence] Failed:', error.code || error.message);
      return res.json({ success: false, delivery: 'unavailable' });
    }
  });
}

module.exports = { getEvolutionPresenceConfig, sendEvolutionPresence, installWhatsAppPresence };
