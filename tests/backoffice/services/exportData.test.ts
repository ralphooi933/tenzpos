import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import ExcelJS from 'exceljs';
import {
  buildWorkbook,
  exportedRangesThisSession,
  exportFileName,
  loadExportData,
  noteExcelExport,
  resetExportSession,
  toCsv,
} from '../../../src/backoffice/services/exportData';
import type { BoDeps } from '../../../src/backoffice/deps';
import type { Gateway } from '../../../src/backoffice/data/gateway';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';

const noon = (d: string) => `${d}T04:00:00Z`; // 12:00 MYT

describe('toCsv', () => {
  const cols = [
    { key: 'a', header: 'A' },
    { key: 'b', header: 'B' },
  ];
  it('starts with the BOM, uses CRLF and ends each row with it', () => {
    const csv = toCsv([{ a: 'x', b: 'y' }], cols);
    expect(csv).toBe('﻿A,B\r\nx,y\r\n');
  });
  it('quotes fields with a comma, a quote or a newline and doubles quotes', () => {
    const csv = toCsv([{ a: 'one, two', b: 'say "hi"' }, { a: 'line\nbreak', b: 'plain' }], cols);
    expect(csv).toBe('﻿A,B\r\n"one, two","say ""hi"""\r\n"line\nbreak",plain\r\n');
  });
  it('writes money columns with two decimals and leaves empty cells empty', () => {
    const csv = toCsv([{ a: 12.5, b: null }], [{ key: 'a', header: 'A', money: true }, { key: 'b', header: 'B' }]);
    expect(csv).toBe('﻿A,B\r\n12.50,\r\n');
  });
  it('defuses text that a spreadsheet would run as a formula, but not numbers', () => {
    const csv = toCsv([{ a: '=SUM(A1)', b: -3 }], cols);
    expect(csv).toBe("﻿A,B\r\n'=SUM(A1),-3\r\n");
  });
});

describe('exportFileName', () => {
  const r = { from: '2026-11-01', to: '2026-11-25' };
  it('names the Excel and CSV files after the range', () => {
    expect(exportFileName(r, 'xlsx')).toBe('tenzpos-sales_2026-11-01_to_2026-11-25.xlsx');
    expect(exportFileName(r, 'sales-csv')).toBe('tenzpos-sales_2026-11-01_to_2026-11-25.csv');
    expect(exportFileName(r, 'lines-csv')).toBe('tenzpos-lines_2026-11-01_to_2026-11-25.csv');
  });
});

describe('export session record', () => {
  it('remembers the Excel ranges exported in this session', () => {
    resetExportSession();
    expect(exportedRangesThisSession()).toEqual([]);
    noteExcelExport({ from: '2026-11-01', to: '2026-11-10' });
    expect(exportedRangesThisSession()).toEqual([{ from: '2026-11-01', to: '2026-11-10' }]);
    resetExportSession();
    expect(exportedRangesThisSession()).toEqual([]);
  });
});

