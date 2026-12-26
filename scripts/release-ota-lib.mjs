// Pure helpers for `npm run release:ota`: zip a folder and hash bytes. No network, no environment.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync } from 'fflate';

function collect(root, rel, out) {
  for (const name of readdirSync(join(root, rel)).sort()) {
    const relPath = rel ? `${rel}/${name}` : name;
    // The browser's text reader: the Android app has its own.
    if (relPath === 'ocr') continue;
    const full = join(root, relPath);
    if (statSync(full).isDirectory()) collect(root, relPath, out);
    else out[relPath] = readFileSync(full);
  }
}

/** Zips every file under `dir`, with paths relative to it (so index.html sits at the zip root). */
export function zipDir(dir) {
  const files = {};
  collect(dir, '', files);
  return zipSync(files, { level: 9, mtime: new Date('2000-01-01T00:00:00Z') });
}

/** Lowercase hex SHA-256 of the bytes. */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
