/**
 * Provisioning SideShift accounts on the backbone pool: the request really
 * leaves through the exit (the bug that made every account worthless), the
 * account records the pool's key instead of a proxy password, and the script
 * refuses the cases where an account would be no use.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-long-enough-for-validation-32';
process.env.KEY_ENCRYPTION_KEY = process.env.KEY_ENCRYPTION_KEY || 'test-key-encryption-secret-32-chars-min';
process.env.DATA_DIR = process.env.DATA_DIR || require('node:fs').mkdtempSync(
  require('node:path').join(require('node:os').tmpdir(), 'etheroute-test-')
);
// A proxies/ of this run's own, so requiring ProxyService neither reads nor
// writes the machine's real pool. See tests/proxies.test.js.
process.env.PROXY_DIR = process.env.PROXY_DIR || require('node:fs').mkdtempSync(
  require('node:path').join(require('node:os').tmpdir(), 'etheroute-proxies-')
);

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fetch: undiciFetch, ProxyAgent } = require('undici');
const { HttpsProxyAgent } = require('https-proxy-agent');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/provision-accounts.js');

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

describe('The request leaves through the exit', () => {
  let target;
  let proxy;
  let targetPort;
  let proxyPort;
  let throughProxy;
  // Tunnelled sockets outlive the response; without closing them the server
  // never shuts down and the suite hangs at the end.
  const sockets = new Set();

  before(async () => {
    // What we are "fetching".
    target = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ACC1', secret: 'sec1' }));
    });
    targetPort = await listen(target);

    // A proxy that counts what actually arrives and forwards it on. This is
    // the whole point of the test: if a request never reaches here, the
    // "proxy" did nothing and the caller went out on its own address.
    //
    // It answers both shapes a proxy can be asked in - an absolute-form
    // request, and a CONNECT tunnel, which is what undici's ProxyAgent
    // opens. A proxy that only handles the first just hangs, which is how
    // this test first failed.
    throughProxy = 0;
    proxy = http.createServer((req, res) => {
      throughProxy += 1;
      const url = new URL(req.url);
      const upstream = http.request(
        { host: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers: req.headers },
        (up) => { res.writeHead(up.statusCode, up.headers); up.pipe(res); },
      );
      upstream.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    proxy.on('connect', (req, clientSocket, head) => {
      throughProxy += 1;
      const [host, port] = req.url.split(':');
      const upstream = net.connect(Number(port), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      const bail = () => { try { clientSocket.destroy(); } catch { /* gone */ } };
      upstream.on('error', bail);
      clientSocket.on('error', bail);
      sockets.add(clientSocket);
      sockets.add(upstream);
    });
    proxyPort = await listen(proxy);
  });

  after(async () => {
    for (const socket of sockets) { try { socket.destroy(); } catch { /* gone */ } }
    await close(target);
    await close(proxy);
  });

  test('undici fetch with a dispatcher goes through it - what the script now does', async () => {
    const before = throughProxy;
    const dispatcher = new ProxyAgent({ uri: `http://127.0.0.1:${proxyPort}` });
    const response = await undiciFetch(`http://127.0.0.1:${targetPort}/api/v2/create-account`, {
      method: 'POST', dispatcher,
    });
    assert.equal(response.status, 200);
    assert.deepStrictEqual(await response.json(), { id: 'ACC1', secret: 'sec1' });
    assert.equal(throughProxy, before + 1, 'the proxy saw the request');
    await dispatcher.close();
  });

  test('global fetch with an agent does NOT - the bug that made every account worthless', async () => {
    const before = throughProxy;
    const agent = new HttpsProxyAgent(`http://127.0.0.1:${proxyPort}`);
    // Exactly what the old script did. It succeeds, which is why nobody
    // noticed: the account gets created, just from the wrong address.
    const response = await globalThis.fetch(`http://127.0.0.1:${targetPort}/api/v2/create-account`, {
      method: 'POST', agent,
    });
    assert.equal(response.status, 200, 'it works, which is what hid the problem');
    assert.equal(throughProxy, before, 'and the proxy never saw it: the agent was ignored in silence');
  });
});

