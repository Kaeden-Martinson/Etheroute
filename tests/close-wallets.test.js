/**
 * Closing wallets in bulk.
 *
 * Closing books a wallet's balance to the platform as held fee and leaves
 * the collecting to the fee sweep. Nothing moves, so the risks here are a
 * report that overstates what will come back, a customer stranded mid-
 * payment, and "all of them" happening by accident.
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

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/close-wallets.js');
const { COMPROMISED } = require('../src/config/compromisedAddresses');

const BURNED = COMPROMISED.find(([chain]) => chain === 'SOL')[1];

/** A store of its own, seeded through the real database module. */
function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-close-'));
  execFileSync(process.execPath, ['-e', `
    const { db } = require(${JSON.stringify(path.join(ROOT, 'src/config/database'))});
    db.create('users', { id: 'c1', username: 'Acme' });
    db.create('users', { id: 'c2', username: 'Other' });
    db.create('wallets', { id: 'big',    clientId: 'c1', chain: 'ETH', address: '0xbig',   balance: 0.5,   balanceUSD: 1500, isActive: true });
    db.create('wallets', { id: 'dust',   clientId: 'c1', chain: 'ETH', address: '0xdust',  balance: 0.001, balanceUSD: 3,    isActive: true, tokenBalances: { USDC: 0.27 } });
    db.create('wallets', { id: 'ltc',    clientId: 'c2', chain: 'LTC', address: 'Lltc',    balance: 0.01,  balanceUSD: 0.8,  isActive: true });
    db.create('wallets', { id: 'burned', clientId: 'c2', chain: 'SOL', address: ${JSON.stringify(BURNED)}, balance: 0.007, balanceUSD: 0.9, isActive: true });
    db.create('checkoutSessions', { id: 's-live', walletId: 'big', status: 'AWAITING_PAYMENT', chain: 'ETH' });
    db.create('checkoutSessions', { id: 's-done', walletId: 'dust', status: 'PAID', chain: 'ETH' });
    db.close();
  `], { cwd: ROOT, env: { ...process.env, DATA_DIR: dir }, stdio: 'ignore' });
  return dir;
}

