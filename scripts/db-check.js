#!/usr/bin/env node
/**
 * Is the store sound, and if not, how bad is it?
 *
 *   node scripts/db-check.js              # the live database and every snapshot
 *   node scripts/db-check.js --live       # the live database alone (fast)
 *   node scripts/db-check.js --file <path>
 *   node scripts/db-check.js --quick      # quick_check instead of integrity_check
 *   node scripts/db-check.js --keys       # can this box still decrypt its wallets?
 *
 * Run this first when the log says "database disk image is malformed". It
 * answers the three questions a restore decision turns on: is the live file
 * damaged, which tables can still be read, and which snapshot is both sound
 * and recent enough to lose little.
 *
 * It never writes. It opens nothing read-write, takes no snapshot, and
 * repairs nothing - a tool you reach for in a bad moment should not be able
 * to make the bad moment worse.
 *
 * It also does not import src/config/database. That module opens the file
 * and runs its PRAGMAs on require, so on a badly damaged database it throws
 * from line one and takes any tool that imported it down with it. Paths come
 * from src/config/databasePaths, which touches nothing.
 *
 * Exit code 0 when everything checked is sound, 1 when anything is damaged,
 * so it can gate a deploy step or a cron.
 */
'use strict';

require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  DB_FILE, SIDECARS, BACKUP_DIR, SNAPSHOT,
} = require('../src/config/databasePaths');

const say = (line = '') => process.stdout.write(`${line}\n`);
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const LIVE_ONLY = flag('--live');
const KEYS = flag('--keys');
const QUICK = flag('--quick');
const ONE_FILE = option('--file');

const bytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const ago = (ms) => (ms < 3600000 ? `${Math.round(ms / 60000)}m` : ms < 86400000 ? `${Math.round(ms / 3600000)}h` : `${Math.round(ms / 86400000)}d`);

/**
 * Open a database file for reading only.
 *
 * `readOnly` matters for more than manners: opening read-write would let
 * SQLite replay a write-ahead log onto a file we have not decided to keep,
 * and on a damaged database that can turn a recoverable file into a lost
 * one. Nothing here needs to write, so nothing here may.
 */
function openReadOnly(file) {
  return new DatabaseSync(file, { readOnly: true });
}

/**
 * The verdict on one file: whether it opens, what the integrity check says,
 * and - when it opens at all - which tables can actually be read.
 *
 * Every step is caught separately, because the interesting cases are the
 * partial ones. A file that opens, reports damage, and still reads nine
 * tables out of twelve is a very different situation from one that will not
 * open, and lumping them together is how you end up restoring a fortnight-old
 * snapshot over a database that was mostly fine.
 */
function inspect(file) {
  const out = {
    file, exists: false, size: 0, opens: false, integrity: null, damaged: false,
    empty: false, tables: [], unreadable: [], error: null,
  };
  if (!fs.existsSync(file)) return out;
  out.exists = true;
  out.size = fs.statSync(file).size;

  let conn = null;
  try {
    conn = openReadOnly(file);
    out.opens = true;
  } catch (error) {
    out.error = error.message;
    out.damaged = true;
    return out;
  }

  try {
    const pragma = QUICK ? 'PRAGMA quick_check' : 'PRAGMA integrity_check';
    const key = QUICK ? 'quick_check' : 'integrity_check';
    const rows = conn.prepare(pragma).all().map((r) => r[key]);
    out.integrity = rows;
    out.damaged = !(rows.length === 1 && rows[0] === 'ok');
  } catch (error) {
    // The check itself throwing IS the finding - this is what the live
    // server reports as "database disk image is malformed".
    out.integrity = [error.message];
    out.damaged = true;
  }

  // Which tables still read. Done per table and per row count so a single
  // damaged page does not hide everything that is still there.
  try {
    const names = conn.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    ).all().map((r) => r.name);
    for (const name of names) {
      try {
        const { n } = conn.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get();
        // COUNT can be served from an index; touching the rows proves the
        // table body reads too. SELECT * and not SELECT data: `meta` is
        // (key, value), so naming the document column reports the one table
        // with a different schema as damaged every time.
        conn.prepare(`SELECT * FROM "${name}" LIMIT 50`).all();
        out.tables.push({ name, rows: n });
      } catch (error) {
        out.unreadable.push({ name, error: error.message });
        out.damaged = true;
      }
    }
  } catch (error) {
    out.error = out.error || `the table list could not be read: ${error.message}`;
    out.damaged = true;
  }

  try { conn.close(); } catch { /* already gone */ }

  // An empty file is a VALID empty database as far as SQLite is concerned:
  // it opens, integrity_check says ok, and nothing is wrong with it except
  // that it holds nothing. A failed VACUUM INTO leaves one behind, so they
  // turn up among the snapshots looking sound - and restoring one silently
  // empties the database. Sound and useful are not the same question.
  // Only for a file that is otherwise sound. A damaged database counts zero
  // rows too - its table list is what failed to read - and calling that one
  // "empty" would replace the careful damaged-file advice (stop the server,
  // keep the file, salvage) with a breezy "restore a snapshot".
  const total = out.tables.reduce((n, t) => n + t.rows, 0);
  if (out.opens && !out.damaged && (out.size === 0 || total === 0)) out.empty = true;

  return out;
}