describe('export data', () => {
  let db: PGlite;
  let deps: BoDeps;
  let ownerStaff: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ deps, staffId: ownerStaff } = await bootOwner(db));
  });

  const day = (d: string) => ({ from: d, to: d });
  const receipts = (rows: Array<Record<string, unknown>>) => rows.map((r) => r.receipt);

  it('rejects an unreal or backwards range', async () => {
    await expect(loadExportData(deps, { from: '2026-02-30', to: '2026-03-01' })).rejects.toThrow(/date/i);
    await expect(loadExportData(deps, { from: '2026-11-25', to: '2026-11-24' })).rejects.toThrow(/before/i);
  });

  it('exports every sale when there is more than one page (1005 rows)', async () => {
    await db.exec(`
      insert into sales (id, device_id, request_id, receipt_no, shift_id, staff_id, created_at, source, payment_method,
        subtotal_sen, promotion_discount_sen, voucher_discount_sen, manual_discount_sen, sst_sen,
        total_before_rounding_sen, rounding_adjustment_sen, total_sen, voucher_status, status)
      select 'bulk-' || n, 'T1', 'req-bulk-' || n, 'T1-' || lpad(n::text, 6, '0'), null, 'stf1',
        timestamptz '2026-11-20 04:00:00+00' + (n || ' seconds')::interval, 'counter', 'cash',
        100, 0, 0, 0, 0, 100, 0, 100, 'none', 'completed'
      from generate_series(1, 1005) as n`);
    const calls: Array<{ table: string; offset?: number }> = [];
    const gw: Gateway = {
      ...deps.gw,
      select: (table, opts) => {
        calls.push({ table, offset: opts?.offset });
        return deps.gw.select(table, opts);
      },
    };
    const data = await loadExportData({ ...deps, gw }, day('2026-11-20'));
    expect(data.sales).toHaveLength(1005);
    expect(new Set(receipts(data.sales)).size).toBe(1005);
    expect(data.payments).toHaveLength(1005);
    const salePages = calls.filter((c) => c.table === 'sales').map((c) => c.offset);
    expect(salePages).toEqual([0, 1000]);
  });

  it('puts 23:59 MYT on the 24th in the 24th and 00:00 MYT on the 25th in the 25th, and nowhere else', async () => {
    await seedSale(db, { id: 'late', at: '2026-11-24T15:59:00Z', receiptNo: 'T1-000001' });
    await seedSale(db, { id: 'early', at: '2026-11-24T16:00:00Z', receiptNo: 'T1-000002' });
    const d24 = await loadExportData(deps, day('2026-11-24'));
    const d25 = await loadExportData(deps, day('2026-11-25'));
    expect(receipts(d24.sales)).toEqual(['T1-000001']);
    expect(receipts(d25.sales)).toEqual(['T1-000002']);
    expect(d24.sales[0]).toMatchObject({ date: '2026-11-24', time: '23:59' });
    expect(d25.sales[0]).toMatchObject({ date: '2026-11-25', time: '00:00' });
    const both = await loadExportData(deps, { from: '2026-11-24', to: '2026-11-25' });
    expect(receipts(both.sales)).toEqual(['T1-000001', 'T1-000002']);
  });

  it('counts a refund on the day it happens, with the original sale shown by its receipt', async () => {
    await seedSale(db, { id: 's24', at: noon('2026-11-24'), receiptNo: 'T1-000010', lines: [{ netSen: 900, qty: 2, itemName: 'Loaf', variantName: 'Whole' }] });
    await seedRefund(db, {
      id: 'r25', saleId: 's24', at: noon('2026-11-25'), method: 'card', reason: 'stale',
      lines: [{ qty: 1, netSen: 450, costSen: 200 }], approvedBy: ownerStaff,
    });
    const d24 = await loadExportData(deps, day('2026-11-24'));
    const d25 = await loadExportData(deps, day('2026-11-25'));
    expect(d24.refunds).toHaveLength(0);
    expect(d24.payments).toHaveLength(1);
    expect(d24.payments[0]).toMatchObject({ type: 'sale', amount: 9 });
    expect(d25.sales).toHaveLength(0);
    expect(d25.refunds).toHaveLength(1);
    expect(d25.refunds[0]).toMatchObject({
      date: '2026-11-25', receipt: 'T1-000010', item: 'Loaf', variant: 'Whole', qty: 1, reason: 'stale', method: 'Card', net: 4.5, restock: 'yes',
    });
    expect(d25.payments).toHaveLength(1);
    expect(d25.payments[0]).toMatchObject({ type: 'refund', receipt: 'T1-000010', method: 'Card', amount: -4.5 });
  });

  it('writes the sale columns in RM from sen, with MYT date and time, discounts and reasons', async () => {
    await seedSale(db, {
      id: 'a', at: '2026-11-25T01:30:00Z', receiptNo: 'T1-000020', method: 'duitnow',
      promotionDiscountSen: 100, voucherDiscountSen: 50, manualDiscountSen: 25, voucherCode: 'WELCOME10',
      lines: [{ netSen: 1000, sstSen: 60, costSen: 400, qty: 2, itemName: 'Cake', variantName: '6 inch' }],
      roundingSen: 0,
    });
    await db.exec(`update sales set manual_discount_reasons = array['staff treat, "ok"'] where id = 'a'`);
    const { sales, lines, summary } = await loadExportData(deps, day('2026-11-25'));
    expect(sales[0]).toMatchObject({
      date: '2026-11-25', time: '09:30', receipt: 'T1-000020', source: 'counter', method: 'DuitNow',
      subtotal: 10, promotion: 1, voucher: 0.5, manual: 0.25, manual_reasons: 'staff treat, "ok"',
      sst: 0.6, total_before_rounding: 10.6, rounding: 0, total: 10.6, status: 'completed', voucher_code: 'WELCOME10',
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      receipt: 'T1-000020', item: 'Cake', variant: '6 inch', qty: 2, unit_price: 5, unit_cost: 4, gross: 10, net: 10, sst_amount: 0.6,
    });
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ date: '2026-11-25', sales_count: 1 });
  });

  it('builds a workbook of five sheets whose Sales total adds up and whose refund is a negative payment', async () => {
    await seedSale(db, { id: 'a', at: noon('2026-11-24'), receiptNo: 'T1-000030', lines: [{ netSen: 1234 }] });
    await seedSale(db, { id: 'b', at: noon('2026-11-25'), receiptNo: 'T1-000031', lines: [{ netSen: 4505 }], roundingSen: -5 });
    await seedRefund(db, { id: 'r', saleId: 'a', at: noon('2026-11-25'), lines: [{ qty: 1, netSen: 1234, costSen: 200 }], approvedBy: ownerStaff });
    const range = { from: '2026-11-24', to: '2026-11-25' };
    const data = await loadExportData(deps, range);
    const bytes = await buildWorkbook(data);
    expect(bytes).toBeInstanceOf(Uint8Array);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Sales', 'Lines', 'Payments', 'Refunds', 'Summary']);

    const sales = wb.getWorksheet('Sales')!;
    const header = (sales.getRow(1).values as unknown[]).slice(1);
    const totalCol = header.indexOf('Total (RM)') + 1;
    expect(totalCol).toBeGreaterThan(0);
    let sum = 0;
    for (let i = 2; i <= sales.rowCount; i++) sum += Number(sales.getRow(i).getCell(totalCol).value);
    expect(sum).toBeCloseTo((1234 + 4500) / 100, 5);
    expect(sales.getRow(2).getCell(totalCol).numFmt).toBe('0.00');

    const pay = wb.getWorksheet('Payments')!;
    const pHeader = (pay.getRow(1).values as unknown[]).slice(1);
    const amtCol = pHeader.indexOf('Amount (RM)') + 1;
    const amounts: number[] = [];
    for (let i = 2; i <= pay.rowCount; i++) amounts.push(Number(pay.getRow(i).getCell(amtCol).value));
    expect(amounts.sort((x, y) => x - y)).toEqual([-12.34, 12.34, 45]);
    expect(wb.getWorksheet('Refunds')!.rowCount).toBe(2);
  });

  it('neutralises formula-like text in every string cell and header of the workbook, like the CSV export', async () => {
    const evil = ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '\tcmd'];
    const data = {
      sales: [{ receipt: evil[0], method: evil[1], manual_reasons: evil[2], voucher_code: evil[3], payment_ref: evil[4], total: -5 }],
      lines: [{ item: evil[0], variant: evil[1], addons: evil[2] }],
      payments: [{ method: evil[3] }],
      refunds: [{ reason: evil[0] }],
      summary: [{ date: '2026-11-25', ['x_sales']: 1 }],
      summaryColumns: [{ key: 'date', header: 'Date' }, { key: 'x_sales', header: '=cmd|\' /C calc\'!A0' }],
    };
    const bytes = await buildWorkbook(data as never);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
    const strings: string[] = [];
    for (const ws of wb.worksheets) ws.eachRow((row) => row.eachCell((c) => { if (typeof c.value === 'string') strings.push(c.value); }));
    expect(strings.length).toBeGreaterThan(10);
    expect(strings.filter((v) => /^[=+\-@\t\r]/.test(v))).toEqual([]);
    expect(strings).toContain(`'${evil[0]}`);
    expect(strings).toContain("'=cmd|' /C calc'!A0");
    // Numbers stay numbers, even negative ones.
    expect(wb.getWorksheet('Sales')!.getRow(2).getCell(14).value).not.toBe("'-5");
  });
});
