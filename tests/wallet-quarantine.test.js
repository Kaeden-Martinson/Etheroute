/**
 * Taking the wallets whose keys are public out of service, and issuing
 * replacements: the right wallets and no others, money left where it is,
 * keys never printed, and both scripts safe to run twice.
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
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// One of the thirteen, and an address that is not one of them.
const BURNED_SOL = '8Hd1f2kykXgNdZmY8ZdZhh3VdtHYpoRYRdfapwWqCmwt';
const BURNED_ETH = '0xDd1973e6A8d74C34d86319345fe19B4F279A5f8e';
const SAFE_ETH = '0x1111111111111111111111111111111111111111';

/** A store of its own, so one test cannot read or write another's. */
function store() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-quarantine-'));
}

function node(dir, file, ...args) {
  return execFileSync(process.execPath, [file, ...args], {
    cwd: ROOT, encoding: 'utf-8', timeout: 90000,
    env: { ...process.env, DATA_DIR: dir },
  });
}

/** Put records in `dir`'s store, each as [table, record]. */
function seed(dir, records) {
  const script = `
    const { db } = require('./src/config/database');
    for (const [table, record] of JSON.parse(process.argv[1])) db.create(table, record);
  `;
  execFileSync(process.execPath, ['-e', script, JSON.stringify(records)], {
    cwd: ROOT, encoding: 'utf-8', timeout: 60000,
    env: { ...process.env, DATA_DIR: dir },
  });
}

/** Read the store back, as [table, record] pairs. */
function read(dir, table) {
  const script = `
    const { db } = require('./src/config/database');
    process.stdout.write('@@' + JSON.stringify(db.getAll(process.argv[1])) + '@@');
  `;
  const out = execFileSync(process.execPath, ['-e', script, table], {
    cwd: ROOT, encoding: 'utf-8', timeout: 60000,
    env: { ...process.env, DATA_DIR: dir },
  });
  return JSON.parse(out.split('@@')[1]);
}

const wallet = (over) => ({
  chain: 'SOL', balance: 0, serviceSubtractions: 0, isActive: true,
  privateKey: 'sealed', seedPhrase: 'sealed',
  createdAt: new Date().toISOString(), lastUpdated: new Date().toISOString(),
  ...over,
});

function fixture() {
  const dir = store();
  seed(dir, [
    ['users', { id: 'u1', username: 'acme' }],
    ['users', { id: 'u2', username: 'widgets' }],
    ['wallets', wallet({ id: 'w-burned', clientId: 'u1', address: BURNED_SOL, label: 'storefront' })],
    ['wallets', wallet({ id: 'w-closed', clientId: 'u2', chain: 'ETH', address: BURNED_ETH, isActive: false, balance: 0.002 })],
    ['wallets', wallet({ id: 'w-safe', clientId: 'u1', chain: 'ETH', address: SAFE_ETH, balance: 1 })],
    ['checkoutSessions', { id: 's-open', clientId: 'u1', walletId: 'w-burned', walletAddress: BURNED_SOL, status: 'PENDING', createdAt: new Date().toISOString() }],
    ['checkoutSessions', { id: 's-paid', clientId: 'u1', walletId: 'w-burned', walletAddress: BURNED_SOL, status: 'PAID', createdAt: new Date().toISOString() }],
    ['checkoutSessions', { id: 's-other', clientId: 'u1', walletId: 'w-safe', walletAddress: SAFE_ETH, status: 'PENDING', createdAt: new Date().toISOString() }],
  ]);
  return dir;
}

const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));

