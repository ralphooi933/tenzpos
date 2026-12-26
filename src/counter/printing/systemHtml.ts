/*
 * A slip as a plain HTML page for Android's print screen (office and home printers). It keeps the receipt's column layout in
 * a fixed-width font, so it is laid out by the same rows as the thermal slip. The browser's fonts draw every script, so
 * nothing is turned into a picture: text the thermal font could not show is placed on the same columns.
 */
import { needsImage, qrMatrix, type ReceiptRow, type TextEncoderForPrinter } from '../../domain';
import type { SheetSize } from './types';

export type SlipRow = Pick<ReceiptRow, 'text' | 'bold' | 'big' | 'kind' | 'qr'>;

// A roll's page height is a stand-in: the browser printing (native/webPrint.ts) sets it to the slip's own length.
const PAGE: Record<SheetSize, string> = { a4: 'A4', a5: 'A5', letter: 'letter', roll80: '80mm 297mm', roll58: '58mm 297mm' };

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function qrSvg(text: string): string {
  const m = text.trim() ? qrMatrix(text.trim()) : null;
  if (!m) return '';
  const size = m.length + 8;
  const path = m.flatMap((row, y) => row.map((on, x) => (on ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join('');
  return `<svg class="qr" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path d="${path}"/></svg>`;
}

function line(r: SlipRow, encoder: TextEncoderForPrinter, width: 32 | 48): string {
  const cls = `line${r.bold ? ' b' : ''}${r.big ? ' big' : ''}`;
  if (!needsImage(r.text)) return `<div class="${cls}">${escapeHtml(r.text) || '&nbsp;'}</div>`;
  // A double-size line was laid out on half as many columns.
  const parts = encoder.segments(r.text, width / (r.big ? 2 : 1)).map((s) => {
    const at =
      s.align === 'left' ? `left:${s.col}ch;max-width:${s.maxCols}ch` : s.align === 'right' ? 'right:0' : 'left:0;right:0;text-align:center';
    return `<span dir="auto" style="${at}">${escapeHtml(s.text)}</span>`;
  });
  return `<div class="${cls} cols">&nbsp;${parts.join('')}</div>`;
}

/** The page. `rows` were laid out with `encoder.encode` at `width` columns. */
export function slipHtml(
  rows: readonly SlipRow[],
  encoder: TextEncoderForPrinter,
  o: { width: 32 | 48; paper: SheetSize; title: string; logoUrl?: string | null | undefined },
): string {
  const body = rows.map((r) => {
    if (r.kind === 'logo') return o.logoUrl ? `<img class="logo" alt="" src="${escapeHtml(o.logoUrl)}">` : '';
    if (r.kind === 'qr') return qrSvg(r.qr ?? '');
    return line(r, encoder, o.width);
  });
  const roll = o.paper === 'roll80' || o.paper === 'roll58';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(o.title)}</title><style>
@page{size:${PAGE[o.paper]};margin:${roll ? '0' : '12mm'}}
body{margin:0;color:#000;background:#fff}
.slip{width:${o.width}ch;margin:0 auto;color:#000;font:${roll ? '7pt' : '10pt'}/1.35 monospace${roll ? ';padding:2mm 0' : ''}}
.line{white-space:pre;position:relative}
.b{font-weight:bold}
.big{font-size:200%}
.cols span{position:absolute;top:0;overflow:hidden;white-space:pre}
.logo{display:block;margin:0 auto 4px;max-width:60%;max-height:30mm}
.qr{display:block;margin:8px auto;width:30mm;height:30mm}
</style></head><body><div class="slip">${body.join('')}</div></body></html>`;
}
