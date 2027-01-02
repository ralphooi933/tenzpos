// The part of the database's log that was never written is blanked, so that a backup is not mostly old bytes.
import { describe, expect, it } from 'vitest';
import { blankUnusedLog } from '../../src/solo/backup/snapshot';

const SEGMENT = 16 * 1024 * 1024;

/** A tar of files full of ones. */
function tar(files: [name: string, size: number][]): { bytes: Uint8Array<ArrayBuffer>; at: number[] } {
  const bytes = new Uint8Array(files.reduce((n, [, size]) => n + 512 + Math.ceil(size / 512) * 512, 1024));
  const at: number[] = [];
  let pos = 0;
  for (const [name, size] of files) {
    bytes.set(new TextEncoder().encode(name), pos);
    bytes.set(new TextEncoder().encode(`${size.toString(8).padStart(11, '0')}\0`), pos + 124);
    at.push(pos + 512);
    bytes.fill(1, pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  return { bytes, at };
}
const ones = (b: Uint8Array): number => b.reduce((a, x) => a + x, 0);

describe('blankUnusedLog', () => {
  it('keeps the log up to its end, blanks the rest, and touches nothing else', () => {
    const { bytes, at } = tar([
      ['/base/1/1259', 700],
      ['/pg_wal/000000010000000000000001', SEGMENT],
      ['/pg_wal/000000010000000000000002', SEGMENT],
      ['/pg_wal/000000010000000000000003', SEGMENT],
      ['/PG_VERSION', 3],
    ]);
    const before = bytes.length;
    // The log ends 10,000 bytes into the second file: its second page is the last one used.
    const out = blankUnusedLog(bytes, '0/2002710');
    expect(out.length).toBe(before);
    const used = (i: number, size: number): number => ones(out.subarray(at[i], at[i]! + size));
    expect(used(0, 700)).toBe(700);
    expect(used(1, SEGMENT)).toBe(SEGMENT);
    expect(used(2, SEGMENT)).toBe(16_384);
    expect(ones(out.subarray(at[2], at[2]! + 16_384))).toBe(16_384);
    expect(used(3, SEGMENT)).toBe(0);
    expect(used(4, 3)).toBe(3);
  });

  it('leaves everything when the position cannot be read', () => {
    const { bytes, at } = tar([['/pg_wal/000000010000000000000009', SEGMENT]]);
    expect(ones(blankUnusedLog(bytes, '').subarray(at[0], at[0]! + SEGMENT))).toBe(SEGMENT);
  });
});
