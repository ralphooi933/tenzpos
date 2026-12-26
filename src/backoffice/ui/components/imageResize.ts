export const PHOTO_MAX_W = 950;
export const PHOTO_MAX_H = 600;

/** The size that fits inside max, keeping the shape. Never enlarges. */
export function fitWithin(w: number, h: number, maxW = PHOTO_MAX_W, maxH = PHOTO_MAX_H): { w: number; h: number } {
  const scale = Math.min(1, maxW / w, maxH / h);
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

export function extOf(type: string): string {
  return type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
}

/**
 * The file shrunk to fit 950x600 through a canvas when it is larger, else the file itself.
 * If the browser cannot decode or draw it, the original is returned (it is already <= 2 MB).
 */
export async function resizeImage(file: Blob, maxW = PHOTO_MAX_W, maxH = PHOTO_MAX_H): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file);
    const { w, h } = fitWithin(bmp.width, bmp.height, maxW, maxH);
    if (w === bmp.width && h === bmp.height) return file;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bmp, 0, 0, w, h);
    const type = file.type === 'image/png' || file.type === 'image/webp' ? file.type : 'image/jpeg';
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9));
    return out ?? file;
  } catch {
    return file;
  }
}

/** A data: URL of the blob (the demo's stand-in for storage). */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read the image'));
    r.readAsDataURL(blob);
  });
}

/**
 * The image as a PNG that fits inside maxW x maxH (never enlarged), drawn through a canvas. A receipt logo is always uploaded in
 * this form, whatever the file was (JPG, WEBP, PNG), so the printer path handles one format. Throws when the browser cannot
 * read or draw the image.
 */
export async function toPngBlob(file: Blob, maxW: number, maxH: number): Promise<Blob> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error('Could not read the image');
  }
  const { w, h } = fitWithin(bmp.width, bmp.height, maxW, maxH);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not convert the image');
  ctx.fillStyle = '#fff'; // a transparent logo prints on white paper
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!out) throw new Error('Could not convert the image');
  return out;
}
