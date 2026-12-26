// Encoding and hashing the functions share, with Web Crypto only.

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const digest = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));

/** SHA-256 of bytes, or of a string's UTF-8 bytes, as hex. */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const d = await digest(typeof data === 'string' ? new TextEncoder().encode(data) : data);
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time equality of two secrets: compares their SHA-256 digests, looking at every byte. */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((s) => digest(new TextEncoder().encode(s))));
  let diff = 0;
  for (let i = 0; i < x!.length; i++) diff |= x![i]! ^ y![i]!;
  return diff === 0;
}
