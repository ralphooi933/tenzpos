// The backup file: a readable header, the encrypted shop, and a checksum of everything before it.
//
//   "TENZBK01" | header length (4 bytes, little endian) | header (JSON) | AES-256-GCM ciphertext | SHA-256 of all of that
//
// The checksum tells a damaged or cut-off file from a wrong password before any password is typed. The header is passed to
// AES-GCM as additional data, so a header that was edited (and re-checksummed) does not decrypt. The key comes from the
// owner's backup password through PBKDF2-SHA256; every file has a fresh random IV.
export const MAGIC = 'TENZBK01';
export const FORMAT = 'tenzpos-backup';
export const VERSION = 1;
/** OWASP's 2023 figure for PBKDF2-SHA256. Stored in each file, so it can be raised later without breaking old files. */
export const PBKDF2_ITERATIONS = 600_000;
/** A file asking for more than this is refused rather than freezing the tablet. */
const MAX_ITERATIONS = 5_000_000;
export const MIN_PASSWORD = 8;
const CHECK_AAD = 'tenzpos-backup-check';
const DIGEST = 32;

export type BackupProblem = 'not-backup' | 'damaged' | 'wrong-password' | 'changed' | 'newer' | 'engine' | 'too-big';

const MESSAGES: Record<BackupProblem, string> = {
  'not-backup': 'This file is not a TenzPOS backup. Choose a file whose name ends in .tenzpos.',
  damaged: 'This backup file is damaged or was not saved completely. Choose another one.',
  'wrong-password': 'That is not the backup password for this file. Check capital letters and try again.',
  changed: 'This backup file has been changed since it was made, so it cannot be opened. Choose another one.',
  newer: 'This backup was made by a newer TenzPOS. Install the newest TenzPOS on this tablet, then restore again.',
  'too-big': 'This file is far larger than any TenzPOS backup, so it was not opened. Choose another one.',
  engine: 'This backup was made with a different database version and cannot be opened by this TenzPOS. Contact TenzPOS support.',
};

export class BackupError extends Error {
  constructor(readonly problem: BackupProblem) {
    super(MESSAGES[problem]);
    this.name = 'BackupError';
  }
}

export interface Sealed {
  iv: string;
  data: string;
}

/** What a tablet needs to make the same key again, and to tell whether a typed password is the right one. Not secret. */
export interface KeyInfo {
  salt: string;
  iterations: number;
  check: Sealed;
}

export interface BackupKey {
  info: KeyInfo;
  key: CryptoKey;
}

export interface HeaderFields {
  appVersion: string;
  shopName: string;
  shopId: string;
  createdAt: string;
  /** The last database update in the backup. */
  schema: string;
  /** The database engine's major version. */
  pgMajor: number;
  /** The counter database's version. */
  dbVersion: number;
  /** A reminder the owner wrote. It is readable without the password. */
  hint: string;
}

export interface BackupHeader extends HeaderFields {
  format: typeof FORMAT;
  version: number;
  /** Bytes of the compressed shop before encryption. */
  size: number;
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string };
  iv: string;
  check: Sealed;
}

export function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const text = new TextEncoder();
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const buf = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

/** Words tried first by anyone guessing, alone or with numbers around them. */
const COMMON = new Set([
  'password', 'passw0rd', 'p@ssword', 'p@ssw0rd', 'qwerty', 'qwertyuiop', 'asdf', 'asdfgh', 'asdfghjkl', 'zxcvbnm', '1q2w3e4r',
  '1qaz2wsx', 'iloveyou', 'ilovemyshop', 'welcome', 'admin', 'administrator', 'letmein', 'monkey', 'dragon', 'sunshine', 'princess',
  'football', 'abc', 'abcabc', 'abcd', 'abcde', 'abcdef', 'sayang', 'sayangku', 'rahsia', 'katalaluan', 'malaysia', 'kedai',
  'kedaiku', 'bakery', 'mybakery', 'shop', 'myshop', 'mypassword', 'backup', 'mybackup', 'tenzpos', 'secret', 'owner', 'cashier',
]);
/** Keys in a row, forwards or backwards. */
const RUNS = ['01234567890123456789', 'abcdefghijklmnopqrstuvwxyz', 'qwertyuiopasdfghjklzxcvbnm', '1q2w3e4r5t6y7u8i9o0p', '1qaz2wsx3edc4rfv5tgb'];

