import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { appFiles, buildServiceWorker, PUBLIC_FILES } from '../../src/pwa/swPlugin';

const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8')) as {
  name: string; display: string; start_url: string; icons: Array<{ src: string; sizes: string; purpose?: string }>;
};
/** Width and height from a PNG's header. */
const size = (path: string) => {
  const b = readFileSync(path);
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`;
};

describe('the web app manifest', () => {
  it('installs as TenzPOS in its own window', () => {
    expect(manifest).toMatchObject({ name: 'TenzPOS', display: 'standalone', start_url: '/' });
  });
  it('has real icons of the sizes it says, one of them maskable', () => {
    for (const i of manifest.icons) {
      expect(existsSync(`public${i.src}`), i.src).toBe(true);
      if (i.src.endsWith('.png')) expect(size(`public${i.src}`)).toBe(i.sizes);
    }
    expect(manifest.icons.map((i) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect(manifest.icons.some((i) => i.purpose === 'maskable')).toBe(true);
  });
  it('is linked from the app page only', () => {
    expect(readFileSync('index.html', 'utf8')).toContain('rel="manifest"');
    for (const page of ['backoffice.html', 'order.html', 'terms.html', 'site/index.html']) {
      expect(readFileSync(page, 'utf8')).not.toContain('rel="manifest"');
    }
  });
});

describe('the list the service worker saves', () => {
  const chunk = (fileName: string, extra: object = {}) => [fileName, { type: 'chunk' as const, fileName, ...extra }] as const;
  const asset = (fileName: string) => [fileName, { type: 'asset' as const, fileName }] as const;
  const bundle = Object.fromEntries([
    chunk('assets/main.js', { isEntry: true, name: 'main', imports: ['assets/shared.js'], dynamicImports: ['assets/boot.js'] }),
    chunk('assets/order.js', { isEntry: true, name: 'order', imports: ['assets/shared.js', 'assets/orderOnly.js'] }),
    chunk('assets/shared.js'),
    chunk('assets/orderOnly.js'),
    chunk('assets/boot.js', { viteMetadata: { importedCss: new Set(['assets/boot.css']) } }),
    asset('assets/boot.css'),
    asset('assets/pglite.wasm'),
    asset('assets/pglite.data'),
    asset('assets/main.js.map'),
    asset('index.html'),
  ]);

  it('holds the app and the on-device server, not the other pages', () => {
    expect(appFiles(bundle)).toEqual([
      '/assets/boot.css', '/assets/boot.js', '/assets/main.js', '/assets/pglite.data', '/assets/pglite.wasm', '/assets/shared.js',
    ]);
    expect(PUBLIC_FILES.every((f) => existsSync(`public${f}`))).toBe(true);
  });

  it('gets a new version whenever a file changes, the page included', () => {
    const template = "const VERSION = '__VERSION__'; const FILES = __FILES__;";
    const build = (html: string) => buildServiceWorker(template, ['/index.html'], () => Buffer.from(html));
    expect(build('a')).toBe(build('a'));
    expect(build('a')).not.toBe(build('b'));
    expect(build('a')).toContain('const FILES = ["/index.html"]');
  });
});
