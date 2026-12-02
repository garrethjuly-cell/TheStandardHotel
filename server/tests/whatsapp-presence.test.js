'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sendEvolutionPresence, installWhatsAppPresence } = require('../whatsapp-presence');

test('presence sends only a normalized saved recipient through Evolution', async () => {
  let request;
  const result = await sendEvolutionPresence({
    phone: '+263 77 123 4567',
    presence: 'composing',
    env: { EVOLUTION_API_URL: 'https://evolution.example/', EVOLUTION_API_KEY: 'secret', EVOLUTION_INSTANCE: 'hotel reception' },
    fetchImpl: async (url, options) => { request = { url, options }; return { ok: true }; }
  });
  assert.equal(result.success, true);
  assert.equal(request.url, 'https://evolution.example/chat/sendPresence/hotel%20reception');
  assert.deepEqual(JSON.parse(request.options.body), { number: '263771234567', options: { presence: 'composing' } });
  assert.equal(request.options.headers.apikey, 'secret');
});

test('presence fails softly when Evolution is not configured or unavailable', async () => {
  const missing = await sendEvolutionPresence({ phone: '+263771234567', presence: 'paused', env: {} });
  assert.equal(missing.success, false);
  const failed = await sendEvolutionPresence({
    phone: '+263771234567', presence: 'paused',
    env: { EVOLUTION_API_URL: 'https://evolution.example', EVOLUTION_API_KEY: 'key', EVOLUTION_INSTANCE: 'hotel' },
    fetchImpl: async () => ({ ok: false, status: 503 })
  });
  assert.equal(failed.success, false);
});

test('presence route validates enquiry, role-gated source and state, then returns soft failure', async () => {
  const routes = {};
  const app = { post: (path, ...handlers) => { routes[path] = handlers.at(-1); } };
  const db = { prepare: () => ({ get: id => id === 1 ? { id: 1, source: 'website', sender_phone: '+263771234567' } : null }) };
  installWhatsAppPresence(app, db, () => () => {}, async () => ({ success: false }));
  const response = () => ({ code: 200, body: null, status(code) { this.code = code; return this; }, set() { return this; }, json(body) { this.body = body; return this; } });
  const good = response();
  await routes['/api/staff/enquiries/:id/presence']({ params: { id: '1' }, body: { presence: 'composing' } }, good);
  assert.equal(good.code, 200);
  assert.equal(good.body.success, false);
  const bad = response();
  await routes['/api/staff/enquiries/:id/presence']({ params: { id: '1' }, body: { presence: 'recording' } }, bad);
  assert.equal(bad.code, 400);
  const missing = response();
  await routes['/api/staff/enquiries/:id/presence']({ params: { id: '9' }, body: { presence: 'paused' } }, missing);
  assert.equal(missing.code, 404);
});
