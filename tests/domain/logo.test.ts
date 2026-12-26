import { describe, expect, it } from 'vitest';
import {
  DOTS_58MM,
  DOTS_80MM,
  MAX_LOGO_HEIGHT_DOTS,
  RASTER_BAND_ROWS,
  ditherFloydSteinberg,
  encodeRaster,
  logoToRaster,
  packRaster,
  paperDots,
  rasterFromGray,
  resizeGray,
  toGray,
  type RgbaImage,
} from '../../src/domain';

function solid(w: number, h: number, rgba: [number, number, number, number]): RgbaImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set(rgba, i * 4);
  return { width: w, height: h, data };
}
/** Pixel (x, y) of a raster: true = black. */
const dot = (r: { widthBytes: number; data: Uint8Array }, x: number, y: number): boolean =>
  (r.data[y * r.widthBytes + (x >> 3)]! & (0x80 >> (x & 7))) !== 0;
const blackCount = (r: { widthBytes: number; heightDots: number; data: Uint8Array }, w: number): number => {
  let n = 0;
  for (let y = 0; y < r.heightDots; y++) for (let x = 0; x < w; x++) if (dot(r, x, y)) n++;
  return n;
};

describe('paper width', () => {
  it('58 mm is 384 dots and 80 mm is 576', () => {
    expect(DOTS_58MM).toBe(384);
    expect(DOTS_80MM).toBe(576);
    expect(paperDots(32)).toBe(384);
    expect(paperDots(48)).toBe(576);
  });
});

describe('toGray', () => {
  it('maps black, white and a mid colour', () => {
    const g = toGray({ width: 3, height: 1, data: [0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 255] });
    expect([...g]).toEqual([0, 255, 76]); // red = 0.299 * 255
  });
  it('treats a transparent pixel as white paper, a half-transparent black as grey', () => {
    expect([...toGray({ width: 2, height: 1, data: [0, 0, 0, 0, 0, 0, 0, 128] })]).toEqual([255, 127]);
  });
  it('rejects a bad size', () => {
    expect(() => toGray({ width: 2, height: 2, data: [0, 0, 0, 255] })).toThrow(RangeError);
    expect(() => toGray({ width: 0, height: 1, data: [] })).toThrow(RangeError);
  });
});

describe('resizeGray', () => {
  it('averages the covered pixels', () => {
    const g = Uint8Array.from([0, 100, 200, 100]);
    expect([...resizeGray(g, 2, 2, 1, 1)]).toEqual([100]);
  });
  it('returns the same pixels when the size is unchanged', () => {
    const g = Uint8Array.from([1, 2, 3, 4]);
    expect(resizeGray(g, 2, 2, 2, 2)).toBe(g);
  });
});

describe('ditherFloydSteinberg', () => {
  it('white stays white and black stays black', () => {
    expect([...ditherFloydSteinberg(new Uint8Array(16).fill(255), 4, 4)]).toEqual(new Array(16).fill(0));
    expect([...ditherFloydSteinberg(new Uint8Array(16).fill(0), 4, 4)]).toEqual(new Array(16).fill(1));
  });
  it('mid grey becomes about half black dots, not all one colour', () => {
    const bits = ditherFloydSteinberg(new Uint8Array(32 * 32).fill(128), 32, 32);
    const black = bits.reduce((a, b) => a + b, 0);
    expect(black).toBeGreaterThan(32 * 32 * 0.4);
    expect(black).toBeLessThan(32 * 32 * 0.6);
  });
  it('a light grey has fewer black dots than a dark grey', () => {
    const count = (v: number) => ditherFloydSteinberg(new Uint8Array(32 * 32).fill(v), 32, 32).reduce((a, b) => a + b, 0);
    expect(count(200)).toBeLessThan(count(60));
  });
  it('is deterministic', () => {
    const g = Uint8Array.from({ length: 64 }, (_, i) => (i * 37) % 256);
    expect([...ditherFloydSteinberg(g, 8, 8)]).toEqual([...ditherFloydSteinberg(g, 8, 8)]);
  });
});

