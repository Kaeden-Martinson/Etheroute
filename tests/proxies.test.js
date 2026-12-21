/**
 * The proxy pool: reading a provider's list in whichever notation it comes
 * in, keeping the download, and choosing an exit for each request without
 * ever printing a credential.
 *
 * Nothing here touches the network. What a proxy does once dialled is the
 * provider's business; what is tested is everything this side of the
 * socket, which is where every bug so far has been.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-long-enough-for-validation-32';
process.env.KEY_ENCRYPTION_KEY = process.env.KEY_ENCRYPTION_KEY || 'test-key-encryption-secret-32-chars-min';
process.env.DATA_DIR = process.env.DATA_DIR || require('node:fs').mkdtempSync(
  require('node:path').join(require('node:os').tmpdir(), 'etheroute-test-')
);
// A proxies/ of this run's own, set before ProxyListService is required so
// it resolves DIR to the temp one. Without this the tests wrote the
// machine's real proxy-list cache and put it back afterwards, which cost a
// concurrent run an EPERM on the rename and, if a run died mid-test, the
// machine its list. Nothing here reads the real pool.
process.env.PROXY_DIR = require('node:fs').mkdtempSync(
  require('node:path').join(require('node:os').tmpdir(), 'etheroute-proxies-')
);

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { parseProxyEntry, parseProxyList } = require('../src/utils/proxyEntry');
const ProxyListService = require('../src/services/ProxyListService');
const { ProxyService } = require('../src/services/ProxyService');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf-8').replace(/\r\n/g, '\n');

describe('Reading one line of a provider\'s list', () => {
  test('every notation a provider hands you, and a credential-free label for the log', () => {
    const shared = { username: 'shared', password: 'secret' };

    const bare = parseProxyEntry('1.2.3.4:8080', shared);
    assert.strictEqual(bare.endpoint, '1.2.3.4:8080');
    assert.strictEqual(bare.url, 'http://shared:secret@1.2.3.4:8080', 'the pool\'s credentials fill in');

    const own = parseProxyEntry('1.2.3.4:8080:user:pass', shared);
    assert.strictEqual(own.username, 'user', 'its own beat the pool\'s');
    assert.strictEqual(own.url, 'http://user:pass@1.2.3.4:8080');

    assert.strictEqual(parseProxyEntry('user:pass@1.2.3.4:8080').url, 'http://user:pass@1.2.3.4:8080');
    assert.strictEqual(parseProxyEntry('http://user:pass@1.2.3.4:8080').url, 'http://user:pass@1.2.3.4:8080');
    assert.strictEqual(parseProxyEntry({ ip: '1.2.3.4', port: 8080, username: 'u', password: 'p' }).url, 'http://u:p@1.2.3.4:8080');
    assert.strictEqual(parseProxyEntry({ host: '1.2.3.4', port: '8080' }).url, 'http://1.2.3.4:8080', 'no credentials, none invented');

    // a password may contain a colon; everything after the third field is it
    assert.strictEqual(parseProxyEntry('1.2.3.4:8080:user:pa:ss').url, 'http://user:pa%3Ass@1.2.3.4:8080');
    assert.strictEqual(parseProxyEntry({ host: '1.2.3.4', port: 1, rotating: true }).rotating, true);

    // the label is the only form fit to print
    for (const entry of ['1.2.3.4:8080:user:hunter2', { ip: '1.2.3.4', port: 8080, username: 'user', password: 'hunter2' }]) {
      const { label } = parseProxyEntry(entry);
      assert.ok(!label.includes('hunter2') && !label.includes('user'), `the label keeps the credential out: ${label}`);
      assert.ok(label.startsWith('1.2.3.4:8080'), 'and still names the endpoint');
    }
  });

  test('a line it cannot read costs that line and nothing else', () => {
    for (const bad of ['', '   ', 'rubbish', ':::', '1.2.3.4:', '1.2.3.4:0', '1.2.3.4:99999', '1.2.3.4:http', null, undefined, 42, {}, { port: 80 }]) {
      assert.strictEqual(parseProxyEntry(bad), null, JSON.stringify(bad));
    }
    const list = parseProxyList(['1.2.3.4:8080', 'rubbish', '', '5.6.7.8:9090']);
    assert.deepStrictEqual(list.map((p) => p.endpoint), ['1.2.3.4:8080', '5.6.7.8:9090']);
  });

  test('a backbone pool is many exits on one host, and is not collapsed into one', () => {
    // Twenty thousand entries on one host and port, told apart only by the
    // username. Keying on host:port leaves a pool of one - which is how a
    // pool of twenty thousand comes to behave like a single address.
    const lines = Array.from({ length: 500 }, (_, i) => `p.example.io:80:user-${i}:pw`);
    const pool = parseProxyList(lines);
    assert.strictEqual(pool.length, 500);
    assert.strictEqual(new Set(pool.map((p) => p.key)).size, 500, 'every credential is its own entry');
    assert.strictEqual(new Set(pool.map((p) => p.endpoint)).size, 1, 'on one endpoint');
    assert.strictEqual(new Set(pool.map((p) => p.label)).size, 500, 'and tells them apart in a log');

    // the same line twice is still one entry
    assert.strictEqual(parseProxyList(['a.io:80:u:p', 'a.io:80:u:p']).length, 1);
    assert.strictEqual(parseProxyList(['a.io:80:u:p', 'a.io:80:other:p']).length, 2);
  });
});

describe('The downloaded list', () => {
  test('the format a provider sends in, usable lines out, rubbish dropped', () => {
    const body = [
      '1.2.3.4:8080:user:pass',
      '',
      '# a comment',
      'not-a-proxy',
      '5.6.7.8:9090',
      '   9.9.9.9:1:u:p   ',
    ].join('\n');
    assert.deepStrictEqual(ProxyListService.parse(body), ['1.2.3.4:8080:user:pass', '5.6.7.8:9090', '9.9.9.9:1:u:p']);
    assert.deepStrictEqual(ProxyListService.parse(''), []);
  });

  // The cache is one file in PROXY_DIR, and a refresh replaces it. That
  // directory is this run's own temp one (set at the top of the file), so
  // these tests write a cache freely; each clears it first so it starts
  // from a known state whatever ran before.
  const clearCache = () => {
    try { fs.unlinkSync(ProxyListService.CACHE); } catch { /* never existed */ }
  };

  test('the cache under test is not the machine\'s own', () => {
    assert.strictEqual(ProxyListService.DIR, path.resolve(process.env.PROXY_DIR));
    assert.notStrictEqual(ProxyListService.DIR, path.join(__dirname, '..', 'proxies'));
    assert.ok(ProxyListService.CACHE.startsWith(ProxyListService.DIR), ProxyListService.CACHE);
  });

  test('a download that fails leaves the cached list in place rather than the pool empty', async () => {
    clearCache();
    {
      const ok = async () => ({ ok: true, text: async () => '1.2.3.4:8080:u:p\n5.6.7.8:9090:u:p' });
      const fresh = await ProxyListService.entries({ url: 'https://example.invalid/list', fetchImpl: ok, force: true });
      assert.strictEqual(fresh.source, 'downloaded');
      assert.deepStrictEqual(fresh.entries, ['1.2.3.4:8080:u:p', '5.6.7.8:9090:u:p']);
      // and it is on disk, whole: written to a sibling and renamed over
      assert.deepStrictEqual(ProxyListService.cached().entries, fresh.entries);

      const fails = async () => { throw new Error('ECONNREFUSED'); };
      const broken = await ProxyListService.entries({ url: 'https://example.invalid/list', fetchImpl: fails, force: true });
      assert.match(broken.source, /the refresh failed/);
      assert.strictEqual(broken.entries.length, 2, 'the cached list is still handed back');

      const notOk = async () => ({ ok: false, status: 403, text: async () => '' });
      assert.match((await ProxyListService.entries({ url: 'https://x.invalid', fetchImpl: notOk, force: true })).source, /HTTP 403/);

      const empty = async () => ({ ok: true, text: async () => '\n\n' });
      assert.match((await ProxyListService.entries({ url: 'https://x.invalid', fetchImpl: empty, force: true })).source, /was empty/);

      // none of the three failures replaced what was cached
      assert.strictEqual(ProxyListService.cached().entries.length, 2);
    }
  });

  test('a fresh cache is not downloaded again; a stale one is', async () => {
    clearCache();
    {
      let downloads = 0;
      const counting = async () => { downloads += 1; return { ok: true, text: async () => '1.2.3.4:8080:u:p' }; };
      await ProxyListService.entries({ url: 'https://x.invalid', fetchImpl: counting, force: true });
      const before = downloads;
      await ProxyListService.entries({ url: 'https://x.invalid', fetchImpl: counting });
      assert.strictEqual(downloads, before, 'fresh: left alone');
      await ProxyListService.entries({ url: 'https://x.invalid', fetchImpl: counting, now: Date.now() + ProxyListService.MAX_AGE_MS + 1000 });
      assert.strictEqual(downloads, before + 1, 'stale: downloaded again');
    }
  });

  test('with no list configured it says so rather than pretending to have one', async () => {
    clearCache();
    // exact, not one-of-two: with the cache isolated there is no longer a
    // machine-dependent answer to allow for
    const got = await ProxyListService.entries({});
    assert.strictEqual(got.source, 'no list configured');
    assert.deepStrictEqual(got.entries, []);
  });
});

