#!/usr/bin/env node
/**
 * The proxy pool: what is in it, whether it works, and refreshing it.
 *
 *   node scripts/proxies.js                 what the pool is
 *
 * The pool is three sources: PROXY_LIST in the environment, the entries in
 * proxies/proxies.json, and the provider's downloaded list. This reads all
 * three, the same way the server does - a script that checks a different
 * pool than the one serving requests is worse than no script.
 *   node scripts/proxies.js --refresh       download the provider's list now
 *   node scripts/proxies.js --check         try some of them against a real request
 *   node scripts/proxies.js --check --written  try the ones in proxies.json
 *   node scripts/proxies.js --check --all   try every one (slow on a big pool)
 *   node scripts/proxies.js --check --prune drop the dead ones from proxies.json
 *
 * Every explorer and public-RPC request the server makes can leave through
 * one of these, so a chain's rate limit is spread over many addresses
 * instead of being spent from this one.
 *
 * --refresh is the one to run when a plan renews: a provider reissues the
 * usernames and passwords, and the symptom of a stale list is 407 on every
 * entry, which reads exactly like the provider being down.
 *
 * --check asks each proxy to fetch a page that reports the address it came
 * from, which answers both questions at once: does the tunnel work, and is
 * the exit really a different address. --prune then rewrites proxies.json
 * without the ones that failed; the downloaded list is never pruned, since
 * the next refresh replaces it wholesale.
 *
 * Nothing here prints a credential. An entry is named by its endpoint and
 * six characters of a digest - enough to tell two exits apart in a log.
 */
'use strict';

// The settings this reads - the download link above all - live in .env, and
// nothing has loaded it: the server gets it through src/config/env.js, which
// a script does not go through. Without this, --refresh on a correctly
// configured server says PROXY_LIST_URL is not set.
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { fetch: undiciFetch, ProxyAgent } = require('undici');

const { parseProxyEntry, parseProxyList } = require('../src/utils/proxyEntry');
const ProxyListService = require('../src/services/ProxyListService');

const say = (line = '') => process.stdout.write(`${line}\n`);
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };

const FILE = path.join(__dirname, '../proxies/proxies.json');
// What the check asks for: a page that answers with the caller's address.
const PROBE = process.env.PROXY_PROBE_URL || 'https://api.ipify.org?format=json';
const TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS || 15000);
const CONCURRENCY = Number(option('--concurrency', 20));

function readFile() {
  try {
    if (!fs.existsSync(FILE)) return [];
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.proxies)) return data.proxies;
    return [];
  } catch (e) {
    say(`proxies.json could not be read: ${e.message}`);
    return [];
  }
}

/**
 * Why it failed. undici reports every connect failure as "fetch failed"
 * and keeps the reason in `cause` - and the reason is the whole answer:
 * 407 is credentials the provider has reissued, ECONNRESET is an exit that
 * is gone, ETIMEDOUT from every entry is this machine not reaching the
 * provider at all.
 */
function why(error) {
  const cause = error.cause || {};
  const detail = cause.code || cause.message;
  return detail && detail !== error.message ? `${error.message} (${detail})` : error.message;
}

/** One request through one proxy. Resolves to { ok, exit, ms, error }. */
async function probe(proxy) {
  const started = Date.now();
  const u = new URL(proxy.url);
  const token = proxy.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')}`
    : undefined;
  const dispatcher = new ProxyAgent({ uri: `${u.protocol}//${u.host}`, token, connectTimeout: TIMEOUT_MS });
  try {
    const res = await undiciFetch(PROBE, { dispatcher, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await res.text()).trim();
    if (res.status === 407) return { ok: false, ms: Date.now() - started, error: 'credentials refused (407)' };
    if (!res.ok) return { ok: false, ms: Date.now() - started, error: `HTTP ${res.status}` };
    let exit = body;
    try { exit = JSON.parse(body).ip || body; } catch { /* a plain body is the address */ }
    return { ok: true, exit: String(exit).slice(0, 45), ms: Date.now() - started };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: why(e) };
  } finally {
    try { await dispatcher.close(); } catch { /* already gone */ }
  }
}

