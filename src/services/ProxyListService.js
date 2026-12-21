'use strict';

/**
 * The proxy list, downloaded and kept, rather than a hundred lines pasted
 * in once.
 *
 * A provider's pool is thousands of entries, each its own exit, and the
 * credentials are reissued when the plan renews. A list pasted into a file
 * is right until it silently is not, and the symptom - 407 on every entry -
 * reads exactly like the provider being down. So PROXY_LIST_URL holds the
 * download, this keeps a cache beside it, and the cache is refreshed when
 * it is older than MAX_AGE_MS or when someone asks.
 *
 * Many entries rather than one rotating gateway, deliberately: a single
 * sticky session means every request leaves from whichever address it holds
 * at the time, so one exit being rate limited stops everything. With
 * thousands there is always another, and ProxyService's benching does the
 * rest.
 *
 * The URL carries the provider's API token, so it is never logged - what is
 * reported is the count and where it came from. The cache lives under
 * proxies/, which is gitignored with the rest of the credentials.
 *
 * Nothing here throws into a caller's start-up. A list that will not
 * download leaves the cached one in place, and no cache leaves the pool
 * empty - which the service handles by going direct.
 *
 * PROXY_DIR moves the whole directory - the cache and the hand-written
 * proxies.json both - which is how a test run gets a pool of its own
 * instead of writing over the machine's real list. Same idea as DATA_DIR.
 */

const fs = require('fs');
const path = require('path');

const DIR = path.resolve(process.env.PROXY_DIR || path.join(__dirname, '../../proxies'));
const CACHE = path.join(DIR, 'proxy-list.cache.json');

/** How old a cached list may be before the next use refreshes it. */
const MAX_AGE_MS = Number(process.env.PROXY_LIST_MAX_AGE_MS || 12 * 60 * 60 * 1000);

const read = () => {
  try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch { return null; }
};

/**
 * A provider's download, as lines. Webshare's is `host:port:user:pass`,
 * which parseProxyEntry already reads; blank lines, comments and a line
 * with the wrong field count are dropped here rather than passed on to
 * fail one at a time later.
 */
function parse(body) {
  const out = [];
  for (const raw of String(body).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(':');
    if (parts.length < 2 || !parts[0] || !/^\d{1,5}$/.test(parts[1])) continue;
    out.push(line);
  }
  return out;
}

/** Download the list and cache it. Throws; `entries` is what callers use. */
async function refresh(url, { fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`the proxy list download answered HTTP ${res.status}`);

  const entries = parse(await res.text());
  if (!entries.length) throw new Error('the proxy list download was empty');

  const doc = { at: Date.now(), count: entries.length, entries };
  fs.mkdirSync(DIR, { recursive: true });
  // written to a sibling and renamed over, so a read during a refresh
  // cannot see half a list
  const tmp = `${CACHE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc), 'utf8');
  fs.renameSync(tmp, CACHE);
  return doc;
}

/**
 * The entries to dial through: cached, refreshed when stale, and never an
 * exception into the caller.
 *
 * @returns {Promise<{entries: string[], source: string, age: number|null}>}
 */
async function entries({ url, force = false, now = Date.now(), fetchImpl } = {}) {
  const cached = read();
  const age = cached && Number.isFinite(cached.at) ? now - cached.at : null;
  const stale = age === null || age > MAX_AGE_MS;

  if (url && (force || stale)) {
    try {
      const doc = await refresh(url, { fetchImpl });
      return { entries: doc.entries, source: 'downloaded', age: 0 };
    } catch (e) {
      if (!cached) return { entries: [], source: `the download failed (${e.message})`, age: null };
      return { entries: cached.entries, source: `cached; the refresh failed (${e.message})`, age };
    }
  }

  if (cached) return { entries: cached.entries, source: 'cached', age };
  return { entries: [], source: url ? 'not downloaded yet' : 'no list configured', age: null };
}

/** What is cached right now, without touching the network. */
function cached() {
  const doc = read();
  if (!doc) return { entries: [], at: null };
  return { entries: doc.entries || [], at: doc.at || null };
}

module.exports = { entries, refresh, parse, cached, CACHE, DIR, MAX_AGE_MS };
