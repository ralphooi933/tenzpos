import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Header = { key: string; value: string };
const cfg = JSON.parse(readFileSync('vercel.json', 'utf8')) as {
  crons?: unknown; headers: Array<{ source: string; headers: Header[] }>;
};
// Every path but the app page (which may run WebAssembly), the public ordering page (stricter still) and the text reader's files.
const STRICT = '/((?!order\\.html$|index\\.html$|ocr/).+)';
const all = cfg.headers.find((h) => h.source === STRICT);
const rulesFor = (path: string) => cfg.headers.filter((h) => new RegExp(`^${h.source}$`).test(path));
const cspFor = (path: string) =>
  rulesFor(path).flatMap((r) => r.headers).filter((h) => h.key === 'Content-Security-Policy').map((h) => h.value);
const get = (k: string) => all?.headers.find((h) => h.key.toLowerCase() === k.toLowerCase())?.value ?? '';

describe('vercel.json', () => {
  it('parses and applies headers to every path', () => {
    expect(all).toBeDefined();
  });
  it('has the security headers', () => {
    expect(get('X-Content-Type-Options')).toBe('nosniff');
    expect(get('X-Frame-Options')).toBe('DENY');
    expect(get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(get('Permissions-Policy')).toMatch(/camera=\(\)/);
  });
  it('has a CSP that allows self and Supabase and nothing broader', () => {
    const csp = get('Content-Security-Policy');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toMatch(/connect-src [^;]*'self'[^;]*https:\/\/\*\.supabase\.co/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
  });
  it('lets the counter and back office show uploaded item photos', () => {
    expect(get('Content-Security-Policy')).toMatch(/img-src [^;]*https:\/\/\*\.supabase\.co/);
  });
  it('does not use realtime, so connect-src has no wss (add it if realtime is ever used)', () => {
    expect(get('Content-Security-Policy')).not.toContain('wss:');
  });
  it('gives the public ordering page its own strict headers, and nothing else any looser', () => {
    const order = cfg.headers.find((h) => h.source === '/order.html')!;
    const of = (k: string) => order.headers.find((h) => h.key === k)?.value ?? '';
    const csp = of('Content-Security-Policy');
    for (const part of ["default-src 'none'", "script-src 'self';", "style-src 'self';", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
      expect(csp).toContain(part);
    }
    expect(csp).not.toMatch(/unsafe|\*(?!\.supabase\.co)/);
    expect(of('Referrer-Policy')).toBe('no-referrer');
    expect(of('X-Content-Type-Options')).toBe('nosniff');
    expect(cfg.headers).toHaveLength(6);
  });
  it('lets only the app page run WebAssembly, and nothing else it did not before', () => {
    for (const path of ['/', '/index.html']) {
      expect(cspFor(path)).toHaveLength(1);
      expect(cspFor(path)[0]).toContain("script-src 'self' 'wasm-unsafe-eval';");
      // The only other difference from every other page: a one-device shop's backup to the owner's own Google Drive.
      expect(cspFor(path)[0]!.replace(" 'wasm-unsafe-eval'", '').replace(' https://www.googleapis.com', '')).toBe(get('Content-Security-Policy'));
    }
  });
  it.each(['/backoffice.html', '/site/index.html', '/terms.html', '/privacy.html', '/privacy-ms.html', '/google.html', '/order.html', '/sw.js', '/assets/a.js'])(
    'gives %s exactly one CSP, without wasm',
    (path) => {
      expect(cspFor(path)).toHaveLength(1);
      expect(cspFor(path)[0]).not.toContain('eval');
    },
  );
  it('lets the text reader alone run WebAssembly in its own worker, fetching from this site only', () => {
    for (const path of ['/ocr/worker.min.js', '/ocr/tesseract-core-simd-lstm.wasm.js']) {
      expect(cspFor(path)).toEqual(["default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'"]);
    }
  });
  it('lets the app page use a USB or serial receipt printer', () => {
    const policy = rulesFor('/').flatMap((r) => r.headers).find((h) => h.key === 'Permissions-Policy')!.value;
    expect(policy).toContain('usb=(self)');
    expect(policy).toContain('serial=(self)');
  });
  it('has no crons (Hobby allows daily only; pg_cron does the schedule)', () => {
    expect(cfg.crons).toBeUndefined();
  });
});
