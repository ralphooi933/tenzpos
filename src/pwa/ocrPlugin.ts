// The browser's text reader (Tesseract) as plain files of our own under /ocr, never from a CDN: its worker, the engine and
// the English letter data (Malay is written with the same letters). Copied from the pinned packages at build time and served
// from them in development. The Android app uses its own reader and leaves these out (android/app/build.gradle).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Plugin } from 'vite';

const require = createRequire(import.meta.url);

export const OCR_FILES: Record<string, string> = {
  'ocr/worker.min.js': 'tesseract.js/dist/worker.min.js',
  'ocr/tesseract-core-simd-lstm.wasm.js': 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
  'ocr/eng.traineddata.gz': '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
};

const read = (name: string): Buffer => readFileSync(require.resolve(OCR_FILES[name]!));

export function ocrFiles(): Plugin {
  return {
    name: 'tenzpos-ocr',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = (req.url ?? '').split('?')[0]!.slice(1);
        if (!Object.hasOwn(OCR_FILES, name)) return next();
        res.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        res.end(read(name));
      });
    },
    generateBundle() {
      for (const name of Object.keys(OCR_FILES)) this.emitFile({ type: 'asset', fileName: name, source: read(name) });
    },
  };
}
