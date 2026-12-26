import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AVAILABILITY, EINVOICE_TEXT, renderAvailability, type Availability } from '../../site/plans';

const page = readFileSync(new URL('../../site/index.html', import.meta.url), 'utf8');
const all: Availability = { ...AVAILABILITY, solo: true, event: true, computerApp: true, usbPrinting: true, receiptLanguages: true, einvoice: true, apkUrl: 'https://example.com/tenzpos.apk' };

describe('availability config', () => {
  it('leaves no token or block behind, in either state', () => {
    for (const a of [AVAILABILITY, all]) expect(renderAvailability(page, a)).not.toMatch(/\{\{|<!--(if|else|end)/);
  });

  it('labels what is not built as coming soon', () => {
    const out = renderAvailability(page);
    expect(out).toContain('Download coming soon');
    expect(out).toContain('USB is coming.');
    expect(out).toContain('A computer version is coming soon.');
    expect(out).toContain(EINVOICE_TEXT.notReady);
    expect(out).toContain('the Event plans are not on sale yet.');
  });

  it('says other-language receipts are coming until a real printer has printed them', () => {
    expect(renderAvailability(page)).toContain('Receipts in other languages are coming.');
    expect(renderAvailability(page, { ...AVAILABILITY, receiptLanguages: true })).toContain('Chinese, Tamil and other scripts print too.');
  });

  it('flips the labels in one place', () => {
    const out = renderAvailability(page, all);
    expect(out).not.toContain('coming soon');
    expect(out).not.toContain('Coming soon');
    expect(out).toContain('href="https://example.com/tenzpos.apk"');
    expect(out).toContain(EINVOICE_TEXT.ready);
  });

  it('refuses to offer a download without an address', () => {
    expect(() => renderAvailability(page, { ...AVAILABILITY, solo: true })).toThrow(/apkUrl/);
  });

  it('claims no e-invoice compliance in either wording', () => {
    for (const text of Object.values(EINVOICE_TEXT)) expect(text).not.toMatch(/compliant|compliance|approved|certified/i);
  });
});

describe('the sign-up form and footer', () => {
  it('keeps the field names signup.ts reads', () => {
    for (const name of ['shop', 'email', 'password']) expect(page).toContain(`name="${name}"`);
    expect(page).toContain('id="signup-form"');
  });

  it('links the legal pages, the source and the licence', () => {
    for (const href of ['/terms.html', '/privacy.html', '/privacy-ms.html']) expect(page).toContain(`href="${href}"`);
    expect(page).toContain('{{github}}/blob/master/LICENSE');
  });
});
