/*
 * Makes a photo of a supplier bill small and checks that it can be read, on the device and offline. The picture is cut to the
 * page (a tilted page is pulled upright when its corners are clear), its contrast raised, and saved as a JPEG under 500 KB without going below a readable size. The checks are simple
 * measurements (light, glare, sharpness, how much of the frame the page fills). Reading the text on it is a later step on the
 * prepared picture (readText.ts).
 */
import { findTilt, straighten, uprightSize, type Corners } from './pageShape';

export const MAX_PHOTO_BYTES = 500_000;
export const MAX_PDF_BYTES = 1_000_000;
const LONG_EDGE = 1600;
/** Below this the small print of an invoice is lost. */
const FLOOR_EDGE = 1200;

export interface Gray { data: Uint8Array; width: number; height: number }

export interface Box { x: number; y: number; width: number; height: number }

export interface PreparedPhoto {
  mime: 'image/jpeg' | 'application/pdf';
  /** Base64, without a data: prefix. */
  data: string;
  quality: 'good' | 'unclear' | 'pdf';
  problem: string;
}

/** Luminance of RGBA pixels. */
export function toGray(rgba: Uint8ClampedArray, width: number, height: number): Gray {
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = (rgba[i * 4]! * 299 + rgba[i * 4 + 1]! * 587 + rgba[i * 4 + 2]! * 114) / 1000;
  return { data, width, height };
}

function histogram(g: Gray): Uint32Array {
  const h = new Uint32Array(256);
  for (const v of g.data) h[v]! += 1;
  return h;
}

/** The value below which the given share of the pixels lies. */
export function percentile(g: Gray, share: number): number {
  const h = histogram(g);
  let left = g.data.length * share;
  for (let v = 0; v < 256; v += 1) {
    left -= h[v]!;
    if (left <= 0) return v;
  }
  return 255;
}

/** The threshold that best splits dark from bright (Otsu). */
function split(g: Gray): { at: number; gap: number } {
  const h = histogram(g);
  const total = g.data.length;
  let sum = 0;
  for (let v = 0; v < 256; v += 1) sum += v * h[v]!;
  let below = 0;
  let sumBelow = 0;
  let best = 0;
  let at = 127;
  let gap = 0;
  for (let v = 0; v < 256; v += 1) {
    below += h[v]!;
    sumBelow += v * h[v]!;
    const above = total - below;
    if (!below || !above) continue;
    const low = sumBelow / below;
    const high = (sum - sumBelow) / above;
    const score = below * above * (low - high) ** 2;
    if (score > best) {
      best = score;
      at = v;
      gap = high - low;
    }
  }
  return { at, gap };
}

/** A tilted page's corners, or null when it is upright or not clear. */
export function findCorners(g: Gray): Corners | null {
  const { at, gap } = split(g);
  return gap < 60 ? null : findTilt(g, at);
}

/** The page: the bright part on a darker background. The whole picture when there is no clear background. */
export function findPage(g: Gray): Box {
  const whole = { x: 0, y: 0, width: g.width, height: g.height };
  const { at, gap } = split(g);
  if (gap < 60) return whole;
  const cols = new Uint32Array(g.width);
  const rows = new Uint32Array(g.height);
  for (let y = 0; y < g.height; y += 1) {
    for (let x = 0; x < g.width; x += 1) {
      if (g.data[y * g.width + x]! > at) {
        cols[x]! += 1;
        rows[y]! += 1;
      }
    }
  }
  const span = (counts: Uint32Array): [number, number] => {
    const need = Math.max(...counts) * 0.5;
    let from = 0;
    let to = counts.length - 1;
    while (from < to && counts[from]! < need) from += 1;
    while (to > from && counts[to]! < need) to -= 1;
    return [from, to - from + 1];
  };
  const [x, width] = span(cols);
  const [y, height] = span(rows);
  // Too small to be a page someone meant to photograph: more likely a dark sheet with a light spot.
  return width * height < g.width * g.height * 0.05 ? whole : { x, y, width, height };
}

