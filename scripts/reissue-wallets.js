#!/usr/bin/env node
/**
 * Issue a replacement for every wallet taken out of service by
 * scripts/quarantine-wallets.js.
 *
 *   node scripts/reissue-wallets.js          # report only, writes nothing
 *   node scripts/reissue-wallets.js --yes    # generate the replacements
 *
 * Run quarantine-wallets.js --yes first: this works from the wallets it
 * marked, so a wallet is never replaced while it is still being offered.
 *
 * One new wallet per quarantined one, on the same chain, for the same
 * merchant, carrying its label so the dashboard reads the same. Both
 * records point at each other - the old one gains `replacedByWalletId`,
 * the new one `replacesWalletId` - so the history of an address that can no
 * longer be used stays attached to the address that took over from it.
 *
 * Nothing is moved. The old wallet keeps its balance, its held fee and its
 * transactions; it is simply no longer somewhere a customer can be sent.
 *
 * Running it twice is safe: a quarantined wallet that already has a
 * replacement is skipped.
 *
 * There is no standing payout destination to update. A withdrawal carries
 * its recipient address in the request that asks for it, and a payout
 * record is the history of one withdrawal, not a setting - so once the new
 * wallets exist there is nothing further to re-point. What does need doing
 * is outside this script: tell each merchant their deposit address has
 * changed, and replace the address anywhere they have published it.
 */
'use strict';

const { validate } = require('../src/config/env');
validate();

const { db } = require('../src/config/database');
const chains = require('../src/config/chains');
const WalletService = require('../src/services/WalletService');

const say = (line = '') => process.stdout.write(`${line}\n`);
const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '—');
const n = (v, places = 8) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(places)) : 0);

const args = process.argv.slice(2);
const write = args.includes('--yes');

/**
 * The wallets this is for: taken out of service because their key is
 * public, and not yet replaced.
 */
function pending() {
  const wallets = db.getAll('wallets');
  const byId = new Map(wallets.map((w) => [w.id, w]));

  return wallets
    // Only the ones that were in service when their key turned out to be
    // public. A wallet already closed or retired before then is marked with
    // the reason too, but its merchant was not using it and is not owed a
    // new address.
    .filter((w) => w.compromisedTookOutOfService === true && w.isActive === false)
    .map((w) => ({
      wallet: w,
      user: w.clientId ? db.getById('users', w.clientId) : null,
      // A replacement recorded on the old wallet, or one that names it.
      replacement: byId.get(w.replacedByWalletId)
        || wallets.find((other) => other.replacesWalletId === w.id)
        || null,
    }));
}

function reissue(item) {
  const { wallet } = item;
  const fresh = WalletService.generateWallet(wallet.clientId, wallet.chain);
  if (!fresh) throw new Error(`generating a ${wallet.chain} wallet for ${wallet.clientId} returned nothing`);

  const at = new Date().toISOString();
  db.update('wallets', fresh.id, {
    ...(wallet.label ? { label: wallet.label } : {}),
    replacesWalletId: wallet.id,
    replacesAddress: wallet.address,
    issuedAt: at,
  });
  db.update('wallets', wallet.id, {
    replacedByWalletId: fresh.id,
    replacedByAddress: fresh.address,
    replacedAt: at,
  });

  return fresh;
}

function main() {
  const items = pending();
  const todo = items.filter((i) => !i.replacement);
  const symbol = (chain) => (chains.has(chain) ? chains.get(chain).symbol : chain);

  say('');
  if (!items.length) {
    say('No wallet in this store is marked out of service for a published key.');
    say('Run "node scripts/quarantine-wallets.js" to see where things stand.');
    return;
  }

  say(`${items.length} wallet(s) out of service for a published key; ${todo.length} without a replacement.`);
  say('');

  for (const item of items) {
    const { wallet, user, replacement } = item;
    say(`  ${wallet.address}  (${wallet.chain})`);
    say(`    merchant  ${user ? user.username : '—'}${wallet.clientId ? ` (${wallet.clientId})` : ''}`);
    say(`    label     ${wallet.label || '—'}`);
    say(`    stranded  ${n(wallet.balance)} ${symbol(wallet.chain)}`);
    say(`    retired   ${when(wallet.compromisedAt)}`);
    if (replacement) {
      say(`    replaced  ${replacement.address} (${when(replacement.issuedAt || replacement.createdAt)})`);
    } else {
      say('    replaced  not yet');
    }
    say('');
  }

  if (!todo.length) {
    say('Every one of them already has a replacement. Nothing to do.');
    return;
  }

  if (!write) {
    say(`Would generate ${todo.length} replacement wallet(s). Nothing was written.`);
    say('Run again with --yes to generate them.');
    return;
  }

  const issued = [];
  const failed = [];
  for (const item of todo) {
    try {
      issued.push({ item, fresh: reissue(item) });
    } catch (error) {
      failed.push({ item, error });
    }
  }

  say(`Issued ${issued.length} replacement wallet(s).`);
  say('');

  // Grouped by merchant, because this is the list that has to be sent out.
  const merchants = new Map();
  for (const { item, fresh } of issued) {
    const name = item.user ? item.user.username : item.wallet.clientId || 'unknown';
    if (!merchants.has(name)) merchants.set(name, []);
    merchants.get(name).push({ old: item.wallet, fresh });
  }

  for (const [name, rows] of merchants) {
    say(`${name}:`);
    for (const { old, fresh } of rows) {
      say(`  ${old.chain}  ${old.address}`);
      say(`    ->  ${fresh.address}`);
    }
    say('');
  }

  for (const { item, error } of failed) {
    say(`FAILED ${item.wallet.chain} ${item.wallet.address}: ${error.message}`);
  }
  if (failed.length) {
    say('');
    say('Run again to retry the ones that failed; the ones that succeeded are skipped.');
  }

  say('The old addresses must never be reissued. A deposit to one is taken');
  say('within seconds, so tell each merchant above before they publish');
  say('anything new, and replace the address wherever it is already printed.');
}

main();
