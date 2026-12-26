// Stripe webhook signature check (https://stripe.com/docs/webhooks#verify-manually), with Web Crypto only.
// Header: `t=<unix seconds>,v1=<hex hmac>[,v1=...]`; signed payload is `${t}.${rawBody}`; HMAC-SHA256 with the endpoint secret.

export const DEFAULT_TOLERANCE_SECONDS = 300;

export type SignatureCheck = { ok: true } | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' };

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Constant-time over equal-length byte arrays (length is not secret: it is always 32 for a valid MAC). */
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export async function verifyStripeSignature(opts: {
  payload: string;
  header: string | null;
  secret: string;
  /** Current time in unix seconds. */
  now: number;
  toleranceSeconds?: number;
}): Promise<SignatureCheck> {
  const { payload, header, secret, now } = opts;
  const tolerance = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!header || secret === '') return { ok: false, reason: 'missing' };

  let timestamp: number | null = null;
  const candidates: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) timestamp = Number(v);
    else if (k === 'v1') candidates.push(v);
  }
  if (timestamp === null || candidates.length === 0) return { ok: false, reason: 'malformed' };
  if (Math.abs(now - timestamp) > tolerance) return { ok: false, reason: 'stale' };

  const expected = await hmacSha256(secret, `${timestamp}.${payload}`);
  let match = false;
  for (const c of candidates) {
    const bytes = hexToBytes(c);
    if (bytes !== null && bytesEqual(bytes, expected)) match = true; // no early exit
  }
  return match ? { ok: true } : { ok: false, reason: 'mismatch' };
}
