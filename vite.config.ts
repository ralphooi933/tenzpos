import { cpSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { legalHtml } from './site/legalBuild.ts';
import { renderAvailability } from './site/plans';
import { ocrFiles } from './src/pwa/ocrPlugin.ts';
import { serviceWorker } from './src/pwa/swPlugin.ts';

// The landing page's kit (site/assets) is loaded at runtime from its own folder, so the build copies it as plain files.
const copySiteKit = () => {
  let outDir = 'dist';
  return {
    name: 'copy-site-kit',
    apply: 'build' as const,
    configResolved(config: { root: string; build: { outDir: string } }) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      cpSync(fileURLToPath(new URL('./site/assets', import.meta.url)), resolve(outDir, 'site/assets'), { recursive: true });
    },
  };
};

// Fills the "coming soon" labels and links of the landing page and the legal pages' copied footer from site/plans.ts, in the build and in the dev server.
const siteAvailability = () => ({
  name: 'site-availability',
  transformIndexHtml: {
    order: 'pre' as const,
    handler: (html: string, ctx: { filename: string }) =>
      /([\\/]site[\\/]index|[\\/](terms|privacy|privacy-ms))\.html$/.test(ctx.filename) ? renderAvailability(html) : html,
  },
});

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [react(), tailwindcss(), copySiteKit(), legalHtml(), siteAvailability(), ocrFiles(), serviceWorker()],
  // PGlite loads its own wasm/data files; pre-bundling would break their URLs (demo mode only).
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  build: {
    // The pages: the counter (index.html), the back office (backoffice.html), the landing page (site/index.html) and the
    // customer's QR ordering page (order.html).
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        backoffice: fileURLToPath(new URL('./backoffice.html', import.meta.url)),
        site: fileURLToPath(new URL('./site/index.html', import.meta.url)),
        order: fileURLToPath(new URL('./order.html', import.meta.url)),
        // The hosted service's legal pages.
        terms: fileURLToPath(new URL('./terms.html', import.meta.url)),
        privacy: fileURLToPath(new URL('./privacy.html', import.meta.url)),
        privacyMs: fileURLToPath(new URL('./privacy-ms.html', import.meta.url)),
        // Where Google's sign-in window comes back to (Google Drive backup on a computer).
        google: fileURLToPath(new URL('./google.html', import.meta.url)),
        // The public help centre.
        help: fileURLToPath(new URL('./help.html', import.meta.url)),
      },
    },
  },
});
