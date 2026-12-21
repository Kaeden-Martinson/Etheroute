#!/usr/bin/env node
/**
 * Refuse to let key material into git.
 *
 *   node scripts/check-secrets.js            # what is staged, for the hook
 *   node scripts/check-secrets.js --tree     # every tracked file at HEAD, for CI
 *   node scripts/check-secrets.js --files a b
 *
 * This exists because of commit 72168c6. That commit added `data/` to
 * .gitignore AND committed another 65,512 lines of data/database.json in the
 * same breath - because .gitignore does not untrack a file git is already
 * tracking. The ignore rule read like a fix and did nothing, and thirteen
 * wallets' plaintext keys went to a public repository. Removing the file
 * from HEAD a day later did not remove it from history; the blobs are still
 * there, and the addresses are swept within seconds of a deposit.
 *
 * So the guard does not consult .gitignore. It looks at what is actually
 * staged, which is the only thing that decides what ends up in a commit.
 *
 * Two kinds of finding:
 *   - a path that should never be committed at all (data/, proxies/, .env)
 *   - content that looks like key material, wherever it appears
 *
 * Exit code 1 on a finding. It names the file and line and says what to do,
 * because a guard nobody can act on gets bypassed.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const say = (line = '') => process.stdout.write(`${line}\n`);

const args = process.argv.slice(2);
const mode = args.includes('--tree') ? 'tree' : args.includes('--files') ? 'files' : 'staged';

/**
 * Paths that must never be tracked, whatever .gitignore says. Each is the
 * start of a repository-relative path.
 *
 * Not a style rule: every one of these directories has already put real
 * credentials into this repository's history.
 */
const FORBIDDEN_PATHS = [
  { prefix: 'data/', what: 'the live store - wallet keys, seed phrases and SideShift secrets live here' },
  { prefix: 'proxies/', what: 'proxy credentials' },
];

/** ...except these, which are documentation and carry nothing. */
const PATH_EXCEPTIONS = [/^proxies\/README\.md$/, /^data\/README\.md$/, /^data\/\.gitkeep$/];

/** A real .env, as opposed to the example. */
const ENV_FILE = /(^|\/)\.env(\.[A-Za-z0-9_-]+)*$/;
const ENV_ALLOWED = /(^|\/)\.env\.example$/;

/**
 * A literal is only interesting if it could actually be a secret. A test
 * fixture of sixty-four 1s is not: repeated characters carry no key.
 */
function looksRandom(value) {
  const distinct = new Set(value.replace(/\s+/g, '')).size;
  return distinct > 4;
}

/**
 * Words that say "this is not real". Checked against the value itself and,
 * for anything base64-shaped, against what it decodes to - the API
 * reference carries example secrets that are base64 of plain English.
 */
const PLACEHOLDER = /unused|placeholder|example|sample|dummy|fake|redacted|changeme|secret-?here|your[-_ ]|\bxxx|\btodo\b|sealed|not[-_ ]?a[-_ ]/i;

function isPlaceholder(value) {
  if (PLACEHOLDER.test(value)) return true;
  if (!/^[A-Za-z0-9+/=_-]{16,}$/.test(value)) return false;
  try {
    const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
    // Only trust the decoding if it came back as readable text.
    if (/^[\x20-\x7e]+$/.test(decoded) && /[a-z]{4}/i.test(decoded)) return PLACEHOLDER.test(decoded);
  } catch { /* not base64 after all */ }
  return false;
}

const BIP39 = (() => {
  try { return new Set(require('bip39').wordlists.english); } catch { return null; }
})();

/**
 * A mnemonic, and not merely words that happen to be in the wordlist: a run
 * of twelve or more separated by single spaces, with more than two distinct
 * words among them. Minified CSS keyword tables and the canonical
 * "abandon abandon ... about" test vector both fail that second test, and
 * both used to trip this rule.
 */
