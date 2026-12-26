import { describe, it, expect } from 'vitest';
import { RASTER_BAND_ROWS, encodeKitchenTicket, encodeReceipt, formatKitchenRows, receiptRowsForPrinter, type KitchenSlip, type ReceiptInput } from '../../../src/domain';
import { rowsForLanguage } from '../../../src/counter/printing/textImages';
import { loadPrintLanguage, savePrintLanguage } from '../../../src/counter/printing/language';
import { testDeps } from '../helpers';
import { fakeCanvas } from './fakeCanvas';

const receipt = (name: string): ReceiptInput => ({
  businessName: 'Demo', ssmNo: '', address: '', phone: '', sstNo: null, footerMessage: 'Thanks', receiptNo: 'T1-1',
  createdAt: '2026-11-20T04:00:00.000Z', staffName: 'Aina', paymentMethod: 'cash',
  lines: [{ name, qty: 2, grossSen: 900, discountSen: 0 }],
  subtotalSen: 900, discountSen: 0, sstSen: 0, roundingAdjustmentSen: 0, totalSen: 900, tenderedSen: 1000, changeSen: 100, isReprint: false,
});

/** The height and width of every GS v 0 band in the bytes. */
function bands(b: Uint8Array): Array<{ widthBytes: number; rows: number }> {
  const out: Array<{ widthBytes: number; rows: number }> = [];
  for (let i = 0; i + 7 < b.length; i++) {
    if (b[i] !== 0x1d || b[i + 1] !== 0x76 || b[i + 2] !== 0x30) continue;
    const widthBytes = b[i + 4]! + 256 * b[i + 5]!;
    const rows = b[i + 6]! + 256 * b[i + 7]!;
    out.push({ widthBytes, rows });
    i += 7 + widthBytes * rows;
  }
  return out;
}

const build = (name: string, w: 32 | 48) => (encode?: (s: string) => string) => receiptRowsForPrinter(receipt(name), w, encode);
const print = (rows: ReturnType<typeof receiptRowsForPrinter>, width: 32 | 48) => encodeReceipt(rows, { width, cut: 'full' });

describe('rowsForLanguage', () => {
  it('Auto: only the lines that need it are pictures, at the paper width', () => {
    for (const [width, widthBytes] of [[32, 48], [48, 72]] as const) {
      const canvas = fakeCanvas();
      const rows = rowsForLanguage(build('红豆面包', width), { language: 'auto', width, canvas: canvas.make });
      expect(rows.filter((r) => r.raster)).toHaveLength(1);
      expect(bands(print(rows, width))).toEqual([{ widthBytes, rows: 30 }]);
      expect(canvas.texts.map((t) => t.text)).toEqual(['2x 红豆面包', '9.00']);
      expect(canvas.texts[1]).toMatchObject({ align: 'right', x: widthBytes * 8 });
    }
  });

  it('Auto: an ASCII receipt is the same bytes as before and no canvas is made', () => {
    let made = 0;
    const rows = rowsForLanguage(build('Bun', 32), { language: 'auto', width: 32, canvas: () => (made++, fakeCanvas().make()) });
    expect(print(rows, 32)).toEqual(print(build('Bun', 32)(), 32));
    expect(made).toBe(0);
  });

  it('Always image: every line with text is a picture', () => {
    const rows = rowsForLanguage(build('Bun', 32), { language: 'image', width: 32, canvas: fakeCanvas().make });
    expect(rows.every((r) => r.raster || r.text.trim() === '' || r.kind)).toBe(true);
    const all = bands(print(rows, 32));
    expect(all.length).toBeGreaterThan(5);
    expect(all.every((b) => b.rows <= RASTER_BAND_ROWS && b.widthBytes === 48)).toBe(true);
  });

  it('Text only, and no canvas, print as before', () => {
    const before = print(build('红豆面包', 32)(), 32);
    expect(print(rowsForLanguage(build('红豆面包', 32), { language: 'text', width: 32, canvas: fakeCanvas().make }), 32)).toEqual(before);
    expect(print(rowsForLanguage(build('红豆面包', 32), { language: 'auto', width: 32, canvas: () => null }), 32)).toEqual(before);
  });

  it('a kitchen ticket: a big row is drawn at double size', () => {
    const slip: KitchenSlip = {
      kind: 'new', number: '1', stationName: 'Hot', tableName: '靠窗', fromTableName: null, queueNo: null, orderType: 'dine_in',
      staffName: 'Aina', sentAt: '2026-11-20T04:00:00.000Z', lines: [{ name: '面', qty: 1, addons: [], note: '不要辣' }],
    };
    const canvas = fakeCanvas();
    const rows = rowsForLanguage((encode) => formatKitchenRows(slip, 32, encode ? { encode } : {}), { language: 'auto', width: 32, canvas: canvas.make });
    const heights = bands(encodeKitchenTicket(rows, { width: 32, cut: 'full' })).map((b) => b.rows);
    expect(heights).toContain(60);
    expect(heights).toContain(30);
    expect(canvas.texts.map((t) => t.text)).toContain('Table 靠窗');
  });
});

describe('the Print in my language setting', () => {
  it('is Auto until chosen, and remembers each of the three', async () => {
    const deps = testDeps();
    expect(await loadPrintLanguage(deps)).toBe('auto');
    for (const l of ['image', 'text', 'auto'] as const) {
      await savePrintLanguage(deps, l);
      expect(await loadPrintLanguage(deps)).toBe(l);
    }
    await deps.db.meta.put({ key: 'printLanguage', value: 'nonsense' });
    expect(await loadPrintLanguage(deps)).toBe('auto');
  });
});
