import ExcelJS from 'exceljs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachmentName, buildWorkbook } from '../../supabase/functions/_shared/report/excel.ts';
import { emptyDay, fullDay, hostileDay } from './fixture.ts';

async function load(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ExcelJS.Buffer);
  return wb;
}

const headerOf = (ws: ExcelJS.Worksheet): unknown[] => (ws.getRow(1).values as unknown[]).slice(1);

describe('attachmentName', () => {
  it('names the file by date', () => {
    expect(attachmentName('2026-11-27')).toBe('daily-report-2026-11-27.xlsx');
  });
});

describe('buildWorkbook', () => {
  it('has exactly the five sheets in order', async () => {
    const wb = await load(await buildWorkbook(fullDay));
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Summary', 'Sales lines', 'Payments', 'Stock movements', 'Shifts']);
  });

  it('bold, frozen header rows', async () => {
    const wb = await load(await buildWorkbook(fullDay));
    for (const name of ['Sales lines', 'Payments', 'Stock movements', 'Shifts']) {
      const ws = wb.getWorksheet(name)!;
      expect(ws.getRow(1).font?.bold, name).toBe(true);
      expect(ws.views[0]?.state, name).toBe('frozen');
    }
  });

  it('Sales lines has a row per line and money as RM numbers', async () => {
    const wb = await load(await buildWorkbook(fullDay));
    const ws = wb.getWorksheet('Sales lines')!;
    expect(ws.rowCount - 1).toBe(fullDay.detail.saleLines.length);
    const col = headerOf(ws).findIndex((h) => String(h).includes('Net')) + 1;
    const cell = ws.getRow(2).getCell(col);
    expect(cell.value).toBe(9);
    expect(cell.numFmt).toBe('#,##0.00');
    expect(ws.getRow(3).getCell(col).value).toBe(-4.5);
  });

  it('a large sen amount reads as ringgit and sen', async () => {
    const s = structuredClone(fullDay);
    s.detail.payments[0]!.totalSen = 123456;
    const wb = await load(await buildWorkbook(s));
    const ws = wb.getWorksheet('Payments')!;
    const col = headerOf(ws).findIndex((h) => String(h).includes('Total')) + 1;
    expect(ws.getRow(2).getCell(col).value).toBe(1234.56);
    expect(ws.getRow(2).getCell(col).numFmt).toBe('#,##0.00');
  });

  it('Payments has a row per sale and refund', async () => {
    const wb = await load(await buildWorkbook(fullDay));
    expect(wb.getWorksheet('Payments')!.rowCount - 1).toBe(fullDay.detail.payments.length);
    expect(fullDay.detail.payments.map((p) => p.kind)).toEqual(['sale', 'refund']);
  });

  it('Summary holds the model rows; Shifts one row per shift', async () => {
    const wb = await load(await buildWorkbook(fullDay));
    const text = JSON.stringify(wb.getWorksheet('Summary')!.getSheetValues());
    expect(text).toContain('Total sales');
    expect(text).toContain('Cash shifts');
    expect(wb.getWorksheet('Shifts')!.rowCount - 1).toBe(fullDay.shifts.length);
  });

  it('writes staff-typed values as plain strings, never formulas', async () => {
    const wb = await load(await buildWorkbook(hostileDay));
    const pay = wb.getWorksheet('Payments')!;
    const staffCol = headerOf(pay).findIndex((h) => h === 'Staff') + 1;
    const cell = pay.getRow(2).getCell(staffCol);
    expect(typeof cell.value).toBe('string');
    expect(cell.value).toBe('=HYPERLINK("http://x","y")');
    expect(cell.value).not.toHaveProperty('formula');
    const shifts = wb.getWorksheet('Shifts')!;
    const openedBy = headerOf(shifts).findIndex((h) => h === 'Opened by') + 1;
    expect(typeof shifts.getRow(2).getCell(openedBy).value).toBe('string');
    for (const ws of wb.worksheets) {
      ws.eachRow((row) => row.eachCell((c) => expect(c.type, ws.name).not.toBe(ExcelJS.ValueType.Formula)));
    }
  });

  it('an empty day leaves detail sheets with only a header row', async () => {
    const wb = await load(await buildWorkbook(emptyDay));
    for (const name of ['Sales lines', 'Payments', 'Stock movements', 'Shifts']) {
      expect(wb.getWorksheet(name)!.rowCount, name).toBe(1);
    }
  });
});

describe('buildWorkbook: deterministic bytes', () => {
  afterEach(() => vi.useRealTimers());

  it('pins created and modified to the report date, not the build time', async () => {
    const wb = await load(await buildWorkbook(fullDay));
    expect(wb.created.toISOString()).toBe('2026-11-26T16:00:00.000Z'); // 00:00 MYT on the 27th
    expect(wb.modified.toISOString()).toBe('2026-11-26T16:00:00.000Z');
  });

  it('two builds of the same snapshot at different times are byte-identical (so a retry carries the same payload)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-27T13:31:00Z'));
    const a = await buildWorkbook(fullDay);
    vi.setSystemTime(new Date('2026-11-27T13:46:30Z'));
    const b = await buildWorkbook(fullDay);
    expect(Buffer.from(b).equals(Buffer.from(a))).toBe(true);
  });
});
