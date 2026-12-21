/**
 * SideshiftAccountService - Manages proxy/account rotation for Sideshift API requests.
 *
 * Each entry in data/accounts.json pairs a Sideshift affiliate account (affiliateId +
 * secret) with a dedicated proxy. This service round-robins across accounts and enforces
 * per-account rate limits in memory so the app never exceeds Sideshift's thresholds:
 *   - Quotes  (/v2/quotes):            20 per minute per account
 *   - Shifts  (/v2/shifts/variable):    5 per minute per account
 */

const fs = require('fs');
const path = require('path');
const { HttpsProxyAgent } = require('https-proxy-agent');

const ACCOUNTS_FILE = path.join(__dirname, '../../data/accounts.json');

// Per-account rate limits (requests per 60-second window)
const RATE_LIMITS = {
  quote: 20,
  shift: 5,
};

class SideshiftAccountService {
  constructor() {
    this.accounts = [];
    this.currentIndex = 0;

    // In-memory rate-limit tracker: { [accountId]: { shifts: [timestamp], quotes: [timestamp] } }
    this.usageTracker = {};

    // Cache HttpsProxyAgent instances so we don't recreate them on every request
    this.agentCache = {};

    // Proxies that refused a connection, and when to try them again. A
    // request on such an account goes direct in the meantime - Sideshift's
    // limits are per IP, so this trades address diversity for actually
    // working, which is the right trade when the proxy provider is down.
    this.proxyCooldowns = {};

    this._load();
  }

  // ---------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------

  _load() {
    try {
      if (fs.existsSync(ACCOUNTS_FILE)) {
        const raw = fs.readFileSync(ACCOUNTS_FILE, 'utf-8');
        this.accounts = JSON.parse(raw).accounts || [];
        console.log(`[SideshiftAccountService] Loaded ${this.accounts.length} account(s)`);
      } else {
        console.warn('[SideshiftAccountService] accounts.json not found — no accounts loaded');
        this.accounts = [];
      }
    } catch (err) {
      console.error('[SideshiftAccountService] Failed to load accounts:', err.message);
      this.accounts = [];
    }
  }

