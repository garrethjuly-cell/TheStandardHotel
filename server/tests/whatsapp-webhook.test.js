'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const crypto = require('crypto');
const { installWhatsAppWebhook, extractMessage, getWebhookRecords, isMetaWhatsAppWebhook, safeMetaSignature } = require('../whatsapp-webhook');

test('Evolution WhatsApp webhook authenticates, creates one enquiry/alarm, and deduplicates retries', async () => {
  const oldToken = process.env.EVOLUTION_WEBHOOK_TOKEN;
  const oldInstance = process.env.EVOLUTION_INSTANCE;
  process.env.EVOLUTION_WEBHOOK_TOKEN = 'test-only-evolution-token';
  process.env.EVOLUTION_INSTANCE = 'test-instance';
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'staff-a'),(2,'staff-b');`);
  let route;
  const app = { post: (path, ...handlers) => { if (path === '/webhook/whatsapp') route = handlers; } };
  const deliveries = [];
  installWhatsAppWebhook(app, db, async (tokens, enquiry) => { deliveries.push({ tokens, enquiry }); return { invalidTokens: [] }; }, () => {});
  db.prepare('INSERT INTO enquiry_devices(device_id,staff_id,fcm_token,active) VALUES(?,?,?,1)').run('device-android-0001', 1, 'token-a');
  db.prepare('INSERT INTO enquiry_devices(device_id,staff_id,fcm_token,active) VALUES(?,?,?,1)').run('device-android-0002', 2, 'token-b');
  const request = {
    get: name => name.toLowerCase() === 'authorization' ? 'Bearer test-only-evolution-token' : undefined,
    body: { event: 'messages.upsert', instance: 'test-instance', sender: '263771234567@s.whatsapp.net', data: { key: { id: 'event-1', fromMe: false, remoteJid: '123456789012345@lid' }, pushName: 'Guest', message: { conversation: 'Please reserve a room.' } } }
  };
  const invoke = async (req) => {
    const response = { code: 200, payload: null, status(code) { this.code = code; return this; }, set() { return this; }, json(value) { this.payload = value; return this; } };
    await route[2](req, response);
    return response;
  };
  try {
    assert.equal(route.length, 3, 'webhook has isolated JSON parser, parser error handler, and request handler');
    const first = await invoke(request);
    assert.equal(first.code, 200);
    assert.equal(first.payload.outcomes[0].accepted, true);
    assert.equal(first.payload.outcomes[0].duplicate, false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM enquiries WHERE source='whatsapp_business'").get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM enquiry_alarms').get().n, 2);
    const second = await invoke(request);
    assert.equal(second.payload.outcomes[0].duplicate, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM enquiries').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM enquiry_alarms').get().n, 2);
    assert.equal(deliveries.length, 1);
  } finally {
    db.close();
    if (oldToken === undefined) delete process.env.EVOLUTION_WEBHOOK_TOKEN; else process.env.EVOLUTION_WEBHOOK_TOKEN = oldToken;
    if (oldInstance === undefined) delete process.env.EVOLUTION_INSTANCE; else process.env.EVOLUTION_INSTANCE = oldInstance;
  }
});

test('incoming plain text extraction supports Evolution nested wrappers and sender aliases', () => {
  const parsed = extractMessage({
    key: { id: 'nested-1', fromMe: false, remoteJid: '123456789012345@lid', remoteJidAlt: '263771234567@s.whatsapp.net' },
    pushName: 'Guest',
    message: { ephemeralMessage: { message: { conversation: '  Hello hotel  ' } } }
  });
  assert.equal(parsed.message, 'Hello hotel');
  assert.equal(parsed.eventId, 'nested-1');
  assert.equal(parsed.senderPhone, '263771234567');
  assert.equal(parsed.senderName, 'Guest');
});

test('Evolution envelope sender supplies phone when message JID is a WhatsApp LID', () => {
  const parsed = extractMessage({
    key: { id: 'lid-envelope-1', fromMe: false, remoteJid: '123456789012345@lid' },
    pushName: 'Guest',
    message: { conversation: 'Please call me.' }
  }, '263771234567@s.whatsapp.net');
  assert.equal(parsed.message, 'Please call me.');
  assert.equal(parsed.senderPhone, '263771234567');
  assert.equal(parsed.senderName, 'Guest');
});

test('webhook record normalizer accepts object, array and nested messages forms', () => {
  const record = { key: { id: 'id' }, message: { conversation: 'Hi' } };
  assert.deepEqual(getWebhookRecords(record), [record]);
  assert.deepEqual(getWebhookRecords([record]), [record]);
  assert.deepEqual(getWebhookRecords({ messages: [record] }), [record]);
  assert.deepEqual(getWebhookRecords({ data: { messages: [record] } }), [record]);
});

test('outbound, group and non-text messages are not converted into enquiries', () => {
  assert.equal(extractMessage({ key: { id: 'out', fromMe: true, remoteJid: '263771234567@s.whatsapp.net' }, message: { conversation: 'sent by hotel' } }), null);
  assert.equal(extractMessage({ key: { id: 'group', fromMe: false, remoteJid: '123@g.us' }, message: { conversation: 'group text' } }), null);
  assert.equal(extractMessage({ key: { id: 'media', fromMe: false, remoteJid: '263771234567@s.whatsapp.net' }, message: { audioMessage: {} } }), null);
});


test('each distinct inbound message from a returning sender creates a separate enquiry', async () => {
  const oldToken = process.env.EVOLUTION_WEBHOOK_TOKEN;
  const oldInstance = process.env.EVOLUTION_INSTANCE;
  process.env.EVOLUTION_WEBHOOK_TOKEN = 'test-only-evolution-token';
  process.env.EVOLUTION_INSTANCE = '';
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'staff-a');`);
  let route;
  const app = { post: (path, ...handlers) => { if (path === '/webhook/whatsapp') route = handlers; }, get() {} };
  const deliveries = [];
  installWhatsAppWebhook(app, db, async (tokens, enquiry) => { deliveries.push(enquiry); return { invalidTokens: [] }; }, () => {});
  const invoke = async id => {
    const req = {
      get: name => name.toLowerCase() === 'authorization' ? 'Bearer test-only-evolution-token' : undefined,
      body: { event: 'messages.upsert', instance: 'main-account', data: {
        key: { id, fromMe: false, remoteJid: '263771234567@s.whatsapp.net' },
        pushName: 'Returning Guest', message: { conversation: 'Another booking enquiry' }
      } }
    };
    const res = { code: 200, payload: null, status(code) { this.code = code; return this; }, set() { return this; }, json(value) { this.payload = value; return this; } };
    await route[2](req, res);
    return res;
  };
  try {
    const first = await invoke('unique-message-1');
    const second = await invoke('unique-message-2');
    const retry = await invoke('unique-message-2');
    assert.equal(first.payload.outcomes[0].duplicate, false);
    assert.equal(second.payload.outcomes[0].duplicate, false);
    assert.equal(retry.payload.outcomes[0].duplicate, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM enquiries WHERE source='whatsapp_business'").get().n, 2);
    assert.equal(deliveries.length, 2);
  } finally {
    db.close();
    if (oldToken === undefined) delete process.env.EVOLUTION_WEBHOOK_TOKEN; else process.env.EVOLUTION_WEBHOOK_TOKEN = oldToken;
    if (oldInstance === undefined) delete process.env.EVOLUTION_INSTANCE; else process.env.EVOLUTION_INSTANCE = oldInstance;
  }
});

