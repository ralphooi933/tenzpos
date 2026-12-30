// The Excel attachment, built from the snapshot (so it carries the full detail). Money cells hold
// RM numbers (sen / 100) formatted #,##0.00. Staff-typed text is always assigned as a plain
// string, which exceljs writes as a string cell, never as a formula.
import ExcelJS from 'exceljs';
import { formatDateDMY, mytInstant } from '../../../../src/domain/time.ts';
import { buildReport } from './build.ts';
import type { PaymentRow, ReportSnapshot } from './types.ts';

const MONEY = '#,##0.00';

export const attachmentName = (date: string): string => `daily-report-${date}.xlsx`;

interface Col<T> {
  header: string;
  width: number;
  get(r: T): string | number | null;
  money?: boolean;
}

function addTable<T>(wb: ExcelJS.Workbook, name: string, cols: Array<Col<T>>, rows: T[]): void {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = cols.map((c) => ({ header: c.header, width: c.width }));
  ws.getRow(1).font = { bold: true };
  for (const r of rows) {
    const row = ws.addRow(
      cols.map((c) => {
        const v = c.get(r);
        return c.money && typeof v === 'number' ? v / 100 : v;
      }),
    );
    cols.forEach((c, i) => {
      if (c.money) row.getCell(i + 1).numFmt = MONEY;
    });
  }
}

const text = (v: string | null): string => v ?? '';

/**
 * A .xlsx is a zip, and the zip library stamps every entry with the time of the build (in both the local
 * and the central headers). Rewrites those two DOS date/time fields to midnight of the report date, so the
 * same snapshot always gives the same bytes. Nothing else is touched: no checksum covers these fields.
 */
function pinZipDates(zip: Uint8Array, dateISO: string): Uint8Array {
  const [y, m, d] = dateISO.split('-').map(Number) as [number, number, number];
  const dosDate = (Math.max(1980, y) - 1980) * 512 + m * 32 + d;
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const set = (at: number, time: number, date: number): void => {
    v.setUint16(at, time, true);
    v.setUint16(at + 2, date, true);
  };
  let eocd = zip.length - 22;
  while (eocd >= 0 && v.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) return zip; // not a zip we understand: leave it as it is
  const entries = v.getUint16(eocd + 10, true);
  let at = v.getUint32(eocd + 16, true);
  for (let i = 0; i < entries && v.getUint32(at, true) === 0x02014b50; i++) {
    set(at + 12, 0, dosDate);
    const local = v.getUint32(at + 42, true);
    if (v.getUint32(local, true) === 0x04034b50) set(local + 10, 0, dosDate);
    at += 46 + v.getUint16(at + 28, true) + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
  }
  return zip;
}

