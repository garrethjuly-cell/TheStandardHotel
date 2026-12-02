'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeE164Phone, toWhatsAppDigits } = require('../phone-normalization');

test('normalizes common Zimbabwe local mobile numbers', () => {
  assert.equal(normalizeE164Phone('077 123 4567'), '+263771234567');
  assert.equal(normalizeE164Phone('071-234-5678'), '+263712345678');
  assert.equal(normalizeE164Phone('(078) 123-4567'), '+263781234567');
});

test('preserves already international numbers', () => {
  assert.equal(normalizeE164Phone('+263 77 123 4567'), '+263771234567');
  assert.equal(normalizeE164Phone('263771234567'), '+263771234567');
  assert.equal(normalizeE164Phone('+447700900123'), '+447700900123');
  assert.equal(normalizeE164Phone('00447700900123'), '+447700900123');
});

test('produces WhatsApp digits without plus or punctuation', () => {
  assert.equal(toWhatsAppDigits('077 123 4567'), '263771234567');
  assert.equal(toWhatsAppDigits('+447700900123'), '447700900123');
});

test('rejects ambiguous and malformed values', () => {
  assert.equal(normalizeE164Phone('771234567'), null);
  assert.equal(normalizeE164Phone('12345'), null);
  assert.equal(normalizeE164Phone('077abc4567'), null);
  assert.equal(normalizeE164Phone(''), null);
  assert.equal(normalizeE164Phone('0771234567 ext 3'), null);
});