/** Variance of the Laplacian: how much fine detail there is. Blurred pictures have little. */
export function sharpness(g: Gray, box: Box): number {
  let n = 0;
  let sum = 0;
  let sq = 0;
  for (let y = box.y + 1; y < box.y + box.height - 1; y += 1) {
    for (let x = box.x + 1; x < box.x + box.width - 1; x += 1) {
      const i = y * g.width + x;
      const v = 4 * g.data[i]! - g.data[i - 1]! - g.data[i + 1]! - g.data[i - g.width]! - g.data[i + g.width]!;
      n += 1;
      sum += v;
      sq += v * v;
    }
  }
  return n ? sq / n - (sum / n) ** 2 : 0;
}

function crop(g: Gray, b: Box): Gray {
  const data = new Uint8Array(b.width * b.height);
  for (let y = 0; y < b.height; y += 1) data.set(g.data.subarray((b.y + y) * g.width + b.x, (b.y + y) * g.width + b.x + b.width), y * b.width);
  return { data, width: b.width, height: b.height };
}

/** 'Good', or what is wrong in plain words. `g` is the picture as taken, about 1000 pixels on its long side. */
export function checkPhoto(g: Gray): { ok: boolean; problem: string } {
  const box = findPage(g);
  const page = crop(g, box);
  const bad = (problem: string) => ({ ok: false, problem });
  if (box.width * box.height < g.width * g.height * 0.35) return bad('The page is too small in the picture. Move closer.');
  const middle = percentile(page, 0.5);
  if (percentile(page, 0.9) < 90) return bad('Too dark. Find more light and take it again.');
  const blown = histogram(page).subarray(252).reduce((a, v) => a + v, 0) / page.data.length;
  if (blown > 0.06 && blown < 0.6 && middle < 225) return bad('Glare or flash reflection. Tilt the page or switch the flash off.');
  if (percentile(page, 0.02) > 190) return bad('Too bright or faded: the writing does not show. Take it again with less light.');
  if (sharpness(g, box) < 60) return bad('Blurry. Hold still and take it again.');
  return { ok: true, problem: '' };
}

/** Stretches the contrast (and makes grey when asked), in place. */
export function enhance(rgba: Uint8ClampedArray, width: number, height: number, grey: boolean): void {
  const g = toGray(rgba, width, height);
  const low = Math.min(percentile(g, 0.01), 110);
  const high = Math.max(percentile(g, 0.95), 150);
  const scale = 255 / (high - low);
  for (let i = 0; i < g.data.length; i += 1) {
    for (let c = 0; c < 3; c += 1) rgba[i * 4 + c] = ((grey ? g.data[i]! : rgba[i * 4 + c]!) - low) * scale;
  }
}

/** The settings to try, best first: quality falls before the size does, and the size never under the floor. */
export const ENCODE_STEPS: ReadonlyArray<{ edge: number; quality: number; grey: boolean }> = [
  ...[0.85, 0.75, 0.65, 0.55].map((quality) => ({ edge: LONG_EDGE, quality, grey: false })),
  ...[0.65, 0.55, 0.45].map((quality) => ({ edge: LONG_EDGE, quality, grey: true })),
  ...[0.55, 0.45].map((quality) => ({ edge: (LONG_EDGE + FLOOR_EDGE) / 2, quality, grey: true })),
  ...[0.55, 0.45].map((quality) => ({ edge: FLOOR_EDGE, quality, grey: true })),
];

