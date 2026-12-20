#!/usr/bin/env node
/**
 * Take wallets whose private keys are public out of service.
 *
 *   node scripts/quarantine-wallets.js                 # report only, writes nothing
 *   node scripts/quarantine-wallets.js --yes           # take them out of service
 *   node scripts/quarantine-wallets.js --address <a>   # a different address
 *
 * `data/database.json` was committed to a public repository with plaintext
 * `privateKey` and `seedPhrase` fields. The commits are gone from HEAD but
 * the blobs are still reachable in history, so the keys of every wallet in
 * them are permanently public. A sweeper bot watches those addresses and
 * empties them within seconds of a deposit landing - measured at 30 s on
 * 2026-12-19 and 4 s on 2026-11-02 - so anything paid to one is lost.
 *
 * This marks them inactive, which takes them out of /api/wallets/list and
 * stops the dashboard offering them, and expires any checkout session still
 * pointed at one so no further customer is sent to a burned address. It
 * does not touch the stored keys and does not move money: whatever dust is
 * at an address stays there, and the record stays readable so the books
 * still balance.
 *
 * It is deliberately NOT a closure. closeWallet() forfeits the balance to
 * the platform as held fee; that is the right bookkeeping for a merchant
 * who walks away, and the wrong bookkeeping for a wallet the merchant lost
 * through no fault of theirs.
 *
 * Reading is safe against production with the server up. --yes writes.
 */
'use strict';

const { validate } = require('../src/config/env');
validate();

const { db } = require('../src/config/database');
const chains = require('../src/config/chains');

const say = (line = '') => process.stdout.write(`${line}\n`);
const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '—');
const n = (v, places = 8) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(places)) : 0);

/**
 * The thirteen wallets whose key material is in the repository's history,
 * recovered from the committed blobs themselves (commits e6a065a, c348d3c
 * and 72168c6) rather than typed from a report.
 */
const COMPROMISED = [
  ['BNB', '0x97983b4fF5A26B63b6a011977044E950aD2585Bc'],
  ['BTC', 'bc1q6gs427s9k8ddfwslcd5vv8lycdxxj46vgdd8lr'],
  ['BTC', 'bc1qshw69ddj08e4e0ndz4qdlfjatqmuwu9uya6h8h'],
  ['ETH', '0x60e0ce6e763d45cFE7EF7a946464418A57fbCc14'],
  ['ETH', '0x64e4CAB10E2501681972DA31b902C73C5dFe7C31'],
  ['ETH', '0x83bbEb9CE8E7321371421E62A0A0dFAdE2CD1B94'],
  ['ETH', '0x8462Dc02DCCBD5de5483BE59717E948a3250df6E'],
  ['ETH', '0xDd1973e6A8d74C34d86319345fe19B4F279A5f8e'],
  ['ETH', '0xc67510A24e059a6716f579594B54f2064810006C'],
  ['LTC', 'LSxKwSdQeH9VX5tk3KBybMEEbqnFnjMy8D'],
  ['LTC', 'LfrqNk5h8c2JFt3wqM9Vm57d8ftrRZAUad'],
  ['SOL', '2WFCds8csSxhnAnWFWdaQtSeSPChLMZbZTUZjKMjCesd'],
  ['SOL', '8Hd1f2kykXgNdZmY8ZdZhh3VdtHYpoRYRdfapwWqCmwt'],
];

const REASON = 'private key published in repository history';

// A session in one of these states can still send a customer to the
// address; the rest are already over.
const LIVE_SESSION_STATES = ['PENDING', 'AWAITING_PAYMENT', 'VERIFYING'];

const args = process.argv.slice(2);
const write = args.includes('--yes');
const chosen = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--address' && args[i + 1]) chosen.push(args[i + 1]);
}

const targets = chosen.length ? chosen.map((a) => [null, a]) : COMPROMISED;

const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/**
 * Everything about one address that bears on taking it out of service: the
 * record, who it belongs to, what is at it, what has been paid to it, and
 * what is still pointed at it.
 */
function look(address) {
  const wallet = db.getAll('wallets').find((w) => same(w.address, address)) || null;
  if (!wallet) return { address, wallet: null };

  const user = wallet.clientId ? db.getById('users', wallet.clientId) : null;

  const deposits = db.getAll('transactions')
    .filter((t) => t.type === 'DEPOSIT' && same(t.toAddress, address))
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  const sessions = db.findBy('checkoutSessions', { clientId: wallet.clientId })
    .filter((s) => s.walletId === wallet.id || same(s.walletAddress, address))
    .filter((s) => LIVE_SESSION_STATES.includes(s.status));

  // A withdrawal still in flight draws from this address. It will not
  // arrive: the sweeper takes the balance, and the gas the float advances
  // with it. Worth naming so the operator can stop waiting on it.
  const payouts = db.findBy('payouts', { clientId: wallet.clientId, status: 'PENDING' })
    .filter((p) => (p.withdrawalPlan?.transfers || []).some((t) => same(t.fromAddress, address)));

  const tokens = Object.entries(wallet.tokenBalances || {})
    .filter(([, amount]) => Number(amount) > 0);

  return { address, wallet, user, deposits, sessions, payouts, tokens };
}

