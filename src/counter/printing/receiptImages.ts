import { logoToRaster, paperDots, type ReceiptRow, type RasterImage } from '../../domain';

/*
 * The pictures on a receipt, drawn on the tablet: the shop logo (an image URL from the product-photos bucket, converted by
 * src/domain/logo.ts). Text in other languages is drawn by textImages.ts. Everything
 * here fails soft: a picture that cannot be fetched or drawn is left out and the receipt still prints.
 */

const logoCache = new Map<string, Promise<RasterImage | null>>();

/** The most a logo may be (about 4000 by 4000). */
const MAX_PIXELS = 16_000_000;

/** Width and height a PNG, JPEG or WebP file says it has; null for anything else. */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  const be = (at: number, n: number) => b.subarray(at, at + n).reduce((a, x) => a * 256 + x, 0);
  const le = (at: number, n: number) => b.subarray(at, at + n).reduceRight((a, x) => a * 256 + x, 0);
  const text = (at: number) => String.fromCharCode(...b.subarray(at, at + 4));
  if (b.length >= 24 && text(1).startsWith('PNG')) return { width: be(16, 4), height: be(20, 4) };
  if (b.length >= 30 && text(0) === 'RIFF' && text(8) === 'WEBP') {
    const kind = text(12);
    if (kind === 'VP8 ') return { width: le(26, 2) & 0x3fff, height: le(28, 2) & 0x3fff };
    if (kind === 'VP8L') return { width: (le(21, 4) & 0x3fff) + 1, height: (Math.floor(le(21, 4) / 0x4000) & 0x3fff) + 1 };
    return kind === 'VP8X' ? { width: le(24, 3) + 1, height: le(27, 3) + 1 } : null;
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let at = 2; at + 9 < b.length; ) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    if (marker === 0xff) at += 1;
    // A start of frame (not the Huffman, arithmetic or JPEG-extension tables that share its range).
    else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: be(at + 7, 2), height: be(at + 5, 2) };
    } else at += marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9) ? 2 : 2 + be(at + 2, 2);
  }
  return null;
}

/** Decodes an image into RGBA pixels using the browser's canvas. Null where there is no canvas (tests). */
async function decodeImage(blob: Blob): Promise<{ width: number; height: number; data: Uint8ClampedArray } | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  // Read from the header, before anything is unpacked: a small file can claim a picture too big for the tablet's memory.
  const size = imageSize(new Uint8Array(await blob.arrayBuffer()));
  if (!size || size.width * size.height > MAX_PIXELS) return null;
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, bmp.width, bmp.height);
  g.drawImage(bmp, 0, 0);
  const img = g.getImageData(0, 0, bmp.width, bmp.height);
  return { width: img.width, height: img.height, data: img.data };
}

/** The logo as a printer raster for this paper width; null when it cannot be had. Cached for the session. */
export function loadLogoRaster(url: string, receiptWidth: 32 | 48, fetchFn: typeof fetch = fetch): Promise<RasterImage | null> {
  const key = `${receiptWidth}:${url}`;
  let p = logoCache.get(key);
  if (!p) {
    p = (async () => {
      try {
        const res = await fetchFn(url);
        if (!res.ok) return null;
        const rgba = await decodeImage(await res.blob());
        return rgba ? logoToRaster(rgba, paperDots(receiptWidth)) : null;
      } catch {
        return null;
      }
    })();
    // A failure is not remembered: the next receipt tries again.
    void p.then((r) => {
      if (r === null) logoCache.delete(key);
    });
    logoCache.set(key, p);
  }
  return p;
}

/** Fills in the logo row of a receipt. Without a logo the row stays as it is, and the printer skips it. */
export async function attachReceiptPictures(
  rows: ReceiptRow[],
  o: { receiptWidth: 32 | 48; logoUrl: string | null | undefined; fetchFn?: typeof fetch },
): Promise<ReceiptRow[]> {
  const logo = o.logoUrl && rows.some((r) => r.kind === 'logo') ? await loadLogoRaster(o.logoUrl, o.receiptWidth, o.fetchFn) : null;
  return rows.map((r) => (r.kind === 'logo' && logo ? { ...r, raster: logo } : r));
}
