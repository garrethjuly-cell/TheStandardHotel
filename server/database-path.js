'use strict';

const fs = require('fs');
const path = require('path');

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'utf8');

function resolveDatabasePath(env = process.env, serverDir = __dirname) {
  if (env.NODE_ENV === 'production') {
    if (!env.DATABASE_PATH) {
      throw new Error('DATABASE_PATH must point to the existing production SQLite database. Refusing to create a new database.');
    }

    const databasePath = path.resolve(env.DATABASE_PATH);
    let stat;
    let fd;
    try {
      stat = fs.statSync(databasePath);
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
      throw new Error(`Production database is unavailable or invalid at ${databasePath}. Refusing to create a blank database. ${error.message}`);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return databasePath;
  }

  return path.resolve(env.DATABASE_PATH || path.join(serverDir, 'data', 'hotel.db'));
}

module.exports = { resolveDatabasePath };
