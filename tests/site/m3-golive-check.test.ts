// Attack round 3: `npm run golive:check` builds into an absolute temp folder; the service worker plugin must cope with one.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { serviceWorker } from '../../src/pwa/swPlugin';

const dir = mkdtempSync(join(tmpdir(), 'm3-sw-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('H15: the build works with an absolute --outDir, as the go-live check uses', () => {
  writeFileSync(join(dir, 'other.html'), ''); // no index.html: the hook returns before it reads anything else
  const p = serviceWorker() as unknown as Record<string, (...a: unknown[]) => void>;
  p.configResolved!({ root: resolve('.').replaceAll('\\', '/'), build: { outDir: dir } });
  p.generateBundle!({}, { 'assets/a.js': { type: 'chunk', fileName: 'assets/a.js', isEntry: true, name: 'main' } });
  expect(() => p.closeBundle!()).not.toThrow();
});
