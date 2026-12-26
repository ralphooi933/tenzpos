import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Paths (files or directories, relative to the repo root) already migrated to the TenzPOS theme tokens.
const GUARDED: string[] = ['src'];

const BANNED =
  /\b(?:[a-z]+:)*(?:bg|text|border|ring|divide|from|to|via|fill|stroke|outline|accent|placeholder|decoration|shadow)-(?:amber|stone|red|green|yellow|orange|sky)-\d{2,3}(?:\/\d+)?\b|\b(?:[a-z]+:)*(?:bg|text|border|ring|divide|stroke|fill)-white(?:\/\d+)?\b|\bbrand-yellow\b|\b(?:bg|text|ring|border)-brand\b|\bfont-display\b/;

const root = resolve(__dirname, '../..');

function tsxFiles(path: string): string[] {
  const full = resolve(root, path);
  if (statSync(full).isFile()) return full.endsWith('.tsx') ? [full] : [];
  return readdirSync(full).flatMap((name) => tsxFiles(join(path, name)));
}

describe('theme guard', () => {
  it('migrated files use only theme tokens', () => {
    const offending: string[] = [];
    for (const file of GUARDED.flatMap(tsxFiles)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const m = BANNED.exec(line);
          if (m) offending.push(`${file.slice(root.length + 1)}:${i + 1}: ${m[0]}`);
        });
    }
    expect(offending).toEqual([]);
  });

  it('the regex catches the old classes', () => {
    for (const bad of ['hover:bg-amber-600', 'text-white', 'bg-white/15', 'ring-brand', 'font-display']) {
      expect(BANNED.test(bad), bad).toBe(true);
    }
    for (const ok of ['bg-black/40', 'text-ink-2', 'bg-primary']) {
      expect(BANNED.test(ok), ok).toBe(false);
    }
  });
});