function reportLive(result) {
  say(`Live database: ${path.basename(result.file)}`);
  if (!result.exists) {
    say('  does not exist - nothing to check.');
    return;
  }
  say(`  ${bytes(result.size)}, modified ${ago(Date.now() - fs.statSync(result.file).mtimeMs)} ago`);

  for (const sidecar of result.file === DB_FILE ? SIDECARS : []) {
    if (!fs.existsSync(sidecar)) continue;
    const s = fs.statSync(sidecar);
    // An empty -wal means a clean checkpoint, and -shm is scratch either
    // way. Only a log with bytes in it holds writes the file does not, and
    // saying so about an empty one sends you looking for data that is
    // already in the database.
    const note = !sidecar.endsWith('-wal')
      ? ' - shared-memory scratch, rebuilt on open; carries no data'
      : s.size > 0
        ? ' - holds writes not yet in the database file; it must travel with it'
        : ' - empty, so the database file is current';
    say(`  ${path.basename(sidecar)}: ${bytes(s.size)}${note}`);
  }

  if (!result.opens) {
    say(`  WILL NOT OPEN: ${result.error}`);
    say('  Nothing can be read from it in place. Restore a snapshot, or salvage with');
    say('  the sqlite3 CLI\'s ".recover" (see DEPLOYMENT.md).');
    return;
  }

  if (result.empty) {
    say('  integrity: ok, but the file is EMPTY - it holds no rows at all');
    say('  Restoring this would empty the database. A failed snapshot leaves a');
    say('  file like this behind; delete it so nothing picks it as "the latest".');
  } else if (!result.damaged) {
    say('  integrity: ok');
  } else {
    say('  integrity: DAMAGED');
    for (const line of result.integrity.slice(0, 12)) say(`    ${line}`);
    if (result.integrity.length > 12) say(`    ... ${result.integrity.length - 12} more`);
  }

  if (result.tables.length) {
    say(`  readable tables (${result.tables.length}):`);
    for (const t of result.tables) say(`    ${t.name.padEnd(20)} ${String(t.rows).padStart(8)} row(s)`);
  }
  if (result.unreadable.length) {
    say(`  UNREADABLE tables (${result.unreadable.length}):`);
    for (const t of result.unreadable) say(`    ${t.name.padEnd(20)} ${t.error}`);
  }
  // A file can open and still refuse to say what is in it. Reporting the
  // integrity line and then nothing else reads as "no tables", which is a
  // different and much calmer claim than the truth.
  if (result.opens && !result.tables.length && !result.unreadable.length) {
    say(`  no table could be listed${result.error ? `: ${result.error}` : ' - the schema itself does not read'}`);
  }
}

function reportSnapshots() {
  if (!fs.existsSync(BACKUP_DIR)) {
    say('');
    say(`No ${path.basename(BACKUP_DIR)}/ directory - there are no snapshots to restore from.`);
    return { sound: [], damaged: [] };
  }
  const files = fs.readdirSync(BACKUP_DIR).filter((f) => SNAPSHOT.test(f)).sort();
  say('');
  say(`Snapshots in ${BACKUP_DIR} (${files.length}):`);
  if (!files.length) {
    say('  none - BackupService has not written one, or they have been pruned away.');
    return { sound: [], damaged: [] };
  }

  const sound = [];
  const damaged = [];
  for (const name of files) {
    const full = path.join(BACKUP_DIR, name);
    const stat = fs.statSync(full);
    const age = ago(Date.now() - stat.mtimeMs);
    if (name.endsWith('.json')) {
      // A pre-SQLite snapshot. Valid JSON is the whole of its integrity.
      let ok = false;
      try { JSON.parse(fs.readFileSync(full, 'utf-8')); ok = true; } catch { /* damaged */ }
      say(`  ${ok ? 'ok     ' : 'BROKEN '} ${name}  ${bytes(stat.size).padStart(9)}  ${age} old  (JSON)`);
      (ok ? sound : damaged).push(name);
      continue;
    }
    const r = inspect(full);
    const rows = r.tables.reduce((n, t) => n + t.rows, 0);
    const verdict = r.damaged ? 'DAMAGED' : r.empty ? 'EMPTY  ' : 'ok     ';
    say(`  ${verdict} ${name}  ${bytes(stat.size).padStart(9)}  ${age} old  ${rows} row(s)`);
    // An empty snapshot is not somewhere to restore from, so it does not
    // count as sound - otherwise it can be recommended as "the newest".
    (r.damaged || r.empty ? damaged : sound).push(name);
  }
  return { sound, damaged };
}

