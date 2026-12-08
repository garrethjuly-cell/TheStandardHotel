'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEvolutionConfig, sendEvolutionText, installWhatsAppReply } = require('../whatsapp-reply');

test('Evolution configuration selects only the receiving allowlisted instance', () => {
  const env = {
    EVOLUTION_API_URL: 'https://evolution.example.test',
    EVOLUTION_API_KEY: 'test-key',
    EVOLUTION_INSTANCE: 'main-account',
    EVOLUTION_INSTANCES: 'main-account,business-account'
  };
  assert.equal(getEvolutionConfig(env, 'business-account').instance, 'business-account');
  assert.equal(getEvolutionConfig(env, 'main-account').instance, 'main-account');
  assert.equal(getEvolutionConfig(env, 'unconfigured-account'), null);
  assert.equal(getEvolutionConfig({ ...env, EVOLUTION_INSTANCES: '' }, null).instance, 'main-account');
});

test('direct Evolution send uses the exact instance saved on the enquiry', async () => {
  let requestedUrl = null;
  let requestedBody = null;
  const result = await sendEvolutionText({
    phone: '+263771234567',
    message: 'Thank you for contacting us.',
    instance: 'business-account',
    env: {
      EVOLUTION_API_URL: 'https://evolution.example.test/',
      EVOLUTION_API_KEY: 'test-key',
      EVOLUTION_INSTANCE: 'main-account',
      EVOLUTION_INSTANCES: 'main-account,business-account'
    },
    fetchImpl: async (url, options) => {
      requestedUrl = url;
      requestedBody = JSON.parse(options.body);
      return { ok: true, status: 200 };
    }
  });
  assert.equal(result.sent, true);
  assert.equal(requestedUrl, 'https://evolution.example.test/message/sendText/business-account');
  assert.equal(requestedBody.number, '263771234567');
  assert.equal(requestedBody.text, 'Thank you for contacting us.');
});

function makeReplyRoute({ delivery, expectedInstance, source = 'whatsapp_business' }) {
  let handlers = null;
  const app = { post: (path, ...items) => { if (path === '/api/staff/enquiries/:id/reply') handlers = items; } };
  const db = {
    prepare(sql) {
      if (sql.includes('SELECT e.status')) {
        return { get: () => ({ status: 'new', has_confirmed_reply: 0 }) };
      }
      if (sql.includes('SELECT id, source, sender_phone')) {
        return { get: () => ({ id: 9, source: 'whatsapp_business', sender_phone: '+263771234567', status: 'new', whatsapp_instance: expectedInstance }) };
      }
      throw new Error('Unexpected SQL in reply route test: ' + sql);
    }
  };
  let sent = null;
  installWhatsAppReply(app, db, () => (_req, _res, next) => next(), () => {}, async args => {
    sent = args;
    return delivery;
  });
  return { getSent: () => sent, handlers };
}

test('WhatsApp reply route uses the stored receiving instance', async () => {
  const route = makeReplyRoute({ delivery: { sent: true }, expectedInstance: 'business-account' });
  const req = { params: { id: '9' }, body: { message: 'Hello guest' }, session: { staff: { id: 2, username: 'reception' } } };
  const res = { code: 200, payload: null, set() { return this; }, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; return this; } };
  await route.handlers[1](req, res);
  assert.equal(res.payload.sent, true);
  assert.equal(route.getSent().instance, 'business-account');
});

test('WhatsApp direct-send failure does not hand off to the WhatsApp app', async () => {
  const route = makeReplyRoute({
    delivery: { sent: false, fallbackUrl: 'https://wa.me/263771234567?text=Hello', reason: 'API unavailable' },
    expectedInstance: 'business-account'
  });
  const req = { params: { id: '9' }, body: { message: 'Hello guest' }, session: { staff: { id: 2, username: 'reception' } } };
  const res = { code: 200, payload: null, set() { return this; }, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; return this; } };
  await route.handlers[1](req, res);
  assert.equal(res.code, 502);
  assert.equal(res.payload.code, 'WHATSAPP_DIRECT_DELIVERY_UNAVAILABLE');
  assert.equal(Object.hasOwn(res.payload, 'fallback_url'), false);
  assert.equal(route.getSent().instance, 'business-account');
});


test('requested WhatsApp instance is never inferred from an unrelated default', () => {
  assert.equal(getEvolutionConfig({
    EVOLUTION_API_URL: 'https://evolution.example.test',
    EVOLUTION_API_KEY: 'test-key',
    EVOLUTION_INSTANCE: '',
    EVOLUTION_INSTANCES: ''
  }, 'business-account'), null);
});


test('WhatsApp-origin enquiry without its saved receiving instance is not sent via the default account', async () => {
  const route = makeReplyRoute({ delivery: { sent: true }, expectedInstance: null });
  const req = { params: { id: '9' }, body: { message: 'Hello guest' }, session: { staff: { id: 2, username: 'reception' } } };
  const res = { code: 200, payload: null, set() { return this; }, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; return this; } };
  await route.handlers[1](req, res);
  assert.equal(res.code, 503);
  assert.equal(res.payload.code, 'WHATSAPP_RECEIVING_INSTANCE_MISSING');
  assert.equal(route.getSent(), null);
});


test('legacy default instance remains allowed alongside a separate multi-instance allowlist', () => {
  const env = {
    EVOLUTION_API_URL: 'https://evolution.example.test',
    EVOLUTION_API_KEY: 'test-key',
    EVOLUTION_INSTANCE: 'legacy-default',
    EVOLUTION_INSTANCES: 'business-account,second-account'
  };
  assert.equal(getEvolutionConfig(env, 'legacy-default').instance, 'legacy-default');
  assert.equal(getEvolutionConfig(env, 'business-account').instance, 'business-account');
  assert.equal(getEvolutionConfig(env, 'second-account').instance, 'second-account');
  assert.equal(getEvolutionConfig(env, 'unknown-account'), null);
});


test('website enquiry reply uses the configured hotel default and never hands off to WhatsApp app', async () => {
  const route = makeReplyRoute({
    delivery: { sent: false, reason: 'Evolution API could not be reached.' },
    expectedInstance: null,
    source: 'website'
  });
  const req = { params: { id: '9' }, body: { message: 'Hello website guest' }, session: { staff: { id: 2, username: 'reception' } } };
  const res = { code: 200, payload: null, set() { return this; }, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; return this; } };
  await route.handlers[1](req, res);
  assert.equal(res.code, 502);
  assert.equal(res.payload.code, 'WHATSAPP_DIRECT_DELIVERY_UNAVAILABLE');
  assert.equal(Object.hasOwn(res.payload, 'fallback_url'), false);
  assert.equal(route.getSent().instance, null);
});
