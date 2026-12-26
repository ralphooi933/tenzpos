import { describe, expect, it, vi } from 'vitest';
import { checkPhoto, ENCODE_STEPS, enhance, findPage, shrink, usageWarning, type Gray } from '../../src/shared/billPhoto';

/** A picture: dark table, a page on it, and lines of "writing". */
function scene(o: { paper?: number; ink?: number; table?: number; page?: [number, number, number, number]; blur?: boolean; glare?: boolean } = {}): Gray {
  const width = 200;
  const height = 260;
  const [px, py, pw, ph] = o.page ?? [20, 20, 160, 220];
  const data = new Uint8Array(width * height).fill(o.table ?? 30);
  for (let y = py; y < py + ph; y += 1) {
    for (let x = px; x < px + pw; x += 1) {
      const writing = y % 8 < 2 && x % 6 < 3 && x > px + 8 && x < px + pw - 8;
      data[y * width + x] = writing ? (o.ink ?? 40) : (o.paper ?? 210);
      if (o.glare && x > px + 30 && x < px + 90 && y > py + 40 && y < py + 90) data[y * width + x] = 255;
    }
  }
  if (o.blur) {
    for (let pass = 0; pass < 12; pass += 1) {
      const copy = data.slice();
      for (let y = 1; y < height - 1; y += 1) {
        for (let x = 1; x < width - 1; x += 1) {
          const i = y * width + x;
          data[i] = (copy[i]! + copy[i - 1]! + copy[i + 1]! + copy[i - width]! + copy[i + width]!) / 5;
        }
      }
    }
  }
  return { data, width, height };
}

describe('checking a photo of a bill', () => {
  it('finds the page and calls a readable one good', () => {
    expect(findPage(scene())).toEqual({ x: 20, y: 20, width: 160, height: 220 });
    expect(checkPhoto(scene())).toEqual({ ok: true, problem: '' });
  });

  it('says what is wrong in plain words', () => {
    expect(checkPhoto(scene({ paper: 70, ink: 20, table: 10 })).problem).toMatch(/Too dark/);
    expect(checkPhoto(scene({ blur: true })).problem).toMatch(/Blurry/);
    expect(checkPhoto(scene({ glare: true })).problem).toMatch(/Glare/);
    expect(checkPhoto(scene({ page: [70, 90, 60, 80] })).problem).toMatch(/Move closer/);
    expect(checkPhoto(scene({ paper: 240, ink: 210, table: 30 })).problem).toMatch(/faded/);
  });

  it('keeps the whole picture when there is no clear background', () => {
    const g = scene({ table: 200 });
    expect(findPage(g)).toEqual({ x: 0, y: 0, width: 200, height: 260 });
  });

  it('raises the contrast and can make it grey', () => {
    const rgba = new Uint8ClampedArray([60, 60, 60, 255, 190, 170, 170, 255, 190, 170, 170, 255]);
    enhance(rgba, 3, 1, true);
    expect(rgba[0]).toBe(0);
    expect(rgba[4]).toBe(255);
    expect(rgba[4]).toBe(rgba[5]);
  });

  it('lowers the quality step by step until the file is small enough, and never below the readable size', async () => {
    const encode = vi.fn(async (step: (typeof ENCODE_STEPS)[number]) => new Blob([new Uint8Array(step.quality > 0.6 ? 600_000 : 400_000)]));
    expect((await shrink(encode)).size).toBe(400_000);
    expect(encode).toHaveBeenCalledTimes(4);
    await expect(shrink(async () => new Blob([new Uint8Array(600_000)]))).rejects.toThrow(/small enough/);
    expect(Math.min(...ENCODE_STEPS.map((s) => s.edge))).toBeGreaterThanOrEqual(1200);
  });

  it('warns at 80% and at 100% of the yearly number', () => {
    expect(usageWarning({ used: 799, limit: 1000 })).toBeNull();
    expect(usageWarning({ used: 800, limit: 1000 })).toMatch(/800 of 1000/);
    expect(usageWarning({ used: 1000, limit: 1000 })).toMatch(/without a photo/);
    expect(usageWarning({ used: 9999, limit: null })).toBeNull();
  });
});
