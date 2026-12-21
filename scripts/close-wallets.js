#!/usr/bin/env node
/**
 * Close wallets in bulk - the dust-clearing pass.
 *
 *   node scripts/close-wallets.js --all                 # report, change nothing
 *   node scripts/close-wallets.js --all --yes           # close every open wallet
 *   node scripts/close-wallets.js --compromised --yes   # only the published addresses
 *   node scripts/close-wallets.js --max-usd 5 --yes     # only the ones holding little
 *   node scripts/close-wallets.js --client Logic1 --yes
 *   node scripts/close-wallets.js --chain ETH --yes
 *   node scripts/close-wallets.js --id <walletId> --yes
 *
 * Closing is what WalletService.closeWallet does, in bulk and from the
 * command line: the wallet stops being the merchant's, what is at the
 * address is booked to the platform as held fee, and the record and its key
 * stay. One definition of closing, called from here - this script does not
 * reimplement it.
 *
 * READ THIS BEFORE RUNNING IT ANYWHERE.
 *
 * Closing moves nothing. It is a bookkeeping operation: it writes down that
 * the balance is the platform's, and leaves the collecting to the fee sweep.
 * Whether the sweep can actually collect depends on the address:
 *
 *   - A sound address: the sweep collects it when the figure clears the
 *     minimum, and dust below the minimum costs more in gas than it is
 *     worth, so it sits there.
 *   - An address whose key is public: the sweep refuses it outright
 *     (FeeCollectionService, "the key for this address is public"), because
 *     gas sent there to move the dust is taken by whoever is watching, on
 *     top of the dust. Closing such a wallet is a book entry and nothing
 *     more. The report says so per wallet rather than letting the summary
 *     imply money is coming back.
 *
 * So this is the right tool for retiring addresses and tidying the books. It
 * is not a way to recover funds, and nothing here will tell you it is.
 *
 * Two things it refuses to do quietly:
 *
 *   - It will not close every wallet unless you say --all. A filter that
 *     matches nothing is a mistake worth catching, not a no-op to shrug at.
 *   - It will not strand a customer. A wallet with a live checkout session
 *     against it is skipped unless --expire-sessions is given, in which case
 *     the sessions are expired first and reported.
 */
'use strict';

require('dotenv').config();

const { db } = require('../src/config/database');
const WalletService = require('../src/services/WalletService');
// Not wallet.compromisedReason alone: that flag is written by the quarantine
// pass, so a wallet closed before that pass runs would be reported as
// holding collectable money when it holds nothing of the sort.
const { isCompromised } = require('../src/config/compromisedAddresses');

const say = (line = '') => process.stdout.write(`${line}\n`);
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const WRITE = flag('--yes');
const ALL = flag('--all');
const EXPIRE_SESSIONS = flag('--expire-sessions');
// The published-key wallets and nothing else. The reason this exists rather
// than reaching for --all: the usual sequence is quarantine, reissue, then
// close, and reissue has just created a fresh wallet per burned one. --all
// at that point closes the replacements too and leaves the merchant with
// nothing to receive into, which is the exact opposite of the intent. This
// flag names the set that is meant, whatever order the passes run in.
const COMPROMISED_ONLY = flag('--compromised');
const MAX_USD = option('--max-usd') === null ? null : Number(option('--max-usd'));
const CLIENT = option('--client');
const CHAIN = option('--chain');
const ONE_ID = option('--id');

// The states in which a session is still expecting a payment. Same list the
// quarantine pass uses; a wallet behind one of these is live to a customer.
const LIVE_SESSION_STATES = ['PENDING', 'AWAITING_PAYMENT', 'VERIFYING'];

const n8 = (v) => (Number(v) || 0).toFixed(8);
const usd = (v) => `$${(Number(v) || 0).toFixed(2)}`;

function tokensOf(wallet) {
  return Object.entries(wallet.tokenBalances || {})
    .filter(([, amount]) => Number(amount) > 0)
    .map(([symbol, amount]) => `${symbol}=${amount}`);
}

/** Already closed, so there is nothing to do and nothing to report as done. */
const isClosed = (wallet) => Boolean(wallet.closedAt);

