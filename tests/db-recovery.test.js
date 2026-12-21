/**
 * Recovering from a corrupt store.
 *
 * The live server reported "database disk image is malformed" and the tool
 * meant to recover from it could not start: scripts/restore.js required
 * src/config/database, which opens the file and runs its PRAGMAs at module
 * load, so a badly damaged database threw before the script's first line.
 *
 * These tests damage real SQLite files - scribbling over pages, which is the
 * shape real corruption takes - and drive the tools against them. Nothing
 * here touches the project's own data directory.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-long-enough-for-validation-32';
process.env.KEY_ENCRYPTION_KEY = process.env.KEY_ENCRYPTION_KEY || 'test-key-encryption-secret-32-chars-min';
process.env.PROXY_DIR = process.env.PROXY_DIR || require('node:fs').mkdtempSync(
  require('node:path').join(require('node:os').tmpdir(), 'etheroute-proxies-')
);

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const CHECK = path.join(ROOT, 'scripts/db-check.js');
const RESTORE = path.join(ROOT, 'scripts/restore.js');

/** A data directory of its own, seeded through the real store. */
function freshStore({ wallets = 40, snapshot = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-db-'));
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  const seed = `
    const { db } = require(${JSON.stringify(path.join(ROOT, 'src/config/database'))});
    db.create('users', { id: 'u1', username: 'real-user' });
    for (let i = 0; i < ${wallets}; i += 1) {
      db.create('wallets', { id: 'w' + i, clientId: 'u1', address: '0x' + String(i).padStart(40, '0'), chain: 'ETH' });
    }
    for (let i = 0; i < 300; i += 1) {
      db.create('chainHealth', { id: 'h' + i, chain: 'ETH', at: new Date().toISOString(), note: 'x'.repeat(120) });
    }
    ${snapshot ? `db.snapshotTo(${JSON.stringify(path.join(dir, 'backups/database-2026-12-20T00-00-00-000Z.sqlite'))});` : ''}
    db.close();
  `;
  execFileSync(process.execPath, ['-e', seed], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dir }, stdio: 'ignore',
  });
  return dir;
}