function report(found) {
  const symbol = (chain) => (chains.has(chain) ? chains.get(chain).symbol : chain);

  for (const item of found) {
    if (!item.wallet) {
      say(`  ${item.address}`);
      say('    not in this store - nothing to do here');
      say('');
      continue;
    }

    const { wallet, user, deposits, sessions, payouts, tokens } = item;
    const unit = symbol(wallet.chain);
    say(`  ${wallet.address}  (${wallet.chain})`);
    say(`    wallet    ${wallet.id}`);
    say(`    merchant  ${user ? user.username : '—'}${wallet.clientId ? ` (${wallet.clientId})` : ''}`);
    say(`    state     ${wallet.isActive === false ? 'already inactive' : 'ACTIVE - still being offered'}`);
    say(`    holds     ${n(wallet.balance)} ${unit}${tokens.length ? `, ${tokens.map(([s, a]) => `${n(a)} ${s}`).join(', ')}` : ''}`);
    if (Number(wallet.serviceSubtractions) > 0) {
      say(`    held fee  ${n(wallet.serviceSubtractions)} ${unit}`);
    }
    say(`    deposits  ${deposits.length}${deposits.length ? `, last ${when(deposits[deposits.length - 1].createdAt)}` : ''}`);
    if (sessions.length) {
      say(`    OPEN      ${sessions.length} checkout session(s) still pointed here:`);
      for (const s of sessions) say(`                ${s.id}  ${s.status}  ${when(s.createdAt)}`);
    }
    if (payouts.length) {
      say(`    IN FLIGHT ${payouts.length} pending payout(s) drawing from here - they will not arrive:`);
      for (const p of payouts) say(`                ${p.id}  ${when(p.createdAt)}`);
    }
    say('');
  }
}

function apply(found) {
  let wallets = 0;
  let sessions = 0;
  const at = new Date().toISOString();

  for (const item of found) {
    if (!item.wallet) continue;

    if (item.wallet.isActive !== false) {
      db.update('wallets', item.wallet.id, {
        isActive: false,
        compromisedAt: at,
        compromisedReason: REASON,
        // This wallet was in service until now, so the merchant is owed a
        // replacement. One that was already inactive - closed, or retired
        // by its merchant - gets the note below and nothing more.
        compromisedTookOutOfService: true,
      });
      wallets += 1;
    } else if (!item.wallet.compromisedReason) {
      // Already out of service, but the record should still say why it can
      // never come back.
      db.update('wallets', item.wallet.id, { compromisedAt: at, compromisedReason: REASON });
    }

    for (const session of item.sessions) {
      db.update('checkoutSessions', session.id, { status: 'EXPIRED' });
      sessions += 1;
    }
  }

  return { wallets, sessions };
}

function main() {
  const found = targets.map(([, address]) => look(address));
  const present = found.filter((f) => f.wallet);
  const active = present.filter((f) => f.wallet.isActive !== false);
  const open = present.reduce((sum, f) => sum + f.sessions.length, 0);

  say('');
  say(`${targets.length} address(es) with published keys; ${present.length} in this store, ${active.length} still active.`);
  say('');
  report(found);

  const merchants = new Map();
  for (const f of present) {
    if (!f.wallet.clientId) continue;
    const name = f.user ? f.user.username : f.wallet.clientId;
    merchants.set(name, (merchants.get(name) || 0) + 1);
  }
  if (merchants.size) {
    say('Merchants pointed at a burned address - these are the people to tell:');
    for (const [name, count] of merchants) say(`  ${name}: ${count} wallet(s)`);
    say('');
  }

  if (!write) {
    if (!active.length && !open) {
      say('Nothing left to take out of service.');
    } else {
      say(`Would mark ${active.length} wallet(s) inactive and expire ${open} open checkout session(s).`);
      say('Nothing was written. Run again with --yes to do it.');
    }
    say('');
    say('Taking a wallet out of service does not move what is at it. Any dust');
    say('left at these addresses is unrecoverable in practice - the sweeper');
    say('takes the gas you would send to move it.');
    return;
  }

  const done = apply(found);
  say(`Marked ${done.wallets} wallet(s) inactive and expired ${done.sessions} checkout session(s).`);
  say('');
  say('They are out of /api/wallets/list and the dashboard now. Tell the');
  say('merchants above, then issue replacements - these addresses must never');
  say('be reissued, and a deposit to one is gone within seconds.');
}

main();
