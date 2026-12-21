#!/usr/bin/env node
/**
 * Create SideShift affiliate accounts, one per exit in the proxy pool.
 *
 *   node scripts/provision-accounts.js --status      # the roster
 *   node scripts/provision-accounts.js --count 5     # create five
 *   node scripts/provision-accounts.js --count 5 --dry-run
 *   node scripts/provision-accounts.js --count 5 --delay 20000
 *
 * Why an account needs its own exit: SideShift's rate limits are per IP, not
 * per account (DEPLOYMENT.md), and it refuses quotes and shifts from US
 * addresses. So an account is only worth having if it reaches SideShift from
 * an address of its own. An account created from the server's own address is
 * worth nothing, and this script would rather create none than create those.
 *
 * Two things this gets right that the version before it did not:
 *
 *   - Exits come from ProxyService - the environment, proxies/proxies.json
 *     and the provider's downloaded list, de-duplicated by exit. The old
 *     version read proxies/proxies.json alone, in a per-exit shape the
 *     backbone pool replaced, so on a current deploy it found no proxies at
 *     all.
 *
 *   - The request goes through undici's fetch with a dispatcher. The old
 *     version passed an `agent` to the global fetch, which IGNORES it in
 *     silence: every account was created from the server's own address, which
 *     is the one thing the per-account proxy exists to prevent.
 *
 * And it does not fall back to a direct request. ProxyService.fetch goes
 * direct when a proxy fails, which is right for reading a price and wrong
 * here: a direct create either fails (from a US address) or quietly makes a
 * worthless account. A failed exit is skipped and reported instead.
 *
 * The account's record stores the exit's pool key, not its URL, so no proxy
 * password is written to disk.
 */
'use strict';

require('dotenv').config();

const { fetch: undiciFetch } = require('undici');
const ProxyService = require('../src/services/ProxyService');
const sideshiftAccountService = require('../src/services/SideshiftAccountService');

const say = (line = '') => process.stdout.write(`${line}\n`);

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const STATUS_ONLY = flag('--status');
const DRY_RUN = flag('--dry-run');
const FORCE = flag('--force');
const COUNT = option('--count') === null ? null : Number(option('--count'));

// SideShift does not publish a create-account rate. The figure this script
// has always claimed is 3/min, so that is the default; --delay overrides it.
const DELAY_MS = Number(option('--delay', 20000));
const TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS || 20000);

function table(rows) {
  if (!rows.length) { say('  (none)'); return; }
  const headers = Object.keys(rows[0]);
  const width = headers.map((h) => Math.max(h.length, ...rows.map((r) => String(r[h] ?? '').length)));
  const rule = width.map((w) => '-'.repeat(w + 2)).join('+');
  const line = (row) => headers.map((h, i) => ` ${String(row[h] ?? '').padEnd(width[i])} `).join('|');
  say(rule);
  say(line(Object.fromEntries(headers.map((h) => [h, h]))));
  say(rule);
  rows.forEach((r) => say(line(r)));
  say(rule);
}

function printStatus() {
  const status = sideshiftAccountService.getStatus();
  if (!status.length) {
    say('No accounts in data/accounts.json.');
    return;
  }
  say('');
  say(`${status.length} account(s), ${status.filter((s) => s.active !== false).length} active:`);
  say('');
  table(status.map((s) => ({
    id: s.id,
    active: s.active === false ? 'no' : 'yes',
    // Never the URL; the pool's label names the endpoint and a digest.
    exit: s.proxy || 'direct',
    requests: s.requestCount,
    lastUsed: s.lastUsed ? s.lastUsed.replace('T', ' ').slice(0, 19) : 'never',
  })));
}

/**
 * Create one account, leaving through `proxy`. Throws rather than falling
 * back: an account made from the wrong address is worse than no account.
 */