describe('scripts/quarantine-wallets.js', () => {
  test('reports without writing, and names the merchant and the open session', () => {
    const dir = fixture();
    const out = node(dir, 'scripts/quarantine-wallets.js');

    assert.match(out, /2 in this store, 1 still active/);
    assert.match(out, /ACTIVE - still being offered/);
    assert.match(out, /already inactive/);
    assert.match(out, /acme/);
    assert.match(out, /s-open\s+PENDING/);
    assert.match(out, /Nothing was written/);

    const wallets = byId(read(dir, 'wallets'));
    assert.equal(wallets['w-burned'].isActive, true, 'a report must not deactivate anything');
    assert.equal(wallets['w-burned'].compromisedReason, undefined);
    assert.equal(byId(read(dir, 'checkoutSessions'))['s-open'].status, 'PENDING');
  });

  test('--yes retires the burned wallets, expires their open sessions, and leaves every other record alone', () => {
    const dir = fixture();
    const out = node(dir, 'scripts/quarantine-wallets.js', '--yes');
    assert.match(out, /Marked 1 wallet\(s\) inactive and expired 1 checkout session\(s\)/);

    const wallets = byId(read(dir, 'wallets'));
    assert.equal(wallets['w-burned'].isActive, false);
    assert.match(wallets['w-burned'].compromisedReason, /published in repository history/);
    assert.equal(wallets['w-burned'].compromisedTookOutOfService, true);

    // Already out of service: the reason is recorded, but its merchant was
    // not using it, so it is not owed a replacement.
    assert.match(wallets['w-closed'].compromisedReason, /published in repository history/);
    assert.equal(wallets['w-closed'].compromisedTookOutOfService, undefined);

    // An address that is not on the list keeps everything it had.
    assert.equal(wallets['w-safe'].isActive, true);
    assert.equal(wallets['w-safe'].compromisedReason, undefined);

    const sessions = byId(read(dir, 'checkoutSessions'));
    assert.equal(sessions['s-open'].status, 'EXPIRED');
    assert.equal(sessions['s-paid'].status, 'PAID', 'a settled session is history, not something to expire');
    assert.equal(sessions['s-other'].status, 'PENDING', 'another wallet\u2019s session is not ours to touch');
  });

  test('moves no money and prints no key material', () => {
    const dir = fixture();
    const out = node(dir, 'scripts/quarantine-wallets.js', '--yes');

    const wallets = byId(read(dir, 'wallets'));
    assert.equal(wallets['w-closed'].balance, 0.002, 'the balance stays at the address');
    assert.equal(wallets['w-closed'].privateKey, 'sealed', 'the stored key is never rewritten');
    assert.equal(wallets['w-burned'].serviceSubtractions, 0, 'this is not a closure - nothing is forfeited');
    assert.ok(!/sealed|privateKey|seedPhrase/.test(out), 'nothing about a key reaches the terminal');
  });

  test('run twice, the second run has nothing to do', () => {
    const dir = fixture();
    node(dir, 'scripts/quarantine-wallets.js', '--yes');
    const again = node(dir, 'scripts/quarantine-wallets.js', '--yes');
    assert.match(again, /Marked 0 wallet\(s\) inactive and expired 0 checkout session\(s\)/);
  });

  test('--address takes one address that is not on the built-in list', () => {
    const dir = fixture();
    const out = node(dir, 'scripts/quarantine-wallets.js', '--address', SAFE_ETH, '--yes');

    assert.match(out, /1 address\(es\) with published keys/);
    const wallets = byId(read(dir, 'wallets'));
    assert.equal(wallets['w-safe'].isActive, false, 'the address asked for');
    assert.equal(wallets['w-burned'].isActive, true, 'and only that one');
  });
});

describe('scripts/reissue-wallets.js', () => {
  test('replaces only what quarantine took out of service, carrying the label and linking both ways', () => {
    const dir = fixture();
    node(dir, 'scripts/quarantine-wallets.js', '--yes');

    const dry = node(dir, 'scripts/reissue-wallets.js');
    assert.match(dry, /1 without a replacement/);
    assert.match(dry, /Nothing was written/);
    assert.equal(read(dir, 'wallets').length, 3, 'a report generates nothing');

    const out = node(dir, 'scripts/reissue-wallets.js', '--yes');
    assert.match(out, /Issued 1 replacement wallet\(s\)/);
    assert.match(out, /acme:/);

    const wallets = read(dir, 'wallets');
    assert.equal(wallets.length, 4);
    const fresh = wallets.find((w) => w.replacesWalletId === 'w-burned');
    assert.ok(fresh, 'the new wallet names the one it replaces');
    assert.equal(fresh.chain, 'SOL', 'on the same chain');
    assert.equal(fresh.clientId, 'u1', 'for the same merchant');
    assert.equal(fresh.label, 'storefront', 'carrying the label the dashboard shows');
    assert.equal(fresh.isActive, true);
    assert.notEqual(fresh.address, BURNED_SOL, 'and never the burned address again');

    const old = byId(wallets)['w-burned'];
    assert.equal(old.replacedByWalletId, fresh.id, 'the old record points at its successor');
    assert.equal(old.replacedByAddress, fresh.address);
    assert.equal(old.isActive, false, 'which does not bring it back into service');

    // The closed wallet was not in service when the key leaked.
    assert.ok(!wallets.some((w) => w.replacesWalletId === 'w-closed'));
  });

  test('run twice, no second replacement', () => {
    const dir = fixture();
    node(dir, 'scripts/quarantine-wallets.js', '--yes');
    node(dir, 'scripts/reissue-wallets.js', '--yes');

    const again = node(dir, 'scripts/reissue-wallets.js', '--yes');
    assert.match(again, /Every one of them already has a replacement/);
    assert.equal(read(dir, 'wallets').length, 4);
  });

  test('says so when there is nothing quarantined to replace', () => {
    const dir = fixture();
    const out = node(dir, 'scripts/reissue-wallets.js', '--yes');
    assert.match(out, /No wallet in this store is marked out of service/);
    assert.equal(read(dir, 'wallets').length, 3);
  });

  test('the built-in list is the thirteen addresses from the published commits', () => {
    // The list moved to src/config/compromisedAddresses so the retire pass
    // and the reports that price what is left cannot disagree about which
    // addresses they mean. The guarantee is unchanged; it is asserted of the
    // list itself now rather than scraped out of this script's source.
    const { COMPROMISED } = require('../src/config/compromisedAddresses');
    const addresses = COMPROMISED.map(([, address]) => address);
    assert.equal(addresses.length, 13, 'thirteen wallets had their keys committed');
    assert.equal(new Set(addresses).size, 13, 'and each is listed once');
    assert.ok(addresses.includes(BURNED_SOL), 'including the one the sweep was first seen on');

    const source = fs.readFileSync(path.join(ROOT, 'scripts/quarantine-wallets.js'), 'utf-8');
    assert.match(source, /require\('\.\.\/src\/config\/compromisedAddresses'\)/, 'and this script reads it');
  });
});
