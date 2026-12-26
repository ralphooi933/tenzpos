/*
 * Finds the four corners of a tilted page and pulls it upright, with plain arithmetic on the pixels. It only acts when the
 * bright area is clearly one four-sided sheet with all its corners in the picture; anything doubtful is left as it was, to be
 * cut out as an upright rectangle instead.
 */

export interface Point { x: number; y: number }
/** Top left, top right, bottom right, bottom left. */
export type Corners = [Point, Point, Point, Point];

interface Gray { data: Uint8Array; width: number; height: number }

const length = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** The corners of a tilted page whose pixels are brighter than `threshold`, or null. */
export function findTilt(g: Gray, threshold: number): Corners | null {
  const { width: w, height: h, data } = g;
  // The largest connected bright area.
  const seen = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let best = 0;
  let bestSize = 0;
  let id = 0;
  for (let start = 0; start < data.length; start += 1) {
    if (seen[start] || data[start]! <= threshold) continue;
    id += 1;
    seen[start] = id;
    stack[0] = start;
    let top = 1;
    let size = 0;
    while (top) {
      const i = stack[--top]!;
      size += 1;
      const x = i % w;
      for (const n of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (n >= 0 && n < data.length && !seen[n] && data[n]! > threshold) {
          seen[n] = id;
          stack[top++] = n;
        }
      }
    }
    if (size > bestSize) {
      best = id;
      bestSize = size;
    }
  }
  if (bestSize < w * h * 0.2) return null;

  // Its corners are the points furthest towards each diagonal. Its filled area counts the dark writing inside it too.
  const corners: Corners = [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }];
  const score = [-Infinity, -Infinity, -Infinity, -Infinity];
  let filled = 0;
  for (let y = 0; y < h; y += 1) {
    let first = -1;
    let last = -1;
    for (let x = 0; x < w; x += 1) {
      if (seen[y * w + x] !== best) continue;
      if (first < 0) first = x;
      last = x;
    }
    if (first < 0) continue;
    filled += last - first + 1;
    for (const x of [first, last]) {
      [-x - y, x - y, x + y, y - x].forEach((v, k) => {
        if (v > score[k]!) {
          score[k] = v;
          corners[k] = { x, y };
        }
      });
    }
  }
  const [tl, tr, br, bl] = corners;
  // A corner on the edge of the picture means part of the page is outside it.
  if (corners.some((p) => p.x <= 1 || p.y <= 1 || p.x >= w - 2 || p.y >= h - 2)) return null;
  const sides = [length(tl, tr), length(tr, br), length(br, bl), length(bl, tl)];
  if (Math.min(...sides) < Math.min(w, h) * 0.2) return null;
  if (Math.min(sides[0]!, sides[2]!) / Math.max(sides[0]!, sides[2]!) < 0.65) return null;
  if (Math.min(sides[1]!, sides[3]!) / Math.max(sides[1]!, sides[3]!) < 0.65) return null;
  // Four sides that describe the area: a torn, folded or odd shape does not.
  const area = Math.abs(corners.reduce((a, p, i) => {
    const q = corners[(i + 1) % 4]!;
    return a + p.x * q.y - q.x * p.y;
  }, 0)) / 2;
  if (filled / area < 0.93 || filled / area > 1.07) return null;
  // Every side must run along the page: just inside it is page nearly everywhere.
  const middle = { x: (tl.x + tr.x + br.x + bl.x) / 4, y: (tl.y + tr.y + br.y + bl.y) / 4 };
  for (let k = 0; k < 4; k += 1) {
    const a = corners[k]!;
    const b = corners[(k + 1) % 4]!;
    let on = 0;
    for (let s = 1; s < 20; s += 1) {
      const x = a.x + ((b.x - a.x) * s) / 20;
      const y = a.y + ((b.y - a.y) * s) / 20;
      const far = Math.hypot(middle.x - x, middle.y - y) || 1;
      const ix = Math.round(x + ((middle.x - x) * 4) / far);
      const iy = Math.round(y + ((middle.y - y) * 4) / far);
      if (seen[iy * w + ix] === best) on += 1;
    }
    if (on < 16) return null;
  }
  // Only worth doing for a real tilt, and only trusted for a modest one.
  const degrees = (dx: number, dy: number) => Math.abs((Math.atan2(dy, dx) * 180) / Math.PI);
  const tilt = Math.max(degrees(tr.x - tl.x, tr.y - tl.y), degrees(br.x - bl.x, br.y - bl.y),
    degrees(bl.y - tl.y, bl.x - tl.x), degrees(br.y - tr.y, br.x - tr.x));
  return tilt >= 1.5 && tilt <= 30 ? corners : null;
}

/** The size of the upright page, its long edge no more than `edge` and never larger than it was photographed. */
export function uprightSize([tl, tr, br, bl]: Corners, edge: number): { width: number; height: number } {
  const width = Math.max(length(tl, tr), length(bl, br));
  const height = Math.max(length(tl, bl), length(tr, br));
  const k = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** The mapping from the upright page back into the picture (a plane seen at an angle). */
function mapping(width: number, height: number, corners: Corners): number[] {
  const from = [[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]];
  const m: number[][] = [];
  from.forEach(([u, v], i) => {
    const { x, y } = corners[i]!;
    m.push([u!, v!, 1, 0, 0, 0, -u! * x, -v! * x, x]);
    m.push([0, 0, 0, u!, v!, 1, -u! * y, -v! * y, y]);
  });
  for (let c = 0; c < 8; c += 1) {
    let p = c;
    for (let r = c + 1; r < 8; r += 1) if (Math.abs(m[r]![c]!) > Math.abs(m[p]![c]!)) p = r;
    [m[c], m[p]] = [m[p]!, m[c]!];
    for (let r = 0; r < 8; r += 1) {
      if (r === c) continue;
      const f = m[r]![c]! / m[c]![c]!;
      for (let k = c; k < 9; k += 1) m[r]![k]! -= f * m[c]![k]!;
    }
  }
  return m.map((row, i) => row[8]! / row[i]!);
}

/** The page inside `corners` of an RGBA picture, drawn upright. */
export function straighten(rgba: Uint8ClampedArray, sourceWidth: number, sourceHeight: number, corners: Corners,
  width: number, height: number): Uint8ClampedArray {
  const [a, b, c, d, e, f, g, h] = mapping(width, height, corners) as [number, number, number, number, number, number, number, number];
  const out = new Uint8ClampedArray(width * height * 4);
  for (let v = 0; v < height; v += 1) {
    for (let u = 0; u < width; u += 1) {
      const q = g * u + h * v + 1;
      const x = Math.min(sourceWidth - 1, Math.max(0, (a * u + b * v + c) / q));
      const y = Math.min(sourceHeight - 1, Math.max(0, (d * u + e * v + f) / q));
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const y1 = Math.min(sourceHeight - 1, y0 + 1);
      const fx = x - x0;
      const fy = y - y0;
      const at = (v * width + u) * 4;
      for (let k = 0; k < 3; k += 1) {
        const top = rgba[(y0 * sourceWidth + x0) * 4 + k]! * (1 - fx) + rgba[(y0 * sourceWidth + x1) * 4 + k]! * fx;
        const bottom = rgba[(y1 * sourceWidth + x0) * 4 + k]! * (1 - fx) + rgba[(y1 * sourceWidth + x1) * 4 + k]! * fx;
        out[at + k] = top * (1 - fy) + bottom * fy;
      }
      out[at + 3] = 255;
    }
  }
  return out;
}
