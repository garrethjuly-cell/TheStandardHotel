'use strict';

const { isEnquiryReplyClosed } = require('./reply-eligibility');

function validEmail(value) {
  if (typeof value !== 'string') return false;
  const email = value.trim();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function buildMailtoFallbackUrl(to, message) {
  if (!validEmail(to)) return null;
  const subject = 'Re: Your enquiry to The Standard Hotel';
  return 'mailto:' + encodeURIComponent(to.trim()) +
    '?subject=' + encodeURIComponent(subject) +
    '&body=' + encodeURIComponent(message);
}

async function sendEmailReply({ to, message, env = process.env, fetchImpl = global.fetch }) {
  if (!validEmail(to)) return { sent: false, reason: 'This enquiry does not have a valid email address.' };
  const apiKey = String(env.RESEND_API_KEY || '').trim();
  const from = String(env.RESEND_FROM_EMAIL || '').trim();
  if (!apiKey || !validEmail(from)) return { sent: false, configured: false, fallbackUrl: buildMailtoFallbackUrl(to, message), reason: 'Email delivery is not configured. Open a mail app to send this reply, or configure RESEND_API_KEY and RESEND_FROM_EMAIL in Railway.' };
  if (typeof fetchImpl !== 'function') return { sent: false, reason: 'Server HTTP client is unavailable.' };
  try {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to.trim()],
        subject: 'Re: Your enquiry to The Standard Hotel',
        text: message,
        html: '<div style="font-family:Arial,sans-serif;white-space:pre-wrap">' + escapeHtml(message) + '</div>'
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) return { sent: false, reason: 'Email provider returned HTTP ' + response.status + '.' };
    return { sent: true };
  } catch (error) {
    return { sent: false, reason: error?.name === 'TimeoutError' ? 'Email provider request timed out.' : 'Email provider could not be reached.' };
  }
}

function installEmailReply(app, db, requireRole, writeAudit, sendEmail = sendEmailReply) {
  app.post('/api/staff/enquiries/:id/email-reply', requireRole('developer', 'administrator', 'reception'), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.params.id);
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
    if (!message || message.length > 4000) return res.status(400).json({ success: false, error: 'Reply must contain 1 to 4000 characters.' });
    try {
      const enquiry = db.prepare('SELECT id, source, sender_email, status FROM enquiries WHERE id = ?').get(id);
      if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
      if (enquiry.source !== 'website' || !validEmail(enquiry.sender_email)) {
        return res.status(422).json({ success: false, error: 'This enquiry has no valid guest email address.' });
      }
      if (enquiry.status === 'resolved' || isEnquiryReplyClosed(db, id)) {
        return res.status(409).json({ success: false, error: 'This enquiry has already been replied to or resolved. Further replies are closed.', code: 'ENQUIRY_REPLY_CLOSED' });
      }
      const delivery = await sendEmail({ to: enquiry.sender_email, message });
      if (!delivery.sent) {
        if (delivery.configured === false && delivery.fallbackUrl) {
          try { writeAudit(req.session.staff.id, 'enquiry.email_reply_handoff', 'enquiry', id, { actor_username: req.session.staff.username, channel: 'mailto_fallback', message_length: message.length }); }
          catch (auditError) { console.error('[Email reply] Handoff audit failed:', auditError.message); }
          return res.json({ success: true, sent: false, delivery: 'mailto_fallback', fallback_url: delivery.fallbackUrl, message: 'Email app opened with a draft. Review it and tap Send; it has not been sent yet.' });
        }
        return res.status(502).json({ success: false, error: delivery.reason || 'Email delivery was not confirmed.' });
      }
      try {
        writeAudit(req.session.staff.id, 'enquiry.email_reply_sent', 'enquiry', id, {
          actor_username: req.session.staff.username, channel: 'resend', message_length: message.length, reply_text: message
        });
      } catch (auditError) { console.error('[Email reply] Audit write failed:', auditError.message); }
      return res.json({ success: true, sent: true, delivery: 'resend' });
    } catch (error) {
      console.error('[Email reply] Failed:', error.code || error.message);
      return res.status(502).json({ success: false, error: 'Unable to send this email reply.' });
    }
  });
}

module.exports = { validEmail, buildMailtoFallbackUrl, sendEmailReply, installEmailReply };
