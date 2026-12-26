/*
 * Reads the text on a photo, on the device, free and offline: Google ML Kit inside the Android app, Tesseract (served from
 * our own files under /ocr) in a browser. It is only ever advice: whatever goes wrong, or takes too long, is "no reading".
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { Reading } from './billText';

export type Read = (photo: { mime: string; data: string }) => Promise<Reading | null>;

/** A line as ML Kit gives it, with where it sits on the picture. */
export interface TextLine { text: string; x: number; y: number; height: number; confidence?: number }

interface TextReaderPlugin { read(o: { data: string }): Promise<{ lines: TextLine[] }> }

/** ML Kit reads column by column; a bill is read row by row ("TOTAL" on the left, the amount far to the right). */
export function joinRows(lines: TextLine[]): Reading {
  const rows: Array<{ middle: number; height: number; parts: TextLine[] }> = [];
  for (const line of [...lines].sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2))) {
    const middle = line.y + line.height / 2;
    const row = rows[rows.length - 1];
    if (row && Math.abs(middle - row.middle) < Math.min(row.height, line.height) * 0.6) row.parts.push(line);
    else rows.push({ middle, height: line.height, parts: [line] });
  }
  const sure = lines.map((l) => l.confidence).filter((c): c is number => typeof c === 'number' && c > 0);
  return {
    text: rows.map((r) => r.parts.sort((a, b) => a.x - b.x).map((p) => p.text).join(' ')).join('\n'),
    confidence: sure.length ? (sure.reduce((a, c) => a + c, 0) / sure.length) * 100 : null,
  };
}

let native: TextReaderPlugin | null = null;

async function readNative(data: string): Promise<Reading> {
  // Kept in a variable, not returned from a promise: a plugin proxy looks like a thenable.
  native ??= registerPlugin<TextReaderPlugin>('TextReader');
  return joinRows((await native.read({ data })).lines);
}

async function readInBrowser(photo: { mime: string; data: string }, signal: { over: boolean; stop?: () => void }): Promise<Reading | null> {
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') return null;
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng', 1, {
    workerPath: '/ocr/worker.min.js',
    corePath: '/ocr/tesseract-core-simd-lstm.wasm.js',
    langPath: '/ocr',
    // Loaded as a plain file, so it runs under its own Content Security Policy and the page's stays as it is.
    workerBlobURL: false,
    cacheMethod: 'none',
    errorHandler: () => undefined,
  });
  signal.stop = () => void worker.terminate();
  try {
    if (signal.over) return null;
    const { data } = await worker.recognize(`data:${photo.mime};base64,${photo.data}`);
    return { text: data.text, confidence: data.confidence };
  } finally {
    await worker.terminate();
  }
}

export async function readText(photo: { mime: string; data: string }, wait = 30_000): Promise<Reading | null> {
  if (!photo.mime.startsWith('image/')) return null;
  const signal: { over: boolean; stop?: () => void } = { over: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Capacitor.isNativePlatform() ? readNative(photo.data) : readInBrowser(photo, signal),
      new Promise<null>((done) => {
        timer = setTimeout(() => {
          signal.over = true;
          signal.stop?.();
          done(null);
        }, wait);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
