// PIN hashing shared by the counter and the back office, so a PIN set in one verifies in the other.

export interface PinHash {
  saltB64: string;
  hashB64: string;
  iterations: number;
  /** The salt of the approval key derived from the same PIN (public). Absent on hashes made before approval proofs. */
  proofSaltB64?: string;
  /**
   * The approval key itself, sent only when a PIN is set. The server moves it to a service-only table and removes it from the
   * row, so a tablet never holds it.
   */
  proofKeyB64?: string;
}

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function derive(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * PBKDF2-SHA256 over a random 16-byte salt, 32-byte hash, base64-encoded; plus the approval key derived with a second salt
 * (see src/counter/sync/approval.ts).
 */
export async function hashPin(pin: string, iterations = 100_000): Promise<PinHash> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const proofSalt = crypto.getRandomValues(new Uint8Array(16));
  return {
    saltB64: toB64(salt),
    hashB64: toB64(await derive(pin, salt, iterations)),
    iterations,
    proofSaltB64: toB64(proofSalt),
    proofKeyB64: toB64(await derive(pin, proofSalt, iterations)),
  };
}

/** The approval key for a PIN, from the hash's public proof salt; null for a hash made before proofs. */
export async function deriveProofKey(pin: string, hash: PinHash): Promise<Uint8Array | null> {
  if (!hash.proofSaltB64) return null;
  return derive(pin, fromB64(hash.proofSaltB64), hash.iterations);
}

/** Recompute with the stored salt and iterations; compare all bytes without early exit. */
export async function verifyPin(pin: string, hash: PinHash): Promise<boolean> {
  const expected = fromB64(hash.hashB64);
  const actual = await derive(pin, fromB64(hash.saltB64), hash.iterations);
  let diff = expected.length ^ actual.length;
  for (let i = 0; i < actual.length; i++) diff |= (expected[i] ?? 0) ^ actual[i]!;
  return diff === 0;
}
