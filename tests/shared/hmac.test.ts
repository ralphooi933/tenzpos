import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hmacSha256, sha256, toHex } from '../../src/shared/hmac';

const enc = (s: string) => new TextEncoder().encode(s);

describe('pure-JS sha256 / hmac-sha256', () => {
  it('matches node crypto for many lengths (block boundaries included)', () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000]) {
      const msg = 'x'.repeat(n);
      expect(toHex(sha256(enc(msg)))).toBe(createHash('sha256').update(msg).digest('hex'));
    }
  });
  it('hmac matches node crypto, including keys longer than a block', () => {
    for (const k of ['k', 'a'.repeat(64), 'b'.repeat(100)]) {
      const msg = 'tz1|sale|a1|500|stf1|1700000000000';
      expect(toHex(hmacSha256(enc(k), enc(msg)))).toBe(createHmac('sha256', k).update(msg).digest('hex'));
    }
  });
});
