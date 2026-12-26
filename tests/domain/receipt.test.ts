import { describe, it, expect } from 'vitest';
import { formatReceipt, formatReceiptRows, type ReceiptInput } from '../../src/domain';

const base: ReceiptInput = {
  businessName: 'Demo Bakery',
  ssmNo: '202401234567',
  address: 'Jalan Demo 1',
  phone: '012-3456789',
  sstNo: null,
  footerMessage: 'Thank you, see you again!',
  receiptNo: 'T1-000001',
  createdAt: '2026-11-20T04:00:00.000Z',
  staffName: 'Aina',
  paymentMethod: 'cash',
  lines: [
    { name: 'Butter Croissant', qty: 2, grossSen: 900, discountSen: 0 },
    { name: 'Gift Box M', qty: 1, grossSen: 4500, discountSen: 0 },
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

describe('formatReceipt', () => {
  it('matches example A exactly at width 32', () => {
    expect(formatReceipt(base, 32)).toEqual([
      '          Demo Bakery           ',
      '       SSM: 202401234567        ',
      '          Jalan Demo 1          ',
      '          012-3456789           ',
      '--------------------------------',
      'Receipt: T1-000001',
      '20/11/2026 12:00',
      'Served by: Aina',
      '--------------------------------',
      '2x Butter Croissant         9.00',
      '1x Gift Box M              45.00',
      '--------------------------------',
      'Subtotal                   54.00',
      '--------------------------------',
      'TOTAL                   RM 54.00',
      'Cash                       54.00',
      'Tendered                   60.00',
      'Change                      6.00',
      '--------------------------------',
      '   Thank you, see you again!    ',
    ]);
  });

  it('keeps every line within 48 columns', () => {
    const lines = formatReceipt(
      { ...base, sstNo: 'W10-1234-56789012', discountSen: 68, sstSen: 30, roundingAdjustmentSen: -2,
        lines: [{ name: 'A very long item name that goes on and on forever', qty: 12, grossSen: 123456, discountSen: 68 }] },
      48,
    );
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(48);
  });

  it('shows SST and its number only when applicable', () => {
    expect(formatReceipt(base, 32).some((l) => l.startsWith('SST'))).toBe(false);
    const withSst = formatReceipt({ ...base, sstNo: 'W10-1', sstSen: 324 }, 32);
    expect(withSst).toContain('SST                         3.24');
    expect(withSst.some((l) => l.includes('SST No: W10-1'))).toBe(true);
  });

  it('shows the rounding line for 382 -> 380', () => {
    const lines = formatReceipt({ ...base, subtotalSen: 382, totalSen: 380, roundingAdjustmentSen: -2 }, 32);
    expect(lines).toContain('Rounding                   -0.02');
  });

  it('wraps a 40-character item name and puts the amount on the last line', () => {
    const name = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn';
    expect(name).toHaveLength(40);
    const lines = formatReceipt({ ...base, lines: [{ name, qty: 1, grossSen: 1050, discountSen: 0 }] }, 32);
    const i = lines.indexOf('1x ABCDEFGHIJKLMNOPQRSTUVW' + ' '.repeat(6));
    expect(i).toBeGreaterThan(-1);
    expect(lines[i + 1]).toBe('XYZabcdefghijklmn          10.50');
  });

  it('wraps long item names at word boundaries', () => {
    const lines = formatReceipt(
      { ...base, lines: [{ name: 'Butter Croissant (Clearance)', qty: 1, grossSen: 200, discountSen: 0 }] },
      32,
    );
    const first = lines.findIndex((l) => l.startsWith('1x Butter Croissant'));
    expect(first).toBeGreaterThan(-1);
    expect(lines[first]!.trimEnd()).toBe('1x Butter Croissant');
    expect(lines[first + 1]).toBe('(Clearance)' + ' '.repeat(17) + '2.00');
    for (const l of lines.slice(first, first + 2)) expect(l).toHaveLength(32);
  });

  it('adds an indented discount row and a negative discount total', () => {
    const lines = formatReceipt(
      { ...base, discountSen: 68, lines: [{ name: 'Bun', qty: 1, grossSen: 500, discountSen: 68 }] },
      32,
    );
    expect(lines).toContain('  Discount                 -0.68');
    expect(lines).toContain('Discount                   -0.68');
  });

  it('leaves out empty SSM, address and phone header lines', () => {
    const out = formatReceipt({ ...base, ssmNo: '', address: '', phone: '' }, 32);
    expect(out.some((l) => l.includes('SSM'))).toBe(false);
    expect(out.slice(0, 2)).toEqual(['          Demo Bakery           ', '-'.repeat(32)]);
    expect(out.every((l) => l.trim() !== '')).toBe(true);
  });

  it('puts the reprint marker first', () => {
    const lines = formatReceipt({ ...base, isReprint: true }, 32);
    expect(lines[0]?.trim()).toBe('** REPRINT **');
    expect(lines[1]?.trim()).toBe('Demo Bakery');
  });

  it('prints the payment reference under the payment method, when present', () => {
    const lines = formatReceipt({ ...base, paymentMethod: 'card', tenderedSen: null, changeSen: null, paymentRef: 'AUTH 123456' }, 32);
    const i = lines.findIndex((l) => l.startsWith('Card'));
    expect(lines[i + 1]).toBe('Ref: AUTH 123456');
    expect(formatReceipt({ ...base, paymentRef: null }, 32).some((l) => l.startsWith('Ref:'))).toBe(false);
  });

  it('omits tendered and change for non-cash', () => {
    const lines = formatReceipt({ ...base, paymentMethod: 'tng', tenderedSen: null, changeSen: null }, 32);
    expect(lines).toContain("E-wallet"+" ".repeat(19)+"54.00");
    expect(lines.some((l) => l.startsWith('Tendered'))).toBe(false);
  });

  it('keeps a thousands-grouped total inside the paper width', () => {
    const big: ReceiptInput = { ...base, subtotalSen: 1234560, totalSen: 1234560, tenderedSen: 1300000, changeSen: 65440 };
    for (const width of [32, 48] as const) {
      const lines = formatReceipt(big, width);
      expect(lines.some((l) => l.startsWith('TOTAL') && l.endsWith('RM 12,345.60'))).toBe(true);
      expect(lines.every((l) => l.length <= width)).toBe(true);
    }
  });

  it('keeps every amount of RM 1,000 and above aligned to the right edge, wrapping long names instead of overflowing', () => {
    const big: ReceiptInput = {
      ...base,
      lines: [
        { name: 'Wedding Butter Croissant Tower Large', qty: 12, grossSen: 1234567, discountSen: 100000 },
        { name: 'Gift Box M', qty: 1, grossSen: 450000, discountSen: 0 },
      ],
      subtotalSen: 1584567,
      discountSen: 100000,
      sstSen: 118765,
      roundingAdjustmentSen: -2,
      totalSen: 1603330,
      tenderedSen: 2000000,
      changeSen: 396670,
    };
    for (const width of [32, 48] as const) {
      const lines = formatReceipt(big, width);
      expect(lines.every((l) => l.length <= width), `${width}: ${lines.filter((l) => l.length > width).join('|')}`).toBe(true);
      const money = lines.filter((l) => /\d{1,3}(,\d{3})+\.\d{2}$/.test(l));
      expect(money.length).toBeGreaterThanOrEqual(8);
      for (const l of money) expect(l.length, l).toBe(width);
    }
  });
});

describe('formatReceiptRows', () => {
  it('formatReceipt equals the text of formatReceiptRows for widths 32 and 48', () => {
    for (const width of [32, 48] as const) {
      for (const input of [base, { ...base, isReprint: true }]) {
        expect(formatReceipt(input, width)).toEqual(formatReceiptRows(input, width).map((x) => x.text));
      }
    }
  });

  it('marks the business-name rows and the TOTAL row bold and nothing else', () => {
    const rows = formatReceiptRows({ ...base, isReprint: true }, 32);
    const bold = rows.filter((x) => x.bold).map((x) => x.text.trim());
    expect(bold).toEqual(['Demo Bakery', expect.stringMatching(/^TOTAL\s+RM 54\.00$/)]);
    expect(rows.find((x) => x.text.includes('REPRINT'))?.bold).toBeFalsy();
    const long = formatReceiptRows({ ...base, businessName: 'A Very Long Bakery Name Sdn Bhd Cafe' }, 32);
    expect(long.filter((x) => x.bold).length).toBe(3);
  });
});
