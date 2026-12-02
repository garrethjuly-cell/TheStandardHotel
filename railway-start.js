'use strict';
// Railway's filesystem is wiped on every deploy. The production SQLite file
// already lives at <volume>/hotel.db, so the application's server/data
// directory must point to the VOLUME ROOT (not a nested "db" directory).
// This keeps login, sessions, enquiries and hotel data on the existing DB.
const fs = require('fs');
const path = require('path');

function persist(volumeSubdir, appDir) {
  const vol = process.env.RAILWAY_VOLUME_MOUNT_PATH;
  if (!vol) return;
  const target = path.resolve(vol, volumeSubdir);
  fs.mkdirSync(target, { recursive: true });
  let stat = null;
  try { stat = fs.lstatSync(appDir); } catch (_) {}

  if (stat && stat.isSymbolicLink()) {
    // Earlier deployments linked server/data to /app/data/db. Do not assume
    // an existing symlink is correct: repair the link itself, never the volume.
    const currentTarget = path.resolve(path.dirname(appDir), fs.readlinkSync(appDir));
    if (currentTarget === target) return;
    fs.unlinkSync(appDir);
    stat = null;
  }

  if (stat && stat.isDirectory()) {
    // Never copy an empty/new application database over an existing volume.
    if (fs.readdirSync(target).length === 0) fs.cpSync(appDir, target, { recursive: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(appDir), { recursive: true });
  fs.symlinkSync(target, appDir, 'dir');
}

// server/database.js opens server/data/hotel.db. Point that directory at
// /app/data so it resolves to the existing /app/data/hotel.db file.
persist('.', path.join(__dirname, 'server', 'data'));
persist('uploads', path.join(__dirname, 'assets', 'uploads'));

// Client identity backfill is additive but must not prevent the hotel API from
// starting. A failed migration is logged prominently and retried on next boot.
try {
  const { runClientIdentityMigration } = require('./server/migrate-client-identities');
  runClientIdentityMigration();
} catch (error) {
  console.error(
    '[Client identity migration] Deferred; application startup will continue and the migration will retry on next boot:',
    error.message
  );
}

require('./server/server.js');
