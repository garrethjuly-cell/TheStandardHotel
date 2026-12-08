'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractMessage } = require('../whatsapp-webhook');

test('hotel-phone messages are parsed as outgoing only when explicitly enabled', () => {
  const payload = {
    key: {
      id: 'hotel-phone-reply-1',
      fromMe: true,
      remoteJid: '263771234567@s.whatsapp.net',
      senderPn: '263712223333@s.whatsapp.net'
    },
    messageTimestamp: 1796688600,
    message: { conversation: 'Your booking is confirmed.' }
  };
  assert.equal(extractMessage(payload), null);
  const parsed = extractMessage(payload, null, true);
  assert.equal(parsed.direction, 'outgoing');
  assert.equal(parsed.senderPhone, '+263771234567');
  assert.equal(parsed.message, 'Your booking is confirmed.');
  assert.equal(parsed.timestamp, 1796688600);
});
