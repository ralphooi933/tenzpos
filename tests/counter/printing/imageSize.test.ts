import { describe, expect, it, vi } from 'vitest';
import { imageSize, loadLogoRaster } from '../../../src/counter/printing/receiptImages';

const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

describe('the logo\'s size', () => {
  it('is read from a PNG or JPEG header', () => {
    expect(imageSize(png(384, 120))).toEqual({ width: 384, height: 120 });
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 100, 0, 200, 3]))).toEqual({ width: 200, height: 100 });
    expect(imageSize(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it('a picture too big to unpack is left off the receipt without being decoded', async () => {
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    const fetchFn = vi.fn(async () => new Response(png(30_000, 30_000))) as unknown as typeof fetch;
    expect(await loadLogoRaster('https://x/big.png', 48, fetchFn)).toBeNull();
    expect(decode).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
