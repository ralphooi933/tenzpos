import { describe, it, expect } from 'vitest';
import {
  EscposBuilder,
  encodeReceipt,
  encodeDrawerKick,
  encodeTestPage,
  toPrinterAscii,
  formatReceiptRows,
  receiptRowsForPrinter,
  type ReceiptInput,
} from '../../src/domain';

const dec = (b: Uint8Array): string => String.fromCharCode(...b);
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

describe('EscposBuilder', () => {
  it('init is ESC @ then ESC t 0 then ESC R 0', () =>
    expect([...new EscposBuilder().init().build()]).toEqual([0x1b, 0x40, 0x1b, 0x74, 0x00, 0x1b, 0x52, 0x00]));

  it('bold, double size, align, feed bytes', () => {
    expect([...new EscposBuilder().bold(true).build()]).toEqual([0x1b, 0x45, 0x01]);
    expect([...new EscposBuilder().bold(false).build()]).toEqual([0x1b, 0x45, 0x00]);
    expect([...new EscposBuilder().size(2, 2).build()]).toEqual([0x1d, 0x21, 0x11]);
    expect([...new EscposBuilder().size(1, 1).build()]).toEqual([0x1d, 0x21, 0x00]);
    expect([...new EscposBuilder().align('center').build()]).toEqual([0x1b, 0x61, 0x01]);
    expect([...new EscposBuilder().align('left').build()]).toEqual([0x1b, 0x61, 0x00]);
    expect([...new EscposBuilder().align('right').build()]).toEqual([0x1b, 0x61, 0x02]);
    expect([...new EscposBuilder().feed(4).build()]).toEqual([0x1b, 0x64, 0x04]);
  });

  it('cut and drawer kick bytes', () => {
    expect([...new EscposBuilder().cut('full').build()]).toEqual([0x1d, 0x56, 0x00]);
    expect([...new EscposBuilder().cut('partial').build()]).toEqual([0x1d, 0x56, 0x01]);
    expect([...new EscposBuilder().cut('none').build()]).toEqual([]);
    expect([...new EscposBuilder().kick().build()]).toEqual([0x1b, 0x70, 0x00, 0x19, 0xfa]);
  });

  it('text is ASCII-fied and ends with LF', () => {
    expect([...new EscposBuilder().text('Café').build()]).toEqual([0x43, 0x61, 0x66, 0x65, 0x0a]);
  });
});

describe('toPrinterAscii', () => {
  it('keeps ASCII, maps accents and curly quotes 1:1, and turns the rest into one ?', () => {
    expect(toPrinterAscii('Café “Roti” – 3×')).toBe('Cafe "Roti" - 3x');
    expect(toPrinterAscii('红豆面包')).toBe('????');
    expect(toPrinterAscii('A😀B')).toBe('A?B');
    expect(toPrinterAscii('RM 12.50')).toBe('RM 12.50');
    expect(toPrinterAscii('it’s…')).toBe("it's...");
    expect(toPrinterAscii('a b')).toBe('a b');
  });
});

const input: ReceiptInput = {
  businessName: 'Demo Bakery',
  ssmNo: '202401234567',
  address: 'Jalan Demo 1',
  phone: '012-3456789',
  sstNo: null,
  footerMessage: 'Thank you!',
  receiptNo: 'T1-000001',
  createdAt: '2026-11-20T04:00:00.000Z',
  staffName: 'Aina',
  paymentMethod: 'cash',
  lines: [
    { name: '红豆面包 Red Bean Bun with a very long name indeed', qty: 2, grossSen: 900, discountSen: 0 },
    { name: 'Café Roti', qty: 1, grossSen: 4500, discountSen: 0 },
  ],
  subtotalSen: 5400,
  discountSen: 0,
  sstSen: 0,
  roundingAdjustmentSen: 0,
  totalSen: 5400,
  tenderedSen: 6000,
  changeSen: 600,
  isReprint: false,
};

describe('encodeReceipt', () => {
  it('emits only ASCII bytes and every text row is at most width chars', () => {
    for (const width of [32, 48] as const) {
      const rows = formatReceiptRows(input, width);
      const bytes = encodeReceipt(rows, { width, cut: 'full' });
      expect(bytes.every((b) => b <= 0x7f)).toBe(true);
      for (const r of rows) expect(toPrinterAscii(r.text).length).toBeLessThanOrEqual(width);
      // Each row is emitted verbatim (ASCII-fied) followed by LF.
      for (const r of rows) expect(dec(bytes)).toContain(`${toPrinterAscii(r.text)}\n`);
    }
  });

  it('init first, bold rows wrapped in ESC E 1 / ESC E 0, feed 4 then cut, and never the drawer kick', () => {
    const rows = [{ text: 'Shop', bold: true }, { text: 'plain' }];
    const o = { width: 32 as const, cut: 'full' as const };
    const a = [...encodeReceipt(rows, o)];
    expect(a.slice(0, 8)).toEqual([0x1b, 0x40, 0x1b, 0x74, 0, 0x1b, 0x52, 0]);
    expect(a.slice(8)).toEqual([
      0x1b, 0x45, 1, ...ascii('Shop\n'),
      0x1b, 0x45, 0, ...ascii('plain\n'),
      0x1b, 0x45, 0,
      0x1b, 0x64, 4,
      0x1d, 0x56, 0,
    ]);
    expect(a.join(',')).not.toContain('27,112,0,25,250');
  });

  it('the drawer kick is its own byte string: ESC p 0 25 250, no init', () => {
    expect([...encodeDrawerKick()]).toEqual([0x1b, 0x70, 0x00, 0x19, 0xfa]);
  });
});

