// SecretHasher (src/core/ports.js): SHA-256 of a secret to a 32-byte Buffer.
// Session tokens, sign-in states and IP addresses are stored only as hashes.

import { createHash, randomBytes } from 'node:crypto';

/** @type {import('../../core/ports.js').SecretHasher} */
export function hashSecret(secret) {
  if (typeof secret !== 'string' || secret === '') throw new TypeError('secret must be a non-empty string');
  return createHash('sha256').update(secret, 'utf8').digest();
}

/** A session token: 32 random bytes, base64url (43 characters). */
export function generateToken() {
  return randomBytes(32).toString('base64url');
}
