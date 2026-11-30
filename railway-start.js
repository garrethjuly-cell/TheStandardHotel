'use strict';
// Railway's persistent volume is mounted at /app/data. Never copy, initialize,
// replace, or symlink a database during startup: production must use the
// already-existing SQLite file and database.js validates it before opening.
const path = require('path');

if (process.env.NODE_ENV === 'production') {
  const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH || '/app/data';
  // Railway does not guarantee this variable is injected automatically; set the
  // confirmed mount path so database-path.js can validate the existing file.
  process.env.RAILWAY_VOLUME_MOUNT_PATH = volumePath;
  process.env.DATABASE_PATH = process.env.DATABASE_PATH || path.join(volumePath, 'hotel.db');
}

// CMS uploads remain persistent independently of the database file.
const fs = require('fs');
function persistUploads() {
  const vol = process.env.RAILWAY_VOLUME_MOUNT_PATH;
  if (!vol) return;
  const appDir = path.join(__dirname, 'assets', 'uploads');
  const target = path.join(vol, 'uploads');
  fs.mkdirSync(target, { recursive: true });
  let stat = null;
  try { stat = fs.lstatSync(appDir); } catch (_) {}
  if (stat && stat.isSymbolicLink()) return;
  if (stat && stat.isDirectory()) {
    if (fs.readdirSync(target).length === 0) fs.cpSync(appDir, target, { recursive: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(appDir), { recursive: true });
  fs.symlinkSync(target, appDir, 'dir');
}

persistUploads();
require('./server/server.js');
