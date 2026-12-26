import { describe, expect, it } from 'vitest';
import {
  EscposBuilder,
  QR_PRINT_MAX_BYTES,
  encodeReceipt,
  formatReceipt,
  formatReceiptRows,
  qrPayload,
  receiptRowsForPrinter,
  type RasterImage,
  type ReceiptInput,
} from '../../src/domain';

const base: ReceiptInput = {
  businessName: 'Demo Bakery',
  ssmNo: '',
  address: '',
  phone: '',
  sstNo: null,
  footerMessage: 'Thank you!',
  receiptNo: 'T1-000001',
  createdAt: '2026-11-20T04:00:00.000Z',
  staffName: 'Aina',
  paymentMethod: 'cash',
  lines: [{ name: 'Red Bean Bun', qty: 2, grossSen: 900, discountSen: 0 }],
  subtotalSen: 900,
  discountSen: 0,
  sstSen: 0,
  roundingAdjustmentSen: 0,
  totalSen: 900,
  tenderedSen: 1000,
  changeSen: 100,
  isReprint: false,
};
const cut = { width: 32 as const, cut: 'none' as const };
const dec = (b: Uint8Array): string => String.fromCharCode(...b);

describe('second-language name', () => {
  const withAlt = (nameAlt: string): ReceiptInput => ({ ...base, lines: [{ ...base.lines[0]!, nameAlt }] });
  it('prints under the name, indented, in the text receipt', () => {
    const lines = formatReceipt(withAlt('Kacang Merah'), 32);
    const at = lines.findIndex((l) => l.startsWith('2x Red Bean Bun'));
    expect(lines[at + 1]).toBe('  Kacang Merah');
  });
  it('leaves nothing when the name is blank or absent', () => {
    expect(formatReceipt(withAlt('  '), 32)).toEqual(formatReceipt(base, 32));
  });
  it('wraps a long name', () => {
    const lines = formatReceipt(withAlt('word '.repeat(12).trim()), 32);
    expect(lines.filter((l) => l.startsWith('  word')).length).toBeGreaterThan(1);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(32);
  });
  it('Latin text is printed as text for the printer, Chinese is marked to be drawn as a bitmap', () => {
    const latin = receiptRowsForPrinter(withAlt('Kacang Merah'), 32);
    expect(latin.some((r) => r.text === '  Kacang Merah' && r.bitmapText === undefined)).toBe(true);
    const zh = receiptRowsForPrinter(withAlt('红豆包'), 32);
    const row = zh.find((r) => r.bitmapText !== undefined)!;
    expect(row.bitmapText).toBe('红豆包');
    // Not drawn: the row is skipped, so no question marks reach the paper.
    const bytes = dec(encodeReceipt(zh, cut));
    expect(bytes).not.toContain('???');
  });
  it('a row with a bitmap prints as that bitmap', () => {
    const raster: RasterImage = { widthBytes: 1, heightDots: 2, data: Uint8Array.from([0xff, 0x0f]) };
    const rows = receiptRowsForPrinter(withAlt('红豆包'), 32).map((r) => (r.bitmapText ? { ...r, raster } : r));
    const bytes = [...encodeReceipt(rows, cut)];
    const at = bytes.findIndex((b, i) => b === 0x1d && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x30);
    expect(bytes.slice(at, at + 10)).toEqual([0x1d, 0x76, 0x30, 0x00, 1, 0, 2, 0, 0xff, 0x0f]);
  });
});

describe('weighed lines', () => {
  const weighed: ReceiptInput = {
    ...base,
    paymentMethod: 'card',
    lines: [{ name: 'Cheese', qty: 1, grossSen: 420, discountSen: 0, weightG: 350, soldBy: 'kg', rateSen: 1200 }],
    subtotalSen: 420,
    totalSen: 420,
    tenderedSen: null,
    changeSen: null,
  };
  it('shows the weight and the rate instead of a quantity, and the line amount', () => {
    const lines = formatReceipt(weighed, 32);
    expect(lines).toContain(`Cheese${' '.repeat(22)}4.20`);
    expect(lines).toContain('  350 g @ RM 12.00/kg');
    expect(lines.some((l) => l.startsWith('1x Cheese'))).toBe(false);
  });
});