function main() {
  const users = Object.fromEntries(db.getAll('users').map((u) => [u.id, u.username || u.id]));
  const nameOf = (id) => users[id] || id || '(no merchant)';

  const sessions = db.getAll('checkoutSessions').filter((s) => LIVE_SESSION_STATES.includes(s.status));
  const liveByWallet = new Map();
  for (const session of sessions) {
    if (!session.walletId) continue;
    if (!liveByWallet.has(session.walletId)) liveByWallet.set(session.walletId, []);
    liveByWallet.get(session.walletId).push(session);
  }

  let wallets = db.getAll('wallets');

  if (ONE_ID) wallets = wallets.filter((w) => w.id === ONE_ID);
  if (CHAIN) wallets = wallets.filter((w) => String(w.chain).toUpperCase() === CHAIN.toUpperCase());
  if (CLIENT) {
    const wanted = CLIENT.toLowerCase();
    wallets = wallets.filter((w) => w.clientId === CLIENT || String(nameOf(w.clientId)).toLowerCase() === wanted);
  }
  if (MAX_USD !== null) wallets = wallets.filter((w) => (Number(w.balanceUSD) || 0) <= MAX_USD);
  if (COMPROMISED_ONLY) wallets = wallets.filter((w) => isCompromised(w));

  const narrowed = Boolean(ONE_ID || CHAIN || CLIENT || MAX_USD !== null || COMPROMISED_ONLY);
  if (!narrowed && !ALL) {
    say('Refusing to close every wallet without --all.');
    say('');
    say('Narrow it with --compromised, --client, --chain, --max-usd or --id, or say');
    say('--all to mean');
    say('all of them. Closing books a wallet\'s balance to the platform, so "every');
    say('wallet in the database" should be something you typed on purpose.');
    return 1;
  }

  const open = wallets.filter((w) => !isClosed(w));
  const alreadyClosed = wallets.length - open.length;

  if (!wallets.length) {
    say('No wallet matched the filters. Nothing to do.');
    // A filter that matches nothing is more likely a typo than an empty set.
    return narrowed ? 1 : 0;
  }

  say(`${wallets.length} wallet(s) matched; ${open.length} open, ${alreadyClosed} already closed.`);
  say('');

  const toClose = [];
  const skipped = [];

  for (const wallet of open) {
    const live = liveByWallet.get(wallet.id) || [];
    if (live.length && !EXPIRE_SESSIONS) {
      skipped.push({ wallet, why: `${live.length} live checkout session(s) - a customer may be paying into it`, live });
      continue;
    }
    toClose.push({ wallet, live });
  }

  const header = [
    'chain'.padEnd(5), 'merchant'.padEnd(10), 'balance'.padStart(14),
    'usd'.padStart(9), 'collectable'.padEnd(15), 'tokens',
  ].join(' ');
  say(header);
  say('-'.repeat(header.length));

  let totalUsd = 0;
  let collectableUsd = 0;
  let publicKeyCount = 0;

  for (const { wallet } of toClose) {
    const dollars = Number(wallet.balanceUSD) || 0;
    totalUsd += dollars;
    // The one distinction that decides whether closing gets the money back.
    const burned = isCompromised(wallet);
    if (burned) publicKeyCount += 1; else collectableUsd += dollars;

    say([
      String(wallet.chain || '?').padEnd(5),
      String(nameOf(wallet.clientId)).slice(0, 10).padEnd(10),
      n8(wallet.balance).padStart(14),
      usd(dollars).padStart(9),
      (burned ? 'no (key public)' : 'yes').padEnd(15),
      '  ' + (tokensOf(wallet).join(',') || '-'),
    ].join(' '));
  }

  if (skipped.length) {
    say('');
    say(`Skipped ${skipped.length}:`);
    for (const { wallet, why } of skipped) {
      say(`  ${String(wallet.chain || '?').padEnd(5)} ${String(nameOf(wallet.clientId)).padEnd(10)} ${why}`);
    }
    say('  Pass --expire-sessions to expire those sessions and close anyway.');
  }

  say('');
  say(`Would close ${toClose.length} wallet(s) holding ${usd(totalUsd)}.`);
  if (publicKeyCount) {
    say('');
    const noun = publicKeyCount === 1 ? 'is an address' : 'are addresses';
    say(`${publicKeyCount} of them ${noun} whose key is published. The fee sweep refuses`);
    say('those, because gas sent there to move the dust is taken along with it.');
    say(`Closing them books ${usd(totalUsd - collectableUsd)} that will never be collected.`);
    say(`Realistically collectable: ${usd(collectableUsd)}.`);
  }

  if (!WRITE) {
    say('');
    say('Nothing was written. Run again with --yes to close them.');
    return 0;
  }

  let closed = 0;
  let expired = 0;
  for (const { wallet, live } of toClose) {
    for (const session of live) {
      db.update('checkoutSessions', session.id, {
        status: 'EXPIRED',
        expiredReason: 'the wallet behind this session was closed',
        expiredAt: new Date().toISOString(),
      });
      expired += 1;
    }
    WalletService.closeWallet(wallet.id, { by: 'operator' });
    closed += 1;
  }

  say('');
  say(`Closed ${closed} wallet(s)${expired ? `, expired ${expired} session(s)` : ''}.`);
  say('Nothing was moved: closing writes the books, the fee sweep does the collecting.');
  say('Check with: node scripts/collect-fees.js --dry-run');
  return 0;
}

process.exitCode = main();
