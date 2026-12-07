'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const { installWhatsAppWebhook, extractMessage, getWebhookRecords } = require('../whatsapp-webhook');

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
  assert.equal(parsed.senderPhone, '+263771234567');
  assert.equal(parsed.senderName, 'Guest');
});

test('Evolution envelope sender supplies phone when message JID is a WhatsApp LID', () => {
  const parsed = extractMessage({
    key: { id: 'lid-envelope-1', fromMe: false, remoteJid: '123456789012345@lid' },
    pushName: 'Guest',
    message: { conversation: 'Please call me.' }
  }, '263771234567@s.whatsapp.net');
  assert.equal(parsed.message, 'Please call me.');
  assert.equal(parsed.senderPhone, '+263771234567');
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
    assert.deepEqual(db.prepare('SELECT whatsapp_instance FROM enquiries ORDER BY id').all().map(row => row.whatsapp_instance), ['main-account', 'main-account']);
    assert.equal(deliveries.length, 2);
  } finally {
    db.close();
    if (oldToken === undefined) delete process.env.EVOLUTION_WEBHOOK_TOKEN; else process.env.EVOLUTION_WEBHOOK_TOKEN = oldToken;
    if (oldInstance === undefined) delete process.env.EVOLUTION_INSTANCE; else process.env.EVOLUTION_INSTANCE = oldInstance;
  }
});


test('messages from each configured Baileys instance create enquiries independently', async () => {
  const oldToken = process.env.EVOLUTION_WEBHOOK_TOKEN;
  const oldInstance = process.env.EVOLUTION_INSTANCE;
  const oldInstances = process.env.EVOLUTION_INSTANCES;
  process.env.EVOLUTION_WEBHOOK_TOKEN = 'test-only-evolution-token';
  process.env.EVOLUTION_INSTANCE = '';
  process.env.EVOLUTION_INSTANCES = 'main-account,business-account';
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'staff-a');`);
  let route;
  const app = { post: (path, ...handlers) => { if (path === '/webhook/whatsapp') route = handlers; } };
  const deliveries = [];
  installWhatsAppWebhook(app, db, async (tokens, enquiry) => { deliveries.push(enquiry); return { invalidTokens: [] }; }, () => {});
  const invoke = async instance => {
    const req = {
      get: name => name.toLowerCase() === 'authorization' ? 'Bearer test-only-evolution-token' : undefined,
      body: { event: 'messages.upsert', instance, data: {
        key: { id: 'same-provider-id', fromMe: false, remoteJid: '263771234567@s.whatsapp.net' },
        pushName: 'Returning Guest', message: { conversation: 'Please help with a booking.' }
      } }
    };
    const res = { code: 200, payload: null, status(code) { this.code = code; return this; }, set() { return this; }, json(value) { this.payload = value; return this; } };
    await route[2](req, res);
    return res;
  };
  try {
    const main = await invoke('main-account');
    const business = await invoke('business-account');
    const rejected = await invoke('unconfigured-account');
    assert.equal(main.payload.outcomes[0].accepted, true);
    assert.equal(business.payload.outcomes[0].accepted, true);
    assert.equal(rejected.code, 202);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM enquiries WHERE source='whatsapp_business'").get().n, 2);
    assert.deepEqual(db.prepare('SELECT whatsapp_instance FROM enquiries ORDER BY id').all().map(row => row.whatsapp_instance), ['main-account', 'business-account']);
    assert.equal(deliveries.length, 2);
  } finally {
    db.close();
    if (oldToken === undefined) delete process.env.EVOLUTION_WEBHOOK_TOKEN; else process.env.EVOLUTION_WEBHOOK_TOKEN = oldToken;
    if (oldInstance === undefined) delete process.env.EVOLUTION_INSTANCE; else process.env.EVOLUTION_INSTANCE = oldInstance;
    if (oldInstances === undefined) delete process.env.EVOLUTION_INSTANCES; else process.env.EVOLUTION_INSTANCES = oldInstances;
  }
});


test('original WhatsApp timestamp is retained and formatted for Africa/Harare', () => {
  const seconds = Date.UTC(2026, 11, 7, 22, 0, 0) / 1000;
  const parsed = extractMessage({
    key: { id: 'timestamp-1', fromMe: false, remoteJid: '263771234567@s.whatsapp.net' },
    messageTimestamp: seconds,
    pushName: 'Guest',
    message: { conversation: 'Timestamped enquiry' }
  });
  assert.equal(parsed.timestamp, seconds);
  const { formatHarareTimestamp } = require('../whatsapp-webhook');
  assert.equal(formatHarareTimestamp(parsed.timestamp), '2026-12-08 00:00:00 GMT+2');
});

test('synced WhatsApp contact name takes precedence over the profile push name', async () => {
  const oldToken = process.env.EVOLUTION_WEBHOOK_TOKEN;
  const oldInstance = process.env.EVOLUTION_INSTANCE;
  process.env.EVOLUTION_WEBHOOK_TOKEN = 'test-only-evolution-token';
  process.env.EVOLUTION_INSTANCE = 'business-account';
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'staff-a');`);
  let route;
  const app = { post: (path, ...handlers) => { if (path === '/webhook/whatsapp') route = handlers; } };
  installWhatsAppWebhook(app, db, async () => ({ invalidTokens: [] }), () => {});
  const invoke = async body => {
    const req = {
      get: name => name.toLowerCase() === 'authorization' ? 'Bearer test-only-evolution-token' : undefined,
      body
    };
    const res = { code: 200, payload: null, status(code) { this.code = code; return this; }, set() { return this; }, json(value) { this.payload = value; return this; } };
    await route[2](req, res);
    return res;
  };
  try {
    const contact = await invoke({
      event: 'contacts.upsert',
      instance: 'business-account',
      data: [{ id: '263771234567@s.whatsapp.net', name: 'Saved Phone Contact' }]
    });
    assert.equal(contact.payload.contactsUpdated, 1);
    const seconds = Date.UTC(2026, 11, 7, 22, 0, 0) / 1000;
    const message = await invoke({
      event: 'messages.upsert',
      instance: 'business-account',
      data: {
        key: { id: 'contact-message-1', fromMe: false, remoteJid: '263771234567@s.whatsapp.net' },
        pushName: 'Profile Name',
        messageTimestamp: seconds,
        message: { conversation: 'I need a room.' }
      }
    });
    assert.equal(message.payload.outcomes[0].accepted, true);
    const saved = db.prepare('SELECT sender_name, sender_phone, whatsapp_message_timestamp, whatsapp_message_at, whatsapp_message_at_harare FROM enquiries').get();
    assert.equal(saved.sender_name, 'Saved Phone Contact');
    assert.equal(saved.sender_phone, '+263771234567');
    assert.equal(saved.whatsapp_message_timestamp, seconds);
    assert.equal(saved.whatsapp_message_at, new Date(seconds * 1000).toISOString());
    assert.equal(saved.whatsapp_message_at_harare, '2026-12-08 00:00:00 GMT+2');
  } finally {
    db.close();
    if (oldToken === undefined) delete process.env.EVOLUTION_WEBHOOK_TOKEN; else process.env.EVOLUTION_WEBHOOK_TOKEN = oldToken;
    if (oldInstance === undefined) delete process.env.EVOLUTION_INSTANCE; else process.env.EVOLUTION_INSTANCE = oldInstance;
  }
});