/** `workers` at a time, in order, calling `each` with the result. */
async function pool(items, workers, each) {
  const queue = items.map((item, i) => ({ item, i }));
  const run = async () => {
    while (queue.length) {
      const { item, i } = queue.shift();
      // eslint-disable-next-line no-await-in-loop
      each(item, await probe(item), i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, run));
}

async function main() {
  const fromEnvRaw = (process.env.PROXY_LIST || process.env.PROXIES || '')
    .split(/[\s,]+/).map((l) => l.trim()).filter(Boolean);
  const defaults = process.env.PROXY_USERNAME
    ? { username: process.env.PROXY_USERNAME, password: process.env.PROXY_PASSWORD || '' }
    : {};
  const written = readFile();
  const listed = ProxyListService.cached();

  if (flag('--refresh')) {
    const url = process.env.PROXY_LIST_URL || '';
    if (!url) {
      say('PROXY_LIST_URL is not set, so there is no list to download.');
      say('Put the provider\'s download link in .env; the pool then refreshes itself every 12 hours.');
      process.exitCode = 1;
      return;
    }
    const before = listed.entries.length;
    const got = await ProxyListService.entries({ url, force: true });
    say(`list: ${before} -> ${got.entries.length} entries (${got.source})`);
    if (!got.entries.length) {
      say('Nothing downloaded - the pool is whatever proxies.json holds.');
      process.exitCode = 1;
      return;
    }
    listed.entries = got.entries;
  }

  // Tagged by where it came from: "your file is dead and the downloaded
  // list is fine" is the answer most of the time, and a total hides it.
  const fromEnv = parseProxyList(fromEnvRaw, defaults);
  const envKeys = new Set(fromEnv.map((p) => p.key));
  const fromFile = parseProxyList(written, defaults).filter((p) => !envKeys.has(p.key));
  const fileKeys = new Set([...envKeys, ...fromFile.map((p) => p.key)]);
  const fromList = parseProxyList(listed.entries, defaults).filter((p) => !fileKeys.has(p.key));
  for (const p of fromEnv) p.origin = 'PROXY_LIST';
  for (const p of fromFile) p.origin = 'proxies.json';
  for (const p of fromList) p.origin = 'the list';
  const pool_ = [...fromEnv, ...fromFile, ...fromList];
  const ageHours = listed.at ? Math.round((Date.now() - listed.at) / 3600000) : null;
  say(`${pool_.length} proxy(ies): ${fromEnvRaw.length} in PROXY_LIST, ${written.length} written in proxies.json, ${listed.entries.length} from the downloaded list${ageHours === null ? '' : ` (${ageHours}h old)`}`);
  const endpoints = new Set(pool_.map((p) => p.endpoint));
  if (endpoints.size < pool_.length) {
    say(`${endpoints.size} endpoint(s) for ${pool_.length} entries - a backbone pool, where each credential is its own exit.`);
  }
  if ((process.env.PROXY_MODE || 'on').toLowerCase() === 'off') say('PROXY_MODE=off, so the server ignores all of them.');
  if (!flag('--check')) {
    say();
    say('--check tries them against a real request; --refresh downloads the list again.');
    return;
  }

  // Checking twenty thousand entries is a twenty thousand request job, so
  // a sample by default: enough to say whether the pool works. Taken from
  // ACROSS the pool, not off the top - the top is one source, and a sample
  // of one source says nothing about the other.
  const sampleSize = Number(option('--sample', 25));
  const take = (list, n) => {
    if (list.length <= n) return list.slice();
    const step = list.length / n;
    return Array.from({ length: n }, (_, i) => list[Math.floor(i * step)]);
  };
  const share = Math.max(1, Math.round(sampleSize / 2));
  // --written checks the entries in proxies.json and nothing else, which is
  // the job pruning needs: the downloaded list is replaced whole and never
  // pruned, so checking twenty thousand of it to delete none is only time.
  const subjects = flag('--written')
    ? [...fromEnv, ...fromFile]
    : flag('--all')
      ? pool_
      : (() => {
        // half from the hand-written sources, half from the downloaded
        // list: a sample of one source says nothing about the other, and
        // "the file is dead, the list is fine" is the usual answer.
        const byHand = [...fromEnv, ...fromFile];
        const head = take(byHand, Math.min(share, byHand.length));
        return [...head, ...take(fromList, sampleSize - head.length)];
      })();
  say();
  say(`Checking ${subjects.length}${flag('--all') ? '' : ` of ${pool_.length}`} against ${PROBE}, ${CONCURRENCY} at a time…`);

  const good = [];
  const bad = [];
  const exits = new Set();
  await pool(subjects, CONCURRENCY, (proxy, result) => {
    if (result.ok) {
      good.push({ proxy, result });
      exits.add(result.exit);
      if (good.length <= 8) say(`  ok    ${proxy.label.padEnd(30)} ${String(proxy.origin).padEnd(13)} exit ${String(result.exit).padEnd(16)} ${result.ms}ms`);
    } else {
      bad.push({ proxy, result });
      if (bad.length <= 8) say(`  dead  ${proxy.label.padEnd(30)} ${String(proxy.origin).padEnd(13)} ${result.error}`);
    }
  });

  say();
  for (const origin of ['PROXY_LIST', 'proxies.json', 'the list']) {
    const tried = subjects.filter((p) => p.origin === origin).length;
    if (!tried) continue;
    const ok = good.filter((g) => g.proxy.origin === origin).length;
    say(`${origin.padEnd(13)} ${ok} of ${tried} worked`);
  }
  say(`${good.length} worked, ${bad.length} did not. ${exits.size} distinct exit address(es).`);
  if (good.length) {
    const times = good.map((g) => g.result.ms).sort((a, b) => a - b);
    say(`Round trip: ${times[0]}ms fastest, ${times[Math.floor(times.length / 2)]}ms median, ${times[times.length - 1]}ms slowest.`);
  }
  if (exits.size === 1 && good.length > 1) {
    say('Every one came out of the same address - that is one exit behind a gateway, not a pool.');
  }
  if (!good.length && bad.length) {
    // Every entry failing the same way is one fault, not many, and the
    // error says which: credentials refused means the provider reissued
    // them, a timeout on all of them means this machine is not getting
    // out to the provider or its address is not on the provider's list.
    const reasons = new Map();
    for (const b of bad) reasons.set(b.result.error, (reasons.get(b.result.error) || 0) + 1);
    const [top, count] = [...reasons].sort((a, b) => b[1] - a[1])[0];
    say();
    say(`Not one worked. ${count} of ${bad.length} failed the same way: ${top}`);
    if (/407|credentials/i.test(top)) {
      say('That is the provider refusing these credentials - the list has been reissued. Run --refresh.');
    } else if (/timeout|ETIMEDOUT|ENOTFOUND|ECONNREFUSED/i.test(top)) {
      say('That is this machine not reaching the provider: check the address is authorised with them,');
      say('and that outbound connections to the proxy ports are not blocked here.');
    }
  }

  if (!flag('--prune')) {
    if (bad.length) say('\n--prune drops the dead ones from proxies.json (the downloaded list is left alone).');
    return;
  }

  // Only the written file is pruned. The downloaded list is replaced whole
  // on the next refresh, so editing it here would be undone and confusing.
  const deadKeys = new Set(bad.map((b) => b.proxy.key));
  const keep = written.filter((entry) => {
    const parsed = parseProxyEntry(entry, defaults);
    return !parsed || !deadKeys.has(parsed.key);
  });
  if (keep.length === written.length) {
    say('\nNothing in proxies.json failed; the file is unchanged.');
    return;
  }
  fs.writeFileSync(FILE, `${JSON.stringify(keep, null, 2)}\n`, 'utf8');
  say(`\nproxies.json: ${written.length} -> ${keep.length} entries.`);
}

main().catch((e) => { say(`FAILED: ${e.message}`); process.exitCode = 1; });
