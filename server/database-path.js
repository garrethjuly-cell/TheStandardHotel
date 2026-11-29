'use strict';

const fs = require('fs');
const path = require('path');

const SQLITE_HEADER = Buffer.from('SQLite format 3\\0', 'utf8');

function isWithinDirectory(directory, file) {
  const relative = path.relative(directory, file);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveDatabasePath(env = process.env, serverDir = __dirname) {
  if (env.NODE_ENV === 'production') {
    const mountValue = env.RAILWAY_VOLUME_MOUNT_PATH;
    if (typeof mountValue !== 'string' || !mountValue.trim()) {
      throw new Error('RAILWAY_VOLUME_MOUNT_PATH is required in production. Refusing to open a database without a confirmed persistent-volume mount.');
    }

    let volumeRoot;
    let databasePath;
    let fd;
    try {
      volumeRoot = fs.realpathSync(path.resolve(mountValue));
      const configuredPath = env.DATABASE_PATH || path.join(volumeRoot, 'hotel.db');
      const requestedPath = path.resolve(configuredPath);
      databasePath = fs.realpathSync(requestedPath);

      if (!isWithinDirectory(volumeRoot, databasePath)) {
        throw new Error('configured database path resolves outside RAILWAY_VOLUME_MOUNT_PATH');
      }

      const stat = fs.statSync(databasePath);
      if (!stat.isFile() || stat.size < SQLITE_HEADER.length) {
        throw new Error('not a populated SQLite database file');
      }

      fd = fs.openSync(databasePath, 'r');
      const header = Buffer.alloc(SQLITE_HEADER.length);
      const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
      if (bytesRead !== SQLITE_HEADER.length || !header.equals(SQLITE_HEADER)) {
        throw new Error('invalid SQLite database header');
      }
    } catch (error) {
      throw new Error(
        `Production database is unavailable or invalid within the Railway persistent volume${databasePath ? ` at ${databasePath}` : ''}. Refusing to create, replace, or initialize a database. ${error.message}`
      );
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return databasePath;
  }

  return path.resolve(env.DATABASE_PATH || path.join(serverDir, 'data', 'hotel.db'));
}

module.exports = { resolveDatabasePath, isWithinDirectory };
