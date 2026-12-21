'use strict';

/**
 * Every explorer and public-RPC request the server makes can leave through
 * a proxy, so a chain's rate limit is spread across addresses rather than
 * spent from this one.
 *
 * The pool is three sources, together rather than either/or:
 *
 *   PROXY_LIST            entries in the environment, separated by commas,
 *                         newlines or spaces
 *   proxies/proxies.json  entries written down in the project
 *   PROXY_LIST_URL        a provider's downloaded list, cached by
 *                         ProxyListService
 *
 * PROXY_LIST exists because proxies/ is gitignored - it holds credentials -
 * so a deploy does not carry it, and a server configured only through its
 * environment had no way to be given a pool at all. Settings travel with
 * the deploy; a file in the working tree does not.
 *
 * A known-good entry can be pinned beside thousands of rotating ones, and
 * every notation a provider uses is read by parseProxyEntry. Where entries
 * carry no credentials of their own, PROXY_USERNAME and PROXY_PASSWORD
 * fill them in, which is what a provider means by a shared pool login.
 *
 * ── Two things that cost a day each, written down so they are not redone ──
 *
 * NODE'S GLOBAL fetch IGNORES AN `agent`. It is backed by the undici
 * bundled into node, which has no such option, so the proxies configured
 * here were never used - every request left from this address and shared
 * its rate limit while the pool sat there looking configured. This went
 * through node-fetch to fix that, which worked, but node-fetch was never a
 * declared dependency: it resolved because something else pulled it in, so
 * an `npm ci` that dropped it would have put every proxied request back on
 * this address - silently, because the failure path here is to go direct.
 *
 * SO: undici's own fetch, with its own ProxyAgent, as a declared
 * dependency. And note the trap underneath that one - a ProxyAgent from
 * the npm package handed to `globalThis.fetch` is a different class than
 * the bundled undici expects, and is quietly ignored. The package's fetch
 * and the package's dispatcher, or neither.
 *
 * A proxy that will not connect, or refuses our credentials, is benched
 * for a while and the request goes direct rather than failing: a dead
 * proxy must not take a balance check or a broadcast with it.
 */

const fs = require('fs');
const path = require('path');
const { HttpProxyAgent } = require('http-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { fetch: undiciFetch, ProxyAgent } = require('undici');

const { parseProxyList } = require('../utils/proxyEntry');
const ProxyListService = require('./ProxyListService');

// How long a proxy is skipped after it fails to connect or refuses our
// credentials. Long enough not to hammer a dead one; short enough to pick
// it back up when it recovers.
const PROXY_COOLDOWN_MS = Number(process.env.PROXY_COOLDOWN_MS || 10 * 60 * 1000);

// Per-attempt timeout through a proxy. A proxy that is slow is a proxy that
// is not helping.
const PROXY_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS || 15_000);

// Set PROXY_MODE=off to bypass the pool entirely without deleting it.
const PROXIES_ENABLED = (process.env.PROXY_MODE || 'on').toLowerCase() !== 'off';

// With every entry benched, fall back to this machine. Off by
// PROXY_DIRECT_FALLBACK=0, for a deployment whose whole reason for a pool
// is that its own address must not be used - there the request fails
// against the pool it chose rather than quietly leaving from here.
const DIRECT_FALLBACK = process.env.PROXY_DIRECT_FALLBACK !== '0';

/**
 * Entries given in the environment. One variable holding many, so the
 * separator is generous: a newline, a comma or whitespace. PROXIES is
 * accepted as the same thing, since that is the name an operator reaches
 * for first.
 */
function readEnvList() {
  const raw = process.env.PROXY_LIST || process.env.PROXIES || '';
  return raw.split(/[\s,]+/).map((line) => line.trim()).filter(Boolean);
}

/** A shared pool login, for entries that carry no credentials of their own. */
function envCredentials() {
  const username = process.env.PROXY_USERNAME || '';
  const password = process.env.PROXY_PASSWORD || '';
  return username ? { username, password } : {};
}

