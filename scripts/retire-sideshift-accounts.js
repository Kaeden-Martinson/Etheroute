#!/usr/bin/env node
/**
 * Take the SideShift accounts whose secrets are public out of rotation.
 *
 *   node scripts/retire-sideshift-accounts.js              # report only
 *   node scripts/retire-sideshift-accounts.js --yes        # retire them
 *   node scripts/retire-sideshift-accounts.js --yes --allow-empty
 *
 * `data/accounts.json` was committed to a public repository. Each record
 * pairs a SideShift affiliate account (affiliateId + secret) with a proxy,
 * and the proxy URL carries its credentials, so both halves are out.
 *
 * Which accounts are affected is not hardcoded here. The script reads every
 * version of data/accounts.json that is still reachable in git history,
 * hashes the secrets it finds, and matches them against the live file. That
 * way the answer stays right as accounts are added and replaced, and it can
 * be checked rather than taken on trust.
 *
 * Retiring an account means `active: false`, which getAccount() already
 * honours - it is how the service has always skipped an account. The record
 * and its request history stay. The secret is not scrubbed: it is public
 * either way, and keeping it is what lets a later run recognise the account.
 *
 * SideShift's limits are per IP, not per account (see DEPLOYMENT.md), so
 * retiring these does not cost rate-limit headroom. What it does cost is the
 * per-account proxy, which is how a swap reaches SideShift from a non-US
 * address. Read the warning the script prints before leaving rotation empty.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
// The live file, unless a test or a dry run against a copy points elsewhere.
const ACCOUNTS_FILE = process.env.SIDESHIFT_ACCOUNTS_FILE
  ? path.resolve(process.env.SIDESHIFT_ACCOUNTS_FILE)
  : path.join(ROOT, 'data/accounts.json');

const say = (line = '') => process.stdout.write(`${line}\n`);
const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : 'never');

// Secrets are never printed. A short digest is enough to line a record up
// between the live file and a blob in history.
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

const args = process.argv.slice(2);
const write = args.includes('--yes');
const allowEmpty = args.includes('--allow-empty');

const REASON = 'secret published in repository history';

function load() {
  if (!fs.existsSync(ACCOUNTS_FILE)) {
    say(`No ${path.relative(ROOT, ACCOUNTS_FILE)} - nothing to retire.`);
    process.exit(0);
  }
  const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf-8'));
  return Array.isArray(parsed.accounts) ? parsed.accounts : [];
}

function save(accounts) {
  // Written the way SideshiftAccountService writes it, so the running
  // service reads back exactly what it would have produced itself.
  const tmp = `${ACCOUNTS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ accounts }, null, 2), 'utf-8');
  fs.renameSync(tmp, ACCOUNTS_FILE);
}

/**
 * Every secret that is reachable in git history, mapped to the commits that
 * published it.
 *
 * Returns `available: false` when history cannot answer - no git, not a
 * checkout, or the blobs purged. That is reported loudly rather than being
 * allowed to look like "nothing is exposed", which would be the most
 * dangerous possible wrong answer here.
 */
function exposureFromHistory() {
  const byDigest = new Map();
  let commits;
  try {
    commits = execFileSync('git', ['log', '--all', '--format=%h %ad', '--date=short', '--', 'data/accounts.json'], {
      cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).split(/\r?\n/).filter(Boolean);
  } catch {
    return { available: false, byDigest, commits: [] };
  }

  for (const entry of commits) {
    const [hash, date] = entry.split(' ');
    let text;
    try {
      text = execFileSync('git', ['show', `${hash}:data/accounts.json`], {
        cwd: ROOT, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue; // the commit that deleted the file
    }
    let records;
    try {
      records = JSON.parse(text).accounts || [];
    } catch {
      continue;
    }
    for (const record of records) {
      if (!record.secret) continue;
      const key = digest(record.secret);
      if (!byDigest.has(key)) byDigest.set(key, []);
      byDigest.get(key).push(`${hash} (${date})`);
    }
  }

  return { available: true, byDigest, commits };
}

function main() {
  const accounts = load();
  const history = exposureFromHistory();

  say('');
  if (!history.available) {
    say('Could not read git history, so exposure cannot be established from the');
    say('repository itself. Only accounts already stamped as exposed by an');
    say('earlier run are listed below - treat this as incomplete.');
    say('');
  }

  const rows = accounts.map((account) => {
    const key = digest(account.secret);
    const published = history.available ? history.byDigest.get(key) || null : null;
    return {
      account,
      key,
      // An earlier run's stamp counts too, which is what keeps this working
      // once the history has been purged.
      exposed: Boolean(published) || Boolean(account.exposedReason),
      published,
    };
  });

  const exposed = rows.filter((r) => r.exposed);
  const toRetire = exposed.filter((r) => r.account.active !== false);
  const remaining = accounts.filter((a) => a.active !== false).length - toRetire.length;

  say(`${accounts.length} account(s) in data/accounts.json, ${accounts.filter((a) => a.active !== false).length} active.`);
  if (history.available) {
    say(`${history.byDigest.size} distinct secret(s) are reachable in git history across ${history.commits.length} commit(s) of that file.`);
  }
  say(`${exposed.length} live account(s) have a published secret; ${toRetire.length} of those are still in rotation.`);
  say('');

  if (exposed.length) {
    say('ID                    AFFILIATE     REQUESTS  LAST USED            STATE      PUBLISHED IN');
    for (const r of exposed) {
      const a = r.account;
      say([
        String(a.id).padEnd(21),
        String(a.affiliateId || '—').padEnd(13),
        String(a.requestCount || 0).padStart(8),
        '  ' + when(a.lastUsed).padEnd(19),
        (a.active === false ? 'retired' : 'IN USE').padEnd(10),
        r.published ? r.published.join(', ') : 'recorded by an earlier run',
      ].join(' '));
    }
    say('');
  }

  const clean = rows.filter((r) => !r.exposed);
  if (clean.length) {
    say(`${clean.length} account(s) have no secret in history and are left alone:`);
    for (const r of clean) say(`  ${r.account.id}  ${r.account.affiliateId || '—'}  (${r.account.requestCount || 0} requests)`);
    say('');
  }

  if (!toRetire.length) {
    say(exposed.length ? 'Every exposed account is already out of rotation.' : 'Nothing to retire.');
    return 0;
  }

  if (remaining === 0) {
    say('WARNING: retiring these leaves no active account at all.');
    say('getAccount() throws when none is active, so every SideShift quote and');
    say('shift will fail until a replacement is provisioned. Same-chain payouts');
    say('and the DEX and THORChain routes are unaffected.');
    say('');
    if (write && !allowEmpty) {
      say('Nothing was written. Provision replacements first, or pass');
      say('--allow-empty if stopping SideShift entirely is what you mean.');
      return 1;
    }
  }

  if (!write) {
    say(`Would retire ${toRetire.length} account(s), leaving ${remaining} active.`);
    say('Nothing was written. Run again with --yes to do it.');
    return 0;
  }

  const at = new Date().toISOString();
  for (const r of toRetire) {
    r.account.active = false;
    r.account.exposedAt = at;
    r.account.exposedReason = REASON;
    if (r.published) r.account.exposedIn = r.published;
  }
  save(accounts);

  say(`Retired ${toRetire.length} account(s). ${remaining} active.`);
  say('');
  say('The running server holds accounts.json in memory from start-up, so');
  say('restart it for this to take effect:  pm2 restart etheroute-api');
  return 0;
}

process.exit(main());
