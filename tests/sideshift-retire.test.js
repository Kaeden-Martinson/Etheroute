/**
 * Retiring the SideShift accounts whose secrets are public: the right ones,
 * on evidence from the repository's own history, without stranding the swap
 * routes by accident and without printing a secret.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-long-enough-for-validation-32';
process.env.KEY_ENCRYPTION_KEY = process.env.KEY_ENCRYPTION_KEY || 'test-key-encryption-secret-32-chars-min';
process.env.DATA_DIR = process.env.DATA_DIR || require('node:fs').mkdtempSync(
  require('node:path').join(require('node:os').tmpdir(), 'etheroute-test-')
);

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/retire-sideshift-accounts.js');

/** A secret that cannot be in history, because it is made here. */
const fresh = () => crypto.randomBytes(16).toString('hex');

/**
 * One secret that genuinely is in this repository's history, read from the
 * blob itself. Null once the history has been purged, which is the point at
 * which the test that needs it no longer has anything to prove.
 */
function aPublishedSecret() {
  try {
    const commits = execFileSync('git', ['log', '--all', '--format=%h', '--', 'data/accounts.json'], {
      cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).split(/\r?\n/).filter(Boolean);
    for (const hash of commits) {
      try {
        const text = execFileSync('git', ['show', `${hash}:data/accounts.json`], {
          cwd: ROOT, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
        });
        const found = (JSON.parse(text).accounts || []).find((a) => a.secret);
        if (found) return found.secret;
      } catch { /* the commit that deleted it */ }
    }
  } catch { /* no git */ }
  return null;
}

const account = (over) => ({
  id: 'account_x', affiliateId: 'AFF1', secret: fresh(),
  // A made-up pair, shaped like the real thing so the guard's own rule is
  // exercised by the fixtures it ships with. secrets-check: allow
  proxyUrl: 'http://a1b2c3d4:9x7Qm2Lp4w@p.example.net:80',
  active: true, requestCount: 0, lastUsed: null,
  createdAt: '2026-09-16T03:07:32.198Z',
  ...over,
});

/** A temporary accounts.json, and a runner pointed at it. */
function fixture(accounts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-sideshift-'));
  const file = path.join(dir, 'accounts.json');
  fs.writeFileSync(file, JSON.stringify({ accounts }, null, 2));

  const run = (...args) => {
    try {
      const out = execFileSync(process.execPath, [SCRIPT, ...args], {
        cwd: ROOT, encoding: 'utf-8', timeout: 120000,
        env: { ...process.env, SIDESHIFT_ACCOUNTS_FILE: file },
      });
      return { code: 0, out };
    } catch (error) {
      return { code: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
    }
  };

  const read = () => JSON.parse(fs.readFileSync(file, 'utf-8')).accounts;
  return { file, run, read };
}

describe('Finding the exposed accounts', () => {
  test('a secret that is in git history is recognised as published', (t) => {
    const published = aPublishedSecret();
    if (!published) return t.skip('no data/accounts.json left in history - nothing to match against');

    const { run, read } = fixture([
      account({ id: 'account_leaked', secret: published }),
      account({ id: 'account_clean' }),
    ]);

    const { out } = run();
    assert.match(out, /1 live account\(s\) have a published secret/);
    assert.match(out, /account_leaked/);
    assert.match(out, /account_clean/);
    assert.match(out, /1 account\(s\) have no secret in history and are left alone/);
    // Named by the commit that published it, so the claim can be checked.
    assert.match(out, /account_leaked.*IN USE.*[0-9a-f]{7} \(\d{4}-\d{2}-\d{2}\)/);
    assert.ok(!out.includes(published), 'a secret is never printed');

    assert.equal(read().filter((a) => a.active !== false).length, 2, 'a report writes nothing');
  });

  test('an account stamped by an earlier run stays exposed even with nothing in history', () => {
    const { run } = fixture([
      account({ id: 'account_stamped', active: false, exposedReason: 'secret published in repository history' }),
      account({ id: 'account_clean' }),
    ]);
    const { out } = run();
    assert.match(out, /account_stamped.*retired.*recorded by an earlier run/);
    assert.match(out, /Every exposed account is already out of rotation/);
  });

  test('nothing published means nothing to do', () => {
    const { run, out } = { ...fixture([account({ id: 'a' }), account({ id: 'b' })]) };
    const result = run();
    assert.equal(result.code, 0);
    assert.match(result.out, /Nothing to retire/);
    assert.ok(out === undefined);
  });
});

describe('Retiring them', () => {
  test('marks them inactive, keeps the request history, and is safe to run twice', () => {
    const { run, read } = fixture([
      account({ id: 'account_leaked', active: false, exposedReason: 'secret published in repository history' }),
      account({ id: 'account_live', requestCount: 6, lastUsed: '2026-09-16T15:45:19.857Z', exposedReason: 'secret published in repository history', active: true }),
      // One clean account, so this test is about what retirement keeps on the
      // record rather than about emptying the rotation (covered below).
      account({ id: 'account_clean' }),
    ]);

    const first = run('--yes');
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /Retired 1 account\(s\)\. 1 active\./);
    assert.match(first.out, /pm2 restart etheroute-api/, 'the service caches accounts.json at start-up');

    const after = read().find((a) => a.id === 'account_live');
    assert.equal(after.active, false);
    assert.equal(after.exposedReason, 'secret published in repository history');
    assert.ok(after.exposedAt, 'stamped with when it happened');
    assert.equal(after.requestCount, 6, 'what it did is still on the record');
    assert.equal(after.lastUsed, '2026-09-16T15:45:19.857Z');
    assert.ok(after.secret, 'the secret stays - it is public either way, and it is how a later run recognises the account');

    const again = run('--yes');
    assert.match(again.out, /Every exposed account is already out of rotation/);
  });

  test('refuses to empty the rotation without being told to, and writes nothing', () => {
    const { run, read } = fixture([
      account({ id: 'account_only', exposedReason: 'secret published in repository history' }),
    ]);

    const refused = run('--yes');
    assert.equal(refused.code, 1, 'a refusal is a failure, so a deploy script stops');
    assert.match(refused.out, /leaves no active account at all/);
    assert.match(refused.out, /every SideShift quote and\s+shift will fail/);
    assert.match(refused.out, /DEX and THORChain routes are unaffected/);
    assert.match(refused.out, /Nothing was written/);
    assert.equal(read()[0].active, true, 'and nothing was');

    const forced = run('--yes', '--allow-empty');
    assert.equal(forced.code, 0);
    assert.equal(read()[0].active, false);
  });

  test('leaving one clean account active needs no warning', () => {
    const { run, read } = fixture([
      account({ id: 'account_leaked', exposedReason: 'secret published in repository history' }),
      account({ id: 'account_clean' }),
    ]);

    const { code, out } = run('--yes');
    assert.equal(code, 0);
    assert.match(out, /Retired 1 account\(s\)\. 1 active\./);
    assert.ok(!/leaves no active account/.test(out));

    const rows = read();
    assert.equal(rows.find((a) => a.id === 'account_leaked').active, false);
    assert.equal(rows.find((a) => a.id === 'account_clean').active, true, 'an account with no published secret keeps working');
  });

  test('the file stays in the shape the service writes', () => {
    const { file, run } = fixture([account({ id: 'a', exposedReason: 'secret published in repository history' }), account({ id: 'b' })]);
    run('--yes');
    const raw = fs.readFileSync(file, 'utf-8');
    assert.deepStrictEqual(Object.keys(JSON.parse(raw)), ['accounts'], 'the service reads { accounts: [...] }');
    assert.match(raw, /^\{\n  "accounts"/, 'two-space indent, as SideshiftAccountService._save writes it');
  });
});

describe('What retiring actually does to the service', () => {
  test('an inactive account is skipped, and none active is an error rather than a silent direct call', () => {
    const service = require('../src/services/SideshiftAccountService');
    const saved = service.accounts;
    try {
      service.accounts = [
        { id: 'retired', affiliateId: 'A', secret: 'x', proxyUrl: null, active: false },
        { id: 'live', affiliateId: 'B', secret: 'y', proxyUrl: null, active: true },
      ];
      assert.equal(service.getAccount('quote').account.id, 'live', 'rotation skips the retired one');

      service.accounts = [{ id: 'retired', affiliateId: 'A', secret: 'x', proxyUrl: null, active: false }];
      assert.throws(() => service.getAccount('quote'), /No active Sideshift accounts/);
    } finally {
      service.accounts = saved;
    }
  });
});
