/*
 * QR codes. The printer draws its own QR from the ESC/POS command (see encodeQr in escpos.ts); this generator exists
 * so the back-office receipt preview can show the same code. Byte mode, error correction M, versions 1 to 10
 * (up to 213 bytes), mask chosen by the standard penalty rules. Follows ISO/IEC 18004.
 */

export const QR_MAX_BYTES = 213;

const ECC_PER_BLOCK_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

const utf8 = (s: string): number[] => [...new TextEncoder().encode(s)];

function rawModules(ver: number): number {
  let r = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const n = Math.floor(ver / 7) + 2;
    r -= (25 * n - 10) * n - 55;
    if (ver >= 7) r -= 36;
  }
  return r;
}

const dataCodewords = (ver: number): number =>
  Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK_M[ver]! * BLOCKS_M[ver]!;

/** The smallest version that holds `byteLen` bytes, or null when it is too long. */
export function qrVersionFor(byteLen: number): number | null {
  for (let v = 1; v <= 10; v++) {
    const lenBits = v < 10 ? 8 : 16;
    if (4 + lenBits + byteLen * 8 <= dataCodewords(v) * 8) return v;
  }
  return null;
}

// Reed-Solomon over GF(256), polynomial 0x11D.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
}
const gfMul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);

function rsDivisor(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, EXP[i]!);
    }
    poly = next;
  }
  return poly.slice(1);
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  const rem = new Array<number>(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift()!;
    rem.push(0);
    for (let i = 0; i < divisor.length; i++) rem[i] = rem[i]! ^ gfMul(divisor[i]!, factor);
  }
  return rem;
}

/** The Reed-Solomon error correction codewords for `data` (exported for the tests). */
export function reedSolomonEcc(data: number[], eccLen: number): number[] {
  return rsRemainder(data, rsDivisor(eccLen));
}

function bitsOf(value: number, len: number, out: number[]): void {
  for (let i = len - 1; i >= 0; i--) out.push((value >>> i) & 1);
}

function codewordsFor(bytes: number[], ver: number): number[] {
  const cap = dataCodewords(ver);
  const bits: number[] = [];
  bitsOf(0b0100, 4, bits);
  bitsOf(bytes.length, ver < 10 ? 8 : 16, bits);
  for (const b of bytes) bitsOf(b, 8, bits);
  bitsOf(0, Math.min(4, cap * 8 - bits.length), bits);
  while (bits.length % 8) bits.push(0);
  for (let pad = 0xec; bits.length < cap * 8; pad ^= 0xec ^ 0x11) bitsOf(pad, 8, bits);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));

  const blocks = BLOCKS_M[ver]!;
  const eccLen = ECC_PER_BLOCK_M[ver]!;
  const raw = Math.floor(rawModules(ver) / 8);
  const shortBlocks = blocks - (raw % blocks);
  const shortLen = Math.floor(raw / blocks) - eccLen;
  const divisor = rsDivisor(eccLen);
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const len = shortLen + (i < shortBlocks ? 0 : 1);
    const d = data.slice(k, k + len);
    k += len;
    dataBlocks.push(d);
    eccBlocks.push(rsRemainder(d, divisor));
  }
  const out: number[] = [];
  for (let i = 0; i <= shortLen; i++) dataBlocks.forEach((d) => i < d.length && out.push(d[i]!));
  for (let i = 0; i < eccLen; i++) eccBlocks.forEach((e) => out.push(e[i]!));
  return out;
}

type Grid = { size: number; dark: boolean[][]; fn: boolean[][] };

function setFn(g: Grid, x: number, y: number, dark: boolean): void {
  if (x < 0 || y < 0 || x >= g.size || y >= g.size) return;
  g.dark[y]![x] = dark;
  g.fn[y]![x] = true;
}

function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];
  const n = Math.floor(ver / 7) + 2;
  const step = Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
  const pos = [6];
  for (let p = ver * 4 + 10; pos.length < n; p -= step) pos.splice(1, 0, p);
  return pos;
}

function drawFunctionPatterns(g: Grid, ver: number): void {
  for (let i = 0; i < g.size; i++) {
    setFn(g, 6, i, i % 2 === 0);
    setFn(g, i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [g.size - 4, 3], [3, g.size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        setFn(g, cx + dx, cy + dy, d !== 2 && d !== 4);
      }
    }
  }
  const pos = alignmentPositions(ver);
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) setFn(g, pos[i]! + dx, pos[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  drawFormat(g, 0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1;
      const a = g.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(g, a, b, bit);
      setFn(g, b, a, bit);
    }
  }
}

function drawFormat(g: Grid, mask: number): void {
  const data = (0b00 << 3) | mask; // error correction M = 00
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) setFn(g, 8, i, bit(i));
  setFn(g, 8, 7, bit(6));
  setFn(g, 8, 8, bit(7));
  setFn(g, 7, 8, bit(8));
  for (let i = 9; i < 15; i++) setFn(g, 14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) setFn(g, g.size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) setFn(g, 8, g.size - 15 + i, bit(i));
  setFn(g, 8, g.size - 8, true);
}

function placeData(g: Grid, codewords: number[]): void {
  let i = 0;
  for (let right = g.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < g.size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? g.size - 1 - vert : vert;
        if (!g.fn[y]![x] && i < codewords.length * 8) {
          g.dark[y]![x] = ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
          i++;
        }
      }
    }
  }
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(g: Grid, mask: number): void {
  for (let y = 0; y < g.size; y++) {
    for (let x = 0; x < g.size; x++) if (!g.fn[y]![x] && MASKS[mask]!(x, y)) g.dark[y]![x] = !g.dark[y]![x];
  }
}

function penalty(g: Grid): number {
  const n = g.size;
  let score = 0;
  const lines: boolean[][] = [];
  for (let y = 0; y < n; y++) lines.push(g.dark[y]!);
  for (let x = 0; x < n; x++) lines.push(g.dark.map((row) => row[x]!));
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i < n; i++) {
      if (line[i] === line[i - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
    const s = line.map((d) => (d ? '1' : '0')).join('');
    for (const pat of ['10111010000', '00001011101']) {
      let at = s.indexOf(pat);
      while (at >= 0) {
        score += 40;
        at = s.indexOf(pat, at + 1);
      }
    }
  }
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const c = g.dark[y]![x]!;
      if (c === g.dark[y]![x + 1] && c === g.dark[y + 1]![x] && c === g.dark[y + 1]![x + 1]) score += 3;
    }
  }
  const dark = g.dark.reduce((a, row) => a + row.filter(Boolean).length, 0);
  const k = Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1;
  return score + Math.max(0, k) * 10;
}

/** The QR matrix for `text` (true = dark module), without the quiet zone; null when the text is too long (over 213 bytes) or empty. */
export function qrMatrix(text: string): boolean[][] | null {
  const bytes = utf8(text);
  if (bytes.length === 0) return null;
  const ver = qrVersionFor(bytes.length);
  if (ver === null) return null;
  const size = ver * 4 + 17;
  const codewords = codewordsFor(bytes, ver);
  let best: Grid | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const g: Grid = {
      size,
      dark: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
      fn: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
    };
    drawFunctionPatterns(g, ver);
    placeData(g, codewords);
    applyMask(g, mask);
    drawFormat(g, mask);
    const p = penalty(g);
    if (p < bestScore) {
      bestScore = p;
      best = g;
    }
  }
  return best!.dark;
}
