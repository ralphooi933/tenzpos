import type { RasterImage } from './receipt';

/*
 * Receipt logo: a picture (already decoded to RGBA pixels by the caller) turned into the 1-bit raster an ESC/POS
 * printer takes. Pure, so it is tested without a browser: grey -> area-average resize -> Floyd-Steinberg dither -> pack.
 */

/** Printable dots across: 58 mm paper (32 characters) is 384 dots, 80 mm paper (48 characters) is 576. */
export const DOTS_58MM = 384;
export const DOTS_80MM = 576;

/** The tallest logo printed, in dots (about 25 mm), so a tall picture cannot eat the roll. */
export const MAX_LOGO_HEIGHT_DOTS = 200;

/** Rows sent per GS v 0 command: cheap printers overflow their buffer on one tall image. */
export const RASTER_BAND_ROWS = 128;

export const paperDots = (receiptWidth: 32 | 48): number => (receiptWidth === 32 ? DOTS_58MM : DOTS_80MM);

/** Decoded picture pixels: RGBA, 4 bytes per pixel, row by row. */
export interface RgbaImage {
  width: number;
  height: number;
  data: ArrayLike<number>;
}

function checkImage(img: RgbaImage): void {
  if (!Number.isInteger(img.width) || !Number.isInteger(img.height) || img.width < 1 || img.height < 1) {
    throw new RangeError('Image needs a width and height of at least 1');
  }
  if (img.data.length !== img.width * img.height * 4) throw new RangeError('Image data does not match its size');
}

/** 0 (black) to 255 (white). A transparent pixel counts as white paper. Integer maths only, so every device agrees. */
export function toGray(img: RgbaImage): Uint8Array {
  checkImage(img);
  const out = new Uint8Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) {
    const r = img.data[i * 4]!;
    const g = img.data[i * 4 + 1]!;
    const b = img.data[i * 4 + 2]!;
    const a = img.data[i * 4 + 3]!;
    const lum = (r * 299 + g * 587 + b * 114) / 1000;
    out[i] = Math.round((lum * a + 255 * (255 - a)) / 255);
  }
  return out;
}

/** Shrinks (never enlarges) a grey picture to `width` x `height` by averaging the source pixels each target pixel covers. */
export function resizeGray(gray: Uint8Array, w: number, h: number, width: number, height: number): Uint8Array {
  if (width === w && height === h) return gray;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * h) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * w) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / width));
      let sum = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) (sum += gray[yy * w + xx]!), n++;
      out[y * width + x] = Math.round(sum / n);
    }
  }
  return out;
}

/** Floyd-Steinberg error diffusion to pure black and white. Returns 1 for a black dot, 0 for white. */
export function ditherFloydSteinberg(gray: Uint8Array, w: number, h: number): Uint8Array {
  const err = Int32Array.from(gray);
  const bits = new Uint8Array(w * h);
  const spread = (x: number, y: number, e: number, num: number): void => {
    if (x < 0 || x >= w || y >= h) return;
    err[y * w + x] = err[y * w + x]! + Math.trunc((e * num) / 16);
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const old = err[y * w + x]!;
      const white = old >= 128;
      bits[y * w + x] = white ? 0 : 1;
      const e = old - (white ? 255 : 0);
      spread(x + 1, y, e, 7);
      spread(x - 1, y + 1, e, 3);
      spread(x, y + 1, e, 5);
      spread(x + 1, y + 1, e, 1);
    }
  }
  return bits;
}

/** Packs dots (1 = black) 8 to a byte, leftmost dot in the top bit, each row padded with white to a whole byte. */
export function packRaster(bits: Uint8Array, w: number, h: number): RasterImage {
  const widthBytes = Math.ceil(w / 8);
  const data = new Uint8Array(widthBytes * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (bits[y * w + x]) data[y * widthBytes + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  }
  return { widthBytes, heightDots: h, data };
}

/**
 * The whole conversion: picture pixels to a printer raster that fits `maxWidthDots` across (never enlarged) and
 * MAX_LOGO_HEIGHT_DOTS down, with the aspect ratio kept. The result is `widthBytes * 8` dots wide; the printer centres it.
 */
export function logoToRaster(img: RgbaImage, maxWidthDots: number, maxHeightDots: number = MAX_LOGO_HEIGHT_DOTS): RasterImage {
  checkImage(img);
  if (!Number.isInteger(maxWidthDots) || maxWidthDots < 8) throw new RangeError('Paper width must be at least 8 dots');
  const scale = Math.min(1, maxWidthDots / img.width, maxHeightDots / img.height);
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));
  const gray = resizeGray(toGray(img), img.width, img.height, width, height);
  return packRaster(ditherFloydSteinberg(gray, width, height), width, height);
}

/** GS v 0 commands for a raster, in bands of at most `bandRows` rows (1D 76 30 00 xL xH yL yH data). */
export function encodeRaster(r: RasterImage, bandRows: number = RASTER_BAND_ROWS): number[] {
  if (r.data.length !== r.widthBytes * r.heightDots) throw new RangeError('Raster data does not match its size');
  if (r.widthBytes < 1 || r.widthBytes > 0xffff) throw new RangeError('Raster width is out of range');
  const out: number[] = [];
  for (let y = 0; y < r.heightDots; y += bandRows) {
    const rows = Math.min(bandRows, r.heightDots - y);
    out.push(0x1d, 0x76, 0x30, 0x00, r.widthBytes & 0xff, r.widthBytes >> 8, rows & 0xff, rows >> 8);
    for (let i = y * r.widthBytes; i < (y + rows) * r.widthBytes; i++) out.push(r.data[i]!);
  }
  return out;
}

/** A bitmap of one line of text, drawn by the tablet (Chinese the printer font lacks), packed the same way. */
export function rasterFromGray(gray: Uint8Array, w: number, h: number): RasterImage {
  if (gray.length !== w * h) throw new RangeError('Gray data does not match its size');
  const bits = new Uint8Array(w * h);
  for (let i = 0; i < bits.length; i++) bits[i] = gray[i]! < 128 ? 1 : 0;
  return packRaster(bits, w, h);
}
