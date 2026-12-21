'use strict';

/**
 * Where the store lives, without opening it.
 *
 * `database.js` opens the file at module load - the connection and its
 * PRAGMAs run on `require`. That is right for the server, and wrong for a
 * tool whose job is to look at a database that will not open: requiring
 * `database.js` to find out where the file is throws "database disk image
 * is malformed" from line one, before the tool's own code runs. That is
 * exactly how scripts/restore.js came to be unusable in the one case it
 * exists for.
 *
 * So the paths live here, computed and never dereferenced. Nothing in this
 * file touches the filesystem or node:sqlite, and anything that needs to
 * survive a damaged database - db-check, restore - takes its paths from
 * here and opens what it chooses, when it chooses.
 */

const path = require('path');
const { config } = require('./env');

const DB_DIR = config.dataDir
  ? path.resolve(config.dataDir)
  : path.join(__dirname, '../../data');

const DB_FILE = path.join(DB_DIR, 'database.sqlite');

/** SQLite's sidecars. They belong to DB_FILE and travel with it or not at all. */
const SIDECARS = ['-wal', '-shm'].map((suffix) => DB_FILE + suffix);

/** Where BackupService writes its snapshots. */
const BACKUP_DIR = path.join(DB_DIR, 'backups');

/** The naming BackupService uses; `.json` ones predate the SQLite store. */
const SNAPSHOT = /^database-.*\.(sqlite|json)$/;

/** The store SQLite replaced. Read once on the first start, never written. */
const LEGACY_JSON_FILE = path.join(DB_DIR, 'database.json');
const LEGACY_BACKUP_FILE = path.join(DB_DIR, 'database.backup.json');

module.exports = {
  DB_DIR,
  DB_FILE,
  SIDECARS,
  BACKUP_DIR,
  SNAPSHOT,
  LEGACY_JSON_FILE,
  LEGACY_BACKUP_FILE,
};
