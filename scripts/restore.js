'use strict';

/**
 * Restore the database from a timestamped snapshot written by BackupService.
 *
 *   node scripts/restore.js                 # list available snapshots
 *   node scripts/restore.js --latest        # restore the newest snapshot
 *   node scripts/restore.js database-2026-09-16T18-00-00-000Z.sqlite
 *   node scripts/restore.js --json /path/to/database.json
 *
 * A snapshot from before the SQLite store (database-<stamp>.json) restores
 * too: its records are imported in place of what is there. --json imports
 * any JSON export the same way (a database.json an older build wrote after
 * the move, say).
 *
 * The current database is saved to database.pre-restore.<ts>.sqlite first,
 * so a restore is itself reversible. Stop the server before restoring.
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// Paths only. Requiring src/config/database here would open the damaged
// file and run its PRAGMAs before this script's first line, which is how
// this tool used to die on exactly the databases it exists to replace.
// The live connection is pulled in lazily, and only for the JSON path.
const {
  DB_FILE, DB_DIR, SIDECARS, BACKUP_DIR, SNAPSHOT,
} = require('../src/config/databasePaths');

function listSnapshots() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR).filter((f) => SNAPSHOT.test(f)).sort();
}

/**
 * Put the current database aside before replacing it.
 *
 * VACUUM INTO first, which compacts and proves the copy readable. When the
 * current database is too damaged for that - the whole reason most restores
 * happen - fall back to copying the bytes, log and all. A damaged copy is
 * still worth having: a salvage can often read more out of it than the
 * newest snapshot holds, and once it is overwritten that option is gone.
 *
 * Only an inability to do either stops the restore.
 *
 * Returns the live connection when one was opened, so the caller can decide
 * when to close it. Closing it here looks tidy and breaks the JSON path:
 * `require` hands back the same cached module, connection and all, so the
 * import that follows gets a closed database and "database is not open".
 */
function setAside(stamp) {
  const clean = path.join(DB_DIR, `database.pre-restore.${stamp}.sqlite`);
  let live = null;
  try {
    live = require('../src/config/database').db;
    live.snapshotTo(clean);
    return { path: clean, how: 'snapshot', db: live };
  } catch (error) {
    console.log(`A clean copy could not be taken (${error.message}).`);
    console.log('Copying the file as it stands instead, so a salvage stays possible.');
  }

  const raw = path.join(DB_DIR, `database.damaged.${stamp}.sqlite`);
  try {
    fs.copyFileSync(DB_FILE, raw);
    // The log holds writes the file does not, so it goes too, under the
    // matching name - a -wal only means anything beside its own database.
    for (const sidecar of SIDECARS) {
      if (fs.existsSync(sidecar)) {
        fs.copyFileSync(sidecar, raw + sidecar.slice(sidecar.lastIndexOf('-')));
      }
    }
    return { path: raw, how: 'raw copy', db: live };
  } catch (error) {
    console.error(`The current database could not be copied aside: ${error.message}`);
    console.error('Refusing to replace a file that cannot be backed up first.');
    process.exit(1);
  }
  return null;
}

/**
 * Refuse to restore a snapshot that is itself damaged. Checking costs a
 * second and the alternative is replacing a database that reads most of its
 * tables with one that reads none.
 */
function verifySnapshot(file) {
  if (file.endsWith('.json')) {
    try { JSON.parse(fs.readFileSync(file, 'utf-8')); return; } catch (error) {
      console.error(`${path.basename(file)} is not valid JSON: ${error.message}`);
      process.exit(1);
    }
  }
  let conn = null;
  try {
    conn = new DatabaseSync(file, { readOnly: true });
    const rows = conn.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check);
    if (!(rows.length === 1 && rows[0] === 'ok')) {
      console.error(`${path.basename(file)} is itself damaged:`);
      for (const line of rows.slice(0, 8)) console.error(`  ${line}`);
      console.error('Pick another snapshot - "node scripts/db-check.js" lists which are sound.');
      process.exit(1);
    }

    // Sound is not the same as useful. An empty file is a valid empty
    // database - it opens, integrity_check says ok - and a failed VACUUM
    // INTO leaves one behind, so empty snapshots sit in the backups
    // directory looking fine. Restoring one empties the database and the
    // run reports success, which is the worst shape a bug can take here.
    const names = conn.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'meta'`,
    ).all().map((r) => r.name);
    let total = 0;
    for (const name of names) total += conn.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n;
    if (total === 0) {
      console.error(`${path.basename(file)} is empty - it holds no rows at all.`);
      console.error('Restoring it would empty the database. This is what a failed snapshot');
      console.error('leaves behind; delete it, and pick one that "node scripts/db-check.js"');
      console.error('reports as ok.');
      process.exit(1);
    }
  } catch (error) {
    console.error(`${path.basename(file)} could not be read: ${error.message}`);
    console.error('Pick another snapshot - "node scripts/db-check.js" lists which are sound.');
    process.exit(1);
  } finally {
    try { conn?.close(); } catch { /* already gone */ }
  }
}

function main() {
  const arg = process.argv[2];
  const snaps = listSnapshots();

  if (!arg) {
    if (!snaps.length) {
      console.log('No snapshots found in', BACKUP_DIR);
      return;
    }
    console.log('Available snapshots (newest last):\n');
    snaps.forEach((f) => console.log('  ' + f));
    console.log('\nRestore with:  node scripts/restore.js --latest');
    console.log('          or:  node scripts/restore.js <filename>');
    return;
  }

  const fromJson = arg === '--json' ? process.argv[3] : null;
  if (arg === '--json' && !fromJson) {
    console.error('--json needs the path of the JSON file to import.');
    process.exit(1);
  }
  const chosen = fromJson ? path.basename(fromJson) : (arg === '--latest' ? snaps[snaps.length - 1] : arg);
  if (!chosen) {
    console.error('No snapshot to restore.');
    process.exit(1);
  }
  const src = fromJson ? path.resolve(fromJson) : path.join(BACKUP_DIR, chosen);
  if (!fs.existsSync(src)) {
    console.error('Snapshot not found:', src);
    process.exit(1);
  }

  // Checked before anything is touched: a damaged snapshot replacing a
  // partly-readable database is a strictly worse position to be in.
  verifySnapshot(src);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const aside = setAside(stamp);
  console.log(`Current database kept as ${path.basename(aside.path)} (${aside.how}).`);

  if (chosen.endsWith('.json')) {
    // A snapshot of the JSON store: import its records over what is there.
    // This path needs a working connection - the one setAside already
    // opened, or a fresh import if it never got that far.
    const db = aside.db || require('../src/config/database').db;
    const data = JSON.parse(fs.readFileSync(src, 'utf-8'));
    const imported = db.replaceAll(data);
    db.close();
    console.log(`Restored ${chosen}: ${imported} records imported into ${path.basename(DB_FILE)}`);
  } else {
    // A SQLite snapshot replaces the file. The log and shared-memory files
    // belong to the old database and must go with it, or SQLite would
    // replay the old log onto the restored file. No connection is opened
    // here - this is the path that has to work when nothing will open - but
    // one setAside opened is released, so the file can be replaced.
    try { aside.db?.close(); } catch { /* already gone */ }
    for (const sidecar of SIDECARS) {
      try { fs.unlinkSync(sidecar); } catch { /* none left, which is the usual case */ }
    }
    fs.copyFileSync(src, DB_FILE);
    console.log('Restored', chosen, '->', path.basename(DB_FILE));
  }
  console.log('Start the server to load the restored data.');
  console.log('Confirm with: node scripts/db-check.js --live');
}

main();
