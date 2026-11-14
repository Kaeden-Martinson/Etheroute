'use strict';

const crypto = require('crypto');

/**
 * One line of a proxy list, in whichever notation the provider hands you.
 *
 * The list used to be objects with `ip`, `port`, `username` and `password`,
 * written out by hand. A provider's own download is lines of
 * `host:port:user:pass`, and a residential pool often gives
 * `user:pass@host:port` - neither of which that shape can hold, so adding a
 * pool meant rewriting it by hand into a third form and keeping the two in
 * step. Every notation is read here instead:
 *
 *   "host:port"                     the pool's shared credentials, or none
 *   "host:port:user:pass"           its own (Webshare, most resi pools)
 *   "user:pass@host:port"
 *   "http://user:pass@host:port"
 *   { ip|host, port, username, password, rotating }
 *
 * `key` IDENTIFIES THE EXIT, NOT THE HOST. A backbone pool is twenty
 * thousand entries on one host and port, told apart only by the username -
 * each username is its own exit address. Keying on "host:port" collapses
 * the whole pool into one entry, which is how a pool of twenty thousand
 * comes to behave like a single proxy, and the symptom is one address
 * getting rate limited while the other 19,999 sit unused. So the key is
 * the host, the port and the username.
 *
 * `label` is the only form that should ever be printed. The url carries
 * the password, and the username is as much a secret as the password when
 * the two travel together - so the label names the endpoint and then six
 * characters of a digest of the credential: enough to tell two exits apart
 * in a log, and no part of either secret.
 *
 * A line that cannot be read comes back null rather than throwing, so one
 * bad entry in a list of thousands costs that entry and nothing else.
 */

/** Parse one entry. Returns { key, label, url, host, port, rotating } or null. */
function parseProxyEntry(entry, defaults = {}) {
  let host;
  let port;
  let username;
  let password;
  let rotating = false;

  if (entry && typeof entry === 'object') {
    host = entry.host || entry.ip;
    ({ port, username, password } = entry);
    rotating = Boolean(entry.rotating);
  } else if (typeof entry === 'string') {
    let s = entry.trim();
    if (!s) return null;
    s = s.replace(/^[a-z0-9+.-]+:\/\//i, ''); // strip any scheme
    const at = s.lastIndexOf('@');
    if (at >= 0) {
      // user:pass@host:port
      const cred = s.slice(0, at);
      const hostPart = s.slice(at + 1);
      const ci = cred.indexOf(':');
      username = ci >= 0 ? cred.slice(0, ci) : cred;
      password = ci >= 0 ? cred.slice(ci + 1) : '';
      [host, port] = hostPart.split(':');
    } else {
      const parts = s.split(':');
      if (parts.length >= 4) {
        // host:port:user:pass - a password may itself contain a colon, so
        // everything after the third field belongs to it
        [host, port, username] = parts;
        password = parts.slice(3).join(':');
      } else {
        [host, port] = parts;
      }
    }
  } else {
    return null;
  }

  host = host ? String(host).trim() : '';
  port = port === undefined || port === null ? '' : String(port).trim();
  if (!host || !/^\d{1,5}$/.test(port)) return null;
  if (Number(port) < 1 || Number(port) > 65535) return null;

  username = username || defaults.username;
  password = password || defaults.password;

  const endpoint = `${host}:${port}`;
  const auth = username ? `${encodeURIComponent(username)}:${encodeURIComponent(password || '')}@` : '';
  const key = username ? `${endpoint}#${username}` : endpoint;
  const mark = username ? crypto.createHash('sha1').update(key).digest('hex').slice(0, 6) : '';
  return {
    key,
    endpoint,
    host,
    port: Number(port),
    username: username || null,
    password: password || null,
    rotating,
    // never printed: it carries the password
    url: `http://${auth}${endpoint}`,
    // the only form to print
    label: `${endpoint}${mark ? ` #${mark}` : ''}${rotating ? ' rotating' : ''}`,
  };
}

/** Parse a whole list, dropping what cannot be read. Keeps the first of each exit. */
function parseProxyList(entries, defaults = {}) {
  const seen = new Map();
  for (const entry of entries || []) {
    const parsed = parseProxyEntry(entry, defaults);
    if (parsed && !seen.has(parsed.key)) seen.set(parsed.key, parsed);
  }
  return [...seen.values()];
}

module.exports = { parseProxyEntry, parseProxyList };