describe('Choosing an exit', () => {
  /** A service with a pool of its own, not the machine's file. */
  function withPool(lines) {
    const service = new ProxyService();
    service.proxies = parseProxyList(lines);
    service.currentIndex = 0;
    service.cooldowns.clear();
    return service;
  }

  test('rotation walks the pool and comes round', () => {
    const service = withPool(['1.1.1.1:80:u:p', '2.2.2.2:80:u:p', '3.3.3.3:80:u:p']);
    const seen = [service.getNextProxy(), service.getNextProxy(), service.getNextProxy(), service.getNextProxy()];
    assert.deepStrictEqual(seen.map((p) => p.endpoint), ['1.1.1.1:80', '2.2.2.2:80', '3.3.3.3:80', '1.1.1.1:80']);
  });

  test('a proxy that failed is skipped until its cooldown is up, and comes back after', () => {
    const service = withPool(['1.1.1.1:80:u:p', '2.2.2.2:80:u:p']);
    const first = service.getNextProxy();
    service.markBad(first, 'fetch failed');
    const picks = [service.getNextProxy(), service.getNextProxy(), service.getNextProxy()];
    assert.ok(picks.every((p) => p.endpoint !== first.endpoint), 'benched: not picked');

    service.cooldowns.set(first.key, Date.now() - 1);
    const after = [service.getNextProxy(), service.getNextProxy()];
    assert.ok(after.some((p) => p.endpoint === first.endpoint), 'the cooldown is up: picked again');
  });

  test('a pool given in the environment, because a deploy does not carry proxies/', () => {
    // proxies/ is gitignored - it holds credentials - so a deployed server
    // has no file and no cache, and before PROXY_LIST it had no way to be
    // given a pool at all: it ran whatever stale file happened to be on the
    // box, failed every request to it, and went direct without saying so.
    const before = { list: process.env.PROXY_LIST, user: process.env.PROXY_USERNAME, pass: process.env.PROXY_PASSWORD };
    try {
      process.env.PROXY_LIST = '9.9.9.1:8080:u:p, 9.9.9.2:8080\n9.9.9.3:8080';
      process.env.PROXY_USERNAME = 'shared';
      process.env.PROXY_PASSWORD = 'secret';
      const service = new ProxyService();
      const mine = service.proxies.filter((p) => p.host.startsWith('9.9.9.'));
      assert.strictEqual(mine.length, 3, 'commas, newlines and spaces all separate');

      const own = mine.find((p) => p.host === '9.9.9.1');
      assert.strictEqual(own.username, 'u', 'an entry with its own credentials keeps them');
      const shared = mine.find((p) => p.host === '9.9.9.2');
      assert.strictEqual(shared.username, 'shared', 'one without takes the shared pool login');
      assert.strictEqual(shared.url, 'http://shared:secret@9.9.9.2:8080');

      // and the start-up line says where they came from, which is the
      // quickest way to tell which pool a server is actually running
      const logs = [];
      const log = console.log;
      console.log = (...a) => logs.push(a.join(' '));
      try { service.loadProxies(); } finally { console.log = log; }
      assert.match(logs.join('\n'), /3 from PROXY_LIST/);
    } finally {
      for (const [key, value] of [['PROXY_LIST', before.list], ['PROXY_USERNAME', before.user], ['PROXY_PASSWORD', before.pass]]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('a rotating gateway is never benched: the failure belongs to one exit, not to it', () => {
    const service = withPool([{ host: 'gw.example', port: 80, username: 'u', password: 'p', rotating: true }]);
    const gateway = service.getNextProxy();
    service.markBad(gateway, 'fetch failed');
    assert.strictEqual(service.cooldowns.size, 0);
    assert.strictEqual(service.getNextProxy().endpoint, 'gw.example:80');
  });

  test('with every proxy benched it goes direct, unless the whole point is not to', () => {
    const service = withPool(['1.1.1.1:80:u:p']);
    service.markBad(service.getNextProxy(), 'dead');
    assert.strictEqual(service.getNextProxy(), null, 'null means: leave from this machine');

    const empty = withPool([]);
    assert.strictEqual(empty.getNextProxy(), null);
  });

  test('a whole pool failing says so, once, instead of twenty identical warnings', async () => {
    const service = withPool(Array.from({ length: 30 }, (_, i) => `1.1.1.${i + 1}:80:u:p`));
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      for (let i = 0; i < 25; i += 1) service.markBad(service.getNextProxy(), 'fetch failed');
      const hints = warnings.filter((line) => line.includes('going direct'));
      assert.strictEqual(hints.length, 1, 'said once, not once per proxy');
      assert.match(hints[0], /proxies:refresh/, 'and says what to do about it');

      // a success clears it: one bad exit among many is not the pool
      service.consecutiveFailures = 0;
      service.lastPoolWarningAt = 0;
      warnings.length = 0;
      service.cooldowns.clear();
      for (let i = 0; i < 10; i += 1) service.markBad(service.getNextProxy(), 'fetch failed');
      assert.strictEqual(warnings.filter((l) => l.includes('going direct')).length, 0);
    } finally {
      console.warn = original;
    }
  });

  test('"fetch failed" is reported with the cause undici hides underneath it', async () => {
    const service = withPool(['1.1.1.1:80:u:p']);
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      // undici's own shape: a flat message, the reason one level down
      const error = new TypeError('fetch failed');
      error.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      service.dispatcherFor = () => { throw error; };
      await service.fetch('https://example.invalid/').catch(() => {});
    } finally {
      console.warn = original;
    }
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /fetch failed \(ECONNRESET\)/, 'ECONNRESET is the whole answer; "fetch failed" is not');
  });

  test('what is logged names the exit and keeps the credential', () => {
    const service = withPool(['1.1.1.1:80:user:hunter2']);
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      service.markBad(service.getNextProxy(), 'refused https://api.example/x?apikey=SECRETKEY');
    } finally {
      console.warn = original;
    }
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].includes('1.1.1.1:80'), 'the endpoint is named');
    assert.ok(!warnings[0].includes('hunter2') && !warnings[0].includes('user'), 'the credential is not');
    assert.ok(warnings[0].includes('apikey=[redacted]'), 'nor is a key in the url it quotes');
    assert.ok(service.getCurrentProxyInfo().startsWith('1.1.1.1:80'));
    assert.ok(!service.getCurrentProxyInfo().includes('hunter2'));
  });

  test('a connection pool per proxy, kept, and only so many at once', () => {
    const service = withPool(Array.from({ length: 40 }, (_, i) => `p.example:80:user-${i}:pw`));
    service.maxDispatchers = 5;
    const first = service.proxies[0];
    assert.strictEqual(service.dispatcherFor(first), service.dispatcherFor(first), 'the same proxy keeps its own');
    for (const proxy of service.proxies.slice(0, 20)) service.dispatcherFor(proxy);
    assert.ok(service.dispatchers.size <= 5, `held ${service.dispatchers.size}, not twenty thousand`);
  });

  test('the stats and the one-line description give the shape without a secret', () => {
    const service = withPool(['1.1.1.1:80:user:hunter2', '2.2.2.2:80:user:hunter2']);
    service.markBad(service.getNextProxy(), 'dead');
    const stats = service.getStats();
    assert.strictEqual(stats.totalProxies, 2);
    assert.strictEqual(stats.coolingDown, 1);
    assert.strictEqual(stats.usable, 1);
    const line = service.describe();
    assert.match(line, /2 proxy\(ies\), 1 benched/);
    assert.ok(!line.includes('hunter2'));
  });
});

