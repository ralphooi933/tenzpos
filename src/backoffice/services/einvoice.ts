import { ValidationError } from '../../counter/services/errors';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import {
  buyerFormatProblem, cleanBuyer, emptyBuyer, MAX_DOC_BYTES, toUblDocument,
  type BuyerDetails, type DocKind, type EinvoiceDoc, type SupplierDetails,
} from '../../domain/einvoice';
import { formatDateDMY } from '../../domain';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';
import { loadExcelJs, neutraliseFormula, safeCell } from './exportData';
import { zipFiles } from './zip';

/*
 * The e-invoice (MyInvois) export. The server works out the documents and keeps the log; the field mapping is in
 * src/domain/einvoice.ts. Export only: nothing is sent to LHDN.
 */

export interface OutletAddress {
  outlet_id: string;
  address1: string;
  address2: string;
  city: string;
  postcode: string;
  state_code: string;
  phone: string;
}

export interface EinvoiceSettings {
  supplier: SupplierDetails;
  /** False until the details were saved once (the form then starts from the receipt settings). */
  saved: boolean;
  outlets: OutletAddress[];
}

export const emptySupplier = (): SupplierDetails => ({
  supplier_name: '', tin: '', reg_type: 'BRN', reg_no: '', sst_no: '', ttx_no: '', msic_code: '', business_activity: '',
  tax_type: '02', address1: '', address2: '', city: '', postcode: '', state_code: '', email: '', phone: '',
});

export interface Problem { saleId: string | null; where: string; message: string }

export interface Preview {
  month: string;
  outletId: string | null;
  documents: EinvoiceDoc[];
  removed: Array<{ key: string; no: string; payableSen: number }>;
  suppliers: Record<string, SupplierDetails>;
  problems: Problem[];
  warnings: string[];
  /** The sales report's figures for the same month and outlet. */
  report: { netSen: number; sstSen: number; serviceChargeSen: number; roundingSen: number; revenueSen: number };
  exported: { receipts: number; documents: number; lastAt: string | null; lastBy: string | null };
}

export interface ExportedPreview extends Preview { exportId: string; exportedAt: string }

/** `YYYY-MM` to the first day of the month, or an error. */
export function monthStart(month: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ValidationError('Choose a month');
  return `${month}-01`;
}

async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') {
      const r = e.reason;
      const text = r === 'already exported' ? 'Some of this was exported before. Export again to confirm.'
        : r === 'sale already exported' ? 'This sale has been exported, so its buyer details can no longer change.'
          : r.startsWith('no permission') ? 'You do not have permission for e-invoices.'
            : r.charAt(0).toUpperCase() + r.slice(1);
      throw new ValidationError(text);
    }
    throw e;
  }
}

export async function loadEinvoiceSettings(deps: BoDeps): Promise<EinvoiceSettings> {
  const r = await readable(() => deps.gw.rpc<{ supplier: SupplierDetails | null; outlets: OutletAddress[]; prefill: Partial<SupplierDetails> | null }>('bo_einvoice_settings', {}));
  return {
    supplier: { ...emptySupplier(), ...(r.supplier ?? r.prefill ?? {}) },
    saved: r.supplier !== null,
    outlets: r.outlets,
  };
}

export async function saveEinvoiceSettings(deps: BoDeps, s: SupplierDetails): Promise<void> {
  await readable(() => deps.gw.rpc('bo_einvoice_settings_save', { p: s }));
}

/** An empty first address line removes the outlet's own address. */
export async function saveOutletAddress(deps: BoDeps, a: OutletAddress): Promise<void> {
  await readable(() => deps.gw.rpc('bo_einvoice_outlet_save', { p: a }));
}

export interface EinvoiceSale {
  saleId: string;
  receiptNo: string;
  date: string;
  totalSen: number;
  voided: boolean;
  outletId: string;
  buyerName: string | null;
  hasBuyer: boolean;
  exported: boolean;
}

/** Sales by receipt number, or (with no text) the month's sales that have buyer details. */
export async function searchEinvoiceSales(deps: BoDeps, month: string, text = ''): Promise<EinvoiceSale[]> {
  return readable(() => deps.gw.rpc<EinvoiceSale[]>('bo_einvoice_sales', { p_month: monthStart(month), p_text: text.trim() === '' ? null : text.trim() }));
}

export async function loadBuyer(deps: BoDeps, saleId: string): Promise<{ buyer: BuyerDetails | null; exported: boolean }> {
  const r = await readable(() => deps.gw.rpc<{ buyer: Record<string, unknown> | null; exported: boolean }>('bo_einvoice_buyer', { p_sale_id: saleId }));
  if (!r.buyer) return { buyer: null, exported: r.exported };
  const { source: _source, ...rest } = r.buyer;
  return { buyer: { ...emptyBuyer(), ...(toCamel(rest) as Partial<BuyerDetails>) }, exported: r.exported };
}

export async function saveBuyer(deps: BoDeps, saleId: string, buyer: BuyerDetails): Promise<void> {
  const b = cleanBuyer(buyer);
  if (b.name === '') throw new ValidationError('Enter the buyer name');
  const problem = buyerFormatProblem(b);
  if (problem) throw new ValidationError(problem);
  await readable(() => deps.gw.rpc('bo_einvoice_buyer_save', { p: { sale_id: saleId, ...toSnake(b) } }));
}

