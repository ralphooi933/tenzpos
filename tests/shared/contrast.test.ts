import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, '../../src/index.css'), 'utf8');

function token(name: string): string {
  const m = new RegExp(String.raw`--color-${name}:\s*(#[0-9a-fA-F]{6})\b`).exec(css);
  if (!m?.[1]) throw new Error(`token --color-${name} not found in src/index.css`);
  return m[1];
}

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const la = luminance(token(a));
  const lb = luminance(token(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe('theme contrast (WCAG 2)', () => {
  const text = ['ink', 'ink-2', 'ink-3', 'live', 'warn', 'danger', 'success', 'preorder-ink'];
  for (const fg of text) {
    for (const bg of ['canvas', 'sunk', 'surface']) {
      it(`${fg} on ${bg} is at least 4.5`, () => {
        expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
  for (const fg of ['ink', 'ink-2', 'ink-3']) {
    it(`${fg} on raised is at least 4.5`, () => {
      expect(ratio(fg, 'raised')).toBeGreaterThanOrEqual(4.5);
    });
  }
  it('on-primary on primary is at least 7', () => {
    expect(ratio('on-primary', 'primary')).toBeGreaterThanOrEqual(7);
  });
  it('ink on danger-strong is at least 3', () => {
    expect(ratio('ink', 'danger-strong')).toBeGreaterThanOrEqual(3);
  });
});
