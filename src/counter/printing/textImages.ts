import {
  createTextEncoder,
  needsImage,
  paperDots,
  rasterFromGray,
  toGray,
  toPrinterAscii,
  type PrintLanguage,
  type RasterImage,
  type Segment,
  type TextEncoderForPrinter,
} from '../../domain';

/*
 * Draws laid-out lines (domain/receiptText.ts) with a system font on a canvas, on the printer's own grid: 12 dots a column,
 * 384 dots across on 58 mm paper and 576 on 80 mm. One picture per line, sent through the raster command in bands.
 */

export const COLUMN_DOTS = 12;
export const LINE_DOTS = 30;
/** A 20px monospace character is 12 dots wide, one printer column. */
const FONT_PX = 20;

/** The part of a canvas this needs, so tests can stand in for it. */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: '2d'): Pick<
    CanvasRenderingContext2D,
    'fillRect' | 'fillText' | 'getImageData' | 'fillStyle' | 'font' | 'textAlign' | 'textBaseline'
  > | null;
}
export type CanvasFactory = () => CanvasLike | null;

export const domCanvas: CanvasFactory = () => (typeof document === 'undefined' ? null : document.createElement('canvas'));

/** One line as a picture the full width of the paper; `scale` 2 is double size. Null where there is no canvas. */
export function drawLine(segments: Segment[], o: { width: 32 | 48; bold?: boolean; scale?: 1 | 2 }, make: CanvasFactory = domCanvas): RasterImage | null {
  const scale = o.scale ?? 1;
  const dots = paperDots(o.width);
  const height = LINE_DOTS * scale;
  const column = COLUMN_DOTS * scale;
  const canvas = make();
  if (!canvas) return null;
  canvas.width = dots;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, dots, height);
  g.fillStyle = '#000';
  g.font = `${o.bold ? 'bold ' : ''}${FONT_PX * scale}px monospace`;
  g.textBaseline = 'middle';
  for (const s of segments) {
    g.textAlign = s.align;
    const x = s.align === 'left' ? s.col * column : s.align === 'right' ? dots : dots / 2;
    g.fillText(s.text, x, height / 2, s.maxCols * column);
  }
  const img = g.getImageData(0, 0, dots, height);
  return rasterFromGray(toGray({ width: dots, height, data: img.data }), dots, height);
}

type Drawable = { text: string; bold?: boolean; big?: boolean; kind?: string; plain?: boolean; raster?: RasterImage };

/**
 * The rows of one slip for the chosen language setting. `build` lays the slip out, with `encode` for text to be drawn.
 * A slip the printer's own font can show (and every slip under "Text only", or where nothing can draw) is built without it,
 * so it is byte for byte what it always was.
 */
export function rowsForLanguage<R extends Drawable>(
  build: (encode?: TextEncoderForPrinter['encode']) => R[],
  o: { language: PrintLanguage; width: 32 | 48; canvas?: CanvasFactory | undefined },
): R[] {
  if (o.language === 'text') return build();
  const encoder = createTextEncoder(toPrinterAscii);
  const rows = build(encoder.encode);
  const drawn = (r: R): boolean => !r.kind && !r.plain && (o.language === 'image' ? r.text.trim() !== '' : needsImage(r.text));
  if (!rows.some(drawn)) return build();
  try {
    const out: R[] = [];
    for (const r of rows) {
      if (!drawn(r)) {
        out.push(r);
        continue;
      }
      // A double-size row was laid out on half as many columns, each twice as wide.
      const scale = r.big ? 2 : 1;
      const raster = drawLine(encoder.segments(r.text, o.width / scale), { width: o.width, bold: r.bold === true, scale }, o.canvas);
      if (!raster) return build();
      out.push({ ...r, text: encoder.decode(r.text), raster });
    }
    return out;
  } catch (e) {
    console.warn('could not draw the text, printing plain text', e);
    return build();
  }
}