/** Scribble over the file's pages, the way a bad disk or a bad write does. */
function damage(file, { from = 4096, step = 4096 } = {}) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r+');
  try {
    for (let off = from; off < size - 600; off += step) {
      fs.writeSync(fd, Buffer.alloc(400, 0x5a), 0, 400, off + 30);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Damage only the pages of one table, leaving the rest readable. */
function damageOneTable(file, table) {
  const conn = new DatabaseSync(file, { readOnly: true });
  const { rootpage } = conn.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(table);
  const { page_size: pageSize } = conn.prepare('PRAGMA page_size').get();
  conn.close();

  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r+');
  try {
    for (let pg = rootpage; pg < rootpage + 5; pg += 1) {
      const off = (pg - 1) * pageSize;
      if (off + pageSize <= size) fs.writeSync(fd, Buffer.alloc(pageSize - 16, 0x7e), 0, pageSize - 16, off + 12);
    }
  } finally {
    fs.closeSync(fd);
  }
}

const run = (script, args, dir) => {
  try {
    return {
      code: 0,
      out: execFileSync(process.execPath, [script, ...args], {
        cwd: ROOT, encoding: 'utf-8', env: { ...process.env, DATA_DIR: dir }, timeout: 120000,
      }),
    };
  } catch (error) {
    return { code: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
};

const rows = (dir, table) => {
  const out = execFileSync(process.execPath, ['-e', `
    const { db } = require(${JSON.stringify(path.join(ROOT, 'src/config/database'))});
    process.stdout.write(String(db.getAll(${JSON.stringify(table)}).length));
  `], { cwd: ROOT, encoding: 'utf-8', env: { ...process.env, DATA_DIR: dir } });
  return Number(out.trim().split(/\s+/).pop());
};

describe('Finding out how bad it is', () => {
  test('a sound database reports sound, and says so with exit code 0', () => {
    const dir = freshStore();
    const { code, out } = run(CHECK, ['--live'], dir);
    assert.equal(code, 0);
    assert.match(out, /integrity: ok/);
    assert.match(out, /wallets\s+40 row\(s\)/);
    assert.match(out, /The live database is sound/);
  });

  test('one damaged table is reported as one damaged table, not as a lost database', () => {
    // The production shape: the file opens, most tables read, one throws.
    // Reporting that as total loss is what sends someone restoring a
    // fortnight-old snapshot over a database that was mostly fine.
    const dir = freshStore();
    damageOneTable(path.join(dir, 'database.sqlite'), 'chainHealth');

    const { code, out } = run(CHECK, ['--live'], dir);
    assert.equal(code, 1, 'damage is a failure exit, so a cron can gate on it');
    assert.match(out, /integrity: DAMAGED/);
    assert.match(out, /UNREADABLE tables \(1\)/);
    assert.match(out, /chainHealth\s+database disk image is malformed/);
    // and the good news is still reported
    assert.match(out, /readable tables/);
    assert.match(out, /wallets\s+40 row\(s\)/);
    assert.match(out, /users\s+1 row\(s\)/);
  });

  test('`meta` is not reported as damaged just for having its own schema', () => {
    // meta is (key, value), every other table is (id, data). A row probe
    // that selects the document column calls it corrupt on a healthy store.
    const dir = freshStore();
    const { out } = run(CHECK, ['--live'], dir);
    assert.ok(!/meta\s+no such column/.test(out), out);
    assert.match(out, /The live database is sound/);
  });

  test('a database that will not open at all says so instead of crashing', () => {
    const dir = freshStore();
    damage(path.join(dir, 'database.sqlite'));
    const { code, out } = run(CHECK, ['--live'], dir);
    assert.equal(code, 1);
    assert.match(out, /malformed/);
    assert.match(out, /pm2 stop etheroute-api/, 'it says what to do first');
    assert.match(out, /cp database\.sqlite database\.sqlite\.damaged/, 'and to keep the damaged file');
  });

  test('it writes nothing - not even a snapshot - whatever it finds', () => {
    const dir = freshStore();
    const file = path.join(dir, 'database.sqlite');
    damageOneTable(file, 'chainHealth');
    const before = fs.readdirSync(dir).sort();
    const digest = fs.statSync(file).size;

    run(CHECK, [], dir);

    assert.deepStrictEqual(fs.readdirSync(dir).sort(), before, 'no new files');
    assert.equal(fs.statSync(file).size, digest, 'the database is not rewritten');
  });
});

describe('Restoring', () => {
  test('a snapshot restores over a database too damaged to open', () => {
    // The case the tool exists for, and the case it used to die on: the
    // safety copy went through VACUUM INTO, which throws on a corrupt file.
    const dir = freshStore({ snapshot: true });
    damage(path.join(dir, 'database.sqlite'));

    const { code, out } = run(RESTORE, ['--latest'], dir);
    assert.equal(code, 0, out);
    assert.match(out, /Copying the file as it stands instead/);
    assert.match(out, /raw copy/);
    assert.match(out, /Restored database-2026-12-20/);

    assert.equal(rows(dir, 'wallets'), 40, 'the data is back');
    assert.equal(rows(dir, 'users'), 1);
  });

  test('the damaged file is kept, with its log, so a salvage stays possible', () => {
    const dir = freshStore({ snapshot: true });
    damage(path.join(dir, 'database.sqlite'));
    run(RESTORE, ['--latest'], dir);

    const kept = fs.readdirSync(dir).filter((f) => f.startsWith('database.damaged.'));
    assert.ok(kept.some((f) => f.endsWith('.sqlite')), `the damaged database is kept: ${kept}`);
    // A -wal only means anything beside its own database, so it travels
    // under the matching name rather than being left behind.
    const base = kept.find((f) => f.endsWith('.sqlite'));
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(path.join(dir, `database.sqlite${suffix}`))) {
        assert.ok(kept.includes(base + suffix), `${suffix} travels with it`);
      }
    }
  });

  test('a healthy database is set aside as a clean snapshot, not a raw copy', () => {
    const dir = freshStore({ snapshot: true });
    const { code, out } = run(RESTORE, ['--latest'], dir);
    assert.equal(code, 0, out);
    assert.match(out, /\(snapshot\)/, 'VACUUM INTO when it can');
    assert.ok(!/Copying the file as it stands/.test(out), 'no fallback needed');
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('database.pre-restore.')), 'kept under the reversible name');
  });

  test('a damaged snapshot is refused, and the live database is left alone', () => {
    const dir = freshStore({ snapshot: true });
    const snap = path.join(dir, 'backups/database-2026-12-20T00-00-00-000Z.sqlite');
    damage(snap);
    const live = path.join(dir, 'database.sqlite');
    const sizeBefore = fs.statSync(live).size;

    const { code, out } = run(RESTORE, ['--latest'], dir);
    assert.equal(code, 1, 'a refusal is a failure exit');
    assert.match(out, /could not be read|is itself damaged/);
    assert.match(out, /db-check\.js/, 'it points at the tool that lists sound snapshots');

    assert.equal(fs.statSync(live).size, sizeBefore, 'the live file is untouched');
    assert.equal(rows(dir, 'wallets'), 40, 'and still reads');
    assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith('database.pre-restore.')), 'nothing was set aside either');
  });

  test('db-check lists which snapshots are sound, so the refusal is actionable', () => {
    const dir = freshStore({ snapshot: true });
    damage(path.join(dir, 'backups/database-2026-12-20T00-00-00-000Z.sqlite'));
    const { out } = run(CHECK, [], dir);
    assert.match(out, /DAMAGED database-2026-12-20/);
  });
});

