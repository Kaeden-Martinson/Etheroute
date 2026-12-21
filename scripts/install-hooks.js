#!/usr/bin/env node
/**
 * Point git at .githooks, so the pre-commit guard runs.
 *
 *   node scripts/install-hooks.js      # npm run hooks:install, and npm install
 *
 * Run from npm's prepare script, which means a fresh clone gets the guard as
 * soon as anyone installs dependencies. Hooks are not carried by a clone -
 * .git/hooks is local - so without this step the guard ships with the repo
 * and protects nobody.
 *
 * Never fails a build: outside a git checkout, or with no git on PATH, there
 * is nothing to install and that is not an error.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function main() {
  if (!fs.existsSync(path.join(root, '.git'))) {
    // A dependency install, a tarball, a deploy that copied the tree.
    return;
  }

  try {
    const current = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
      cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (current === '.githooks') return;
    if (current) {
      // Somebody set it deliberately - husky, lefthook, their own. Say so
      // rather than taking it away from them.
      process.stdout.write(`[hooks] core.hooksPath is "${current}", left alone. The secret guard is "node scripts/check-secrets.js".\n`);
      return;
    }
  } catch { /* not set, which is the normal case */ }

  try {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: 'ignore' });
    process.stdout.write('[hooks] pre-commit guard installed (core.hooksPath -> .githooks).\n');
  } catch {
    process.stdout.write('[hooks] could not set core.hooksPath; run "npm run hooks:install" by hand.\n');
  }
}

main();
