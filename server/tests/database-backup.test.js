'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Database = require('../sqlite-adapter');
const { createVerifiedDatabaseBackup, installDatabaseBackupRoute } = require('../database-backup');

test('VACUUM INTO creates a private, integrity-checked snapshot and leaves source rows unchanged', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-db-backup-test-'));
  const sourcePath = path.join(root, 'source.sqlite');
  const db = new Database(sourcePath);
  db.exec("CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES ('preserved');");
  const backup = createVerifiedDatabaseBackup(db, { backupRoot: root });
  const stat = fs.statSync(backup.filePath);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(backup.filePath)).mode & 0o777, 0o700);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sample').get().count, 1);
  const copy = new Database(backup.filePath);
  assert.equal(copy.prepare('SELECT value FROM sample').get().value, 'preserved');
  assert.deepEqual(copy.prepare('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
  copy.close();
  backup.cleanup();
  assert.equal(fs.existsSync(backup.filePath), false);
  db.close();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
});

test('backup route is developer-only and sends the verified file with no-store headers', () => {
  const routes = new Map();
  const app = { get: (route, ...handlers) => routes.set(route, handlers) };
  const db = {};
  let created = 0;
  let audited = 0;
  let downloaded = null;
  const fakeBackup = {
    filePath: '/tmp/snapshot.sqlite',
    fileName: 'snapshot.sqlite',
    sizeBytes: 123,
    cleanup() {}
  };
  const requireRole = (...roles) => (req, res, next) => {
    if (!roles.includes(req.session?.staff?.role)) return res.status(403).json({ success: false });
    next();
  };
  installDatabaseBackupRoute(app, db, requireRole, () => { audited++; }, {
    createBackup: () => { created++; return fakeBackup; },
    now: () => 10_000_000
  });
  const invoke = role => {
    const res = {
      code: 200, headers: {}, payload: null, headersSent: false,
      set(key, value) { this.headers[key] = value; return this; },
      status(code) { this.code = code; return this; },
      json(value) { this.payload = value; return this; },
      download(file, name, callback) { downloaded = { file, name }; callback(null); return this; }
    };
    const req = { session: { staff: { id: 7, role } } };
    let index = 0;
    const next = () => { const handler = routes.get('/api/admin/database-backup')[index++]; if (handler) handler(req, res, next); };
    next();
    return res;
  };
  const denied = invoke('administrator');
  assert.equal(denied.code, 403);
  assert.equal(created, 0);
  const allowed = invoke('developer');
  assert.equal(allowed.code, 200);
  assert.equal(allowed.headers['Cache-Control'], 'no-store');
  assert.equal(allowed.headers['Content-Type'], 'application/vnd.sqlite3');
  assert.equal(allowed.headers['Content-Length'], '123');
  assert.deepEqual(downloaded, { file: fakeBackup.filePath, name: fakeBackup.fileName });
  assert.equal(created, 1);
  assert.equal(audited, 1);
});

test('backup route rate-limits repeat downloads', () => {
  const routes = new Map();
  const app = { get: (route, ...handlers) => routes.set(route, handlers) };
  let created = 0;
  let clock = 10_000_000;
  const requireRole = () => (_req, _res, next) => next();
  installDatabaseBackupRoute(app, {}, requireRole, () => {}, {
    createBackup: () => { created++; return { filePath: '/tmp/a', fileName: 'a.sqlite', sizeBytes: 1, cleanup() {} }; },
    now: () => clock,
    minIntervalMs: 300_000
  });
  const invoke = () => {
    const res = {
      code: 200, headers: {}, set(k,v) { this.headers[k]=v; return this; },
      status(code) { this.code=code; return this; }, json(value) { this.payload=value; return this; },
      download(_file,_name,callback) { callback(null); }
    };
    const req = { session: { staff: { id: 1, role: 'developer' } } };
    let index=0;
    const next=()=>{ const handler=routes.get('/api/admin/database-backup')[index++]; if(handler) handler(req,res,next); };
    next(); return res;
  };
  assert.equal(invoke().code, 200);
  assert.equal(invoke().code, 429);
  assert.equal(created, 1);
  clock += 300_001;
  assert.equal(invoke().code, 200);
  assert.equal(created, 2);
});
