'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const { installReplyLockRoutes } = require('../reply-locks');

function setup() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'reception-a'),(2,'reception-b');
    CREATE TABLE enquiry_devices(device_id TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
    INSERT INTO enquiry_devices VALUES('device-00000001',1,1),('device-00000002',2,1);
    CREATE TABLE enquiries(id INTEGER PRIMARY KEY, source TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE whatsapp_reply_attempts(id INTEGER PRIMARY KEY, enquiry_id INTEGER NOT NULL, state TEXT NOT NULL);
    INSERT INTO enquiries VALUES(77,'whatsapp_business','new');
  `);
  const routes = { get: {}, post: {} };
  const app = { get: (path, ...handlers) => { routes.get[path] = handlers.at(-1); }, post: (path, ...handlers) => { routes.post[path] = handlers.at(-1); } };
  installReplyLockRoutes(app, db, () => (_req,_res,next) => next && next());
  return { db, routes };
}
function response() {
  return { code: 200, body: null, status(code) { this.code = code; return this; }, set() { return this; }, json(value) { this.body = value; return this; } };
}

test('reply lock grants one device, blocks another staff member and allows owner renewal/release', async () => {
  const { db, routes } = setup();
  const path = '/api/staff/enquiries/:id/reply-lock';
  const acquire = response();
  await routes.post[path]({ params:{id:'77'}, body:{action:'acquire',device_id:'device-00000001'}, session:{staff:{id:1}} }, acquire);
  assert.equal(acquire.code,200);
  assert.equal(acquire.body.acquired,true);
  const token = acquire.body.lock_token;

  const conflict = response();
  await routes.post[path]({ params:{id:'77'}, body:{action:'acquire',device_id:'device-00000002'}, session:{staff:{id:2}} }, conflict);
  assert.equal(conflict.code,409);
  assert.equal(conflict.body.code,'REPLY_LOCKED');

  const state = response();
  await routes.get[path]({ params:{id:'77'}, query:{device_id:'device-00000001'}, session:{staff:{id:1}} }, state);
  assert.equal(state.body.locked_by_you,true);
  assert.equal(state.body.lock_token,token);

  const renew = response();
  await routes.post[path]({ params:{id:'77'}, body:{action:'renew',device_id:'device-00000001',lock_token:token}, session:{staff:{id:1}} }, renew);
  assert.equal(renew.code,200);
  assert.equal(renew.body.acquired,true);

  const release = response();
  await routes.post[path]({ params:{id:'77'}, body:{action:'release',device_id:'device-00000001',lock_token:token}, session:{staff:{id:1}} }, release);
  assert.equal(release.code,200);
  assert.equal(release.body.released,true);
  const after = response();
  await routes.get[path]({ params:{id:'77'}, query:{device_id:'device-00000002'}, session:{staff:{id:2}} }, after);
  assert.equal(after.body.locked,false);
  db.close();
});

test('legacy reply-lock table is upgraded additively and remains usable', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'reception-a');
    CREATE TABLE enquiry_devices(device_id TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
    INSERT INTO enquiry_devices VALUES('device-00000001',1,1);
    CREATE TABLE enquiries(id INTEGER PRIMARY KEY, source TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO enquiries VALUES(77,'whatsapp_business','new');
    CREATE TABLE whatsapp_reply_attempts(id INTEGER PRIMARY KEY, enquiry_id INTEGER NOT NULL, state TEXT NOT NULL);
    -- This is the legacy production shape: same lock table, but no lock_token.
    CREATE TABLE enquiry_reply_locks (
      enquiry_id INTEGER PRIMARY KEY REFERENCES enquiries(id) ON DELETE CASCADE,
      staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const routes = { get: {}, post: {} };
  const app = { get: (path, ...handlers) => { routes.get[path] = handlers.at(-1); }, post: (path, ...handlers) => { routes.post[path] = handlers.at(-1); } };
  installReplyLockRoutes(app, db, () => (_req,_res,next) => next && next());

  const columns = db.prepare('PRAGMA table_info(enquiry_reply_locks)').all().map(column => column.name);
  assert.ok(columns.includes('lock_token'));
  const acquire = response();
  await routes.post['/api/staff/enquiries/:id/reply-lock'](
    { params:{id:'77'}, body:{action:'acquire',device_id:'device-00000001'}, session:{staff:{id:1}} },
    acquire
  );
  assert.equal(acquire.code,200);
  assert.equal(acquire.body.acquired,true);
  assert.match(acquire.body.lock_token,/^[a-f0-9]{48}$/);
  db.close();
});
