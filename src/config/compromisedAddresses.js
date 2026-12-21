'use strict';

/**
 * The addresses whose private keys are public.
 *
 * `data/database.json` was committed to a public repository three times in
 * May 2026 (e6a065a, c348d3c, fbaa66f), each time with the wallet keys in
 * plaintext - the envelope encryption KeyVault now applies landed later. The
 * September dump (72168c6) holds `enc.v1.` ciphertext and is not a key leak;
 * `.env`, which holds KEY_ENCRYPTION_KEY, was never committed.
 *
 * The list is here, in one place, because two different questions need the
 * same answer and used to disagree about it:
 *
 *   - "take these out of service" (scripts/quarantine-wallets.js)
 *   - "is the balance at this address worth anything" (anything that reports
 *     or collects - a wallet closed before the quarantine pass has run
 *     carries no flag, and reporting its dust as collectable is a lie told
 *     by omission)
 *
 * So `isCompromised` answers from the record's own flag OR this list. The
 * flag alone is not enough: it exists only after the quarantine pass writes
 * it, and order of operations is not something a money report should depend
 * on.
 *
 * The addresses were recovered from the committed blobs themselves, reading
 * only `chain` and `address`. No key material is in this file, and none
 * belongs here.
 *
 * These addresses must never be reissued. A deposit to one is swept within
 * seconds, and so is any gas sent there to move what is left, which is why
 * the fee sweep refuses them outright instead of spending gas on dust.
 */

/** @type {Array<[chain: string, address: string]>} */
const COMPROMISED = [
  ['BNB', '0x97983b4fF5A26B63b6a011977044E950aD2585Bc'],
  ['BTC', 'bc1q6gs427s9k8ddfwslcd5vv8lycdxxj46vgdd8lr'],
  ['BTC', 'bc1qshw69ddj08e4e0ndz4qdlfjatqmuwu9uya6h8h'],
  ['ETH', '0x60e0ce6e763d45cFE7EF7a946464418A57fbCc14'],
  ['ETH', '0x64e4CAB10E2501681972DA31b902C73C5dFe7C31'],
  ['ETH', '0x83bbEb9CE8E7321371421E62A0A0dFAdE2CD1B94'],
  ['ETH', '0x8462Dc02DCCBD5de5483BE59717E948a3250df6E'],
  ['ETH', '0xDd1973e6A8d74C34d86319345fe19B4F279A5f8e'],
  ['ETH', '0xc67510A24e059a6716f579594B54f2064810006C'],
  ['LTC', 'LSxKwSdQeH9VX5tk3KBybMEEbqnFnjMy8D'],
  ['LTC', 'LfrqNk5h8c2JFt3wqM9Vm57d8ftrRZAUad'],
  ['SOL', '2WFCds8csSxhnAnWFWdaQtSeSPChLMZbZTUZjKMjCesd'],
  ['SOL', '8Hd1f2kykXgNdZmY8ZdZhh3VdtHYpoRYRdfapwWqCmwt'],
];

const REASON = 'private key published in repository history';

// Case-insensitive: EVM addresses are written in mixed-case checksum form
// and compared against records that may hold either casing. BTC bech32 and
// Solana base58 are case-sensitive in principle, but no two distinct
// addresses here differ only by case, so folding is safe and catches a
// record written in the wrong case.
const INDEX = new Set(COMPROMISED.map(([, address]) => address.toLowerCase()));

/** Is this one of the published addresses? */
function isCompromisedAddress(address) {
  return typeof address === 'string' && INDEX.has(address.toLowerCase());
}

/**
 * Is this wallet's key public? True when the quarantine pass has flagged it,
 * and also when its address is on the list but the pass has not run yet.
 */
function isCompromised(wallet) {
  if (!wallet) return false;
  if (wallet.compromisedReason) return true;
  return isCompromisedAddress(wallet.address);
}

module.exports = { COMPROMISED, REASON, isCompromised, isCompromisedAddress };