describe('An empty snapshot', () => {
  // SQLite reads a 0-byte file as a valid, empty database: it opens and
  // integrity_check says ok. A failed VACUUM INTO leaves one behind, so they
  // accumulate among the snapshots looking sound. Restoring one empties the
  // database and reports success - found on a live box holding two of them.
  const emptySnapshot = (dir, name) => {
    const file = path.join(dir, 'backups', name);
    fs.writeFileSync(file, '');
    return file;
  };

  test('is reported as EMPTY, not as ok', () => {
    const dir = freshStore({ snapshot: true });
    emptySnapshot(dir, 'database-2026-12-21T17-38-19-176Z.sqlite');
    const { code, out } = run(CHECK, [], dir);
    assert.match(out, /EMPTY\s+database-2026-12-21T17-38-19/);
    assert.equal(code, 1, 'an empty snapshot is a finding, not a clean bill');
    assert.match(out, /delete them/);
  });

  test('is never offered as the one to restore', () => {
    const dir = freshStore({ snapshot: true });
    // Sorts last, so it is "the latest" by the naming BackupService uses.
    emptySnapshot(dir, 'database-2026-12-99T99-99-99-999Z.sqlite');
    const { out } = run(CHECK, [], dir);
    const advice = out.slice(out.indexOf('newest sound snapshot'));
    assert.ok(!advice.includes('2026-12-99'), `the empty one is not recommended:\n${out}`);
  });

  test('restoring it is refused, and the data survives', () => {
    const dir = freshStore({ snapshot: true });
    emptySnapshot(dir, 'database-2026-12-99T99-99-99-999Z.sqlite');

    const { code, out } = run(RESTORE, ['--latest'], dir);
    assert.equal(code, 1, 'refused');
    assert.match(out, /is empty - it holds no rows at all/);
    assert.equal(rows(dir, 'wallets'), 40, 'the database is untouched');
    assert.ok(
      !fs.readdirSync(dir).some((f) => f.startsWith('database.pre-restore.')),
      'and it refused before setting anything aside',
    );
  });

  test('a failed snapshot does not leave one behind', () => {
    // The source of them: VACUUM INTO creates the file before it writes.
    // One damaged table, not a destroyed file: BackupService requires the
    // store, so the database has to still open for the snapshot to be the
    // thing that fails.
    const dir = freshStore();
    damageOneTable(path.join(dir, 'database.sqlite'), 'chainHealth');
    const out = execFileSync(process.execPath, ['-e', `
      const Backup = require(${JSON.stringify(path.join(ROOT, 'src/services/BackupService'))});
      process.stdout.write(String(Backup.snapshot && Backup.snapshot()));
    `], { cwd: ROOT, encoding: 'utf-8', env: { ...process.env, DATA_DIR: dir } }).trim();

    assert.match(out, /null$/, 'the snapshot reports failure');
    const left = fs.readdirSync(path.join(dir, 'backups'));
    assert.deepStrictEqual(left, [], `no 0-byte file left behind: ${left}`);
  });
});

