import { describe, expect, it } from 'vitest';
import { QR_MAX_BYTES, qrMatrix, qrVersionFor, reedSolomonEcc } from '../../src/domain';

describe('qrVersionFor', () => {
  it('picks the smallest version at error correction M', () => {
    expect(qrVersionFor(1)).toBe(1);
    expect(qrVersionFor(14)).toBe(1);
    expect(qrVersionFor(15)).toBe(2);
    expect(qrVersionFor(26)).toBe(2);
    expect(qrVersionFor(27)).toBe(3);
    expect(qrVersionFor(62)).toBe(4);
    expect(qrVersionFor(106)).toBe(6);
    expect(qrVersionFor(152)).toBe(8);
    expect(qrVersionFor(213)).toBe(10);
    expect(qrVersionFor(214)).toBeNull();
  });
});

const get = (m: boolean[][], x: number, y: number): boolean => m[y]![x]!;

/** Reads the format bits back from the matrix (first copy) and undoes the mask pattern XOR. */
function readFormat(m: boolean[][]): number {
  const n = m.length;
  let bits = 0;
  const bit = (i: number, v: boolean): void => {
    if (v) bits |= 1 << i;
  };
  for (let i = 0; i <= 5; i++) bit(i, get(m, 8, i));
  bit(6, get(m, 8, 7));
  bit(7, get(m, 8, 8));
  bit(8, get(m, 7, 8));
  for (let i = 9; i < 15; i++) bit(i, get(m, 14 - i, 8));
  // The second copy must agree.
  let second = 0;
  for (let i = 0; i < 8; i++) if (get(m, n - 1 - i, 8)) second |= 1 << i;
  for (let i = 8; i < 15; i++) if (get(m, 8, n - 15 + i)) second |= 1 << i;
  expect(second).toBe(bits);
  return bits ^ 0x5412;
}

/** The BCH(15,5) remainder check of the format word. */
function formatValid(word: number): boolean {
  let rem = word >>> 10;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return (rem & 0x3ff) === (word & 0x3ff);
}

describe('qrMatrix', () => {
  it('is null for empty text and for text over the limit', () => {
    expect(qrMatrix('')).toBeNull();
    expect(qrMatrix('x'.repeat(QR_MAX_BYTES + 1))).toBeNull();
    expect(qrMatrix('x'.repeat(QR_MAX_BYTES))).not.toBeNull();
  });

  it('is a square of 17 + 4 x version modules', () => {
    expect(qrMatrix('A')!.length).toBe(21);
    expect(qrMatrix('A'.repeat(20))!.length).toBe(25);
    expect(qrMatrix('A'.repeat(100))!.length).toBe(41); // version 6
  });

  it('has the three finder patterns, timing patterns and the dark module', () => {
    const m = qrMatrix('https://example.com/shop')!;
    const n = m.length;
    const finder = (x0: number, y0: number): void => {
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 7; x++) {
          const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
          expect(get(m, x0 + x, y0 + y)).toBe(ring !== 2);
        }
      }
    };
    finder(0, 0);
    finder(n - 7, 0);
    finder(0, n - 7);
    for (let i = 8; i < n - 8; i++) {
      expect(get(m, i, 6)).toBe(i % 2 === 0);
      expect(get(m, 6, i)).toBe(i % 2 === 0);
    }
    expect(get(m, 8, n - 8)).toBe(true);
    // The separators around the finders are white.
    for (let i = 0; i < 8; i++) {
      expect(get(m, 7, i)).toBe(false);
      expect(get(m, i, 7)).toBe(false);
    }
  });

  it('carries valid format information for error correction M in both copies', () => {
    for (const text of ['A', 'https://example.com/r/12345', 'x'.repeat(150)]) {
      const word = readFormat(qrMatrix(text)!);
      expect(formatValid(word)).toBe(true);
      expect(word >>> 13).toBe(0); // level M
      expect((word >>> 10) & 7).toBeLessThan(8);
    }
  });

  it('is deterministic and differs for different text', () => {
    expect(qrMatrix('abc')).toEqual(qrMatrix('abc'));
    expect(qrMatrix('abc')).not.toEqual(qrMatrix('abd'));
  });

  it('puts version information on version 7 and up', () => {
    const m = qrMatrix('y'.repeat(110))!; // version 7
    expect(m.length).toBe(45);
    // Version 7's 18-bit word is 0x07C94, bottom-left copy at rows n-11..n-9, columns 0..5.
    let bits = 0;
    for (let i = 0; i < 18; i++) if (get(m, Math.floor(i / 3), m.length - 11 + (i % 3))) bits |= 1 << i;
    expect(bits).toBe(0x07c94);
  });
});

describe('reedSolomonEcc', () => {
  it('matches the published "HELLO WORLD" example (version 1-Q: 13 data and 13 error correction codewords)', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236];
    expect(reedSolomonEcc(data, 13)).toEqual([168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]);
  });
  it('matches the Wikipedia "01234567" example (version 1-M: 16 data and 10 error correction codewords)', () => {
    const data = [0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
    expect(reedSolomonEcc(data, 10)).toEqual([0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]);
  });
});
