'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installWhatsAppReply } = require('../whatsapp-reply');
const { installEmailReply } = require('../email-reply');

function harness(enquiry) {
  const routes = {};
  const audits = [];
  const db = {
    prepare(sql) {
      if (sql.startsWith('SELECT id, source, sender_phone')) return { get: () => enquiry };
      if (sql.startsWith('SELECT id, source, sender_email')) return { get: () => enquiry };
      if (sql.includes('has_confirmed_reply')) return { get: () => ({ status: enquiry.status || 'new', has_confirmed_reply: (enquiry.has_confirmed_reply || audits.some(a => ['enquiry.whatsapp_reply_sent', 'enquiry.email_reply_sent'].includes(a[1]))) ? 1 : 0 }) };
      return { run: () => ({ changes: 0 }) };
    }
  };
  const app = { post(path, ...handlers) { routes[path] = handlers[handlers.length - 1]; } };
  const requireRole = () => (_req, _res, next) => next();
  const writeAudit = (...args) => audits.push(args);
  const response = () => ({
    statusCode: 200, body: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  });
  return { routes, audits, db, app, requireRole, writeAudit, response };
}

test('website WhatsApp reply uses saved E.164 contact without a reply-lock token', async () => {
  const h = harness({ id: 9, source: 'website', sender_phone: '+263 77 123 4567' });
  let delivery;
  installWhatsAppReply(h.app, h.db, h.requireRole, h.writeAudit, async args => {
    delivery = args;
    return { sent: true };
  });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '9' }, body: { message: 'Hello from the hotel.' },
    session: { staff: { id: 2, username: 'reception' } }
  }, res);
  assert.equal(delivery.phone, '+263771234567');
  assert.equal(res.body.sent, true);
  assert.equal(h.audits.some(a => a[1] === 'enquiry.whatsapp_reply_sent'), true);
});

test('email reply uses the saved enquiry email and audits only accepted delivery', async () => {
  const h = harness({ id: 10, source: 'website', sender_email: 'guest@example.com' });
  let delivery;
  installEmailReply(h.app, h.db, h.requireRole, h.writeAudit, async args => {
    delivery = args;
    return { sent: true };
  });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/email-reply']({
    params: { id: '10' }, body: { message: 'Thank you for your enquiry.' },
    session: { staff: { id: 2, username: 'reception' } }
  }, res);
  assert.equal(delivery.to, 'guest@example.com');
  assert.equal(res.body.sent, true);
  assert.equal(h.audits.some(a => a[1] === 'enquiry.email_reply_sent'), true);
});

test('email provider failure is not recorded as a sent reply', async () => {
  const h = harness({ id: 11, source: 'website', sender_email: 'guest@example.com' });
  installEmailReply(h.app, h.db, h.requireRole, h.writeAudit, async () => ({ sent: false, reason: 'provider down' }));
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/email-reply']({
    params: { id: '11' }, body: { message: 'Hello' },
    session: { staff: { id: 2, username: 'reception' } }
  }, res);
  assert.equal(res.statusCode, 502);
  assert.equal(h.audits.some(a => a[1] === 'enquiry.email_reply_sent'), false);
});

test('Android website reply does not require a reply lock', async () => {
  const h = harness({ id: 12, source: 'website', sender_phone: '+263771234567' });
  let sent = false;
  installWhatsAppReply(h.app, h.db, h.requireRole, h.writeAudit, async () => { sent = true; return { sent: true }; });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '12' },
    body: { message: 'Android reply' },
    session: { staff: { id: 2, username: 'reception' } }
  }, res);
  assert.equal(sent, true);
  assert.equal(res.body.sent, true);
});