export async function removeBuyer(deps: BoDeps, saleId: string): Promise<void> {
  await readable(() => deps.gw.rpc('bo_einvoice_buyer_save', { p: { sale_id: saleId, remove: true } }));
}

export async function previewExport(deps: BoDeps, month: string, outletId: string | null): Promise<Preview> {
  return readable(() => deps.gw.rpc<Preview>('bo_einvoice_preview', { p_month: monthStart(month), p_outlet: outletId }));
}

export async function recordExport(deps: BoDeps, month: string, outletId: string | null, again: boolean): Promise<ExportedPreview> {
  return readable(() => deps.gw.rpc<ExportedPreview>('bo_einvoice_export', { p_month: monthStart(month), p_outlet: outletId, p_again: again }));
}

export interface ExportLogRow {
  id: string;
  month: string;
  outletId: string | null;
  at: string;
  by: string;
  documents: number;
  netSen: number;
}

export async function exportHistory(deps: BoDeps): Promise<ExportLogRow[]> {
  return readable(() => deps.gw.rpc<ExportLogRow[]>('bo_einvoice_history', {}));
}

// ---------------------------------------------------------------- files

export const KIND_LABELS: Record<DocKind, string> = { invoice: 'Invoice', consolidated: 'Consolidated invoice', credit_note: 'Credit note' };
export const STATUS_LABELS: Record<EinvoiceDoc['status'], string> = { new: 'New', unchanged: 'Exported before', changed: 'Changed since export' };

/** +1 for an invoice, -1 for a credit note: signed amounts add up to the sales report. */
export const sign = (d: Pick<EinvoiceDoc, 'kind'>): 1 | -1 => (d.kind === 'credit_note' ? -1 : 1);

export function totalsOf(docs: readonly EinvoiceDoc[]): { netSen: number; chargeSen: number; sstSen: number; roundingSen: number; payableSen: number } {
  const t = { netSen: 0, chargeSen: 0, sstSen: 0, roundingSen: 0, payableSen: 0 };
  for (const d of docs) for (const k of Object.keys(t) as Array<keyof typeof t>) t[k] += sign(d) * d[k];
  return t;
}

export async function buildSummary(p: Preview, outletName: (id: string) => string): Promise<Uint8Array<ArrayBuffer>> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  const sheet = (name: string, headers: Array<[string, boolean?]>, rows: unknown[][]) => {
    const ws = wb.addWorksheet(name);
    ws.columns = headers.map(([h, money]) => ({ header: neutraliseFormula(h), width: Math.max(14, h.length + 2), style: money ? { numFmt: '0.00' } : {} }));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    for (const r of rows) ws.addRow(r.map(safeCell));
  };
  const rm = (sen: number): number => sen / 100;
  const t = totalsOf(p.documents);
  sheet(
    'Documents',
    [['Number'], ['Type'], ['From'], ['To'], ['Outlet'], ['Buyer'], ['Original document'], ['Sales before tax (RM)', true],
      ['Service charge (RM)', true], ['SST (RM)', true], ['Rounding (RM)', true], ['Total (RM)', true], ['Export status']],
    [
      ...p.documents.map((d) => [
        d.no, KIND_LABELS[d.kind], formatDateDMY(d.periodStart), formatDateDMY(d.periodEnd), outletName(d.outletId),
        d.buyer?.name ?? 'General Public', d.original?.no ?? '', rm(sign(d) * d.netSen), rm(sign(d) * d.chargeSen),
        rm(sign(d) * d.sstSen), rm(sign(d) * d.roundingSen), rm(sign(d) * d.payableSen), STATUS_LABELS[d.status],
      ]),
      ['Total (credit notes taken off)', '', '', '', '', '', '', rm(t.netSen), rm(t.chargeSen), rm(t.sstSen), rm(t.roundingSen), rm(t.payableSen), ''],
    ],
  );
  sheet(
    'Receipts',
    [['Receipt'], ['Date'], ['Document'], ['Type'], ['Total (RM)', true]],
    p.documents.flatMap((d) => d.receipts.map((r) => [r.receiptNo, formatDateDMY(r.date), d.no, KIND_LABELS[d.kind], rm(sign(d) * r.payableSen)])),
  );
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

export interface ExportFiles {
  name: string;
  zip: Uint8Array;
  /** Documents over the size MyInvois accepts. */
  tooLarge: string[];
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9_-]+/g, '_');

/** One JSON file per document and the summary spreadsheet, zipped. */
export async function buildExportFiles(p: Preview, issuedAt: Date, outletName: (id: string) => string): Promise<ExportFiles> {
  const enc = new TextEncoder();
  const tooLarge: string[] = [];
  // Two numbers can read the same once made safe for a file name.
  const taken = new Set<string>();
  const fileName = (folder: string, no: string): string => {
    const base = `${folder}/${safeName(no)}`;
    let name = `${base}.json`;
    for (let n = 2; taken.has(name); n += 1) name = `${base}_${n}.json`;
    taken.add(name);
    return name;
  };
  const files = p.documents.map((d) => {
    const data = enc.encode(JSON.stringify(toUblDocument(d, p.suppliers[d.outletId]!, issuedAt)));
    if (data.length > MAX_DOC_BYTES) tooLarge.push(d.no);
    return { name: fileName(d.kind === 'credit_note' ? 'credit-notes' : 'invoices', d.no), data };
  });
  files.push({ name: 'summary.xlsx', data: await buildSummary(p, outletName) });
  return { name: `einvoice_${p.month}.zip`, zip: zipFiles(files), tooLarge };
}