test('Meta WhatsApp Cloud API messages are normalized as individual enquiries', () => {
  const body = {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      contacts: [{ wa_id: '263771234567', profile: { name: 'Returning Guest' } }],
      messages: [
        { id: 'wamid-one', from: '263771234567', type: 'text', text: { body: 'First enquiry' } },
        { id: 'wamid-two', from: '263771234567', type: 'text', text: { body: 'Second enquiry' } }
      ]
    } }] }]
  };
  assert.equal(isMetaWhatsAppWebhook(body), true);
  const records = getWebhookRecords(body);
  assert.equal(records.length, 2);
  assert.equal(records[0].key.id, 'wamid-one');
  assert.equal(records[0].pushName, 'Returning Guest');
  assert.equal(extractMessage(records[1]).message, 'Second enquiry');
  assert.equal(extractMessage(records[1]).senderPhone, '263771234567');
});

test('Meta WhatsApp webhook signatures are verified with the configured app secret', () => {
  const secret = 'test-meta-app-secret';
  const raw = Buffer.from('{"object":"whatsapp_business_account"}');
  const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(safeMetaSignature(raw, signature, secret), true);
  assert.equal(safeMetaSignature(raw, signature, 'wrong-secret'), false);
  assert.equal(safeMetaSignature(raw, 'sha256=bad', secret), false);
});
