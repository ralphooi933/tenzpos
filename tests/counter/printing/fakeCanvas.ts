import type { CanvasFactory } from '../../../src/counter/printing/textImages';

/** A canvas that remembers what was drawn on it; its pixels are all white. */
export function fakeCanvas() {
  const texts: Array<{ text: string; x: number; align: string; maxWidth: number; font: string }> = [];
  const make: CanvasFactory = () => {
    const g = {
      fillStyle: '',
      font: '',
      textAlign: 'left' as CanvasTextAlign,
      textBaseline: 'alphabetic' as CanvasTextBaseline,
      fillRect() {},
      fillText(text: string, x: number, _y: number, maxWidth?: number) {
        texts.push({ text, x, align: g.textAlign, maxWidth: maxWidth ?? 0, font: g.font });
      },
      getImageData: (_x: number, _y: number, w: number, h: number) =>
        ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) }) as ImageData,
    };
    return { width: 0, height: 0, getContext: () => g };
  };
  return { make, texts };
}
