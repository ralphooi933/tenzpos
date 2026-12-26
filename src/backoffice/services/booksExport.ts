import { exportJournal, exportPhotos, exportSummary, type ExportSummary, type JournalLine } from './booksReports';
import { loadExcelJs, safeCell, toCsv } from './exportData';
import type { BoDeps } from '../deps';

/*
 * The books for an accountant: an Excel workbook, or CSV files in a zip, and the supplier bill photos as zips of a
 * manageable size. Large periods are handled a page at a time: a CSV file is kept as many small pieces, never as one
 * string. Text that a spreadsheet would run as a formula is neutralised (toCsv and safeCell do that).
 */

/** Excel holds the whole workbook in memory: beyond this many journal lines only the CSV has them all. */
export const EXCEL_JOURNAL_LIMIT = 30_000;
/** Bill photos go into zips of about this size. */
export const PHOTO_PART_BYTES = 40 * 1024 * 1024;

type Cell = string | number | null;
interface Column { key: string; header: string; money?: boolean }
interface Sheet { name: string; file: string; columns: Column[]; rows: Array<Record<string, Cell>> }

const rm = (sen: number): number => sen / 100;

const JOURNAL: Column[] = [
  { key: 'no', header: 'Entry' }, { key: 'date', header: 'Date' }, { key: 'happened', header: 'Happened on' }, { key: 'source', header: 'From' },
  { key: 'memo', header: 'Description' }, { key: 'code', header: 'Account' }, { key: 'name', header: 'Account name' },
  { key: 'debit', header: 'Debit RM', money: true }, { key: 'credit', header: 'Credit RM', money: true }, { key: 'by', header: 'Recorded by' },
];

const journalRow = ([no, date, happened, source, memo, code, name, debit, credit, by]: JournalLine): Record<string, Cell> =>
  ({ no, date, happened, source, memo, code, name, debit: rm(debit), credit: rm(credit), by });

/** The sheets other than the journal. */
export function summarySheets(s: ExportSummary): Sheet[] {
  return [
    {
      name: 'Chart of accounts', file: 'chart_of_accounts', columns: [{ key: 'code', header: 'Account' }, { key: 'name', header: 'Name' }, { key: 'type', header: 'Kind' }],
      rows: s.accounts.map((a) => ({ code: a.code, name: a.name, type: a.type.replace(/_/g, ' ') })),
    },
    {
      name: 'Trial balance', file: 'trial_balance',
      columns: [{ key: 'code', header: 'Account' }, { key: 'name', header: 'Name' }, { key: 'opening', header: 'At start RM', money: true },
        { key: 'debit', header: 'Debits RM', money: true }, { key: 'credit', header: 'Credits RM', money: true }, { key: 'closing', header: 'At end RM', money: true }],
      rows: s.accounts.filter((a) => a.openingSen || a.debitSen || a.creditSen || a.closingSen)
        .map((a) => ({ code: a.code, name: a.name, opening: rm(a.openingSen), debit: rm(a.debitSen), credit: rm(a.creditSen), closing: rm(a.closingSen) })),
    },
    {
      name: 'Suppliers', file: 'supplier_balances',
      columns: [{ key: 'name', header: 'Supplier' }, { key: 'regNo', header: 'Registration no.' }, { key: 'tin', header: 'TIN' }, { key: 'owed', header: 'You owe RM', money: true }],
      rows: s.suppliers.map((x) => ({ name: x.name, regNo: x.regNo, tin: x.tin, owed: rm(x.owedSen) })),
    },
    {
      name: 'Customers', file: 'customer_balances',
      columns: [{ key: 'name', header: 'Customer' }, { key: 'regNo', header: 'Registration no.' }, { key: 'tin', header: 'TIN' },
        { key: 'owed', header: 'Owes you RM', money: true }, { key: 'advance', header: 'Paid ahead RM', money: true }],
      rows: s.customers.map((x) => ({ name: x.name, regNo: x.regNo, tin: x.tin, owed: rm(x.owedSen), advance: rm(x.advanceSen) })),
    },
  ];
}

/** Hands every journal line to `take`, a page at a time. */
async function journal(deps: BoDeps, from: string, to: string, total: number, take: (rows: JournalLine[]) => void, progress?: (text: string) => void) {
  let after = 0;
  let done = 0;
  for (;;) {
    const page = await exportJournal(deps, from, to, after);
    take(page.rows);
    done += page.rows.length;
    progress?.(`Journal: ${done} of ${total} lines`);
    if (!page.more || page.next === null) return;
    after = page.next;
  }
}