export async function shrink(encode: (step: (typeof ENCODE_STEPS)[number]) => Promise<Blob>): Promise<Blob> {
  for (const step of ENCODE_STEPS) {
    const blob = await encode(step);
    if (blob.size <= MAX_PHOTO_BYTES) return blob;
  }
  throw new Error('This picture could not be made small enough. Take it again, closer to the page.');
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The tilted page drawn upright on a canvas of its own, from no more pixels than are needed. */
function upright(source: ImageBitmap, corners: Corners): HTMLCanvasElement {
  const full = uprightSize(corners, Infinity);
  const k = Math.min(1, LONG_EDGE / Math.max(full.width, full.height));
  const from = draw(source, { x: 0, y: 0, width: source.width, height: source.height }, Math.max(source.width, source.height) * k);
  const sx = from.canvas.width / source.width;
  const sy = from.canvas.height / source.height;
  const small = corners.map((p) => ({ x: p.x * sx, y: p.y * sy })) as Corners;
  const size = uprightSize(small, LONG_EDGE);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This device cannot prepare pictures');
  const pixels = ctx.createImageData(size.width, size.height);
  pixels.data.set(straighten(from.ctx.getImageData(0, 0, from.canvas.width, from.canvas.height).data,
    from.canvas.width, from.canvas.height, small, size.width, size.height));
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}

function draw(source: ImageBitmap | HTMLCanvasElement, box: Box, edge: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  // Never enlarged: a small picture stays as it is.
  const k = Math.min(1, edge / Math.max(box.width, box.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(box.width * k));
  canvas.height = Math.max(1, Math.round(box.height * k));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('This device cannot prepare pictures');
  ctx.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, canvas.width, canvas.height);
  return { canvas, ctx };
}

/** A chosen file (a photo or a PDF) ready to be kept. */
export async function preparePhoto(file: File): Promise<PreparedPhoto> {
  if (file.type === 'application/pdf') {
    if (file.size > MAX_PDF_BYTES) throw new Error('That PDF is over 1 MB. Take a photo of the pages instead.');
    return { mime: 'application/pdf', data: await base64(file), quality: 'pdf', problem: '' };
  }
  if (!file.type.startsWith('image/')) throw new Error('Choose a photo or a PDF.');
  const source = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => {
    throw new Error('That picture cannot be opened. Take it again, or choose another file.');
  });
  try {
    const whole = { x: 0, y: 0, width: source.width, height: source.height };
    const small = draw(source, whole, 1000);
    const gray = toGray(small.ctx.getImageData(0, 0, small.canvas.width, small.canvas.height).data, small.canvas.width, small.canvas.height);
    const verdict = checkPhoto(gray);
    const found = findPage(gray);
    const k = source.width / small.canvas.width;
    // A little margin, so an edge of the writing is never cut off.
    const margin = Math.round(source.width * 0.01);
    const x = Math.max(0, Math.round(found.x * k) - margin);
    const y = Math.max(0, Math.round(found.y * k) - margin);
    let page = { x, y, width: Math.min(source.width - x, Math.round(found.width * k) + margin * 2), height: Math.min(source.height - y, Math.round(found.height * k) + margin * 2) };
    let picture: ImageBitmap | HTMLCanvasElement = source;
    const corners = findCorners(gray);
    if (corners) {
      picture = upright(source, corners.map((c) => ({ x: c.x * k, y: c.y * k })) as Corners);
      page = { x: 0, y: 0, width: picture.width, height: picture.height };
    }
    const blob = await shrink((step) => {
      const { canvas, ctx } = draw(picture, page, step.edge);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      enhance(pixels.data, canvas.width, canvas.height, step.grey);
      ctx.putImageData(pixels, 0, 0);
      return new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('This device cannot prepare pictures'))), 'image/jpeg', step.quality));
    });
    return { mime: 'image/jpeg', data: await base64(blob), quality: verdict.ok ? 'good' : 'unclear', problem: verdict.problem };
  } finally {
    source.close();
  }
}

export interface PhotoUsage {
  used: number;
  limit: number | null;
  /** On a device (Solo) only: what the kept pictures take, and the most they may. */
  bytes?: number;
  maxBytes?: number;
}

export const PHOTO_ROOM_HELP = 'To make room, open Back office, Bookkeeping, For your accountant: save a copy of old photos, then remove them.';

const mb = (n: number): string => `${Math.round(n / 1_048_576)} MB`;

/** 80% and 100% of what may be kept (by size on a device, by number a year on a server); null where neither is near. */
export function usageWarning(u: PhotoUsage): string | null {
  if (u.maxBytes !== undefined && u.bytes !== undefined) {
    // A full-size page is up to half a megabyte, a PDF one.
    if (u.bytes + MAX_PDF_BYTES > u.maxBytes) return `The space for photos on this device is full. Bills and expenses can still be saved without a photo. ${PHOTO_ROOM_HELP}`;
    if (u.bytes >= u.maxBytes * 0.8) return `Photos use ${mb(u.bytes)} of the ${mb(u.maxBytes)} they may on this device. ${PHOTO_ROOM_HELP}`;
  }
  if (u.limit === null) return null;
  if (u.used >= u.limit) return `You have used all ${u.limit} photos for this year. Bills can still be recorded without a photo.`;
  if (u.used >= u.limit * 0.8) return `You have used ${u.used} of ${u.limit} photos for this year.`;
  return null;
}
