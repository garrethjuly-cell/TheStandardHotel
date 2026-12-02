'use strict';

function normalizeE164Phone(value, defaultCountryCode = '263') {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || /@(lid|g\\.us|broadcast)$/i.test(raw)) return null;
  if (!/^[+0-9()\\s.-]+$/.test(raw)) return null;
  let digits = raw.replace(/\\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (raw.startsWith('+')) { /* already international */ }
  else if (digits.startsWith(defaultCountryCode)) { /* Zimbabwe international without + */ }
  else if (digits.startsWith('0') && digits.length === 10) digits = defaultCountryCode + digits.slice(1);
  else return null;
  if (digits.length < 11 || digits.length > 15) return null;
  if (digits.startsWith('0')) return null;
  return '+' + digits;
}

function toWhatsAppDigits(value) {
  const e164 = normalizeE164Phone(value);
  return e164 ? e164.slice(1) : null;
}

module.exports = { normalizeE164Phone, toWhatsAppDigits };
