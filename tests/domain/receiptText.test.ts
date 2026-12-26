import { describe, it, expect } from 'vitest';
import {
  FILLER,
  billRowsForPrinter,
  columnsOf,
  createTextEncoder,
  encodeReceipt,
  needsImage,
  orderSlipRowsForPrinter,
  receiptRowsForPrinter,
  row,
  toPrinterAscii,
  wrapWords,
  type ReceiptInput,
} from '../../src/domain';

const enc = () => createTextEncoder(toPrinterAscii);

const receipt = (name: string): ReceiptInput => ({
  businessName: 'Demo', ssmNo: '', address: '', phone: '', sstNo: null, footerMessage: 'Thanks', receiptNo: 'T1-1',
  createdAt: '2026-11-20T04:00:00.000Z', staffName: 'Aina', paymentMethod: 'cash',
  lines: [{ name, qty: 2, grossSen: 900, discountSen: 0 }],
  subtotalSen: 900, discountSen: 0, sstSen: 0, roundingAdjustmentSen: 0, totalSen: 900, tenderedSen: 1000, changeSen: 100, isReprint: false,
});

describe('language detection', () => {
  it.each(['红豆面包', 'ரொட்டி', 'خبز', '🍞', 'ไทย', 'Bun 包'])('%s needs a picture', (s) => expect(needsImage(enc().encode(s))).toBe(true));
  it.each(['Roti Canai', 'Café', '“Kopi” – 3×', 'why?', ''])('%s is plain text', (s) => {
    const out = enc().encode(s);
    expect(needsImage(out)).toBe(false);
    expect(out).toBe(toPrinterAscii(s));
  });
  it('lone direction marks print nothing', () => expect(enc().encode('a\u200Fb')).toBe('ab'));
  it('counts columns', () => {
    expect([columnsOf('包'), columnsOf('🍞'), columnsOf('கா'), columnsOf('خ'), columnsOf('é')]).toEqual([2, 2, 2, 1, 1]);
  });
});

describe('layout', () => {
  it('a wide character takes two columns and reads back unchanged', () => {
    const e = enc();
    const out = e.encode('包A');
    expect(out).toHaveLength(3);
    expect(out[1]).toBe(FILLER);
    expect(e.decode(out)).toBe('包A');
  });

  it('keeps price columns aligned', () => {
    const e = enc();
    for (const name of ['红豆面包', 'Bun']) {
      const [line] = row(`2x ${e.encode(name)}`, '9.00', 32);
      expect(line).toHaveLength(32);
      expect(line!.endsWith('9.00')).toBe(true);
    }
    const segs = e.segments(row(`2x ${e.encode('红豆面包')}`, '9.00', 32)[0]!, 32);
    expect(segs).toMatchObject([
      { text: '2x 红豆面包', col: 0, align: 'left' },
      { text: '9.00', col: 28, align: 'right' },
    ]);
  });

  it('splits the amount off a full line with only one space before it', () => {
    const e = enc();
    const line = `${e.encode('包'.repeat(13))} 12.50`;
    expect(line).toHaveLength(32);
    expect(e.segments(line, 32)).toMatchObject([{ col: 0 }, { text: '12.50', col: 27, align: 'right' }]);
    expect(e.segments(`TOTAL ${e.encode('包').repeat(8)} RM 12.50`.padStart(32), 32).at(-1)!.text).toBe('RM 12.50');
  });

  it('centres a padded line', () => {
    const e = enc();
    expect(e.segments(`      ${e.encode('面包店')}      `.padEnd(32), 32)).toEqual([expect.objectContaining({ text: '面包店', align: 'left' })]);
    const [s] = e.segments(`             ${e.encode('面包店')}             `, 32);
    expect(s).toMatchObject({ text: '面包店', align: 'center' });
  });

  it('never breaks a wide character in two', () => {
    const e = enc();
    const lines = wrapWords(e.encode('包'.repeat(40)), 31);
    expect(lines.length).toBeGreaterThan(2);
    for (const l of lines) {
      expect(l.startsWith(FILLER)).toBe(false);
      expect(l.length).toBeLessThanOrEqual(31);
    }
    expect(e.decode(lines.join(''))).toBe('包'.repeat(40));
  });

  it('keeps every character of an Arabic name', () => {
    const e = enc();
    expect(e.decode(e.encode('خبز عربي'))).toBe('خبز عربي');
  });
});

describe('ASCII slips are unchanged by the encoder', () => {
  it('receipt, bill and order slip', () => {
    const e = enc();
    for (const w of [32, 48] as const) {
      const r = receipt('Café “Bun”');
      expect(receiptRowsForPrinter(r, w, e.encode)).toEqual(receiptRowsForPrinter(r, w));
      const o = { cut: 'full' as const, width: w };
      expect(encodeReceipt(receiptRowsForPrinter(r, w, e.encode), o)).toEqual(encodeReceipt(receiptRowsForPrinter(r, w), o));
      const bill = { businessName: 'Demo', tableName: '5', at: r.createdAt, lines: [{ name: 'Bun', qty: 1, grossSen: 100 }], discountSen: 0, serviceChargeSen: 0, sstSen: 0, totalSen: 100 };
      expect(billRowsForPrinter(bill, w, e.encode)).toEqual(billRowsForPrinter(bill, w));
      const order = { businessName: 'Demo', customerName: 'Ali', phone: '', pickupAt: r.createdAt, notes: '', createdAt: r.createdAt, staffName: 'Aina', lines: [{ name: 'Bun', qty: 1 }], dueSen: null };
      expect(orderSlipRowsForPrinter(order, w, e.encode)).toEqual(orderSlipRowsForPrinter(order, w));
    }
  });

  it('other scripts keep their names, with no note', () => {
    const e = enc();
    const rows = receiptRowsForPrinter(receipt('红豆面包'), 32, e.encode).map((r) => e.decode(r.text));
    expect(rows.some((t) => t.includes('2x 红豆面包'))).toBe(true);
    expect(rows.join()).not.toContain('not printable');
  });
});
