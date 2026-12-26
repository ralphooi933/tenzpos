import { describe, expect, it } from 'vitest';
import { findCorners } from '../../src/shared/billPhoto';
import { straighten, uprightSize, type Corners } from '../../src/shared/pageShape';

const W = 400;
const H = 600;
type Point = { x: number; y: number };

const inside = (quad: Point[], x: number, y: number) =>
  quad.every((a, i) => {
    const b = quad[(i + 1) % quad.length]!;
    return (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) >= 0;
  });

/** A dark table with a light sheet on it, with lines of dark writing. */
function picture(quad: Point[]) {
  const data = new Uint8Array(W * H).fill(40);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) if (inside(quad, x, y)) data[y * W + x] = y % 30 < 4 && x % 7 < 4 ? 30 : 220;
  }
  return { data, width: W, height: H };
}

/** A 260 by 440 sheet turned by `degrees` about the middle. */
const turned = (degrees: number, w = 260, h = 440): Corners => {
  const r = (degrees * Math.PI) / 180;
  return ([[-w, -h], [w, -h], [w, h], [-w, h]] as const).map(([x, y]) => ({
    x: Math.round(W / 2 + (x * Math.cos(r) - y * Math.sin(r)) / 2),
    y: Math.round(H / 2 + (x * Math.sin(r) + y * Math.cos(r)) / 2),
  })) as Corners;
};

describe('a tilted page', () => {
  it.each([8, -12, 20])('is found, turned %i degrees', (degrees) => {
    const want = turned(degrees);
    const got = findCorners(picture(want))!;
    expect(got).not.toBeNull();
    got.forEach((p, i) => expect(Math.hypot(p.x - want[i]!.x, p.y - want[i]!.y)).toBeLessThan(5));
  });

  it('is left alone when upright, cut off by the frame, not four-sided, or too turned to trust', () => {
    expect(findCorners(picture(turned(0)))).toBeNull();
    expect(findCorners(picture(turned(10, 420, 640)))).toBeNull();
    expect(findCorners(picture(turned(40, 200, 400)))).toBeNull();
    const triangle = [{ x: 200, y: 40 }, { x: 370, y: 520 }, { x: 30, y: 520 }];
    expect(findCorners(picture(triangle))).toBeNull();
    const notched = picture(turned(8));
    for (let y = 100; y < 300; y += 1) for (let x = 150; x < 400; x += 1) notched.data[y * W + x] = 40;
    expect(findCorners(notched)).toBeNull();
    expect(findCorners({ data: new Uint8Array(W * H).fill(200), width: W, height: H })).toBeNull();
  });

  it('is drawn upright, its corners going to the corners', () => {
    // A picture whose red is its x and green its y, so each output pixel says where it came from.
    const rgba = new Uint8ClampedArray(200 * 200 * 4);
    for (let i = 0; i < 200 * 200; i += 1) rgba.set([i % 200, Math.floor(i / 200), 0, 255], i * 4);
    const corners: Corners = [{ x: 30, y: 10 }, { x: 180, y: 40 }, { x: 150, y: 190 }, { x: 10, y: 160 }];
    const size = uprightSize(corners, 1600);
    expect(size).toEqual({ width: 153, height: 153 });
    const out = straighten(rgba, 200, 200, corners, size.width, size.height);
    const at = (u: number, v: number) => [out[(v * size.width + u) * 4], out[(v * size.width + u) * 4 + 1]];
    expect([at(0, 0), at(152, 0), at(152, 152), at(0, 152)]).toEqual(corners.map((c) => [c.x, c.y]));
    expect(uprightSize(corners, 100).width).toBe(100);
  });
});