  _save() {
    try {
      fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify({ accounts: this.accounts }, null, 2), 'utf-8');
    } catch (err) {
      console.error('[SideshiftAccountService] Failed to save accounts:', err.message);
    }
  }

  // ---------------------------------------------------------------------------
  // Agent caching
  // ---------------------------------------------------------------------------

  _getAgent(proxyUrl) {
    if (!proxyUrl) return null;
    if (!this.agentCache[proxyUrl]) {
      this.agentCache[proxyUrl] = new HttpsProxyAgent(proxyUrl);
    }
    return this.agentCache[proxyUrl];
  }

  static get PROXY_COOLDOWN_MS() { return 10 * 60 * 1000; }

  /**
   * The exit an account leaves through, resolved from the proxy pool.
   *
   * A record stores `proxyKey` - host, port and username, the pool's own
   * identifier for an exit - and not the URL. The credentials stay in the
   * pool, which means accounts.json carries no proxy password, and a list
   * the provider reissues keeps working without rewriting every record.
   *
   * `proxyUrl` is the old shape, kept so a record written before this still
   * routes.
   */
  _poolAgent(account) {
    if (!account.proxyKey) return undefined;
    // Required here rather than at the top: ProxyService builds its pool in
    // its constructor, and the two modules would otherwise load each other.
    const ProxyService = require('./ProxyService');
    const entry = ProxyService.proxies.find((p) => p.key === account.proxyKey);
    if (!entry) {
      if (!this.missingExits) this.missingExits = new Set();
      if (!this.missingExits.has(account.proxyKey)) {
        this.missingExits.add(account.proxyKey);
        console.warn(`[SideshiftAccountService] "${account.id}" is paired with an exit that is not in the pool`
          + ` (${account.proxyLabel || 'unlabelled'}); its requests go direct. Refresh the list, or retire the account.`);
      }
      return undefined;
    }
    return ProxyService.agentsFor(entry).httpsAgent;
  }

  /** The agent for an account, or null while its proxy is cooling down. */
  _agentFor(account) {
    const until = this.proxyCooldowns[account.id] || 0;
    if (until > Date.now()) return null;
    const fromPool = this._poolAgent(account);
    if (fromPool !== undefined) return fromPool;
    return this._getAgent(account.proxyUrl);
  }

  /** Sideline an account's proxy after it refused or timed out. */
  markProxyBad(accountId, reason) {
    this.proxyCooldowns[accountId] = Date.now() + SideshiftAccountService.PROXY_COOLDOWN_MS;
    console.warn(`[SideshiftAccountService] Proxy for "${accountId}" sidelined for 10 min (${reason}); requests go direct meanwhile`);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Return the next account that has not exceeded its rate limit for the given
   * request type, advancing the round-robin index.
   *
   * @param {'quote'|'shift'} type
   * @returns {{ account: Object, agent: HttpsProxyAgent, affiliateId: string, secret: string }}
   * @throws {Error} when all accounts are currently rate-limited
   */
  getAccount(type = 'quote', preferredId = null) {
    const limit = RATE_LIMITS[type] ?? 20;
    const windowMs = 60 * 1000;
    const now = Date.now();

    const active = this.accounts.filter(a => a.active !== false);
    if (active.length === 0) {
      throw new Error('[SideshiftAccountService] No active Sideshift accounts configured in data/accounts.json');
    }

    // A fixed-rate shift must be created on the account that requested its
    // quote - Sideshift checks that the affiliateId matches. Round-robin
    // would hand the shift to the next account along, so the caller pins it.
    if (preferredId) {
      const account = active.find(a => a.id === preferredId);
      if (!account) {
        throw new Error(`[SideshiftAccountService] Account "${preferredId}" is not available`);
      }
      const tracker = this.usageTracker[account.id] || { shifts: [], quotes: [] };
      const key = type === 'shift' ? 'shifts' : 'quotes';
      const recent = tracker[key].filter(t => now - t < windowMs).length;
      if (recent >= limit) {
        throw new Error(`[SideshiftAccountService] Account "${preferredId}" has used its ${type} limit for this minute`);
      }
      return {
        account,
        agent: this._agentFor(account),
        affiliateId: account.affiliateId,
        secret: account.secret,
      };
    }

    for (let i = 0; i < active.length; i++) {
      const idx = (this.currentIndex + i) % active.length;
      const account = active[idx];

      const tracker = this.usageTracker[account.id] || { shifts: [], quotes: [] };
      const key = type === 'shift' ? 'shifts' : 'quotes';
      const recent = tracker[key].filter(t => now - t < windowMs).length;

      if (recent < limit) {
        // Advance the round-robin pointer for the next call
        this.currentIndex = (idx + 1) % active.length;

        console.log(
          `[SideshiftAccountService] Account "${account.id}" selected for ${type} ` +
          `(${recent}/${limit} in last 60 s)`
        );

        return {
          account,
          agent: this._agentFor(account),
          affiliateId: account.affiliateId,
          secret: account.secret,
        };
      }
    }

    throw new Error(
      `[SideshiftAccountService] All accounts are rate-limited for "${type}" requests. ` +
      'Add more accounts/proxies to data/accounts.json or wait for the window to reset.'
    );
  }

  /**
   * Record a completed request against an account so rate-limit tracking stays accurate.
   *
   * @param {string} accountId
   * @param {'quote'|'shift'} type
   */
  recordUsage(accountId, type) {
    const now = Date.now();
    const windowMs = 60 * 1000;

    if (!this.usageTracker[accountId]) {
      this.usageTracker[accountId] = { shifts: [], quotes: [] };
    }

    const key = type === 'shift' ? 'shifts' : 'quotes';
    this.usageTracker[accountId][key].push(now);

    // Prune timestamps outside the rolling window
    this.usageTracker[accountId][key] = this.usageTracker[accountId][key].filter(
      t => now - t < windowMs
    );

    // Persist updated stats (total lifetime count + lastUsed)
    const account = this.accounts.find(a => a.id === accountId);
    if (account) {
      account.requestCount = (account.requestCount || 0) + 1;
      account.lastUsed = new Date().toISOString();
      this._save();
    }
  }

  /**
   * Add a new account, paired with the exit it was created through.
   *
   * Pass `proxyKey` and `proxyLabel` from the pool entry - the key routes,
   * the label is what may be printed. `proxyUrl` is accepted only for the
   * old shape; prefer the key, so no proxy password is written to disk.
   *
   * @param {{ affiliateId: string, secret: string, proxyKey?: string, proxyLabel?: string, proxyUrl?: string }} params
   * @returns {Object} The created account record
   */
  addAccount({ affiliateId, secret, proxyKey = null, proxyLabel = null, proxyUrl = null }) {
    const account = {
      id: `account_${Date.now()}`,
      affiliateId,
      secret,
      ...(proxyKey ? { proxyKey, proxyLabel } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      active: true,
      requestCount: 0,
      lastUsed: null,
      createdAt: new Date().toISOString(),
    };
    this.accounts.push(account);
    this._save();
    console.log(`[SideshiftAccountService] Added new account: ${account.id}`);
    return account;
  }

  /**
   * Return a snapshot of all accounts with their current in-window usage.
   */
  getStatus() {
    const now = Date.now();
    const windowMs = 60 * 1000;
    return this.accounts.map(a => {
      const tracker = this.usageTracker[a.id] || { shifts: [], quotes: [] };
      return {
        id: a.id,
        affiliateId: a.affiliateId,
        // The label, never the URL: the URL carries the password, and the
        // username is as much a secret when the two travel together.
        proxy: a.proxyLabel || (a.proxyUrl ? 'a stored URL (old shape)' : null),
        proxyKey: a.proxyKey || null,
        active: a.active,
        requestCount: a.requestCount,
        lastUsed: a.lastUsed,
        windowUsage: {
          quotes: tracker.quotes.filter(t => now - t < windowMs).length,
          shifts: tracker.shifts.filter(t => now - t < windowMs).length,
        },
      };
    });
  }
}

// Export as a singleton so the rotation state is shared across all callers
module.exports = new SideshiftAccountService();