test('WhatsApp reply is blocked after any staff member has already replied', async () => {
  const h = harness({ id: 13, source: 'website', sender_phone: '+263771234567', has_confirmed_reply: true });
  let sent = false;
  installWhatsAppReply(h.app, h.db, h.requireRole, h.writeAudit, async () => { sent = true; return { sent: true }; });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '13' }, body: { message: 'Second reply' },
    session: { staff: { id: 3, username: 'administrator' } }
  }, res);
  assert.equal(sent, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'ENQUIRY_REPLY_CLOSED');
});

test('email reply is blocked when the enquiry is resolved', async () => {
  const h = harness({ id: 14, source: 'website', sender_email: 'guest@example.com', status: 'resolved' });
  let sent = false;
  installEmailReply(h.app, h.db, h.requireRole, h.writeAudit, async () => { sent = true; return { sent: true }; });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/email-reply']({
    params: { id: '14' }, body: { message: 'Second reply' },
    session: { staff: { id: 4, username: 'reception2' } }
  }, res);
  assert.equal(sent, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'ENQUIRY_REPLY_CLOSED');
});


test('email reply is blocked after a confirmed WhatsApp reply', async () => {
  const h = harness({ id: 15, source: 'website', sender_phone: '+263771234567', sender_email: 'guest@example.com' });
  h.audits.push([2, 'enquiry.whatsapp_reply_sent']);
  let sent = false;
  installEmailReply(h.app, h.db, h.requireRole, h.writeAudit, async () => { sent = true; return { sent: true }; });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/email-reply']({
    params: { id: '15' }, body: { message: 'Second channel reply' },
    session: { staff: { id: 4, username: 'reception2' } }
  }, res);
  assert.equal(sent, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'ENQUIRY_REPLY_CLOSED');
});

test('WhatsApp reply is blocked after a confirmed email reply', async () => {
  const h = harness({ id: 16, source: 'website', sender_phone: '+263771234567', sender_email: 'guest@example.com' });
  h.audits.push([2, 'enquiry.email_reply_sent']);
  let sent = false;
  installWhatsAppReply(h.app, h.db, h.requireRole, h.writeAudit, async () => { sent = true; return { sent: true }; });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '16' }, body: { message: 'Second channel reply' },
    session: { staff: { id: 3, username: 'administrator' } }
  }, res);
  assert.equal(sent, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'ENQUIRY_REPLY_CLOSED');
});

test('WhatsApp reply is blocked when enquiry is resolved', async () => {
  const h = harness({ id: 17, source: 'whatsapp_business', sender_phone: '+263771234567', status: 'resolved' });
  let sent = false;
  installWhatsAppReply(h.app, h.db, h.requireRole, h.writeAudit, async () => { sent = true; return { sent: true }; });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '17' }, body: { message: 'Reply after resolution' },
    session: { staff: { id: 2, username: 'reception' } }
  }, res);
  assert.equal(sent, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'ENQUIRY_REPLY_CLOSED');
});

test('website reply delivery failure never creates a WhatsApp app hand-off and leaves enquiry open', async () => {
  const h = harness({ id: 18, source: 'website', sender_phone: '+263771234567' });
  let attempts = 0;
  installWhatsAppReply(h.app, h.db, h.requireRole, h.writeAudit, async () => {
    attempts += 1;
    return attempts === 1
      ? { sent: false, fallbackUrl: 'https://wa.me/263771234567?text=Draft', reason: 'API unavailable' }
      : { sent: true };
  });
  const first = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '18' }, body: { message: 'Draft only' },
    session: { staff: { id: 2, username: 'reception' } }
  }, first);
  assert.equal(first.statusCode, 502);
  assert.equal(first.body.sent, false);
  assert.equal(first.body.code, 'WHATSAPP_DIRECT_DELIVERY_UNAVAILABLE');
  assert.equal(Object.hasOwn(first.body, 'fallback_url'), false);
  const second = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '18' }, body: { message: 'Actually sent' },
    session: { staff: { id: 2, username: 'reception' } }
  }, second);
  assert.equal(second.body.sent, true);
  assert.equal(attempts, 2);
});
