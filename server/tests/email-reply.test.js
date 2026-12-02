'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validEmail, buildMailtoFallbackUrl, sendEmailReply } = require('../email-reply');

test('validates email destinations', () => {
  assert.equal(validEmail('guest@example.com'), true);
  assert.equal(validEmail('not-an-email'), false);
  assert.equal(validEmail('guest@example.com\r\nBcc:evil@example.com'), false);
});

test('does not claim email delivery when provider is unconfigured', async () => {
  const result = await sendEmailReply({ to: 'guest@example.com', message: 'Hello', env: {} });
  assert.equal(result.sent, false);
  assert.equal(result.configured, false);
});

test('builds a safe mailto draft when no server email provider is configured', async () => {
  const result = await sendEmailReply({ to: 'guest@example.com', message: 'Please call us & ask for reception.', env: {} });
  assert.equal(result.sent, false);
  assert.equal(result.configured, false);
  assert.match(result.fallbackUrl, /^mailto:guest%40example\.com\?/);
  assert.match(result.fallbackUrl, /Please%20call%20us/);
  assert.equal(buildMailtoFallbackUrl('bad-address', 'Hello'), null);
});

test('sends using stored recipient and reports provider acceptance', async () => {
  let request;
  const result = await sendEmailReply({
    to: 'guest@example.com',
    message: 'Thank you for contacting us.',
    env: { RESEND_API_KEY: 'test-key', RESEND_FROM_EMAIL: 'hotel@example.com' },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200 };
    }
  });
  assert.equal(result.sent, true);
  assert.equal(request.url, 'https://api.resend.com/emails');
  assert.deepEqual(JSON.parse(request.options.body).to, ['guest@example.com']);
  assert.match(request.options.headers.Authorization, /^Bearer /);
});