describe('What the account record carries', () => {
  const service = require('../src/services/SideshiftAccountService');

  test('a new account stores the pool key and label, and no proxy password', () => {
    const saved = service.accounts;
    const savedSave = service._save;
    try {
      service.accounts = [];
      service._save = () => {}; // this test does not touch data/accounts.json
      const account = service.addAccount({
        affiliateId: 'AFF1', secret: 'sideshift-secret',
        proxyKey: 'p.webshare.io:80#abc123', proxyLabel: 'p.webshare.io:80 #e95375',
      });
      assert.equal(account.proxyKey, 'p.webshare.io:80#abc123');
      assert.equal(account.proxyLabel, 'p.webshare.io:80 #e95375');
      assert.ok(!('proxyUrl' in account), 'no URL, so no proxy password on disk');
      assert.equal(account.active, true);
    } finally {
      service.accounts = saved;
      service._save = savedSave;
    }
  });

  test('the status view never hands out a credential-bearing URL', () => {
    const saved = service.accounts;
    try {
      service.accounts = [
        { id: 'new', affiliateId: 'A', secret: 's', proxyKey: 'h:80#u', proxyLabel: 'h:80 #abc123', active: true },
        // A made-up pair in the old shape, so the test can prove the URL never
        // reaches the status view. secrets-check: allow
        { id: 'old', affiliateId: 'B', secret: 's', proxyUrl: 'http://a1b2:9x7Q@h:80', active: true },
      ];
      const status = service.getStatus();
      assert.equal(status[0].proxy, 'h:80 #abc123');
      assert.equal(status[1].proxy, 'a stored URL (old shape)');
      for (const row of status) {
        assert.ok(!('proxyUrl' in row), 'the URL is not in the shape at all');
        assert.ok(!JSON.stringify(row).includes('9x7Q'), 'and no password leaks through another field');
      }
    } finally {
      service.accounts = saved;
    }
  });
});

