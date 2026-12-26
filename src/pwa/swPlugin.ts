// Writes dist/sw.js at build time: the template in sw.js plus the list of files the app page needs, and a version that
// changes whenever any of them does.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

/** Plain files from public/ that the app page shows. */
export const PUBLIC_FILES = [
  '/manifest.webmanifest',
  '/brand/favicon.svg',
  '/brand/icon-192.png',
  '/brand/icon-512.png',
  '/brand/icon-maskable-512.png',
];

interface Chunk {
  type: 'chunk' | 'asset';
  fileName: string;
  isEntry?: boolean;
  name?: string;
  imports?: string[];
  dynamicImports?: string[];
  viteMetadata?: { importedCss?: Set<string>; importedAssets?: Set<string> };
}

function reachable(bundle: Record<string, Chunk>, from: Chunk[]): Set<string> {
  const seen = new Set<string>();
  const queue = from.map((c) => c.fileName);
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const c = bundle[name];
    if (!c || c.type !== 'chunk') continue;
    queue.push(...(c.imports ?? []), ...(c.dynamicImports ?? []), ...(c.viteMetadata?.importedCss ?? []), ...(c.viteMetadata?.importedAssets ?? []));
  }
  return seen;
}

/**
 * The built files the app page may load: everything except what only the other pages (back office, landing, ordering, legal)
 * reach. Files no chunk claims (the server's .wasm and .data, fonts) are kept.
 */
export function appFiles(bundle: Record<string, Chunk>): string[] {
  const entries = Object.values(bundle).filter((c) => c.type === 'chunk' && c.isEntry);
  const app = reachable(bundle, entries.filter((c) => c.name === 'main'));
  const others = reachable(bundle, entries.filter((c) => c.name !== 'main'));
  return Object.keys(bundle)
    .filter((f) => f.startsWith('assets/') && !f.endsWith('.map') && (app.has(f) || !others.has(f)))
    .sort()
    .map((f) => `/${f}`);
}

export function buildServiceWorker(template: string, files: string[], read: (file: string) => Buffer): string {
  const hash = createHash('sha256').update(template);
  for (const f of files) hash.update(f).update(read(f));
  return template.replace("'__VERSION__'", JSON.stringify(hash.digest('hex').slice(0, 16))).replace('__FILES__', JSON.stringify(files));
}

export function serviceWorker(): Plugin {
  let assets: string[] = [];
  let outDir = 'dist';
  return {
    name: 'tenzpos-sw',
    apply: 'build',
    configResolved(config) {
      // --outDir may be absolute (the go-live check builds into a temp folder).
      outDir = resolve(config.root, config.build.outDir);
    },
    generateBundle(_options, bundle) {
      assets = appFiles(bundle as unknown as Record<string, Chunk>);
    },
    closeBundle() {
      // A failed build has no page to list.
      if (assets.length === 0 || !readdirSync(outDir).includes('index.html')) return;
      const template = readFileSync(fileURLToPath(new URL('./sw.js', import.meta.url)), 'utf8');
      const files = ['/index.html', ...PUBLIC_FILES, ...assets];
      writeFileSync(`${outDir}/sw.js`, buildServiceWorker(template, files, (f) => readFileSync(`${outDir}${f}`)));
    },
  };
}