function mnemonicIn(line) {
  if (!BIP39) return null;
  for (const run of line.toLowerCase().match(/[a-z]+(?: [a-z]+){11,}/g) || []) {
    const words = run.split(' ');
    for (let i = 0; i + 12 <= words.length; i += 1) {
      const window = words.slice(i, i + 12);
      if (!window.every((w) => BIP39.has(w))) continue;
      if (new Set(window).size <= 2) continue;
      return window.join(' ');
    }
  }
  return null;
}

/** A value standing in for a credential rather than being one. */
const USERINFO_PLACEHOLDER = /[${}<>%]|^(user(name)?|pass(word)?|secret|shared|creds?|pw|login|id|key|token|proxy|host)$/i;

/**
 * Where a bare hex string has no business being a constant. In code a
 * 64-character hex string is usually an event topic or a hash - this
 * repository has several - so the identifier rules carry that case instead.
 */
const DATA_FILE = /\.(json|env|txt|csv|ya?ml|ini|cfg|log)$/i;

/**
 * Each rule gets the line and returns what it found, or null. Kept as
 * functions rather than a regex table so a rule can look at more than one
 * thing - the wordlist, the shape of the value, how random it is.
 */
const RULES = [
  {
    name: 'a private key assigned a literal',
    find: (line) => {
      const m = line.match(/["']?(private_?key|secret_?key|api_?secret)["']?\s*[:=]\s*["']([^"'\s]{16,})["']/i);
      if (!m || !looksRandom(m[2]) || isPlaceholder(m[2])) return null;
      return `${m[1]} = ${m[2].slice(0, 8)}\u2026`;
    },
  },
  {
    name: 'a seed phrase assigned a real mnemonic',
    find: (line) => {
      const m = line.match(/["']?(seed_?phrase|mnemonic)["']?\s*[:=]\s*["']([^"']{16,})["']/i);
      if (!m || isPlaceholder(m[2])) return null;
      // Only a value that is actually a mnemonic counts; "twelve words here"
      // is a fixture describing one, not one.
      const found = mnemonicIn(m[2]);
      return found ? `${m[1]} = ${found.split(' ').slice(0, 3).join(' ')}\u2026` : null;
    },
  },
  {
    name: 'a 64- or 128-character hex string in a data file (a private key is one of these)',
    find: (line, file) => {
      if (!DATA_FILE.test(file)) return null;
      const m = line.match(/\b(?:0x)?([0-9a-fA-F]{64}|[0-9a-fA-F]{128})\b/);
      return m && looksRandom(m[1]) ? `${m[1].slice(0, 10)}\u2026 (${m[1].length} hex chars)` : null;
    },
  },
  {
    name: 'a BIP39 mnemonic',
    find: (line) => {
      const found = mnemonicIn(line);
      return found ? `${found.split(' ').slice(0, 3).join(' ')}\u2026 (12 wordlist words in a row)` : null;
    },
  },
  {
    name: 'credentials inside a URL',
    find: (line) => {
      const m = line.match(/\b([a-z][a-z0-9+.-]*):\/\/([^/\s:@"'`]+):([^/\s@"'`]{3,})@/i);
      if (!m) return null;
      if (USERINFO_PLACEHOLDER.test(m[2]) || USERINFO_PLACEHOLDER.test(m[3])) return null;
      if (isPlaceholder(m[2]) || isPlaceholder(m[3])) return null;
      return `${m[2]}:\u2026@ in a ${m[1]} URL`;
    },
  },
  {
    name: 'a SideShift affiliate secret',
    find: (line) => {
      const m = line.match(/["']?(affiliate_?id|secret)["']?\s*[:=]\s*["']([A-Za-z0-9_-]{20,})["']/i);
      if (!m || !looksRandom(m[2]) || isPlaceholder(m[2])) return null;
      return `${m[1]} = ${m[2].slice(0, 6)}\u2026`;
    },
  },
  {
    name: 'a private key block',
    find: (line) => (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line) ? 'PEM private key' : null),
  },
];

/**
 * A deliberate, reviewed exception. Accepted on the line itself or on the
 * line above it, because a marker that only works in one of those places is
 * a marker people give up on and reach for --no-verify instead.
 */
const ALLOWED = /secrets-check:\s*allow/i;

const git = (...a) => execFileSync('git', a, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });

/** The paths this run is about. */
function paths() {
  if (mode === 'files') return args.slice(args.indexOf('--files') + 1).filter((a) => !a.startsWith('--'));
  if (mode === 'tree') return git('ls-files').split(/\r?\n/).filter(Boolean);
  return git('diff', '--cached', '--name-only', '--diff-filter=ACMR').split(/\r?\n/).filter(Boolean);
}

/**
 * The content to scan. For a staged path that is the staged blob, not the
 * file on disk: they differ whenever something was staged and then edited,
 * and it is the blob that becomes the commit.
 */
function contents(file) {
  try {
    if (mode === 'staged') return git('show', `:${file}`);
    return fs.readFileSync(path.join(process.cwd(), file), 'utf-8');
  } catch {
    return null; // deleted, or not a file we can read as text
  }
}

/** Skip what cannot carry a readable secret, and this file's own rules. */
function skip(file) {
  if (file === 'scripts/check-secrets.js' || file === 'tests/secrets.test.js') return true;
  if (/^superpowers\//.test(file)) return true;
  // Vendored bundles: not ours, and minification packs word lists that no
  // text rule can read sensibly.
  if (/(^|\/)vendor\//.test(file) || /\.min\.(js|css)$/.test(file)) return true;
  if (/package-lock\.json$/.test(file)) return true;
  return /\.(png|jpe?g|gif|ico|svg|woff2?|ttf|eot|pdf|zip|gz|sqlite|wasm|map)$/i.test(file);
}

function main() {
  const findings = [];
  const blocked = [];

  for (const file of paths()) {
    const unix = file.replace(/\\/g, '/');

    const forbidden = FORBIDDEN_PATHS.find((p) => unix.startsWith(p.prefix));
    if (forbidden && !PATH_EXCEPTIONS.some((re) => re.test(unix))) {
      blocked.push({ file: unix, what: forbidden.what });
      continue; // the path alone is the finding; no need to read it
    }
    if (ENV_FILE.test(unix) && !ENV_ALLOWED.test(unix)) {
      blocked.push({ file: unix, what: 'a real environment file - only .env.example belongs in git' });
      continue;
    }

    if (skip(unix)) continue;
    const text = contents(file);
    if (text === null || text.includes('\u0000')) continue;

    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (ALLOWED.test(line) || (i > 0 && ALLOWED.test(lines[i - 1]))) return;
      for (const rule of RULES) {
        const hit = rule.find(line, unix);
        if (hit) { findings.push({ file: unix, line: i + 1, rule: rule.name, hit }); break; }
      }
    });
  }

  const where = mode === 'tree' ? 'the tracked tree' : mode === 'files' ? 'the files given' : 'what is staged';
  if (!blocked.length && !findings.length) {
    say(`No key material in ${where}.`);
    return 0;
  }

  say('');
  say('Key material must not go into git. This repository has done it before:');
  say('data/database.json was committed with thirteen wallets\u2019 plaintext keys,');
  say('and those addresses are emptied within seconds of a deposit to this day.');
  say('');

  if (blocked.length) {
    say('Paths that must never be committed:');
    for (const b of blocked) say(`  ${b.file}\n      ${b.what}`);
    say('');
    say('  .gitignore does not help here: it is ignored for a file git already');
    say('  tracks. Take it out of the commit and out of the index:');
    for (const b of blocked) say(`      git rm --cached "${b.file}"`);
    say('');
  }

  if (findings.length) {
    say('Content that looks like key material:');
    for (const f of findings) say(`  ${f.file}:${f.line}\n      ${f.rule}\n      ${f.hit}`);
    say('');
    say('  If one of these is a fixture and genuinely carries nothing, put');
    say('  "secrets-check: allow" in a comment on that line or the one above it.');
    say('');
  }

  say('Nothing was committed.');
  return 1;
}

process.exit(main());