describe('Whether the keys still open', () => {
  // A sound file proves the bytes are intact, not that they are usable.
  // Wallet keys are sealed under KEY_ENCRYPTION_KEY from the environment, so
  // a database restored from elsewhere - or a replaced .env - passes every
  // integrity check and cannot sign a payout. Nothing says so until someone
  // tries to get paid.
  const ORIGINAL = 'original-master-key-32-characters-min';
  const OTHER = 'a-different-master-key-32-chars-min!';

  function sealedStore(masterKey) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-keys-'));
    execFileSync(process.execPath, ['-e', `
      const { db } = require(${JSON.stringify(path.join(ROOT, 'src/config/database'))});
      const KeyVault = require(${JSON.stringify(path.join(ROOT, 'src/services/crypto/KeyVault'))});
      db.create('users', { id: 'u1', username: 'm' });
      for (const c of ['ETH', 'BTC', 'SOL']) {
        db.create('wallets', {
          id: 'w-' + c, clientId: 'u1', chain: c, address: 'addr-' + c, isActive: true,
          privateKey: KeyVault.encrypt('pretend-key-' + c),
          seedPhrase: KeyVault.encrypt('word1 word2 word3'),
        });
      }
      db.close();
    `], { cwd: ROOT, env: { ...process.env, DATA_DIR: dir, KEY_ENCRYPTION_KEY: masterKey }, stdio: 'ignore' });
    return dir;
  }

  const checkKeys = (dir, masterKey) => {
    try {
      return {
        code: 0,
        out: execFileSync(process.execPath, [CHECK, '--live', '--keys'], {
          cwd: ROOT, encoding: 'utf-8', timeout: 120000,
          env: { ...process.env, DATA_DIR: dir, KEY_ENCRYPTION_KEY: masterKey },
        }),
      };
    } catch (error) {
      return { code: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
    }
  };

  test('the matching key opens every wallet', () => {
    const dir = sealedStore(ORIGINAL);
    const { code, out } = checkKeys(dir, ORIGINAL);
    assert.equal(code, 0);
    assert.match(out, /3\/3 opened/);
    assert.match(out, /Every active wallet can be opened/);
  });

  test('a replaced KEY_ENCRYPTION_KEY is caught here, not at the first payout', () => {
    const dir = sealedStore(ORIGINAL);
    const { code, out } = checkKeys(dir, OTHER);
    assert.equal(code, 1, 'a database that cannot sign is not a pass');
    assert.match(out, /0\/3 opened/);
    assert.match(out, /CANNOT BE OPENED/);
    assert.match(out, /KEY_ENCRYPTION_KEY may have changed/);
    assert.match(out, /The file is sound, but its keys cannot be opened here/);
    // The advice matters as much as the finding: re-sealing with the wrong
    // key is the one action that makes the loss permanent.
    assert.match(out, /Re-sealing with the wrong key makes the loss permanent/);
  });

  test('it never prints a key, or a fragment of one, even when it fails', () => {
    const dir = sealedStore(ORIGINAL);
    for (const key of [ORIGINAL, OTHER]) {
      const { out } = checkKeys(dir, key);
      assert.ok(!/pretend-key/.test(out), 'no plaintext private key');
      assert.ok(!/word1|word2|word3/.test(out), 'no seed phrase');
      assert.ok(!out.includes(key), 'and not the master key either');
    }
  });

  test('it is not run against a damaged database, where it would prove nothing', () => {
    const dir = sealedStore(ORIGINAL);
    damage(path.join(dir, 'database.sqlite'));
    const { out } = checkKeys(dir, ORIGINAL);
    assert.match(out, /not checked - the database is damaged/);
  });

  test('a wallet still holding a cleartext key is reported as such', () => {
    const dir = sealedStore(ORIGINAL);
    execFileSync(process.execPath, ['-e', `
      const { db } = require(${JSON.stringify(path.join(ROOT, 'src/config/database'))});
      db.update('wallets', 'w-ETH', { privateKey: 'not-sealed-at-all' });
      db.close();
    `], { cwd: ROOT, env: { ...process.env, DATA_DIR: dir, KEY_ENCRYPTION_KEY: ORIGINAL }, stdio: 'ignore' });

    const { out } = checkKeys(dir, ORIGINAL);
    assert.match(out, /1 stored in the clear/);
    assert.match(out, /run the migration to seal them/);
    assert.ok(!/not-sealed-at-all/.test(out), 'and the key itself is still not printed');
  });
});

