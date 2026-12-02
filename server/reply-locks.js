'use strict';

const crypto = require('crypto');

const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const LOCK_LEASE_SECONDS = 120; // Recover abandoned composers after two minutes without a heartbeat.

function ensureReplyLockSchema(db) {
  // Older production databases may already have this table without the token
  // column. CREATE TABLE IF NOT EXISTS does not upgrade an existing table, so
  // add the field in place and backfill it without rebuilding or deleting rows.
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='enquiry_reply_locks'").get();
  if (!existing) {
    db.exec(`
      CREATE TABLE enquiry_reply_locks (
        enquiry_id INTEGER PRIMARY KEY REFERENCES enquiries(id) ON DELETE CASCADE,
        staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        lock_token TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
  } else {
    const columns = db.prepare('PRAGMA table_info(enquiry_reply_locks)').all();
    if (!columns.some(column => column.name === 'started_at')) db.exec('ALTER TABLE enquiry_reply_locks ADD COLUMN started_at TEXT');
    if (!columns.some(column => column.name === 'lock_token')) {
      db.exec('ALTER TABLE enquiry_reply_locks ADD COLUMN lock_token TEXT');
    }
    // Existing active locks receive fresh opaque tokens. This keeps their
    // ownership/expiry rows intact while allowing the current API to operate.
    const missingTokens = db.prepare("SELECT enquiry_id FROM enquiry_reply_locks WHERE lock_token IS NULL OR lock_token = ''").all();
    const setToken = db.prepare('UPDATE enquiry_reply_locks SET lock_token=? WHERE enquiry_id=?');
    for (const row of missingTokens) {
      setToken.run(crypto.randomBytes(24).toString('hex'), row.enquiry_id);
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_enquiry_reply_locks_token ON enquiry_reply_locks(lock_token)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_enquiry_reply_locks_expiry ON enquiry_reply_locks(expires_at)');
}

function getActiveReplyLock(db, enquiryId, writeAudit = null) {
  const expired = db.prepare(`SELECT l.enquiry_id,l.staff_id,l.device_id,s.username AS staff_username,l.started_at FROM enquiry_reply_locks l LEFT JOIN staff s ON s.id=l.staff_id WHERE l.enquiry_id=? AND l.expires_at<=CURRENT_TIMESTAMP`).get(enquiryId);
  if (expired) {
    db.prepare('DELETE FROM enquiry_reply_locks WHERE enquiry_id=? AND expires_at<=CURRENT_TIMESTAMP').run(enquiryId);
    if (typeof writeAudit === 'function') writeAudit(expired.staff_id, 'enquiry.reply_typing_stopped', 'enquiry', enquiryId, { actor_username: expired.staff_username || null, reason: 'lease_expired', started_at: expired.started_at || null });
  }
  const row = db.prepare(`
    SELECT l.enquiry_id, l.staff_id, l.device_id, l.lock_token, l.expires_at, s.username AS staff_username
    FROM enquiry_reply_locks l
    LEFT JOIN staff s ON s.id = l.staff_id
    WHERE l.enquiry_id = ? AND l.expires_at > CURRENT_TIMESTAMP
  `).get(enquiryId);
  return row || null;
}

function isRegisteredDevice(db, staffId, deviceId) {
  return Boolean(db.prepare('SELECT 1 FROM enquiry_devices WHERE device_id=? AND staff_id=? AND active=1').get(deviceId, staffId));
}

function installReplyLockRoutes(app, db, requireRole, writeAudit = null) {
  ensureReplyLockSchema(db);

  app.get('/api/staff/enquiries/:id/reply-lock',
    requireRole('developer', 'administrator', 'reception'),
    (req, res) => {
      res.set('Cache-Control', 'no-store');
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
      const deviceId = String(req.query.device_id || '');
      if (!DEVICE_ID_PATTERN.test(deviceId)) return res.status(400).json({ success: false, error: 'A valid registered device ID is required.' });
      try {
        if (!isRegisteredDevice(db, req.session.staff.id, deviceId)) return res.status(403).json({ success: false, error: 'This device is not registered to your staff account.' });
        const lock = getActiveReplyLock(db, id, writeAudit);
        if (!lock) return res.json({ success: true, locked: false });
        // A reply session belongs to the staff account, not one installation. Any currently registered device for the same staff account can resume it.
        const ownedByYou = Number(lock.staff_id) === Number(req.session.staff.id);
        return res.json({
          success: true,
          locked: true,
          locked_by_you: ownedByYou,
          locked_by_username: lock.staff_username || 'Another staff member',
          expires_at: lock.expires_at,
          ...(ownedByYou ? { lock_token: lock.lock_token } : {})
        });
      } catch (error) {
        console.error('[Reply lock] Read failed:', error.message);
        return res.status(500).json({ success: false, error: 'Unable to read reply lock state.' });
      }
    }
  );

  app.post('/api/staff/enquiries/:id/reply-lock',
    requireRole('developer', 'administrator', 'reception'),
    (req, res) => {
      res.set('Cache-Control', 'no-store');
      const id = Number(req.params.id);
      const action = String(req.body?.action || 'acquire');
      const deviceId = String(req.body?.device_id || '');
      const token = typeof req.body?.lock_token === 'string' ? req.body.lock_token : '';
      if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid enquiry ID.' });
      if (!DEVICE_ID_PATTERN.test(deviceId)) return res.status(400).json({ success: false, error: 'A valid registered device ID is required.' });
      if (!['acquire', 'renew', 'release'].includes(action)) return res.status(400).json({ success: false, error: 'Unsupported reply lock action.' });
      try {
        if (!isRegisteredDevice(db, req.session.staff.id, deviceId)) return res.status(403).json({ success: false, error: 'This device is not registered to your staff account.' });
        const enquiry = db.prepare("SELECT id, source, status, sender_phone FROM enquiries WHERE id=?").get(id);
        if (!enquiry) return res.status(404).json({ success: false, error: 'Enquiry not found.' });
        const phoneDigits = String(enquiry.sender_phone || '').replace(/\D/g, '');
        const replyableSource = enquiry.source === 'whatsapp_business' || (enquiry.source === 'website' && phoneDigits.length >= 8 && phoneDigits.length <= 15);
        if (!replyableSource || enquiry.status === 'resolved') return res.status(409).json({ success: false, error: 'This enquiry cannot be locked for a WhatsApp reply. A valid guest phone number is required.' });

        const result = db.transaction(() => {
          const current = getActiveReplyLock(db, id, writeAudit);
          if (action === 'release') {
            if (!token) return { released: false, reason: 'LOCK_TOKEN_REQUIRED' };
            const owned = db.prepare('SELECT started_at FROM enquiry_reply_locks WHERE enquiry_id=? AND staff_id=? AND lock_token=? AND expires_at>CURRENT_TIMESTAMP').get(id, req.session.staff.id, token);
            const deleted = db.prepare('DELETE FROM enquiry_reply_locks WHERE enquiry_id=? AND staff_id=? AND lock_token=?')
              .run(id, req.session.staff.id, token);
            if (deleted.changes === 1 && owned && typeof writeAudit === 'function') writeAudit(req.session.staff.id, 'enquiry.reply_typing_stopped', 'enquiry', id, { actor_username: req.session.staff.username, started_at: owned.started_at || null, reason: 'composer_closed' });
            return { released: deleted.changes === 1 };
          }

          if (action === 'renew') {
            if (!token) return { conflict: true, reason: 'LOCK_TOKEN_REQUIRED' };
            const renewed = db.prepare(`
              UPDATE enquiry_reply_locks
              SET expires_at=datetime('now', '+${LOCK_LEASE_SECONDS} seconds'), updated_at=CURRENT_TIMESTAMP
              WHERE enquiry_id=? AND staff_id=? AND lock_token=? AND expires_at > CURRENT_TIMESTAMP
            `).run(id, req.session.staff.id, token);
            if (renewed.changes !== 1) return { conflict: true, reason: 'LOCK_NOT_OWNED' };
            return { acquired: true, lock_token: token, expires_in_seconds: LOCK_LEASE_SECONDS };
          }

          if (current) {
            if (Number(current.staff_id) === Number(req.session.staff.id)) {
              return { acquired: true, lock_token: current.lock_token, expires_in_seconds: LOCK_LEASE_SECONDS };
            }
            return { conflict: true, locked_by_username: current.staff_username || 'Another staff member', expires_at: current.expires_at };
          }
          const lockToken = crypto.randomBytes(24).toString('hex');
          db.prepare(`
            INSERT INTO enquiry_reply_locks(enquiry_id,staff_id,device_id,lock_token,expires_at,started_at)
            VALUES(?,?,?,?,datetime('now', '+${LOCK_LEASE_SECONDS} seconds'),CURRENT_TIMESTAMP)
          `).run(id, req.session.staff.id, deviceId, lockToken);
          if (typeof writeAudit === 'function') writeAudit(req.session.staff.id, 'enquiry.reply_typing_started', 'enquiry', id, { actor_username: req.session.staff.username, device_id: deviceId });
          return { acquired: true, lock_token: lockToken, expires_in_seconds: LOCK_LEASE_SECONDS };
        }).immediate();

        if (result.conflict) return res.status(409).json({ success: false, error: 'Another staff member is currently composing a reply.', code: 'REPLY_LOCKED', ...result });
        if (action === 'release' && !result.released) return res.status(409).json({ success: false, error: 'Reply lock is no longer owned by this device.', code: result.reason || 'LOCK_NOT_OWNED' });
        return res.json({ success: true, ...result });
      } catch (error) {
        console.error('[Reply lock] Update failed:', error.message);
        return res.status(500).json({ success: false, error: 'Unable to update reply lock.' });
      }
    }
  );
}

module.exports = { LOCK_LEASE_SECONDS, ensureReplyLockSchema, getActiveReplyLock, installReplyLockRoutes, isRegisteredDevice };