export async function buildExcel(deps: BoDeps, from: string, to: string, progress?: (text: string) => void): Promise<{ blob: Blob; cut: boolean }> {
  const summary = await exportSummary(deps, from, to);
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  const add = (name: string, columns: Column[]) => {
    const ws = wb.addWorksheet(name);
    ws.columns = columns.map((c) => ({ key: c.key, header: c.header, width: c.key === 'memo' || c.key === 'name' ? 36 : 16, style: c.money ? { numFmt: '#,##0.00' } : {} }));
    ws.getRow(1).font = { bold: true };
    return ws;
  };
  const put = (ws: ReturnType<typeof add>, row: Record<string, Cell>) => ws.addRow(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, safeCell(v)])));
  for (const s of summarySheets(summary)) {
    const ws = add(s.name, s.columns);
    for (const r of s.rows) put(ws, r);
  }
  const cut = summary.lines > EXCEL_JOURNAL_LIMIT;
  const ws = add('Journal', JOURNAL);
  if (cut) put(ws, { memo: `Too many lines for Excel: ${summary.lines}. Use the CSV files, which have them all.` });
  else await journal(deps, from, to, summary.lines, (rows) => rows.forEach((r) => put(ws, journalRow(r))), progress);
  const buf = await wb.xlsx.writeBuffer();
  return { blob: new Blob([buf as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), cut };
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export interface ZipEntry { name: string; parts: Uint8Array[] }

/** A store-only zip of files given in pieces; the pieces are never joined into one buffer. */
export function zipParts(files: ZipEntry[]): Blob {
  const enc = new TextEncoder();
  const body: BlobPart[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    let c = 0xffffffff;
    let size = 0;
    for (const part of f.parts) {
      for (const byte of part) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8);
      size += part.length;
    }
    const crc = (c ^ 0xffffffff) >>> 0;
    // Flag 0x0800: the name is UTF-8. The date is fixed (1 January 1980).
    const header = (length: number, signature: number, at: number, extra: (d: DataView) => void) => {
      const out = new Uint8Array(length + name.length);
      const d = new DataView(out.buffer);
      d.setUint32(0, signature, true);
      d.setUint16(at, 20, true);
      d.setUint16(at + 2, 0x0800, true);
      d.setUint16(at + 8, 0x21, true);
      d.setUint32(at + 10, crc, true);
      d.setUint32(at + 14, size, true);
      d.setUint32(at + 18, size, true);
      d.setUint16(at + 22, name.length, true);
      extra(d);
      out.set(name, length);
      return out;
    };
    const local = header(30, 0x04034b50, 4, () => undefined);
    directory.push(header(46, 0x02014b50, 6, (d) => { d.setUint16(4, 20, true); d.setUint32(42, offset, true); }));
    body.push(local as BlobPart, ...(f.parts as BlobPart[]));
    offset += local.length + size;
  }
  const size = directory.reduce((n, p) => n + p.length, 0);
  const end = new Uint8Array(22);
  const d = new DataView(end.buffer);
  d.setUint32(0, 0x06054b50, true);
  d.setUint16(8, files.length, true);
  d.setUint16(10, files.length, true);
  d.setUint32(12, size, true);
  d.setUint32(16, offset, true);
  return new Blob([...body, ...(directory as BlobPart[]), end as BlobPart], { type: 'application/zip' });
}

export async function buildCsvZip(deps: BoDeps, from: string, to: string, progress?: (text: string) => void): Promise<Blob> {
  const summary = await exportSummary(deps, from, to);
  const enc = new TextEncoder();
  const files: ZipEntry[] = summarySheets(summary).map((s) => ({ name: `${s.file}.csv`, parts: [enc.encode(toCsv(s.rows, s.columns))] }));
  // The header is written once; later pages drop theirs.
  const lines: Uint8Array[] = [enc.encode(toCsv([], JOURNAL))];
  await journal(deps, from, to, summary.lines, (rows) => {
    const csv = toCsv(rows.map(journalRow), JOURNAL);
    lines.push(enc.encode(csv.slice(csv.indexOf('\r\n') + 2)));
  }, progress);
  files.push({ name: 'journal.csv', parts: lines });
  return zipParts(files);
}

export type Photo = ExportSummary['photos'][number];

/** The photos in groups of about PHOTO_PART_BYTES. */
export function photoGroups(photos: Photo[], limit = PHOTO_PART_BYTES): Photo[][] {
  const out: Photo[][] = [];
  let size = 0;
  for (const p of photos) {
    if (!out.length || size + p.size > limit || out[out.length - 1]!.length >= 1000) {
      out.push([]);
      size = 0;
    }
    out[out.length - 1]!.push(p);
    size += p.size;
  }
  return out;
}

/** A file name made of what a person typed: only plain characters, so it cannot reach outside its folder. */
export function photoName(p: Photo, index: number): string {
  const word = (s: string) => s.replace(/[^\p{L}\p{N} _-]+/gu, '_').trim().slice(0, 40) || 'bill';
  const ext = p.mime === 'image/png' ? 'png' : p.mime === 'application/pdf' ? 'pdf' : p.mime === 'image/webp' ? 'webp' : 'jpg';
  return `bills/${String(index).padStart(4, '0')}_${p.date ?? 'undated'}_${word(p.supplier)}_${word(p.number)}_p${p.page}.${ext}`;
}

const bytes = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

export async function buildPhotoZip(deps: BoDeps, photos: Photo[], firstIndex: number, progress?: (text: string) => void): Promise<Blob> {
  const files: ZipEntry[] = [];
  for (let at = 0; at < photos.length; at += 10) {
    const batch = photos.slice(at, at + 10);
    const rows = await exportPhotos(deps, batch.map((p) => p.id));
    batch.forEach((p, i) => {
      const found = rows.find((r) => r.id === p.id);
      // A copy with a picture missing would be taken for the whole one.
      if (!found) throw new Error('A picture could not be read, so no copy was made. Close this screen, open it again and retry.');
      files.push({ name: photoName(p, firstIndex + at + i), parts: [bytes(found.data)] });
    });
    progress?.(`Photos: ${Math.min(at + 10, photos.length)} of ${photos.length}`);
  }
  return zipParts(files);
}
