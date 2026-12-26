// The pairing code a tablet types: eight characters without the look-alikes (0/O, 1/I/L).
import { sha256Hex } from '../bytes.ts';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** `ABCD-EFGH`, from a strong random source; bytes that would bias the choice are thrown away. */
export function newPairingCode(): string {
  let out = '';
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < 8) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (out.length < 8 && b < limit) out += ALPHABET[b % ALPHABET.length];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** What was typed, as the eight characters; null when it cannot be a code. */
export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const c = raw.toUpperCase().replace(/[\s-]+/g, '');
  return c.length === 8 && [...c].every((x) => ALPHABET.includes(x)) ? c : null;
}

export const hashCode = (code: string): Promise<string> => sha256Hex(code);

/** A tablet login's password: 32 random bytes. Nobody ever types or sees it. */
export function newPassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + 'aA1';
}
