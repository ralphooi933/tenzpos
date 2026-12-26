import { describe, expect, it } from 'vitest';
import { extOf, fitWithin } from '../../../src/backoffice/ui/components/imageResize';

describe('fitWithin', () => {
  it('leaves an image that already fits', () => {
    expect(fitWithin(800, 500)).toEqual({ w: 800, h: 500 });
  });
  it('shrinks to 950 wide, keeping the shape', () => {
    expect(fitWithin(1900, 1000)).toEqual({ w: 950, h: 500 });
  });
  it('shrinks to 600 high when height is the limit', () => {
    expect(fitWithin(1000, 1200)).toEqual({ w: 500, h: 600 });
  });
});

describe('extOf', () => {
  it('maps a type to a file extension', () => {
    expect([extOf('image/png'), extOf('image/webp'), extOf('image/jpeg')]).toEqual(['png', 'webp', 'jpg']);
  });
});