/** In place, Fisher-Yates: the pool is walked from the top, so its order is its fairness. */
function shuffle(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/**
 * What actually went wrong. undici reports every connect failure as
 * "fetch failed" and hides the reason one level down in `cause`, which is
 * the difference between "the list is stale" (ECONNRESET, 407) and "this
 * server cannot reach the provider at all" (ETIMEDOUT, ENOTFOUND).
 */
function describeError(error) {
  if (!error) return 'unknown';
  const cause = error.cause || {};
  const detail = cause.code || cause.message;
  return detail && detail !== error.message ? `${error.message} (${detail})` : error.message;
}

/** A message with any API key in a URL's query string blanked. */
function redactKeys(text) {
  return String(text).replace(/([?&](?:apikey|api_key|key|token)=)[^&\s]+/gi, '$1[redacted]');
}

class ProxyService {
  constructor() {
    /** @type {Array<{key,host,port,username,password,url,label,rotating}>} */
    this.proxies = [];
    this.currentIndex = 0;
    // "host:port" -> the time it may be tried again
    this.cooldowns = new Map();
    this.dispatchers = new Map();
    this.agentCache = new Map();
    // A backbone pool is twenty thousand exits on one host, and rotation
    // walks all of them: a dispatcher per entry, each with its own
    // connection pool, would be twenty thousand of them held for the life
    // of the process. The most recently used are kept and the rest are
    // closed - reopening a tunnel costs one handshake, which is cheaper
    // than the memory and the sockets.
    this.maxDispatchers = Number(process.env.PROXY_MAX_DISPATCHERS || 64);
    this.consecutiveFailures = 0;
    this.lastPoolWarningAt = 0;
    this.listSource = null;
    this.loadProxies();
  }

  /**
   * Build the pool: the environment, then the file, then whatever is cached
   * from the provider's list. All three, de-duplicated by exit, in that
   * order - so an entry pinned by hand keeps its own credentials, and a
   * stale copy of it further down the list does not replace them.
   */
  loadProxies() {
    const fromEnv = readEnvList();
    const written = this.readFile();
    const listed = ProxyListService.cached();
    this.listSource = listed.entries.length ? { count: listed.entries.length, at: listed.at } : null;

    // SHUFFLED, not in file order. Rotation starts at the top, so a block
    // of dead entries at the head of the file costs every one of the first
    // requests a failed round trip before it falls through - and with the
    // same order every boot, the same entries carry the load each time.
    this.proxies = shuffle(parseProxyList([...fromEnv, ...written, ...listed.entries], envCredentials()));
    this.currentIndex = 0;
    for (const dispatcher of this.dispatchers.values()) {
      try { dispatcher.close(); } catch { /* already gone */ }
    }
    this.dispatchers.clear();
    this.agentCache.clear();

    const bits = [`${this.proxies.length} usable`];
    if (fromEnv.length) bits.push(`${fromEnv.length} from PROXY_LIST`);
    if (written.length) bits.push(`${written.length} from proxies.json`);
    if (listed.entries.length) bits.push(`${listed.entries.length} from the downloaded list`);
    console.log(`[ProxyService] ${bits.join(', ')}${PROXIES_ENABLED ? '' : ' (PROXY_MODE=off, all ignored)'}`);
    return this.proxies.length;
  }

  /** The entries written down by hand. Any notation; the old object shape included. */
  readFile() {
    // ProxyListService.DIR, not a path of its own, so PROXY_DIR moves both
    // this and the cache together
    const file = path.join(ProxyListService.DIR, 'proxies.json');
    try {
      if (!fs.existsSync(file)) return [];
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.proxies)) return data.proxies;
      return [];
    } catch (error) {
      console.error('[ProxyService] proxies.json could not be read:', error.message);
      return [];
    }
  }

  /**
   * Refresh the downloaded list and rebuild the pool. Never throws: a list
   * that will not download leaves the pool as it is.
   *
   * @returns {Promise<{count: number, source: string}>}
   */
  async refreshList({ force = false } = {}) {
    const url = process.env.PROXY_LIST_URL || '';
    const got = await ProxyListService.entries({ url, force });
    this.loadProxies();
    return { count: this.proxies.length, source: got.source };
  }

  /** The next proxy in rotation that is not benched, or null to go direct. */
  getNextProxy() {
    if (!PROXIES_ENABLED || this.proxies.length === 0) return null;

    const now = Date.now();
    for (let i = 0; i < this.proxies.length; i += 1) {
      const proxy = this.proxies[this.currentIndex];
      this.currentIndex = (this.currentIndex + 1) % this.proxies.length;
      if ((this.cooldowns.get(proxy.key) || 0) <= now) return proxy;
    }

    // Everything is benched. Either go direct, or hand back one of the pool
    // so the caller fails against the addresses it chose.
    if (DIRECT_FALLBACK) return null;
    return this.proxies[Math.floor(Math.random() * this.proxies.length)];
  }

  proxyKey(proxy) {
    return proxy && (proxy.key || `${proxy.host || proxy.ip}:${proxy.port}`);
  }

  /** Keep the newest `maxDispatchers`; close what falls out. */
  trimDispatchers() {
    while (this.dispatchers.size > this.maxDispatchers) {
      const [oldest, dispatcher] = this.dispatchers.entries().next().value;
      this.dispatchers.delete(oldest);
      try { dispatcher.close(); } catch { /* already gone */ }
    }
  }

  markBad(proxy, reason) {
    // A rotating gateway leaves from a different address per connection, so
    // one failure belongs to that exit, not to the gateway. Benching it
    // would take the whole pool out when it is the only entry configured.
    if (proxy.rotating) return;
    this.cooldowns.set(this.proxyKey(proxy), Date.now() + PROXY_COOLDOWN_MS);
    console.warn(`[ProxyService] ${proxy.label} sidelined for ${Math.round(PROXY_COOLDOWN_MS / 60000)} min: ${redactKeys(reason)}`);

    // One entry failing is a dead exit and nothing to act on. Twenty in a
    // row with none succeeding is the pool, not the exits - a list whose
    // credentials the provider has reissued, or a server whose address the
    // provider does not accept. That reads, one warning at a time, exactly
    // like the first case, so it is said once an hour in as many words.
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= 20 && Date.now() - this.lastPoolWarningAt > 60 * 60 * 1000) {
      this.lastPoolWarningAt = Date.now();
      console.warn('[ProxyService] the last 20 proxies in a row failed and every request is going direct.'
        + ' Either the downloaded list is stale (run: npm run proxies:refresh) or this server\'s address is not'
        + ' authorised with the provider. `npm run proxies:check` reports which.');
    }
  }

  /** One dispatcher per proxy, kept: a fresh one per request reopens the tunnel every time. */
  dispatcherFor(proxy) {
    const key = this.proxyKey(proxy);
    if (!this.dispatchers.has(key)) {
      const u = new URL(proxy.url);
      // undici will not take credentials embedded in the uri - it ignores
      // them, the proxy answers 407, and that arrives as an empty body.
      const token = proxy.username
        ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')}`
        : undefined;
      this.dispatchers.set(key, new ProxyAgent({
        uri: `${u.protocol}//${u.host}`,
        token,
        connectTimeout: PROXY_TIMEOUT_MS,
      }));
      this.trimDispatchers();
    } else {
      // touched: move it to the newest end so it is not the next closed
      const dispatcher = this.dispatchers.get(key);
      this.dispatchers.delete(key);
      this.dispatchers.set(key, dispatcher);
    }
    return this.dispatchers.get(key);
  }

  /**
   * Agents for a library that takes one (axios, ws). Kept for callers that
   * are not on fetch; the fetch path uses a dispatcher instead.
   */
  agentsFor(proxy) {
    const key = this.proxyKey(proxy);
    if (!this.agentCache.has(key)) {
      this.agentCache.set(key, {
        httpAgent: new HttpProxyAgent(proxy.url),
        httpsAgent: new HttpsProxyAgent(proxy.url),
      });
    }
    return this.agentCache.get(key);
  }

  buildProxyUrl(proxy) {
    return proxy ? proxy.url : null;
  }

  /** { httpAgent, httpsAgent } for the next proxy, or nulls to go direct. */
  getAgents() {
    const proxy = this.getNextProxy();
    if (!proxy) return { httpAgent: null, httpsAgent: null };
    return this.agentsFor(proxy);
  }

  /**
   * Fetch, through a proxy when there is one to use.
   *
   * A proxy that cannot be reached, or refuses us, is benched and the
   * request goes direct: the caller gets its answer either way.
   */
  async fetch(url, options = {}) {
    const proxy = this.getNextProxy();
    if (!proxy) return undiciFetch(url, options);

    const signal = options.signal || AbortSignal.timeout(PROXY_TIMEOUT_MS);
    try {
      const response = await undiciFetch(url, { ...options, signal, dispatcher: this.dispatcherFor(proxy) });

      // 407 is the proxy refusing us, not the target refusing the request.
      if (response.status === 407) {
        this.markBad(proxy, 'the proxy refused our credentials (407) - the list may have been reissued');
        return undiciFetch(url, options);
      }
      this.consecutiveFailures = 0;
      return response;
    } catch (error) {
      this.markBad(proxy, describeError(error));
      return undiciFetch(url, options);
    }
  }

  /** Milliseconds a Retry-After asks for, or null. */
  parseRetryAfter(response) {
    const retryAfter = response.headers.get('Retry-After');
    if (!retryAfter) return null;

    const seconds = parseInt(retryAfter, 10);
    if (!Number.isNaN(seconds)) return seconds * 1000;

    const retryDate = new Date(retryAfter);
    if (!Number.isNaN(retryDate.getTime())) return Math.max(0, retryDate.getTime() - Date.now());
    return null;
  }

  isRateLimited(response) {
    return response.status === 429;
  }

  /** The proxy the last request used, by its redacted label. */
  getCurrentProxyInfo() {
    if (!PROXIES_ENABLED || this.proxies.length === 0) return 'No proxy configured';
    const lastIndex = (this.currentIndex - 1 + this.proxies.length) % this.proxies.length;
    return this.proxies[lastIndex].label;
  }

  getStats() {
    const now = Date.now();
    const coolingDown = [...this.cooldowns.values()].filter((until) => until > now).length;
    return {
      enabled: PROXIES_ENABLED,
      totalProxies: this.proxies.length,
      coolingDown,
      usable: Math.max(0, this.proxies.length - coolingDown),
      currentRotationIndex: this.currentIndex,
      proxiesConfigured: PROXIES_ENABLED && this.proxies.length > 0,
      list: this.listSource,
      directFallback: DIRECT_FALLBACK,
    };
  }

  /** One line for a start-up log, with no credential in it. */
  describe() {
    const stats = this.getStats();
    if (!stats.enabled) return 'proxies off (PROXY_MODE=off)';
    if (!stats.totalProxies) return 'no proxies configured - every request leaves from this machine';
    const age = stats.list && stats.list.at ? `, list ${Math.round((Date.now() - stats.list.at) / 3600000)}h old` : '';
    return `${stats.totalProxies} proxy(ies), ${stats.coolingDown} benched${age}`;
  }
}

module.exports = new ProxyService();
module.exports.ProxyService = ProxyService;
module.exports.PROXY_COOLDOWN_MS = PROXY_COOLDOWN_MS;
