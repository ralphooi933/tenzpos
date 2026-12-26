import { describe, expect, it } from 'vitest';
import { hmacSha256, verifyStripeSignature } from '../../supabase/functions/_shared/billing/signature.ts';

const SECRET = 'whsec_test_secret';
const NOW = 1_800_000_000;
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const sign = async (payload: string, t = NOW, secret = SECRET) => `t=${t},v1=${hex(await hmacSha256(secret, `${t}.${payload}`))}`;

describe('verifyStripeSignature', () => {
  const payload = '{"id":"evt_1"}';
  it('accepts a valid signature', async () => {
    expect(await verifyStripeSignature({ payload, header: await sign(payload), secret: SECRET, now: NOW })).toEqual({ ok: true });
  });
  it('accepts when any v1 matches (secret rotation)', async () => {
    const good = await sign(payload);
    const header = `${good},v1=${'00'.repeat(32)}`;
    expect((await verifyStripeSignature({ payload, header, secret: SECRET, now: NOW })).ok).toBe(true);
  });
  it('rejects a tampered body, wrong secret, and a different timestamp', async () => {
    const header = await sign(payload);
    expect(await verifyStripeSignature({ payload: payload + ' ', header, secret: SECRET, now: NOW })).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyStripeSignature({ payload, header, secret: 'other', now: NOW })).toEqual({ ok: false, reason: 'mismatch' });
    const swapped = header.replace(`t=${NOW}`, `t=${NOW + 1}`);
    expect((await verifyStripeSignature({ payload, header: swapped, secret: SECRET, now: NOW })).ok).toBe(false);
  });
  it('rejects stale and future timestamps beyond tolerance, accepts at the edge', async () => {
    const old = await sign(payload, NOW - 301);
    expect(await verifyStripeSignature({ payload, header: old, secret: SECRET, now: NOW })).toEqual({ ok: false, reason: 'stale' });
    const future = await sign(payload, NOW + 301);
    expect((await verifyStripeSignature({ payload, header: future, secret: SECRET, now: NOW })).ok).toBe(false);
    const edge = await sign(payload, NOW - 300);
    expect((await verifyStripeSignature({ payload, header: edge, secret: SECRET, now: NOW })).ok).toBe(true);
  });
  it('rejects missing, empty-secret and malformed headers', async () => {
    expect(await verifyStripeSignature({ payload, header: null, secret: SECRET, now: NOW })).toEqual({ ok: false, reason: 'missing' });
    expect(await verifyStripeSignature({ payload, header: await sign(payload), secret: '', now: NOW })).toEqual({ ok: false, reason: 'missing' });
    for (const h of ['garbage', `t=${NOW}`, 'v1=abcd', `t=abc,v1=ab`]) {
      expect(await verifyStripeSignature({ payload, header: h, secret: SECRET, now: NOW })).toEqual({ ok: false, reason: 'malformed' });
    }
    expect((await verifyStripeSignature({ payload, header: `t=${NOW},v1=zz`, secret: SECRET, now: NOW })).ok).toBe(false);
  });
});