const run = (dir, ...args) => {
  try {
    return {
      code: 0,
      out: execFileSync(process.execPath, [SCRIPT, ...args], {
        cwd: ROOT, encoding: 'utf-8', env: { ...process.env, DATA_DIR: dir }, timeout: 120000,
      }),
    };
  } catch (error) {
    return { code: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
};

const read = (dir, table, id) => {
  const out = execFileSync(process.execPath, ['-e', `
    const { db } = require(${JSON.stringify(path.join(ROOT, 'src/config/database'))});
    process.stdout.write(JSON.stringify(db.getById(${JSON.stringify(table)}, ${JSON.stringify(id)})));
  `], { cwd: ROOT, encoding: 'utf-8', env: { ...process.env, DATA_DIR: dir } });
  return JSON.parse(out.slice(out.indexOf('{')));
};

describe('Before it writes anything', () => {
  test('it will not close every wallet without being told to', () => {
    const dir = store();
    const { out } = run(dir);
    assert.match(out, /Refusing to close every wallet without --all/);
    assert.equal(read(dir, 'wallets', 'dust').closedAt, undefined, 'nothing was closed');
  });

  test('a report changes nothing, even with every filter satisfied', () => {
    const dir = store();
    const { out } = run(dir, '--all');
    assert.match(out, /Nothing was written/);
    for (const id of ['big', 'dust', 'ltc', 'burned']) {
      assert.equal(read(dir, 'wallets', id).closedAt, undefined, id);
      assert.notEqual(read(dir, 'wallets', id).isActive, false, id);
    }
  });

  test('a filter that matches nothing fails rather than reporting success', () => {
    // A typo'd --client should not read as "there was nothing to do".
    const dir = store();
    const { code, out } = run(dir, '--client', 'NoSuchMerchant');
    assert.equal(code, 1);
    assert.match(out, /No wallet matched/);
  });
});

describe('What it says the money is worth', () => {
  test('an address whose key is public is not counted as collectable', () => {
    const dir = store();
    const { out } = run(dir, '--all');
    assert.match(out, /no \(key public\)/);
    assert.match(out, /Realistically collectable/);

    // $3 + $0.80 are collectable; the burned $0.90 is not. The $1500 wallet
    // is held back for its live session, so it is in neither figure.
    assert.match(out, /Realistically collectable: \$3\.80/);
    assert.match(out, /books \$0\.90 that will never be collected/);
  });

  test('it reads the published-address list, not just the quarantine flag', () => {
    // The flag is written by scripts/quarantine-wallets.js. Before that pass
    // runs, a burned wallet carries no flag - and reporting its balance as
    // collectable would be a lie told by omission, in a money report.
    const dir = store();
    const burned = read(dir, 'wallets', 'burned');
    assert.equal(burned.compromisedReason, undefined, 'the fixture is deliberately unflagged');

    const { out } = run(dir, '--chain', 'SOL');
    assert.match(out, /no \(key public\)/, 'recognised from the address alone');
    assert.match(out, /Realistically collectable: \$0\.00/);
  });
});

describe('Who it refuses to strand', () => {
  test('a wallet with a live checkout session is skipped', () => {
    const dir = store();
    const { out } = run(dir, '--all');
    assert.match(out, /Skipped 1:/);
    assert.match(out, /live checkout session\(s\)/);
    assert.match(out, /--expire-sessions/, 'and says how to override');
  });

  test('a settled session does not hold a wallet back', () => {
    // s-done is PAID. Only PENDING / AWAITING_PAYMENT / VERIFYING are live.
    const dir = store();
    run(dir, '--all', '--yes');
    assert.ok(read(dir, 'wallets', 'dust').closedAt, 'closed despite its PAID session');
    assert.equal(read(dir, 'checkoutSessions', 's-done').status, 'PAID', 'and that session is untouched');
  });

  test('--expire-sessions expires the session and then closes', () => {
    const dir = store();
    run(dir, '--all', '--expire-sessions', '--yes');
    const session = read(dir, 'checkoutSessions', 's-live');
    assert.equal(session.status, 'EXPIRED');
    assert.match(session.expiredReason, /wallet behind this session was closed/);
    assert.ok(read(dir, 'wallets', 'big').closedAt);
  });
});

describe('Closing', () => {
  test('it books the balance and moves nothing', () => {
    const dir = store();
    const { code } = run(dir, '--all', '--yes');
    assert.equal(code, 0);

    const dust = read(dir, 'wallets', 'dust');
    assert.equal(dust.isActive, false);
    assert.equal(dust.closedBy, 'operator');
    assert.ok(dust.closedAt);
    assert.equal(dust.serviceSubtractions, 0.001, 'the coin balance is now the platform\'s');
    assert.deepStrictEqual(dust.forfeited, { coin: 0.001, tokens: { USDC: 0.27 } }, 'recorded as it stood');
    // The balance itself is untouched: closing is a book entry, and the
    // chain is the only thing that can change what is at the address.
    assert.equal(dust.balance, 0.001);
    assert.equal(dust.address, '0xdust', 'and the key and address stay, so funds remain reachable');
  });

  test('running it twice closes nothing twice', () => {
    const dir = store();
    run(dir, '--all', '--yes');
    const first = read(dir, 'wallets', 'ltc').closedAt;

    const { out } = run(dir, '--all');
    assert.match(out, /3 already closed/);
    run(dir, '--all', '--yes');
    assert.equal(read(dir, 'wallets', 'ltc').closedAt, first, 'closedAt is not rewritten');
  });

  test('filters pick out the small balances and leave the big one', () => {
    const dir = store();
    const { out } = run(dir, '--max-usd', '5', '--yes');
    assert.match(out, /3 wallet\(s\) matched/);
    assert.ok(read(dir, 'wallets', 'dust').closedAt, 'dust closed');
    assert.ok(read(dir, 'wallets', 'ltc').closedAt, 'ltc closed');
    assert.equal(read(dir, 'wallets', 'big').closedAt, undefined, '$1500 is not "a little bit of money"');
  });

  test('--client and --chain narrow to one merchant and one chain', () => {
    const dir = store();
    run(dir, '--client', 'Acme', '--chain', 'ETH', '--expire-sessions', '--yes');
    assert.ok(read(dir, 'wallets', 'big').closedAt);
    assert.ok(read(dir, 'wallets', 'dust').closedAt);
    assert.equal(read(dir, 'wallets', 'ltc').closedAt, undefined, 'another merchant is untouched');
  });

  test('it closes through WalletService, so there is one definition of closing', () => {
    const source = fs.readFileSync(SCRIPT, 'utf-8');
    assert.match(source, /WalletService\.closeWallet\(/);
    assert.ok(!/serviceSubtractions:/.test(source), 'the script does not reimplement the booking');
  });
});

describe('The published-address list', () => {
  test('one list, shared, so the retire pass and the money report agree', () => {
    const quarantine = fs.readFileSync(path.join(ROOT, 'scripts/quarantine-wallets.js'), 'utf-8');
    assert.match(quarantine, /require\('\.\.\/src\/config\/compromisedAddresses'\)/);
    assert.ok(!/\['BNB', '0x/.test(quarantine), 'the addresses are not duplicated here any more');
  });

  test('it is 13 unique addresses and holds no key material', () => {
    assert.equal(COMPROMISED.length, 13);
    assert.equal(new Set(COMPROMISED.map(([, a]) => a)).size, 13);
    // Code, not comments: the file's own note explains the leak and names
    // enc.v1 to say which dump was NOT a key leak.
    const code = fs.readFileSync(path.join(ROOT, 'src/config/compromisedAddresses.js'), 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/privateKey|seedPhrase/.test(code), 'no key fields');
    assert.ok(!/['"][0-9a-f]{64}['"]/i.test(code), 'no 64-hex literal');
    // Addresses are short; a key in base58 is not.
    for (const [, address] of COMPROMISED) assert.ok(address.length <= 64, address.length);
  });

  test('an address is recognised whatever case it is written in', () => {
    const { isCompromisedAddress } = require('../src/config/compromisedAddresses');
    const [, address] = COMPROMISED.find(([chain]) => chain === 'ETH');
    assert.ok(isCompromisedAddress(address));
    assert.ok(isCompromisedAddress(address.toLowerCase()), 'EVM records may hold either casing');
    assert.ok(!isCompromisedAddress('0xnotonthelist'));
    assert.ok(!isCompromisedAddress(null));
  });
});