const letters = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Guessed early: a common word, one short piece repeated, keys in a row, a date, or the shop's own name. */
function easyToGuess(password: string, shopName: string): boolean {
  const p = password.toLowerCase().replace(/\s+/g, '');
  // The word left when the numbers and signs around it are taken off.
  const word = p.replace(/^[\d\W_]+|[\d\W_]+$/g, '');
  if (COMMON.has(p) || COMMON.has(word)) return true;
  if (/^(.{1,4}?)\1+.{0,1}$/u.test(p)) return true;
  if (RUNS.some((r) => r.includes(p) || [...r].reverse().join('').includes(p))) return true;
  // 24122026, 20261224, 241226...
  if (/^(0[1-9]|[12]\d|3[01])(0[1-9]|1[0-2])(19|20)\d\d$|^(19|20)\d\d(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(p)) return true;
  const shop = letters(shopName);
  return shop !== '' && letters(password).replace(shop, '').replace(/\d/g, '') === '';
}

export function passwordProblem(password: string, again: string, hint: string, shopName = ''): string | null {
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} letters or numbers.`;
  if (easyToGuess(password, shopName)) {
    return 'That password is one of the first anyone would guess. Try a few words only you would put together, for example “blue cat eats 7 buns”.';
  }
  if (password !== again) return 'The two passwords are not the same. Type them again.';
  if (hint.trim() !== '' && hint.toLowerCase().includes(password.toLowerCase())) {
    return 'The hint contains your password. Anyone holding the file can read the hint, so write something else.';
  }
  if (hint.length > 100) return 'Use a shorter hint (100 letters at most).';
  return null;
}

/** The 32 key bytes for a password. Kept only in memory, or in Android's secure storage. */
export async function deriveRaw(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey('raw', text.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: buf(salt), iterations }, base, 256);
  return new Uint8Array(bits);
}

export const importKey = (raw: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', buf(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(key: CryptoKey, data: Uint8Array, aad: Uint8Array, iv = random(12)): Promise<{ iv: Uint8Array; out: Uint8Array }> {
  const out = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(iv), additionalData: buf(aad) }, key, buf(data));
  return { iv, out: new Uint8Array(out) };
}

async function unseal(key: CryptoKey, iv: Uint8Array, data: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf(iv), additionalData: buf(aad) }, key, buf(data)));
}

/** A new password: a random salt, and a value that later proves a typed password is the same one. */
export async function newKey(password: string, iterations = PBKDF2_ITERATIONS): Promise<BackupKey & { raw: Uint8Array }> {
  const salt = random(16);
  const raw = await deriveRaw(password, salt, iterations);
  const key = await importKey(raw);
  const check = await seal(key, new Uint8Array(0), text.encode(CHECK_AAD));
  return { key, raw, info: { salt: toB64(salt), iterations, check: { iv: toB64(check.iv), data: toB64(check.out) } } };
}

/** The key for a typed password, or BackupError('wrong-password'). */
export async function openKey(password: string, info: KeyInfo): Promise<BackupKey & { raw: Uint8Array }> {
  const raw = await deriveRaw(password, fromB64(info.salt), info.iterations);
  const key = await importKey(raw);
  try {
    await unseal(key, fromB64(info.check.iv), fromB64(info.check.data), text.encode(CHECK_AAD));
  } catch {
    throw new BackupError('wrong-password');
  }
  return { key, raw, info };
}

const sha256 = async (b: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', buf(b)));

export const concat = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};

export const readU32 = (b: Uint8Array, at: number): number => new DataView(b.buffer, b.byteOffset + at, 4).getUint32(0, true);

/** The finished file. `payload` is the compressed shop. */
export async function writeBackup(k: BackupKey, fields: HeaderFields, payload: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const iv = random(12);
  const header: BackupHeader = {
    format: FORMAT,
    version: VERSION,
    ...fields,
    size: payload.length,
    kdf: { name: 'PBKDF2-SHA256', iterations: k.info.iterations, salt: k.info.salt },
    iv: toB64(iv),
    check: k.info.check,
  };
  const json = text.encode(JSON.stringify(header));
  const prefix = concat([text.encode(MAGIC), u32(json.length), json]);
  const { out } = await seal(k.key, payload, prefix, iv);
  const body = concat([prefix, out]);
  return concat([body, await sha256(body)]);
}

export interface ParsedBackup {
  header: BackupHeader;
  prefix: Uint8Array;
  cipher: Uint8Array;
}

const str = (v: unknown): v is string => typeof v === 'string';
const int = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

function headerOk(h: BackupHeader): boolean {
  return (
    h.format === FORMAT && int(h.version) && str(h.appVersion) && str(h.shopName) && str(h.shopId) && str(h.createdAt) &&
    str(h.schema) && int(h.pgMajor) && int(h.dbVersion) && str(h.hint) && int(h.size) && str(h.iv) &&
    h.kdf?.name === 'PBKDF2-SHA256' && int(h.kdf.iterations) && h.kdf.iterations >= 1 && h.kdf.iterations <= MAX_ITERATIONS &&
    str(h.kdf.salt) && str(h.check?.iv) && str(h.check?.data)
  );
}

/** Checks the file is whole and readable, before asking for a password. The file is untrusted. */
export async function readBackup(file: Uint8Array): Promise<ParsedBackup> {
  const start = MAGIC.length + 4;
  if (file.length < start || new TextDecoder().decode(file.subarray(0, MAGIC.length)) !== MAGIC) throw new BackupError('not-backup');
  if (file.length < start + DIGEST) throw new BackupError('damaged');
  const body = file.subarray(0, file.length - DIGEST);
  const stored = file.subarray(file.length - DIGEST);
  const actual = await sha256(body);
  if (actual.some((b, i) => b !== stored[i])) throw new BackupError('damaged');
  const end = start + readU32(file, MAGIC.length);
  if (end > body.length) throw new BackupError('damaged');
  let header: BackupHeader;
  try {
    header = JSON.parse(new TextDecoder().decode(body.subarray(start, end))) as BackupHeader;
  } catch {
    throw new BackupError('damaged');
  }
  if (header?.format !== FORMAT) throw new BackupError('not-backup');
  if (header.version > VERSION) throw new BackupError('newer');
  if (!headerOk(header)) throw new BackupError('damaged');
  return { header, prefix: body.subarray(0, end), cipher: body.subarray(end) };
}

export const keyInfoOf = (h: BackupHeader): KeyInfo => ({ salt: h.kdf.salt, iterations: h.kdf.iterations, check: h.check });

/** The compressed shop. */
export async function decryptBackup(p: ParsedBackup, k: BackupKey): Promise<Uint8Array> {
  let payload: Uint8Array;
  try {
    payload = await unseal(k.key, fromB64(p.header.iv), p.cipher, p.prefix);
  } catch {
    throw new BackupError('changed');
  }
  if (payload.length !== p.header.size) throw new BackupError('damaged');
  return payload;
}

async function through(
  data: Uint8Array,
  stream: ReadableWritablePair<Uint8Array, BufferSource>,
  max = Infinity,
): Promise<Uint8Array<ArrayBuffer>> {
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(data);
      c.close();
    },
  });
  const reader = (source as ReadableStream<BufferSource>).pipeThrough(stream).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) return concat(parts);
    size += r.value.length;
    if (size > max) {
      await reader.cancel();
      throw new BackupError('too-big');
    }
    parts.push(r.value);
  }
}

export const gzip = (data: Uint8Array) => through(data, new CompressionStream('gzip'));
const MB = 1024 * 1024;
/**
 * The most a backup may unpack to: at least 32 MB, then 200 times its packed size, and never over 2 GB. A shop's data packs
 * about ten to one; only a file built to fill the memory packs hundreds to one.
 */
export const unpackLimit = (packed: number): number => Math.min(2048 * MB, 32 * MB + 200 * packed);

export const gunzip = (data: Uint8Array) => through(data, new DecompressionStream('gzip'), unpackLimit(data.length));
