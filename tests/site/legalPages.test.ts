import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { transformLegalHtml } from '../../site/legalBuild';
import { TERMS_VERSION } from '../../src/shared/terms';

const read = (f: string) => readFileSync(f, 'utf8');
const PAGES = ['terms.html', 'privacy.html', 'privacy-ms.html'];
const PLACEHOLDERS = ['OPERATOR LEGAL NAME', 'SSM REGISTRATION NO.', 'BUSINESS ADDRESS', 'CONTACT EMAIL', 'EFFECTIVE DATE'];

describe('legal pages', () => {
  it('are build inputs, carry the current terms version and use no inline script or style (CSP)', () => {
    const config = read('vite.config.ts');
    for (const page of PAGES) {
      const html = read(page);
      expect(config).toContain(`./${page}`);
      expect(html).toContain(TERMS_VERSION);
      expect(html).not.toMatch(/ style=|<style|<script(?![^>]*\bsrc=)/);
      for (const link of ['/terms.html', '/privacy.html', '/privacy-ms.html']) expect(html).toContain(`href="${link}"`);
    }
  });
  it('are linked from the landing footer and the sign-up form; English privacy links the Malay one', () => {
    const land = read('site/index.html');
    const footer = land.slice(land.indexOf('footer__legal'));
    for (const link of ['/terms.html', '/privacy.html', '/privacy-ms.html']) expect(footer).toContain(`href="${link}"`);
    const form = land.slice(land.indexOf('id="signup-form"'), land.indexOf('</form>'));
    expect(form).toContain('id="terms" name="terms" type="checkbox" required');
    expect(form).toContain('href="/terms.html"');
    expect(form).toContain('href="/privacy.html"');
    expect(read('privacy.html')).toContain('href="/privacy-ms.html"');
  });
  it('mark every placeholder the same way', () => {
    for (const page of PAGES) {
      const html = read(page);
      for (const name of PLACEHOLDERS) {
        const all = html.split(`[${name}]`).length - 1;
        expect(html.split(`<mark class="ph">[${name}]</mark>`).length - 1).toBe(all);
      }
    }
  });
  it('show that no lawyer has reviewed them unless VITE_LEGAL_REVIEWED=1', () => {
    for (const page of PAGES) {
      expect(transformLegalHtml(read(page), {})).toContain('not been reviewed by a lawyer');
      expect(transformLegalHtml(read(page), { VITE_LEGAL_REVIEWED: '1' })).not.toContain('not been reviewed by a lawyer');
    }
  });
  it('say that no accountant has checked the figures: Terms, landing page and README', () => {
    for (const page of ['terms.html', 'site/index.html', 'README.md']) expect(read(page)).toMatch(/No accountant or tax agent has checked/);
  });
  it('drop the sign-up checkbox only for a self-hosted build', () => {
    const land = read('site/index.html');
    expect(transformLegalHtml(land, {})).toContain('id="terms"');
    expect(transformLegalHtml(land, { VITE_BILLING_MODE: 'selfhost' })).not.toContain('id="terms"');
  });
});
