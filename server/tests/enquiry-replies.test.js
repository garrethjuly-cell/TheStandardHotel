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

test('Android website reply validates the supplied device lock when present', async () => {
  const h = harness({ id: 12, source: 'website', sender_phone: '+263771234567' });
  const originalPrepare = h.db.prepare.bind(h.db);
  h.db.prepare = sql => {
    if (sql.startsWith('SELECT 1 FROM enquiry_devices')) return { get: () => ({ ok: 1 }) };
    if (sql.includes('FROM enquiry_reply_locks l')) return { get: () => sql.includes('expires_at<=CURRENT_TIMESTAMP') ? null : ({ staff_id: 2, lock_token: 'valid-lock-token', staff_username: 'reception' }) };
    return originalPrepare(sql);
  };
  let sent = false;
  installWhatsAppReply(h.app, h.db, h.requireRole, h.writeAudit, async () => { sent = true; return { sent: true }; });
  const res = h.response();
  await h.routes['/api/staff/enquiries/:id/reply']({
    params: { id: '12' },
    body: { message: 'Android reply', device_id: 'device-00000001', lock_token: 'valid-lock-token' },
    session: { staff: { id: 2, username: 'reception' } }
  }, res);
  assert.equal(sent, true);
  assert.equal(res.body.sent, true);
});