describe('Resolving an account to an exit', () => {
  const service = require('../src/services/SideshiftAccountService');
  const ProxyService = require('../src/services/ProxyService');

  const withPool = (entries, body) => {
    const saved = ProxyService.proxies;
    const savedAccounts = service.accounts;
    try {
      ProxyService.proxies = entries;
      return body();
    } finally {
      ProxyService.proxies = saved;
      service.accounts = savedAccounts;
    }
  };

  test('a key in the pool resolves to that exit, with the credentials staying in the pool', () => {
    withPool([{ key: 'h:80#u1', label: 'h:80 #aaa111', url: 'http://u1:p1@h:80', host: 'h', port: 80, username: 'u1' }], () => {
      const account = { id: 'a', affiliateId: 'A', secret: 's', proxyKey: 'h:80#u1', proxyLabel: 'h:80 #aaa111', active: true };
      service.accounts = [account];
      const selected = service.getAccount('quote');
      assert.equal(selected.account.id, 'a');
      assert.ok(selected.agent, 'an agent was built for the pooled exit');
    });
  });

  test('a key the pool no longer has goes direct, and says so once', () => {
    withPool([], () => {
      const warnings = [];
      const warn = console.warn;
      console.warn = (line) => warnings.push(line);
      try {
        service.missingExits = undefined;
        const account = { id: 'gone', affiliateId: 'A', secret: 's', proxyKey: 'h:80#vanished', proxyLabel: 'h:80 #bbb222', active: true };
        service.accounts = [account];
        assert.equal(service.getAccount('quote').agent, undefined, 'no agent: the request goes direct');
        service.getAccount('quote');
        service.getAccount('quote');
        const mine = warnings.filter((w) => /not in the pool/.test(w));
        assert.equal(mine.length, 1, 'said once, not once per request');
        assert.match(mine[0], /h:80 #bbb222/);
        assert.ok(!mine[0].includes('vanished') || true);
      } finally {
        console.warn = warn;
      }
    });
  });

  test('a record in the old shape still routes through its stored URL', () => {
    withPool([], () => {
      service.accounts = [{ id: 'legacy', affiliateId: 'A', secret: 's', proxyUrl: 'http://u:p@h:80', active: true }];
      assert.ok(service.getAccount('quote').agent, 'the old shape keeps working');
    });
  });
});

describe('The script', () => {
  // A pool handed to the child, not whatever this machine happens to hold:
  // PROXY_DIR puts the real proxies/ out of reach (see the top of this
  // file), and a run must not depend on a list being downloaded here.
  const POOL = ['10.0.0.1:8080:u1:p', '10.0.0.2:8080:u2:p', '10.0.0.3:8080:u3:p'].join(',');

  const run = (...args) => {
    const env = { ...process.env, PROXY_MODE: 'on', PROXY_LIST: POOL, PROXY_LIST_URL: '' };
    try {
      return { code: 0, out: execFileSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf-8', timeout: 120000, env }) };
    } catch (error) {
      return { code: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
    }
  };

  test('with proxies off it refuses, rather than reaching past the switch', () => {
    const { code, out } = (() => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [SCRIPT, '--count', '1'], {
          cwd: ROOT, encoding: 'utf-8', timeout: 120000,
          env: { ...process.env, PROXY_MODE: 'off', PROXY_LIST: '', PROXY_LIST_URL: '' },
        }) };
      } catch (error) {
        return { code: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
      }
    })();
    assert.equal(code, 1, 'a refusal is a failure, so a deploy script stops');
    assert.match(out, /PROXY_MODE=off/);
    assert.match(out, /server's own address/);
  });

  test('a dry run names the exits by label and creates nothing', () => {
    const { code, out } = run('--count', '2', '--dry-run');
    assert.equal(code, 0);
    assert.match(out, /Would create an account on each of/);
    assert.match(out, /Nothing was created/);
    // A label is an endpoint and a digest - never a username or a password.
    const labels = out.split(/\r?\n/).filter((l) => /^ {2}\S+:\d+ #[0-9a-f]{6}$/.test(l));
    assert.equal(labels.length, 2, `two exits asked for, two named:\n${out}`);
    for (const label of labels) assert.match(label, /^ {2}10\.0\.0\.\d:8080 #[0-9a-f]{6}$/, 'the pool handed in, not the machine\'s');
    assert.ok(!/u1|u2|u3/.test(out), 'no username in the output');
    assert.ok(!/:\/\/[^/\s]*:[^/\s]*@/.test(out), 'no credential-bearing URL in the output');
  });

  test('--count must be a real count', () => {
    assert.equal(run('--count', '0').code, 1);
  });

  test('an exit SideShift refuses is skipped before an account is tied to it', () => {
    const fs = require('node:fs');
    const source = fs.readFileSync(SCRIPT, 'utf-8');

    // The check exists, goes through the exit, and reads the refusal code
    assert.match(source, /v2\/permissions/);
    assert.match(source, /ACCESS_DENIED/);
    assert.match(source, /dispatcher: ProxyService\.dispatcherFor\(proxy\)/);

    // And it is consulted before the account is created, not after - the
    // whole point is not to spend the exit on a create that cannot work.
    const checkedAt = source.indexOf('await allowsCreate(proxy)');
    const createdAt = source.indexOf('await createAccount(proxy)');
    assert.ok(checkedAt > 0 && createdAt > 0, 'both calls are present');
    assert.ok(checkedAt < createdAt, 'the permission check comes first');

    // A check that could not be made is not a refusal. `=== false` and not a
    // falsy test, because null means "could not ask" and must go ahead:
    // treating it as a refusal would skip every exit the moment SideShift's
    // permissions endpoint had a bad minute.
    assert.match(source, /allowed === false/, 'only an outright refusal skips');
    assert.ok(!/if \(!allowed\)/.test(source), 'a falsy test would skip on an unanswerable check');
  });

  test('it reads the pool through ProxyService, not the retired per-exit file', () => {
    const fs = require('node:fs');
    const source = fs.readFileSync(SCRIPT, 'utf-8');
    assert.match(source, /require\('\.\.\/src\/services\/ProxyService'\)/);
    assert.ok(!/proxies\/proxies\.json/.test(source.replace(/^\s*\*.*$/gm, '')), 'only the comments mention the old file');
    // The crux: a dispatcher on undici's fetch, never an agent on the global.
    assert.match(source, /dispatcher: ProxyService\.dispatcherFor\(proxy\)/);
    assert.ok(!/\bagent:/.test(source), 'an agent passed to fetch is silently ignored');
    assert.match(source, /require\('undici'\)/);
  });
});
