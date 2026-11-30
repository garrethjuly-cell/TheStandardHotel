'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('./sqlite-adapter');

const SQLITE_HEADER = Buffer.from('SQLite format 3\\0', 'utf8');

function createVerifiedDatabaseBackup(db, options = {}) {
  const root = options.backupRoot || os.tmpdir();
  const directory = fs.mkdtempSync(path.join(root, 'standard-hotel-sqlite-backup-'));
  try {
    try { fs.chmodSync(directory, 0o700); } catch (_) { /* best effort */ }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `standard-hotel-production-${stamp}-${crypto.randomBytes(6).toString('hex')}.sqlite`;
    const filePath = path.join(directory, fileName);
    const escapedPath = filePath.replace(/'/g, "''");

    // VACUUM INTO creates a transactionally consistent SQLite snapshot,
    // including committed WAL content, without replacing or modifying source DB.
    db.exec(`VACUUM INTO '${escapedPath}'`);
    try { fs.chmodSync(filePath, 0o600); } catch (_) { /* best effort */ }

    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < SQLITE_HEADER.length) {
      throw new Error('SQLite backup file is missing or unexpectedly small.');
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(SQLITE_HEADER.length);
      const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
      if (bytesRead !== SQLITE_HEADER.length || !header.equals(SQLITE_HEADER)) {
        throw new Error('SQLite backup header verification failed.');
      }
    } finally {
      fs.closeSync(fd);
    }

    const verificationDb = new Database(filePath);
    let integrity;
    try {
      integrity = verificationDb.prepare('PRAGMA integrity_check').all();
    } finally {
      verificationDb.close();
    }
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
      throw new Error('SQLite backup integrity check did not return ok.');
    }

    let cleaned = false;
    return {
      filePath,
      fileName,
      sizeBytes: stat.size,
      cleanup() {
        if (cleaned) return;
        cleaned = true;
        fs.rmSync(directory, { recursive: true, force: true });
      }
    };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function installDatabaseBackupRoute(app, db, requireRole, writeAudit, options = {}) {
  const createBackup = options.createBackup || createVerifiedDatabaseBackup;
  const now = options.now || Date.now;
  const minIntervalMs = options.minIntervalMs ?? 5 * 60 * 1000;
  let lastBackupAt = Number.NEGATIVE_INFINITY;
  let backupInProgress = false;

  app.get('/api/admin/database-backup', requireRole('developer'), (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (backupInProgress) return res.status(409).json({ success: false, error: 'A database backup is already in progress.' });
    if (now() - lastBackupAt < minIntervalMs) {
      return res.status(429).json({ success: false, error: 'A database backup was recently created. Please wait before creating another.' });
    }

    backupInProgress = true;
    let backup;
    try {
      backup = createBackup(db, options);
      lastBackupAt = now();
      try {
        writeAudit(req.session.staff.id, 'database.backup_downloaded', 'database', 'production', {
          filename: backup.fileName,
          size_bytes: backup.sizeBytes,
          method: 'sqlite_vacuum_into'
        });
      } catch (error) {
        console.error('[Database backup] Audit write failed:', error.message);
      }
      res.set('Content-Type', 'application/vnd.sqlite3');
      res.set('Content-Length', String(backup.sizeBytes));
      res.download(backup.filePath, backup.fileName, error => {
        backup.cleanup();
        backupInProgress = false;
        if (error && !res.headersSent) {
          console.error('[Database backup] Download failed:', error.message);
          res.status(500).json({ success: false, error: 'The database backup download failed.' });
        }
      });
    } catch (error) {
      if (backup) backup.cleanup();
      backupInProgress = false;
      console.error('[Database backup] Creation failed:', error.message);
      return res.status(500).json({ success: false, error: 'A verified database backup could not be created.' });
    }
  });
}

module.exports = { createVerifiedDatabaseBackup, installDatabaseBackupRoute };
