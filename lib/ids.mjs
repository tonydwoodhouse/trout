// 12 characters of base32 from a CSPRNG. Random, never content-derived: nothing
// requires the same task to hash alike in two stores, and 12 base32 characters
// (60 bits) make collisions under concurrent agent writes negligible.
//
// Crockford's alphabet, minus I, L, O and U, so a key read aloud or copied out of
// a commit message does not come back as a different key.

import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ID_LENGTH = 12;

export function newId() {
  // Rejection-free: 32 divides 256, so every byte maps to exactly one symbol.
  const bytes = randomBytes(ID_LENGTH);
  let out = '';
  for (let i = 0; i < ID_LENGTH; i++) out += ALPHABET[bytes[i] & 31];
  return out;
}

export function isId(value) {
  return typeof value === 'string'
    && value.length === ID_LENGTH
    && [...value].every((c) => ALPHABET.includes(c));
}
