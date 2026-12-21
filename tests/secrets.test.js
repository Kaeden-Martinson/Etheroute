/**
 * The guard that keeps key material out of git: it stops what has actually
 * gone into this repository's history before, it does not fire on the
 * fixtures and blockchain constants the codebase is full of, and it blocks a
 * real commit rather than only printing.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-long-enough-for-validation-32';
process.env.KEY_ENCRYPTION_KEY = process.env.KEY_ENCRYPTION_KEY || 'test-key-encryption-secret-32-chars-min';
process.env.DATA_DIR = process.env.DATA_DIR || require('node:fs').mkdtempSync(
  require('node:path').join(require('node:os').tmpdir(), 'etheroute-test-')
);

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CHECKER = path.join(ROOT, 'scripts/check-secrets.js');

// A real-shaped key, generated here so no genuine secret sits in this file.
const HEX64 = 'a3f19c82e4b7d6508f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f71';
// The first twelve words of a mnemonic, all wordlist words, not all the same.
const MNEMONIC = 'time topic autumn gravity wisdom scatter plunge orbit silver canyon velvet ridge';

/** Run the checker over files in `dir`, returning { code, out }. */
function check(dir, ...files) {
  try {
    const out = execFileSync(process.execPath, [CHECKER, '--files', ...files], {
      cwd: dir, encoding: 'utf-8', timeout: 60000,
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

/** A directory with the given files written into it. */
function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-secrets-'));
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

describe('What the guard must catch', () => {
  test('a private key, wherever it is and whatever the file is called', () => {
    const dir = tree({ 'src/config/restore.json': `{"privateKey":"${HEX64}"}\n` });
    const { code, out } = check(dir, 'src/config/restore.json');
    assert.equal(code, 1);
    assert.match(out, /private key assigned a literal/);
    assert.ok(!out.includes(HEX64), 'the key itself is never echoed in full');
  });

  test('a seed phrase that really is a mnemonic', () => {
    const dir = tree({ 'notes.json': `{"seedPhrase":"${MNEMONIC}"}\n` });
    assert.match(check(dir, 'notes.json').out, /seed phrase assigned a real mnemonic/);
  });

  test('a bare mnemonic with no field name around it', () => {
    const dir = tree({ 'backup.txt': `${MNEMONIC}\n` });
    assert.match(check(dir, 'backup.txt').out, /BIP39 mnemonic/);
  });

  test('a bare key in a data file, with no field name to go by', () => {
    const dir = tree({ 'dump.json': `["${HEX64}"]\n` });
    assert.match(check(dir, 'dump.json').out, /hex string in a data file/);
  });

  test('credentials in a proxy URL', () => {
    const dir = tree({ 'config.json': '{"proxyUrl":"http://b4f19ca2:9x7Qm2Lp4w@p.webshare.io:80"}\n' });
    assert.match(check(dir, 'config.json').out, /credentials inside a URL/);
  });

  test('a PEM private key', () => {
    const dir = tree({ 'tls.json': '{"k":"-----BEGIN EC PRIVATE KEY-----"}\n' });
    assert.match(check(dir, 'tls.json').out, /private key block/);
  });

  test('any path under data/ or proxies/, on the path alone', () => {
    const dir = tree({ 'data/database.json': '{}\n', 'proxies/proxies.json': '[]\n', 'data/README.md': '# notes\n' });
    const { code, out } = check(dir, 'data/database.json', 'proxies/proxies.json', 'data/README.md');
    assert.equal(code, 1);
    assert.match(out, /data\/database\.json/);
    assert.match(out, /proxies\/proxies\.json/);
    assert.ok(!out.includes('README'), 'documentation in those directories is fine');
    // The lesson from 72168c6, said where someone will read it.
    assert.match(out, /does not help here/);
    assert.match(out, /git rm --cached/);
  });

  test('a real .env, but not .env.example', () => {
    const dir = tree({ '.env': 'JWT_SECRET=x\n', '.env.example': 'JWT_SECRET=\n' });
    const { out } = check(dir, '.env', '.env.example');
    // Only the paths listed as blocked matter; the advice text names
    // .env.example as the one that is allowed.
    const blocked = out.slice(out.indexOf('Paths that must never be committed'));
    assert.match(blocked, /^\s+\.env$/m);
    assert.ok(!/^\s+\.env\.example$/m.test(blocked), blocked);
  });
});

describe('What the guard must not fire on', () => {
  const quiet = (files) => {
    const dir = tree(files);
    const { code, out } = check(dir, ...Object.keys(files));
    assert.equal(code, 0, `expected no finding, got:\n${out}`);
  };

  test('an event topic or any other 64-hex constant in code', () => {
    quiet({ 'topics.js': "const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';\n" });
  });

  test('a fixture key of one repeated character', () => {
    quiet({ 'fixture.json': `{"privateKey":"${'1'.repeat(64)}"}\n` });
  });

  test('the canonical abandon-abandon-about test vector', () => {
    quiet({ 'vector.js': "const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';\n" });
  });

  test('a placeholder standing in for a key', () => {
    quiet({ 'a.js': "const w = { privateKey: 'unused-in-preview', seedPhrase: 'unused-in-preview' };\n" });
  });

  test('a seed phrase field describing a mnemonic rather than holding one', () => {
    quiet({ 'b.js': "const w = { seedPhrase: 'twelve words here, for the test' };\n" });
  });

  test('a URL built from variables, or one with placeholder credentials', () => {
    quiet({
      'build.js': 'const url = `http://${username}:${password}@${ip}:${port}`;\n',
      'doc.js': "// e.g. http://user:pass@host:8080\nconst example = 'http://shared:secret@1.2.3.4:8080';\n",
    });
  });

  test('a documented example secret that is base64 of plain English', () => {
    quiet({ 'spec.js': "const r = { webhookSecret: 'Zm9vYmFyX3NlY3JldF9leGFtcGxlXzMyX2J5dGVz' };\n" });
  });

  test('a line the author marked as reviewed, on the line or the one above', () => {
    quiet({ 'c.json': `{"privateKey":"${HEX64}"} // secrets-check: allow\n` });
    quiet({ 'd.js': `// a fixture. secrets-check: allow\nconst k = '${HEX64}';\n` });
  });

  test('a minified or vendored bundle', () => {
    quiet({ 'public/js/vendor/chart.umd.js': `x={${MNEMONIC.split(' ').join(':1,')}:1}\n` });
  });
});

describe('Wired in', () => {
  test('the tracked tree is clean, so the guard can actually be turned on', () => {
    const out = execFileSync(process.execPath, [CHECKER, '--tree'], { cwd: ROOT, encoding: 'utf-8', timeout: 120000 });
    assert.match(out, /No key material in the tracked tree/);
  });

  test('the hook runs the checker, npm and CI both call it, and the escape hatch is documented', () => {
    const hook = fs.readFileSync(path.join(ROOT, '.githooks/pre-commit'), 'utf-8');
    assert.match(hook, /node scripts\/check-secrets\.js/);
    assert.match(hook, /--no-verify/, 'a guard with no stated way past it gets worked around silently');

    const checker = fs.readFileSync(CHECKER, 'utf-8');
    assert.match(checker, /on that line or the one above it/, 'the escape hatch says where it goes');

    const pkg = require('../package.json');
    assert.equal(pkg.scripts['secrets:check'], 'node scripts/check-secrets.js --tree');
    assert.equal(pkg.scripts['hooks:install'], 'node scripts/install-hooks.js');
    assert.equal(pkg.scripts.prepare, 'node scripts/install-hooks.js', 'a fresh clone must get the hook on install');

    const ci = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf-8');
    assert.match(ci, /npm run secrets:check/, 'the hook can be skipped; CI cannot');
  });

  test('installing is idempotent and never fails a build outside a checkout', () => {
    const first = execFileSync(process.execPath, ['scripts/install-hooks.js'], { cwd: ROOT, encoding: 'utf-8' });
    assert.ok(/installed|hooksPath is/.test(first) || first === '', first);
    // Already pointed at .githooks: says nothing, changes nothing.
    assert.equal(execFileSync(process.execPath, ['scripts/install-hooks.js'], { cwd: ROOT, encoding: 'utf-8' }), '');

    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-nogit-'));
    fs.mkdirSync(path.join(bare, 'scripts'));
    fs.copyFileSync(path.join(ROOT, 'scripts/install-hooks.js'), path.join(bare, 'scripts/install-hooks.js'));
    assert.equal(execFileSync(process.execPath, ['scripts/install-hooks.js'], { cwd: bare, encoding: 'utf-8' }), '');
  });
});

describe('It stops a real commit, not just a report', () => {
  test('a staged key is refused and nothing lands', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etheroute-hookrepo-'));
    // git sends a hook's output to its own stderr, so both streams matter.
    const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf-8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });

    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    git('config', 'commit.gpgsign', 'false');

    // The hook as the repository ships it, run from this checkout's scripts.
    fs.mkdirSync(path.join(dir, '.githooks'));
    fs.writeFileSync(path.join(dir, '.githooks/pre-commit'), `#!/bin/sh\nexec node "${CHECKER.replace(/\\/g, '/')}"\n`);
    fs.chmodSync(path.join(dir, '.githooks/pre-commit'), 0o755);
    git('config', 'core.hooksPath', '.githooks');

    fs.writeFileSync(path.join(dir, 'ok.txt'), 'nothing secret here\n');
    git('add', 'ok.txt');
    git('commit', '-q', '-m', 'a commit with nothing in it');
    assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1', 'an innocent commit still goes through');

    fs.writeFileSync(path.join(dir, 'keys.json'), `{"privateKey":"${HEX64}"}\n`);
    git('add', 'keys.json');
    let refused = false;
    try {
      git('commit', '-q', '-m', 'this must not land');
    } catch (error) {
      refused = true;
      assert.match(`${error.stdout || ''}${error.stderr || ''}`, /Nothing was committed/);
    }
    assert.ok(refused, 'the commit must fail, not merely print a warning');
    assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1', 'HEAD did not move');

    // And the documented way past it still works, for the case that needs it.
    git('commit', '-q', '--no-verify', '-m', 'deliberate');
    assert.equal(git('rev-list', '--count', 'HEAD').trim(), '2');
  });
});