describe('Wired in', () => {
  test('the service, the script and the settings agree on what exists', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.ok(pkg.dependencies.undici, 'undici is declared - it was being used undeclared, through whatever pulled it in');
    assert.strictEqual(pkg.scripts.proxies, 'node scripts/proxies.js');
    assert.ok(pkg.scripts['proxies:refresh'] && pkg.scripts['proxies:check']);

    const env = read('.env.example');
    for (const key of ['PROXY_LIST_URL', 'PROXY_MODE', 'PROXY_COOLDOWN_MS', 'PROXY_DIRECT_FALLBACK']) {
      assert.ok(env.includes(key), key);
    }

    const service = read('src/services/ProxyService.js');
    assert.ok(service.includes("require('undici')"), 'the fetch path is undici, which takes a dispatcher');
    assert.ok(!/require\(['"]node-fetch/.test(service), 'and not node-fetch, which was never a declared dependency');
    assert.ok(!/require\(['"]node-fetch/.test(read('scripts/provision-accounts.js')), 'nor anywhere else');
    assert.ok(service.includes('shuffle(parseProxyList'), 'the pool is shuffled, so a dead block does not sit at the head');

    // every caller still finds the surface it uses
    for (const method of ['fetch', 'parseRetryAfter', 'isRateLimited', 'getCurrentProxyInfo', 'getStats', 'getAgents']) {
      assert.strictEqual(typeof require('../src/services/ProxyService')[method], 'function', method);
    }
  });

  test('the proxy list and its cache stay out of git', () => {
    const ignored = read('.gitignore');
    assert.ok(ignored.includes('proxies/'), 'the pool carries credentials and is not committed');
  });
});
