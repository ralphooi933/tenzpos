import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex, zipDir } from '../../scripts/release-ota-lib.mjs';

let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

describe('zipDir', () => {
  it('puts index.html and nested files at the zip root', () => {
    dir = mkdtempSync(join(tmpdir(), 'ota-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    writeFileSync(join(dir, 'assets', 'a.js'), 'console.log(1)');
    // The browser's text reader is left out: the Android app has its own.
    mkdirSync(join(dir, 'ocr'));
    writeFileSync(join(dir, 'ocr', 'worker.min.js'), 'x');
    const files = unzipSync(zipDir(dir));
    expect(Object.keys(files).sort()).toEqual(['assets/a.js', 'index.html']);
    expect(new TextDecoder().decode(files['index.html'])).toBe('<html></html>');
  });
  it('gives a zip whose SHA-256 is stable for the same bytes', () => {
    dir = mkdtempSync(join(tmpdir(), 'ota-'));
    writeFileSync(join(dir, 'index.html'), 'x');
    const zip = zipDir(dir);
    expect(sha256Hex(zip)).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex(zip)).toBe(sha256Hex(zipDir(dir)));
  });
});

describe('sha256Hex', () => {
  it('hashes "abc" correctly', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