/**
 * Can the keys in this database still be opened by this box?
 *
 * A sound file proves the bytes are intact, not that they are usable. Wallet
 * keys are sealed under KEY_ENCRYPTION_KEY from the environment, so a
 * database restored from elsewhere, or a .env replaced, leaves a database
 * that passes every integrity check and cannot sign a single payout. There
 * is no error until someone tries to get paid, which is the worst moment to
 * find out.
 *
 * Decrypts and throws the plaintext away - counts only, never a key, never a
 * fragment of one, not even in an error.
 */
function reportKeys() {
  say('');
  say('Wallet keys:');
  let db;
  let KeyVault;
  try {
    ({ db } = require('../src/config/database'));
    KeyVault = require('../src/services/crypto/KeyVault');
  } catch (error) {
    say(`  could not be checked: ${error.message}`);
    return 1;
  }

  const wallets = db.getAll('wallets');
  const live = wallets.filter((w) => w.isActive !== false && !w.closedAt);
  let sealed = 0;
  let plaintext = 0;
  let opened = 0;
  const failed = [];

  for (const wallet of live) {
    const stored = wallet.privateKey;
    if (!stored) continue;
    if (!String(stored).startsWith('enc.v1.')) { plaintext += 1; continue; }
    sealed += 1;
    try {
      const key = KeyVault.decrypt(stored);
      if (key && String(key).length > 0) opened += 1;
      else failed.push({ wallet, why: 'decrypted to nothing' });
    } catch (error) {
      // The message names the cause, not the value.
      failed.push({ wallet, why: error.message });
    }
  }

  say(`  ${live.length} active wallet(s): ${sealed} sealed, ${plaintext} stored in the clear`);
  if (sealed) say(`  ${opened}/${sealed} opened with this box's KEY_ENCRYPTION_KEY`);
  if (plaintext) {
    say(`  ${plaintext} wallet(s) hold an unencrypted key - run the migration to seal them`);
  }
  if (failed.length) {
    say('');
    say(`  ${failed.length} wallet(s) CANNOT BE OPENED:`);
    for (const { wallet, why } of failed.slice(0, 10)) {
      say(`    ${String(wallet.chain || '?').padEnd(5)} ${String(wallet.address || '?').slice(0, 16)}...  ${why}`);
    }
    say('');
    say('  These cannot sign a payout. Either KEY_ENCRYPTION_KEY is not the one');
    say('  these records were written with - a restored database and a replaced');
    say('  .env are the usual way that happens - or the records were altered.');
    say('  Do not re-encrypt them: restore the matching .env, or the database it');
    say('  belongs to. Re-sealing with the wrong key makes the loss permanent.');
    return 1;
  }
  if (sealed) say('  Every active wallet can be opened on this box.');
  return 0;
}

function main() {
  if (ONE_FILE) {
    const r = inspect(path.resolve(ONE_FILE));
    reportLive(r);
    return r.damaged ? 1 : 0;
  }

  const live = inspect(DB_FILE);
  reportLive(live);

  let snaps = { sound: [], damaged: [] };
  if (!LIVE_ONLY) snaps = reportSnapshots();

  let keyTrouble = 0;
  if (KEYS) {
    if (live.damaged) say('\nWallet keys: not checked - the database is damaged.');
    else keyTrouble = reportKeys();
  }

  say('');
  if (!live.damaged && !live.empty && live.exists) {
    say(keyTrouble ? 'The file is sound, but its keys cannot be opened here.' : 'The live database is sound.');
    if (keyTrouble) return 1;
    if (snaps.damaged.length) {
      say(`${snaps.damaged.length} snapshot(s) are damaged or empty - delete them, so that`);
      say('"restore the latest" cannot pick one.');
      return 1;
    }
    return 0;
  }
  if (live.empty) {
    say('The live database is empty. If that is not expected, restore a snapshot.');
    return 1;
  }
  if (!live.exists) return 0;

  // The advice is the point of the tool, so it is stated rather than implied.
  say('The live database is damaged. Before restoring anything:');
  say('');
  say('  1. Stop the server, so nothing writes to a file you are deciding about:');
  say('       pm2 stop etheroute-api');
  say('  2. Copy the damaged file and its log aside, by hand, not through SQLite:');
  say('       cp database.sqlite database.sqlite.damaged  (and -wal, -shm if present)');
  say('     A salvage may read more out of it than the newest sound snapshot holds.');
  if (snaps.sound.length) {
    const newest = snaps.sound[snaps.sound.length - 1];
    const age = ago(Date.now() - fs.statSync(path.join(BACKUP_DIR, newest)).mtimeMs);
    say(`  3. The newest sound snapshot is ${newest} (${age} old):`);
    say(`       node scripts/restore.js ${newest}`);
    say(`     Everything recorded in the last ${age} is not in it. Salvage first if that matters.`);
  } else {
    say('  3. No sound snapshot was found, so a restore is not an option here.');
    say('     Salvage with the sqlite3 CLI: sqlite3 database.sqlite ".recover" > dump.sql');
  }
  return 1;
}

process.exitCode = main();