describe('Wired so it cannot regress', () => {
  test('neither tool opens the store just to find out where it is', () => {
    // The bug itself: requiring src/config/database runs `new DatabaseSync`
    // and `PRAGMA journal_mode = WAL` at module load. A tool for a database
    // that will not open must not do that at the top of the file.
    for (const script of [CHECK, RESTORE]) {
      const source = fs.readFileSync(script, 'utf-8');
      const topLevel = source.split(/\nfunction |\nasync function /)[0];
      assert.ok(
        !/^const .*require\('\.\.\/src\/config\/database'\)/m.test(topLevel),
        `${path.basename(script)} must not require the live store at the top level`,
      );
      assert.match(source, /databasePaths/, `${path.basename(script)} takes its paths from databasePaths`);
    }
  });

  test('databasePaths opens nothing', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/config/databasePaths.js'), 'utf-8');
    // What it requires, not what it talks about - the file's own comment
    // names node:sqlite to explain why it does not use it.
    const requires = [...source.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
    assert.deepStrictEqual(requires, ['path', './env'], `only path and env: ${requires}`);
    assert.ok(!/DatabaseSync|new Database/.test(source), 'no connection is opened');
    assert.ok(!/\bfs\.[a-z]/.test(source), 'and it does not touch the filesystem either');
  });

  test('the store and the paths module agree on where the file is', () => {
    const out = execFileSync(process.execPath, ['-e', `
      const live = require(${JSON.stringify(path.join(ROOT, 'src/config/database'))});
      const paths = require(${JSON.stringify(path.join(ROOT, 'src/config/databasePaths'))});
      process.stdout.write(JSON.stringify({ a: live.DB_FILE, b: paths.DB_FILE, c: live.DB_DIR, d: paths.DB_DIR }));
    `], { cwd: ROOT, encoding: 'utf-8', env: { ...process.env, DATA_DIR: freshStore({ wallets: 1 }) } });
    const { a, b, c, d } = JSON.parse(out.slice(out.indexOf('{')));
    assert.equal(a, b, 'DB_FILE');
    assert.equal(c, d, 'DB_DIR');
  });

  test('db:check is a script, so it is reachable without remembering the path', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
    assert.equal(pkg.scripts['db:check'], 'node scripts/db-check.js');
  });
});
