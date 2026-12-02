'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const { installReplyLockRoutes } = require('../reply-locks');

function setup(legacy = false) {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL); INSERT INTO staff VALUES(1, 'reception'); INSERT INTO staff VALUES(2, 'nightdesk');");
  db.exec("CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor_staff_id INTEGER, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);");
  db.exec("CREATE TABLE enquiries(id INTEGER PRIMARY KEY, source TEXT NOT NULL, status TEXT NOT NULL, sender_phone TEXT);");
  db.exec("INSERT INTO enquiries VALUES(10, 'whatsapp_business', 'new', '263771234567'); INSERT INTO enquiries VALUES(11, 'website', 'new', '263771234567'); INSERT INTO enquiries VALUES(12, 'website', 'new', NULL);");
  db.exec("CREATE TABLE enquiry_devices(device_id TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1); INSERT INTO enquiry_devices VALUES('device-00000001', 1, 1); INSERT INTO enquiry_devices VALUES('device-00000002', 2, 1); INSERT INTO enquiry_devices VALUES('device-00000003', 1, 1);");
  if (legacy) db.exec("CREATE TABLE enquiry_reply_locks(enquiry_id INTEGER PRIMARY KEY REFERENCES enquiries(id) ON DELETE CASCADE, staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE, device_id TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);");
  const routes = { get: {}, post: {} };
  const app = { get: (path, ...handlers) => { routes.get[path] = handlers.at(-1); }, post: (path, ...handlers) => { routes.post[path] = handlers.at(-1); } };
  const requireRole = () => (_req, _res, next) => next();
  const writeAudit = (actor, action, type, id, details = {}) => db.prepare('INSERT INTO audit_log(actor_staff_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?)').run(actor, action, type, String(id), JSON.stringify(details));
  installReplyLockRoutes(app, db, requireRole, writeAudit);
  return { db, routes };
}

function response() { return { code: 200, body: null, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }, set() { return this; } }; }

test('legacy lock schema is upgraded additively and lock acquisition still works', async () => {
  const { db, routes } = setup(true);
  const columns = db.prepare('PRAGMA table_info(enquiry_reply_locks)').all().map(row => row.name);
  assert.ok(columns.includes('lock_token'));
  const result = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'acquire', device_id: 'device-00000001' }, session: { staff: { id: 1 } } }, result);
  assert.equal(result.code, 200); assert.equal(result.body.acquired, true); assert.match(result.body.lock_token, /^[a-f0-9]{48}$/);
  db.close();
});

test('website enquiry can acquire a reply lock only when a structured phone is saved', async () => {
  const { db, routes } = setup(false);
  const allowed = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '11' }, body: { action: 'acquire', device_id: 'device-00000001' }, session: { staff: { id: 1 } } }, allowed);
  assert.equal(allowed.code, 200); assert.equal(allowed.body.acquired, true);
  const denied = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '12' }, body: { action: 'acquire', device_id: 'device-00000001' }, session: { staff: { id: 1 } } }, denied);
  assert.equal(denied.code, 409); assert.equal(denied.body.success, false);
  db.close();
});


test('only the first typist is recorded until their lock is released', async () => {
  const { db, routes } = setup(false);
  const first = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'acquire', device_id: 'device-00000001' }, session: { staff: { id: 1, username: 'reception' } } }, first);
  assert.equal(first.code, 200);
  const second = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'acquire', device_id: 'device-00000002' }, session: { staff: { id: 2, username: 'nightdesk' } } }, second);
  assert.equal(second.code, 409);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='enquiry.reply_typing_started'").get().n, 1);
  const stop = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'release', device_id: 'device-00000001', lock_token: first.body.lock_token }, session: { staff: { id: 1, username: 'reception' } } }, stop);
  assert.equal(stop.code, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='enquiry.reply_typing_stopped'").get().n, 1);
  const next = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'acquire', device_id: 'device-00000002' }, session: { staff: { id: 2, username: 'nightdesk' } } }, next);
  assert.equal(next.code, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='enquiry.reply_typing_started'").get().n, 2);
  db.close();
});


test('the same staff account can resume its active reply session from another registered device', async () => {
  const { db, routes } = setup(false);
  const first = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'acquire', device_id: 'device-00000001' }, session: { staff: { id: 1, username: 'reception' } } }, first);
  assert.equal(first.code, 200);

  const resumed = response();
  await routes.get['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, query: { device_id: 'device-00000003' }, session: { staff: { id: 1, username: 'reception' } } }, resumed);
  assert.equal(resumed.code, 200);
  assert.equal(resumed.body.locked, true);
  assert.equal(resumed.body.locked_by_you, true);
  assert.equal(resumed.body.lock_token, first.body.lock_token);

  const renewed = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'renew', device_id: 'device-00000003', lock_token: first.body.lock_token }, session: { staff: { id: 1, username: 'reception' } } }, renewed);
  assert.equal(renewed.code, 200);
  assert.equal(renewed.body.acquired, true);

  const otherStaff = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'acquire', device_id: 'device-00000002' }, session: { staff: { id: 2, username: 'nightdesk' } } }, otherStaff);
  assert.equal(otherStaff.code, 409);

  const released = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock']({ params: { id: '10' }, body: { action: 'release', device_id: 'device-00000003', lock_token: first.body.lock_token }, session: { staff: { id: 1, username: 'reception' } } }, released);
  assert.equal(released.code, 200);
  assert.equal(released.body.released, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='enquiry.reply_typing_started'").get().n, 1);
  db.close();
});