describe('encodeTestPage', () => {
  it('prints a ruler of exactly width chars, a bold line, double-size RM 12.50, device id and version', () => {
    for (const width of [32, 48] as const) {
      const bytes = encodeTestPage(
        { width, cut: 'partial' },
        { deviceId: 'dev-9', appVersion: '1.2.3', when: '2026-11-26 09:00' },
      );
      const s = dec(bytes);
      const ruler = '12345678901234567890123456789012345678901234567890'.slice(0, width);
      expect(s).toContain(`${ruler}\n`);
      expect(s).not.toContain(`${ruler}1`);
      expect(s).toContain('\x1bE\x01');
      expect(s).toContain('\x1d!\x11RM 12.50\n');
      expect(s).toContain('dev-9');
      expect(s).toContain('1.2.3');
      expect([...bytes].slice(-3)).toEqual([0x1d, 0x56, 0x01]);
    }
  });
});

describe('receiptRowsForPrinter', () => {
  const withLines = (lines: ReceiptInput['lines']): ReceiptInput => ({ ...input, lines });
  const item = (name: string, extra: Partial<ReceiptInput['lines'][number]> = {}) => ({
    name,
    qty: 1,
    grossSen: 450,
    discountSen: 0,
    ...extra,
  });
  const rowsOf = (lines: ReceiptInput['lines'], width: 32 | 48 = 32): string[] =>
    receiptRowsForPrinter(withLines(lines), width).map((r) => r.text);

  it('prints "Item" and one note for Chinese-only names, and keeps a mostly-Latin name with ? marks', () => {
    for (const width of [32, 48] as const) {
      const rows = rowsOf([item('红豆面包'), item('芝士蛋糕'), item('红豆面包 Red Bean Bun')], width);
      expect(rows.filter((t) => t.startsWith('1x Item')).length).toBe(2);
      expect(rows.some((t) => t.includes('???? Red Bean Bun'))).toBe(true);
      expect(rows.filter((t) => t === '(name not printable)').length).toBe(1);
      expect(rows.at(-1)).toBe('(name not printable)');
    }
  });

  it('prints the SKU in place of an unprintable name when there is one', () => {
    const rows = rowsOf([item('红豆面包', { sku: 'RBB-01' })]);
    expect(rows.some((t) => t.startsWith('1x RBB-01'))).toBe(true);
    expect(rows.some((t) => t.includes('Item'))).toBe(false);
  });

  it('half or more ? replaces the name; less than half keeps it, and no note is added', () => {
    const replaced = (name: string): boolean => rowsOf([item(name)]).some((t) => t.startsWith('1x Item'));
    expect(replaced('红豆 AB')).toBe(false); // 2 of 5
    expect(replaced('红豆 A')).toBe(true); // 2 of 4 is half
    expect(replaced('😀')).toBe(true);
    expect(rowsOf([item('红豆 AB')])).not.toContain('(name not printable)');
  });

  it('an emoji is one printed character and does not break the columns', () => {
    for (const width of [32, 48] as const) {
      const line = rowsOf([item('Choc cake 😀😀')], width).find((t) => t.startsWith('1x Choc cake')) as string;
      expect(line).toContain('Choc cake ??');
      expect(line.length).toBe(width);
      expect(line.endsWith('4.50')).toBe(true);
    }
  });

  it('a decomposed accent counts as one printed character', () => {
    const decomposed = 'Café Latte'; // e + combining acute: 11 UTF-16 units, prints 10
    expect(decomposed.length).toBe(11);
    for (const width of [32, 48] as const) {
      const line = rowsOf([item(decomposed)], width).find((t) => t.startsWith('1x Cafe Latte')) as string;
      expect(line).toBeDefined();
      expect(line.length).toBe(width);
      expect(line.endsWith('4.50')).toBe(true);
    }
  });

  it('every row is printable ASCII within the width, and priced rows end at the right edge', () => {
    const lines = [
      item('红豆面包'),
      item('Café “Roti” 😀'),
      item('Café au lait with a really long name that wraps around'),
    ];
    for (const width of [32, 48] as const) {
      const rows = rowsOf(lines, width);
      for (const t of rows) {
        expect(toPrinterAscii(t)).toBe(t);
        expect(t.length).toBeLessThanOrEqual(width);
      }
      for (const t of rows.filter((x) => /[0-9]\.[0-9]{2}$/.test(x))) expect(t.length).toBe(width);
    }
  });

  it('transliterates the header and footer too', () => {
    const rows = receiptRowsForPrinter(
      { ...input, businessName: 'Café 红豆', footerMessage: 'Terima kasih 😀' },
      32,
    ).map((r) => r.text);
    expect(rows.some((t) => t.includes('Cafe ??'))).toBe(true);
    expect(rows.some((t) => t.includes('Terima kasih ?'))).toBe(true);
    for (const t of rows) expect(t.length).toBeLessThanOrEqual(32);
  });
});

describe('encodeTestPage metadata lines', () => {
  it('wraps a long device id so no printed text run exceeds the paper width', () => {
    for (const width of [32, 48] as const) {
      const longId = 'device-'.repeat(15);
      const bytes = encodeTestPage(
        { width, cut: 'none' },
        { deviceId: longId, appVersion: '1.2.3', when: '2026-11-26 09:00' },
      );
      // Printable runs between control bytes are the printed lines.
      const runs = dec(bytes).match(/[\x20-\x7e]+/g) ?? [];
      for (const run of runs) expect(run.length).toBeLessThanOrEqual(width);
      expect(runs.join('')).toContain(longId);
    }
  });
});