async function createAccount(proxy) {
  const response = await undiciFetch('https://sideshift.ai/api/v2/create-account', {
    method: 'POST',
    headers: { Accept: 'application/json' },
    dispatcher: ProxyService.dispatcherFor(proxy),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (response.status === 407) {
    throw new Error('the proxy refused our credentials (407) - the list may have been reissued');
  }
  if (!response.ok) {
    const body = (await response.text()).slice(0, 200);
    throw new Error(`HTTP ${response.status}: ${body}`);
  }

  const data = await response.json();
  if (!data.id || !data.secret) {
    throw new Error(`unexpected response shape: ${JSON.stringify(data).slice(0, 120)}`);
  }
  return { affiliateId: data.id, secret: data.secret };
}

/** The address an exit actually leaves from, or null if it cannot be read. */
async function egressOf(proxy) {
  try {
    const response = await undiciFetch('https://api.ipify.org?format=json', {
      dispatcher: ProxyService.dispatcherFor(proxy),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()).ip || null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (STATUS_ONLY) {
    printStatus();
    return 0;
  }

  const pool = ProxyService.proxies;
  say('');
  say(`Proxy pool: ${ProxyService.describe()}`);

  // PROXY_MODE=off means every request in the app goes direct. Honour it
  // here too: reaching past it with a dispatcher of our own would create
  // accounts the running server could never use from the same address.
  if (!ProxyService.getStats().enabled) {
    say('');
    say('No exits in the pool: proxies are switched off (PROXY_MODE=off), so every');
    say('request leaves from this machine and an account created now would be tied');
    say('to the server\'s own address. Turn proxies on first.');
    return 1;
  }

  if (!pool.length) {
    say('');
    say('No exits in the pool, so there is no address to create an account from.');
    say('Set PROXY_LIST or PROXY_LIST_URL and run "npm run proxies:refresh" first.');
    return 1;
  }

  // One account per exit. An exit that already has one is left alone, since a
  // second account on the same address buys nothing: the limits are per IP.
  const taken = new Set(sideshiftAccountService.getStatus().map((s) => s.proxyKey).filter(Boolean));
  const available = FORCE ? pool : pool.filter((p) => !taken.has(p.key));

  if (!available.length) {
    say('');
    say(`Every exit in the pool already has an account (${taken.size}). Use --force to add another on the same exit.`);
    return 0;
  }

  const wanted = COUNT === null ? available.length : COUNT;
  if (!Number.isFinite(wanted) || wanted < 1) {
    say('--count must be a positive number.');
    return 1;
  }
  const queue = available.slice(0, wanted);

  say(`${available.length} exit(s) without an account; creating ${queue.length}.`);
  if (DELAY_MS > 0 && queue.length > 1) say(`Waiting ${DELAY_MS / 1000}s between requests.`);
  say('');

  if (DRY_RUN) {
    say('Would create an account on each of:');
    for (const proxy of queue) say(`  ${proxy.label}`);
    say('');
    say('Nothing was created.');
    return 0;
  }

  let created = 0;
  const failed = [];

  for (let i = 0; i < queue.length; i += 1) {
    const proxy = queue[i];
    say(`[${i + 1}/${queue.length}] ${proxy.label}`);

    // Confirm the exit is really carrying the request before an account is
    // tied to it. This is the check whose absence made the old script's
    // accounts worthless.
    const ip = await egressOf(proxy);
    if (!ip) {
      say('  skipped: the exit did not answer, so the account would have been created from this machine');
      failed.push({ proxy, reason: 'exit unreachable' });
      continue;
    }
    say(`  leaves from ${ip}`);

    try {
      const { affiliateId, secret } = await createAccount(proxy);
      const account = sideshiftAccountService.addAccount({
        affiliateId, secret, proxyKey: proxy.key, proxyLabel: proxy.label,
      });
      say(`  created ${affiliateId} as ${account.id}`);
      created += 1;
    } catch (error) {
      say(`  failed: ${error.message}`);
      failed.push({ proxy, reason: error.message });
    }

    if (i < queue.length - 1 && DELAY_MS > 0) await sleep(DELAY_MS);
  }

  say('');
  say(`Created ${created} account(s)${failed.length ? `, ${failed.length} failed` : ''}.`);

  if (failed.length) {
    say('');
    const refused = failed.filter((f) => /ACCESS_DENIED|403/i.test(f.reason)).length;
    if (refused) {
      say(`${refused} were refused outright. SideShift does not serve US addresses; if the`);
      say('pool\'s exits are US-based, no account created through them will be able to');
      say('quote or shift either. See "SideShift and US addresses" in DEPLOYMENT.md.');
    }
    const unreachable = failed.filter((f) => f.reason === 'exit unreachable').length;
    if (unreachable) {
      say(`${unreachable} exits did not answer. Check the pool with "npm run proxies:check".`);
    }
  }

  if (created) {
    say('');
    say('The running server reads accounts.json at start-up, so restart it:');
    say('  pm2 restart etheroute-api');
  }

  return failed.length && !created ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((error) => {
  say(`\n${error.stack || error.message}`);
  process.exit(1);
});