describe('packRaster', () => {
  it('puts the leftmost dot in the top bit and pads each row to whole bytes', () => {
    const bits = Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0, 1, /* row 2 */ 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const r = packRaster(bits, 9, 2);
    expect(r.widthBytes).toBe(2);
    expect(r.heightDots).toBe(2);
    expect([...r.data]).toEqual([0b10000000, 0b10000000, 0, 0]);
  });
});

describe('logoToRaster', () => {
  it('a black picture narrower than the paper keeps its size (never enlarged)', () => {
    const r = logoToRaster(solid(16, 8, [0, 0, 0, 255]), DOTS_58MM);
    expect(r.widthBytes).toBe(2);
    expect(r.heightDots).toBe(8);
    expect(blackCount(r, 16)).toBe(16 * 8);
  });
  it('a wide picture is scaled down to the paper width, keeping the ratio', () => {
    const r58 = logoToRaster(solid(1152, 288, [0, 0, 0, 255]), DOTS_58MM);
    expect(r58.widthBytes).toBe(48); // 384 dots
    expect(r58.heightDots).toBe(96); // 288 * 384 / 1152
    const r80 = logoToRaster(solid(1152, 288, [0, 0, 0, 255]), DOTS_80MM);
    expect(r80.widthBytes).toBe(72);
    expect(r80.heightDots).toBe(144);
  });
  it('a tall picture is limited in height', () => {
    const r = logoToRaster(solid(100, 1000, [0, 0, 0, 255]), DOTS_80MM);
    expect(r.heightDots).toBe(MAX_LOGO_HEIGHT_DOTS);
    expect(r.widthBytes * 8).toBeLessThanOrEqual(24);
  });
  it('a white or transparent picture prints nothing', () => {
    expect(blackCount(logoToRaster(solid(40, 40, [255, 255, 255, 255]), DOTS_58MM), 40)).toBe(0);
    expect(blackCount(logoToRaster(solid(40, 40, [10, 20, 30, 0]), DOTS_58MM), 40)).toBe(0);
  });
  it('a left-black right-white picture stays that way', () => {
    const data = new Uint8ClampedArray(16 * 4 * 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 16; x++) data.set(x < 8 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * 16 + x) * 4);
    const r = logoToRaster({ width: 16, height: 4, data }, DOTS_58MM);
    expect([...r.data]).toEqual([0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00]);
  });
  it('rejects a paper narrower than a byte', () => {
    expect(() => logoToRaster(solid(8, 8, [0, 0, 0, 255]), 4)).toThrow(RangeError);
  });
});

describe('encodeRaster (GS v 0)', () => {
  it('writes the header and the data for one band', () => {
    const r = { widthBytes: 2, heightDots: 3, data: Uint8Array.from([1, 2, 3, 4, 5, 6]) };
    expect(encodeRaster(r)).toEqual([0x1d, 0x76, 0x30, 0x00, 2, 0, 3, 0, 1, 2, 3, 4, 5, 6]);
  });
  it('splits a tall picture into bands of at most 128 rows', () => {
    const rows = RASTER_BAND_ROWS + 22;
    const r = { widthBytes: 1, heightDots: rows, data: new Uint8Array(rows).fill(0xaa) };
    const out = encodeRaster(r);
    expect(out.slice(0, 8)).toEqual([0x1d, 0x76, 0x30, 0x00, 1, 0, RASTER_BAND_ROWS, 0]);
    const second = 8 + RASTER_BAND_ROWS;
    expect(out.slice(second, second + 8)).toEqual([0x1d, 0x76, 0x30, 0x00, 1, 0, 22, 0]);
    expect(out.length).toBe(8 + RASTER_BAND_ROWS + 8 + 22);
  });
  it('rejects data that does not match the size', () => {
    expect(() => encodeRaster({ widthBytes: 2, heightDots: 2, data: new Uint8Array(3) })).toThrow(RangeError);
  });
});

describe('rasterFromGray', () => {
  it('thresholds at 128', () => {
    const r = rasterFromGray(Uint8Array.from([0, 127, 128, 255]), 4, 1);
    expect(r.data[0]).toBe(0b11000000);
  });
});