export async function buildWorkbook(s: ReportSnapshot): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  // Pinned to the report date (00:00 MYT), so the same snapshot always gives the same file and a retried
  // send carries the same payload under its Idempotency-Key.
  const iso = mytInstant(s.date, '00:00');
  const stamp = iso === null ? new Date(0) : new Date(iso);
  wb.created = stamp;
  wb.modified = stamp;

  // Summary: the model's rows, as text. `now` only affects the warnings it lists.
  const model = buildReport(s, { now: new Date(s.generatedAt) });
  const sum = wb.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 1 }] });
  sum.columns = [
    { header: 'Item', width: 46 },
    { header: 'Value', width: 32 },
  ];
  sum.getRow(1).font = { bold: true };
  sum.addRow([model.title, model.businessName]).font = { bold: true };
  for (const k of model.kpis) sum.addRow([k.label, k.value]);
  for (const w of model.warnings) sum.addRow(['Warning', w]);
  if (model.syncNote) sum.addRow(['Sync', model.syncNote]);
  for (const sec of model.sections) {
    sum.addRow([]);
    sum.addRow([sec.heading, '']).font = { bold: true };
    for (const r of sec.rows) sum.addRow([r.label, r.value]);
    if (sec.note) sum.addRow([sec.note, '']);
  }

  addTable(
    wb,
    'Sales lines',
    [
      { header: 'Type', width: 8, get: (r) => r.kind },
      { header: 'Receipt', width: 14, get: (r) => r.receiptNo },
      { header: 'Date', width: 12, get: (r) => formatDateDMY(r.date) },
      { header: 'Time', width: 10, get: (r) => r.time },
      { header: 'Line', width: 6, get: (r) => r.lineIndex + 1 },
      { header: 'Item', width: 26, get: (r) => r.item },
      { header: 'Variant', width: 16, get: (r) => r.variant },
      { header: 'Qty', width: 6, get: (r) => r.qty },
      { header: 'Unit price', width: 11, get: (r) => r.unitPriceSen, money: true },
      { header: 'Gross', width: 11, get: (r) => r.grossSen, money: true },
      { header: 'Discount', width: 11, get: (r) => r.discountSen, money: true },
      { header: 'Discount reason', width: 24, get: (r) => text(r.discountReason) },
      { header: 'Net', width: 11, get: (r) => r.netSen, money: true },
      { header: 'SST', width: 10, get: (r) => r.sstSen, money: true },
      { header: 'Cost', width: 11, get: (r) => r.costSen, money: true },
      { header: 'Status', width: 12, get: (r) => r.status },
    ],
    s.detail.saleLines,
  );

  addTable(
    wb,
    'Payments',
    [
      { header: 'Type', width: 8, get: (r) => r.kind },
      { header: 'Receipt', width: 14, get: (r) => r.receiptNo },
      { header: 'Date', width: 12, get: (r) => formatDateDMY(r.date) },
      { header: 'Time', width: 10, get: (r) => r.time },
      { header: 'Method', width: 10, get: (r) => r.methodName ?? r.method },
      { header: 'Subtotal', width: 11, get: (r) => r.subtotalSen, money: true },
      { header: 'Discount', width: 11, get: (r) => r.discountSen, money: true },
      { header: 'SST', width: 10, get: (r) => r.sstSen, money: true },
      // Only for a day that had one, so a shop without a service charge sees the same sheet as before.
      ...(s.detail.payments.some((p) => p.serviceChargeSen)
        ? [{ header: 'Service charge', width: 15, get: (r: PaymentRow) => r.serviceChargeSen ?? 0, money: true }]
        : []),
      { header: 'Rounding', width: 10, get: (r) => r.roundingSen, money: true },
      { header: 'Total', width: 11, get: (r) => r.totalSen, money: true },
      { header: 'Staff', width: 16, get: (r) => r.staff },
      { header: 'Reason', width: 24, get: (r) => text(r.reason) },
      { header: 'Status', width: 12, get: (r) => r.status },
    ],
    s.detail.payments,
  );

  addTable(
    wb,
    'Stock movements',
    [
      { header: 'Date', width: 12, get: (r) => formatDateDMY(r.date) },
      { header: 'Time', width: 10, get: (r) => r.time },
      { header: 'Item', width: 28, get: (r) => r.item },
      { header: 'Type', width: 14, get: (r) => r.type },
      { header: 'Qty', width: 8, get: (r) => r.qty },
      { header: 'Unit cost', width: 11, get: (r) => r.unitCostSen, money: true },
      { header: 'Cost', width: 11, get: (r) => r.costSen, money: true },
      { header: 'Supplier', width: 20, get: (r) => text(r.supplier) },
      { header: 'Reason', width: 24, get: (r) => text(r.reason) },
      { header: 'Staff', width: 16, get: (r) => r.staff },
    ],
    s.detail.stockMovements,
  );

  addTable(
    wb,
    'Shifts',
    [
      { header: 'Shift', width: 8, get: (r) => r.id },
      { header: 'Opened by', width: 16, get: (r) => r.openedBy },
      { header: 'Tablet', width: 8, get: (r) => text(r.deviceId ?? null) },
      { header: 'Opened at', width: 26, get: (r) => r.openedAt },
      { header: 'Closed at', width: 26, get: (r) => text(r.closedAt) },
      { header: 'Opening float', width: 14, get: (r) => r.openingFloatSen, money: true },
      { header: 'Cash in', width: 11, get: (r) => r.cashInSen, money: true },
      { header: 'Cash out', width: 11, get: (r) => r.cashOutSen, money: true },
      { header: 'Expected cash', width: 14, get: (r) => r.expectedCashSen, money: true },
      { header: 'Counted cash', width: 14, get: (r) => r.countedCashSen, money: true },
    ],
    s.shifts,
  );

  const buf = await wb.xlsx.writeBuffer();
  return pinZipDates(new Uint8Array(buf as ArrayBuffer), s.date);
}
