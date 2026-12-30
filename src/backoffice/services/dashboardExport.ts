import { formatDateDMY, toMyt } from '../../domain/time';
import { formatRM } from '../../domain/money';
import { loadExcelJs, safeCell } from './exportData';
import {
  methodLabel, changePct, metricDef, slices, type DashboardMetrics, type MetricDef, type MetricKey,
} from './dashboardMetrics';
import { fileDate, isFullDay, windowLabel, type DateRange, type TimeWindow } from './dashboardPeriod';

export interface ExportContext {
  shopName: string;
  range: DateRange;
  /** Null when the comparison is off. */
  compare: DateRange | null;
  window: TimeWindow;
  current: DashboardMetrics;
  /** Present when `compare` is. */
  previous: DashboardMetrics | null;
  generatedAt: Date;
}

export type ColumnKind = 'text' | 'money' | 'int' | 'pct';
export interface SummaryColumn {
  header: string;
  kind: ColumnKind;
}
export type Cell = string | number | null;
export interface SummaryTable {
  title: string;
  columns: SummaryColumn[];
  rows: Cell[][];
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** A table cell as text: RM for money, `+4.5%` for a change, an en dash where there is nothing. */
export function cellText(kind: ColumnKind, v: Cell): string {
  if (v === null) return '–';
  if (typeof v === 'string') return v;
  if (kind === 'money') return formatRM(v);
  if (kind === 'pct') return `${v > 0 ? '+' : ''}${v}%`;
  return String(v);
}

/** `dd/mm/yyyy HH:MM` in Malaysia time. */
export function generatedAtText(d: Date): string {
  const { dateISO, minutes } = toMyt(d);
  return `${formatDateDMY(dateISO)} ${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export const periodText = (r: DateRange): string => `${formatDateDMY(r.from)} – ${formatDateDMY(r.to)}`;

const hourLabel = (h: number): string => `${pad(h)}:00–${pad(h)}:59`;

function timeTable(def: MetricDef, c: ExportContext): SummaryTable {
  const cur = slices(c.range, c.current);
  const prev = c.previous && c.compare ? slices(c.compare, c.previous) : null;
  const withUnpaid = def.key === 'unpaid';
  const hasPrev = prev !== null && prev.by === cur.by;
  const money = def.kind === 'money';
  const columns: SummaryColumn[] = [
    { header: cur.by === 'hour' ? 'Hour' : 'Date', kind: 'text' },
    { header: def.label, kind: money ? 'money' : 'int' },
  ];
  if (withUnpaid) columns.push({ header: 'Value', kind: 'money' });
  if (hasPrev) columns.push({ header: 'Previous period', kind: money ? 'money' : 'int' }, { header: 'Change', kind: 'pct' });
  const rows: Cell[][] = cur.slices.map((s, i) => {
    const v = def.value(s.bucket);
    const row: Cell[] = [cur.by === 'hour' ? hourLabel(Number(s.key)) : formatDateDMY(s.key), v];
    if (withUnpaid) row.push(s.bucket.unpaidSen);
    if (hasPrev) {
      const pb = prev!.slices[i];
      const pv = pb ? def.value(pb.bucket) : 0;
      row.push(pv, changePct(v, pv));
    }
    return row;
  });
  const total = def.value(c.current.totals);
  const totalRow: Cell[] = ['Total', total];
  if (withUnpaid) totalRow.push(c.current.totals.unpaidSen);
  if (hasPrev) {
    const pt = def.value(c.previous!.totals);
    totalRow.push(pt, changePct(total, pt));
  }
  rows.push(totalRow);
  return { title: cur.by === 'hour' ? 'By hour' : 'By day', columns, rows };
}

function methodTable(def: MetricDef, c: ExportContext): SummaryTable {
  const money = def.kind === 'money';
  const rows: Cell[][] = c.current.byMethod.map((m) => [methodLabel(m), def.value(m)]);
  rows.push(['Total', def.value(c.current.totals)]);
  return { title: 'By payment method', columns: [{ header: 'Payment method', kind: 'text' }, { header: def.label, kind: money ? 'money' : 'int' }], rows };
}

/** The breakdown tables for one metric: time, payment method, and item, category or discount where they apply. */
export function buildTables(key: MetricKey, c: ExportContext): SummaryTable[] {
  const def = metricDef(key);
  const tables = [timeTable(def, c)];
  if (key !== 'unpaid') tables.push(methodTable(def, c));
  if (key === 'itemCount') {
    tables.push({
      title: 'By item',
      columns: [{ header: 'Item', kind: 'text' }, { header: 'Qty', kind: 'int' }, { header: 'Net', kind: 'money' }],
      rows: c.current.byItem.map((i) => [i.name, i.qty, i.netSen]),
    });
    tables.push({
      title: 'By category',
      columns: [{ header: 'Category', kind: 'text' }, { header: 'Qty', kind: 'int' }, { header: 'Net', kind: 'money' }],
      rows: c.current.byCategory.map((i) => [i.name, i.qty, i.netSen]),
    });
  }
  if (key === 'discount') {
    tables.push({
      title: 'By promotion and discount',
      columns: [{ header: 'Discount', kind: 'text' }, { header: 'Times used', kind: 'int' }, { header: 'Amount', kind: 'money' }],
      rows: c.current.byDiscount.map((d) => [d.name, d.count, d.discountSen]),
    });
  }
  return tables;
}

/** The header lines every export carries. */
export function headerLines(label: string, c: ExportContext): Array<[string, string]> {
  return [
    ['Shop', c.shopName],
    ['Metric', label],
    ['Period', periodText(c.range)],
    ['Compared to', c.compare ? periodText(c.compare) : 'Off'],
    ['Time window', isFullDay(c.window) ? `${windowLabel(c.window)} (whole day)` : windowLabel(c.window)],
    ['Generated', generatedAtText(c.generatedAt)],
  ];
}

export function metricFileName(slug: string, range: DateRange, ext: 'xlsx' | 'pdf'): string {
  return `${slug}_${fileDate(range.from)}_${fileDate(range.to)}.${ext}`;
}

type Sheet = { label: string; tables: SummaryTable[] };

const sheetsOf = (keys: MetricKey[], c: ExportContext): Sheet[] =>
  keys.map((key) => ({ label: metricDef(key).label, tables: buildTables(key, c) }));

async function workbookOf(sheets: Sheet[], c: ExportContext): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = c.generatedAt;
  for (const sheet of sheets) {
    const ws = wb.addWorksheet(sheet.label.replace(/[*?:\/[\]]/g, ' ').slice(0, 31).trim());
    ws.columns = [{ width: 30 }, { width: 22 }, { width: 22 }, { width: 22 }, { width: 14 }];
    for (const [k, v] of headerLines(sheet.label, c)) {
      const r = ws.addRow([safeCell(k), safeCell(v)]);
      r.getCell(1).font = { bold: true };
    }
    for (const t of sheet.tables) {
      ws.addRow([]);
      ws.addRow([safeCell(t.title)]).font = { bold: true, size: 12 };
      ws.addRow(t.columns.map((col) => safeCell(col.header))).font = { bold: true };
      for (const row of t.rows) {
        const added = ws.addRow(
          row.map((v, i) => {
            const kind = t.columns[i]!.kind;
            if (v === null) return '';
            if (typeof v === 'number' && kind === 'money') return v / 100;
            return safeCell(v);
          }),
        );
        t.columns.forEach((col, i) => {
          if (col.kind === 'money') added.getCell(i + 1).numFmt = '0.00';
          if (col.kind === 'pct') added.getCell(i + 1).numFmt = '0.0"%"';
        });
      }
    }
  }
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

// The PDF's built-in font has Western European letters only (Windows-1252). No Chinese font ships with the app,
// so other letters are shown as (?) with a note, never as broken signs.
const UNPRINTABLE = /[^\t\n\r\x20-\x7e\xa0-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]+/g;
export const PDF_LETTERS_NOTE = 'Names shown as (?) use letters this PDF cannot print. Download the Excel file to see them.';

async function pdfOf(sheets: Sheet[], c: ExportContext): Promise<Uint8Array> {
  const [{ jsPDF }, at] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
  const autoTable = at.autoTable ?? at.default;
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const every = [c.shopName, ...sheets.flatMap((s) => [s.label, ...s.tables.flatMap((t) => [t.title, ...t.rows.flat().map(String)])])];
  const lost = every.some((s) => s.search(UNPRINTABLE) >= 0);
  const print = (s: string) => s.replace(UNPRINTABLE, '(?)');
  sheets.forEach((sheet, idx) => {
    if (idx > 0) doc.addPage();
    let y = 48;
    doc.setFontSize(16);
    doc.text(print(c.shopName), 40, y);
    y += 20;
    doc.setFontSize(12);
    doc.text(print(sheet.label), 40, y);
    y += 16;
    doc.setFontSize(9);
    if (lost) {
      doc.text(PDF_LETTERS_NOTE, 40, y);
      y += 12;
    }
    for (const [k, v] of headerLines(sheet.label, c).filter(([k]) => k !== 'Shop' && k !== 'Metric')) {
      doc.text(print(`${k}: ${v}`), 40, y);
      y += 12;
    }
    y += 6;
    for (const t of sheet.tables) {
      doc.setFontSize(10);
      doc.text(print(t.title), 40, y);
      autoTable(doc, {
        startY: y + 6,
        head: [t.columns.map((col) => print(col.header))],
        body: t.rows.map((r) => r.map((v, i) => print(cellText(t.columns[i]!.kind, v)))),
        styles: { fontSize: 8 },
        headStyles: { fillColor: [164, 0, 0] },
        columnStyles: Object.fromEntries(t.columns.map((col, i) => [i, { halign: col.kind === 'text' ? 'left' : 'right' }])),
        margin: { left: 40, right: 40 },
      });
      y = ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 60) + 18;
    }
    doc.setFontSize(8);
    doc.text(`Generated ${generatedAtText(c.generatedAt)}`, 40, 810);
  });
  return new Uint8Array(doc.output('arraybuffer') as ArrayBuffer);
}

/** One sheet per metric: the header lines, then each breakdown table. */
export const buildMetricWorkbook = (keys: MetricKey[], c: ExportContext): Promise<Uint8Array> => workbookOf(sheetsOf(keys, c), c);

/** The PDF of one or more metrics, one page break per metric. jspdf is loaded on demand. */
export const buildMetricPdf = (keys: MetricKey[], c: ExportContext): Promise<Uint8Array> => pdfOf(sheetsOf(keys, c), c);

/** The Sales trend card's current view as one sheet (or page) of tables. */
export const buildTrendWorkbook = (label: string, tables: SummaryTable[], c: ExportContext): Promise<Uint8Array> =>
  workbookOf([{ label, tables }], c);
export const buildTrendPdf = (label: string, tables: SummaryTable[], c: ExportContext): Promise<Uint8Array> =>
  pdfOf([{ label, tables }], c);