describe('payment line', () => {
  it('uses the type name, and prints Tendered and Change only for a cash kind', () => {
    const custom: ReceiptInput = { ...base, paymentMethod: 'usd', paymentName: 'Cash USD', paymentKind: 'cash' };
    const lines = formatReceipt(custom, 32);
    expect(lines.some((l) => l.startsWith('Cash USD'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Tendered'))).toBe(true);
    const grab: ReceiptInput = { ...base, paymentMethod: 'grab', paymentName: 'GrabPay', paymentKind: 'ewallet', tenderedSen: null, changeSen: null };
    const g = formatReceipt(grab, 32);
    expect(g.some((l) => l.startsWith('GrabPay'))).toBe(true);
    expect(g.some((l) => l.startsWith('Tendered'))).toBe(false);
  });
  it('a record without a name or kind keeps the old fixed labels and cash behaviour', () => {
    expect(formatReceipt({ ...base, paymentMethod: 'tng', tenderedSen: null, changeSen: null }, 32).some((l) => l.startsWith('E-wallet'))).toBe(true);
    expect(formatReceipt(base, 32).some((l) => l.startsWith('Tendered'))).toBe(true);
  });
});

describe('logo and QR rows', () => {
  it('a logo row follows nothing and comes before the shop name; the QR row is last', () => {
    const rows = formatReceiptRows({ ...base, logo: true, qrText: 'https://example.com/r' }, 32);
    expect(rows[0]).toEqual({ text: '', kind: 'logo' });
    expect(rows[1]!.text.trim()).toBe('Demo Bakery');
    expect(rows[rows.length - 1]).toEqual({ text: '', kind: 'qr', qr: 'https://example.com/r' });
  });
  it('no logo and no QR text: no picture rows; formatReceipt never returns picture rows', () => {
    expect(formatReceiptRows(base, 32).some((r) => r.kind)).toBe(false);
    expect(formatReceiptRows({ ...base, qrText: '   ' }, 32).some((r) => r.kind)).toBe(false);
    const text = formatReceipt({ ...base, logo: true, qrText: 'x' }, 32);
    expect(text).toEqual(formatReceipt(base, 32));
  });
  it('a logo row without a picture prints nothing; with one it prints centred, then back to left', () => {
    const noPic = [...encodeReceipt(formatReceiptRows({ ...base, logo: true }, 32), cut)];
    expect(noPic).toEqual([...encodeReceipt(formatReceiptRows(base, 32), cut)]);
    const raster: RasterImage = { widthBytes: 1, heightDots: 1, data: Uint8Array.from([0x80]) };
    const rows = formatReceiptRows({ ...base, logo: true }, 32).map((r) => (r.kind === 'logo' ? { ...r, raster } : r));
    const bytes = [...encodeReceipt(rows, cut)];
    const at = bytes.findIndex((b, i) => b === 0x1d && bytes[i + 1] === 0x76);
    expect(bytes.slice(at - 3, at)).toEqual([0x1b, 0x61, 0x01]);
    expect(bytes.slice(at, at + 9)).toEqual([0x1d, 0x76, 0x30, 0x00, 1, 0, 1, 0, 0x80]);
    expect(bytes.slice(at + 9, at + 12)).toEqual([0x1b, 0x61, 0x00]);
  });
});

describe('QR command (GS ( k)', () => {
  it('stores the text and prints, with model 2, the module size and error correction M', () => {
    const b = [...new EscposBuilder().qr('HI', 6).build()];
    expect(b).toEqual([
      0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0,
      0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, 6,
      0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31,
      0x1d, 0x28, 0x6b, 5, 0, 0x31, 0x50, 0x30, 0x48, 0x49,
      0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30,
    ]);
  });
  it('the store length counts the 3 header bytes in two bytes, for a long text', () => {
    const text = 'a'.repeat(200);
    const b = [...new EscposBuilder().qr(text, 4).build()];
    const store = b.findIndex((x, i) => x === 0x1d && b[i + 1] === 0x28 && b[i + 5] === 0x31 && b[i + 6] === 0x50);
    expect(b.slice(store + 3, store + 5)).toEqual([203, 0]);
  });
  it('clamps the module size to 1..16 and sends UTF-8', () => {
    expect([...new EscposBuilder().qr('a', 99).build()]).toContain(16);
    expect(qrPayload('é')).toEqual([0xc3, 0xa9]);
  });
  it('empty text prints nothing; text over the limit is refused', () => {
    expect([...new EscposBuilder().qr('   ').build()]).toEqual([]);
    expect(() => qrPayload('a'.repeat(QR_PRINT_MAX_BYTES + 1))).toThrow(RangeError);
    expect(qrPayload('a'.repeat(QR_PRINT_MAX_BYTES))).toHaveLength(QR_PRINT_MAX_BYTES);
  });
  it('a QR row in a receipt uses the command, centred, with a bigger module on 80 mm paper', () => {
    const rows = formatReceiptRows({ ...base, qrText: 'https://x.test' }, 48);
    const b = [...encodeReceipt(rows, { width: 48, cut: 'none' })];
    const size = b.findIndex((x, i) => x === 0x1d && b[i + 1] === 0x28 && b[i + 5] === 0x31 && b[i + 6] === 0x43);
    expect(b[size + 7]).toBe(8);
    const narrow = [...encodeReceipt(rows, { width: 32, cut: 'none' })];
    const s2 = narrow.findIndex((x, i) => x === 0x1d && narrow[i + 1] === 0x28 && narrow[i + 5] === 0x31 && narrow[i + 6] === 0x43);
    expect(narrow[s2 + 7]).toBe(6);
  });
});
