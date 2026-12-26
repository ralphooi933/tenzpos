// Attack round 3, hosted service: the go-live guide's order, and promises on the legal pages that the product breaks.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const guide = read('docs/go-live-hosted.md');
const step = (n: number) => guide.split(`<a id="step-${n}"></a>`)[1]!.split('<a id="step-')[0]!;
const text = (p: string) => read(p).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

describe('m3: go-live guide', () => {
  it('H13: does not leave public sign-up open while Stripe takes test cards, or cleans up afterwards', () => {
    // Step 8 switches sign-up on, step 12 publishes the page, step 13 is test mode, step 18 is live mode.
    const keptShut = /(sign-ups|to sign up\*\*:) \*{0,2}OFF\b/i.test(step(8));
    const cleaned = /plan_status|billing_subscriptions|paid with a test card/i.test(step(18));
    expect({ keptShut, cleaned }).not.toEqual({ keptShut: false, cleaned: false });
  });
});

describe('m3: legal pages against the product', () => {
  it('H14a: the terms do not say a lapsed shop cannot export its members (it can)', () => {
    expect(text('terms.html')).not.toMatch(/Members screen, so its CSV export is locked/);
  });
  it('H14b: no page promises deletion within 30 days while the purge is off', () => {
    expect([text('terms.html'), text('privacy.html')].filter((t) => /within 30 days/.test(t))).toHaveLength(0);
  });
});
