import { formatDateDMY } from '../../domain';
import { TRANSFER_STATUS_LABELS, transferLabel, type TransferStatus } from '../../domain/transfers';
import type { SoldBy } from '../../domain/types';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Filter, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { mytDayAfter, mytDayStart } from '../format';
import { loadExcelJs, neutraliseFormula, safeCell } from './exportData';

/*
 * Stock transfers between outlets in the back office. Reads are plain table selects (row-level security and the `stock`
 * permission decide what comes back); every write goes through an RPC, which moves the stock and keeps the figures.
 */

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => Number(v ?? 0);
const when = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const REASONS: Record<string, string> = {
  'must be different': 'Choose two different outlets',
  'only a draft can be edited': 'Only a draft can be changed',
  'only a draft can be sent': 'This transfer was already sent',
  'send the transfer before receiving it': 'Send the transfer before receiving it',
  'a cancelled transfer cannot be received': 'This transfer was cancelled',
  'a received transfer cannot be cancelled': 'This transfer was already received and cannot be cancelled',
};

/** A server rejection becomes a ValidationError (the server's own sentence is already readable). */
async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** The send was refused only because the source holds less than the transfer: the person may confirm and send anyway. */
export const isInsufficientStock = (e: unknown): boolean => e instanceof Error && /Confirm to send anyway/i.test(e.message);

export interface Transfer {
  id: string;
  transferNo: number;
  label: string;
  fromOutletId: string;
  toOutletId: string;
  remark: string;
  status: TransferStatus;
  version: number;
  createdByLabel: string;
  createdAt: string;
  sentAt: string | null;
  sentByLabel: string;
  sendOverConfirmed: boolean;
  receivedAt: string | null;
  receivedByLabel: string;
  receiveNote: string;
  lossSen: number;
  cancelledAt: string | null;
  cancelReason: string;
  cancelledAfterSend: boolean;
}

export interface TransferLine {
  id: string;
  lineNo: number;
  variantId: string;
  description: string;
  soldBy: SoldBy;
  qty: number;
  unitCostSen: number;
  overQty: number;
  qtyReceived: number | null;
  qtyShort: number;
}

export interface TransferDetail {
  transfer: Transfer;
  lines: TransferLine[];
}

const asTransfer = (r: Row): Transfer => {
  const c = toCamel(r);
  return {
    id: text(c.id), transferNo: num(c.transferNo), label: transferLabel(num(c.transferNo)), fromOutletId: text(c.fromOutletId), toOutletId: text(c.toOutletId),
    remark: text(c.remark), status: text(c.status) as TransferStatus, version: num(c.version), createdByLabel: text(c.createdByLabel), createdAt: text(c.createdAt),
    sentAt: when(c.sentAt), sentByLabel: text(c.sentByLabel), sendOverConfirmed: c.sendOverConfirmed === true, receivedAt: when(c.receivedAt),
    receivedByLabel: text(c.receivedByLabel), receiveNote: text(c.receiveNote), lossSen: num(c.lossSen), cancelledAt: when(c.cancelledAt),
    cancelReason: text(c.cancelReason), cancelledAfterSend: c.cancelledAfterSend === true,
  };
};

const asLine = (r: Row): TransferLine => {
  const c = toCamel(r);
  return {
    id: text(c.id), lineNo: num(c.lineNo), variantId: text(c.variantId), description: text(c.description), soldBy: (text(c.soldBy) || 'unit') as SoldBy,
    qty: num(c.qty), unitCostSen: num(c.unitCostSen), overQty: num(c.overQty), qtyReceived: c.qtyReceived === null || c.qtyReceived === undefined ? null : num(c.qtyReceived),
    qtyShort: num(c.qtyShort),
  };
};

export interface TransferFilter {
  status?: TransferStatus | '';
  /** Transfers going out of or coming into this outlet (leave out for every outlet). */
  outletId?: string | null;
  from?: string;
  to?: string;
}

/** Transfers, newest first, narrowed by status, outlet and the day they were made. */
export async function listTransfers(deps: BoDeps, f: TransferFilter = {}): Promise<Transfer[]> {
  const filters: Filter[] = [];
  if (f.status) filters.push({ col: 'status', op: 'eq', value: f.status });
  if (f.from) {
    const start = mytDayStart(f.from);
    if (start === null) throw new ValidationError('The from date is not a real day');
    filters.push({ col: 'created_at', op: 'gte', value: start });
  }
  if (f.to) {
    const after = mytDayAfter(f.to);
    if (after === null) throw new ValidationError('The to date is not a real day');
    filters.push({ col: 'created_at', op: 'lt', value: after });
  }
  const rows = await selectAll(deps.gw, 'stock_transfers', { filters, order: [{ col: 'transfer_no', desc: true }] });
  const all = rows.map(asTransfer);
  return f.outletId ? all.filter((t) => t.fromOutletId === f.outletId || t.toOutletId === f.outletId) : all;
}

export async function loadTransfer(deps: BoDeps, id: string): Promise<TransferDetail> {
  const [row] = await deps.gw.select('stock_transfers', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
  if (!row) throw new ValidationError('That transfer was not found');
  const lines = await selectAll(deps.gw, 'stock_transfer_lines', { filters: [{ col: 'transfer_id', op: 'eq', value: id }], order: [{ col: 'line_no' }] });
  return { transfer: asTransfer(row), lines: lines.map(asLine) };
}

export interface TransferLineInput {
  variantId: string;
  qty: number;
}

export interface TransferInput {
  /** Set to change a draft; leave out to make a new transfer. */
  id?: string;
  /** Makes creating safe to retry: send the same one again after a failed attempt. */
  requestId?: string;
  fromOutletId: string;
  toOutletId: string;
  remark: string;
  lines: TransferLineInput[];
}

export interface TransferHead {
  id: string;
  transferNo: number;
  label: string;
  status: string;
  version: number;
  duplicate?: boolean;
}

/** Creates a draft transfer or replaces the contents of a draft. No stock moves until it is sent. */
export async function saveTransfer(deps: BoDeps, t: TransferInput): Promise<TransferHead> {
  if (!t.fromOutletId) throw new ValidationError('Choose the outlet the goods come from');
  if (!t.toOutletId) throw new ValidationError('Choose the outlet the goods go to');
  if (t.fromOutletId === t.toOutletId) throw new ValidationError('Choose two different outlets');
  if (t.lines.length === 0) throw new ValidationError('Add at least one item');
  return readable(() =>
    deps.gw.rpc<TransferHead>('bo_transfer_save', {
      p: {
        id: t.id ?? null, request_id: t.id ? null : (t.requestId ?? deps.newId()), from_outlet_id: t.fromOutletId, to_outlet_id: t.toOutletId,
        remark: t.remark.trim(), lines: t.lines.map((l) => ({ variant_id: l.variantId, qty: l.qty })),
      },
    }));
}

/** Takes the goods out of the source outlet. Refused with "Confirm to send anyway" when it holds less, unless `confirmInsufficient`. */
export async function sendTransfer(deps: BoDeps, id: string, opts: { requestId?: string; confirmInsufficient?: boolean; baseVersion?: number } = {}): Promise<TransferHead & { overConfirmed?: boolean }> {
  return readable(() =>
    deps.gw.rpc<TransferHead & { overConfirmed?: boolean }>('bo_transfer_send', {
      p: { id, request_id: opts.requestId ?? deps.newId(), confirm_insufficient: opts.confirmInsufficient === true, base_version: opts.baseVersion ?? null },
    }));
}

export interface ReceiveLineInput {
  lineId: string;
  /** What arrived: 0 up to what was sent. */
  qty: number;
}

export interface ReceiveResult extends TransferHead {
  lossSen?: number;
  shortLines?: number;
}

/** Puts the goods into the destination. Every line is listed; a shortage is written off and shown on the document. */
export async function receiveTransfer(deps: BoDeps, id: string, lines: ReceiveLineInput[], opts: { requestId: string; note?: string }): Promise<ReceiveResult> {
  if (lines.length === 0) throw new ValidationError('Enter what arrived');
  return readable(() =>
    deps.gw.rpc<ReceiveResult>('bo_transfer_receive', {
      p: { id, request_id: opts.requestId, note: (opts.note ?? '').trim(), lines: lines.map((l) => ({ line_id: l.lineId, qty: l.qty })) },
    }));
}

/** Cancels a draft, or a sent transfer (the goods go back to the source outlet). */
export async function cancelTransfer(deps: BoDeps, id: string, reason = '', requestId?: string): Promise<TransferHead & { goodsReturned?: boolean }> {
  return readable(() =>
    deps.gw.rpc<TransferHead & { goodsReturned?: boolean }>('bo_transfer_cancel', { p: { id, request_id: requestId ?? deps.newId(), reason: reason.trim() } }));
}

// ---------------------------------------------------------------- in transit

export interface InTransitRow {
  variantId: string;
  fromOutletId: string;
  toOutletId: string;
  qty: number;
  transferId: string;
}

/** What is on the road right now: the lines of sent transfers. The shop's whole stock is what the outlets hold plus this. */
export async function loadInTransit(deps: BoDeps): Promise<InTransitRow[]> {
  const rows = await selectAll(deps.gw, 'stock_in_transit', { order: [{ col: 'variant_id' }, { col: 'transfer_id' }] });
  return rows.map((r) => {
    const c = toCamel(r);
    return { variantId: text(c.variantId), fromOutletId: text(c.fromOutletId), toOutletId: text(c.toOutletId), qty: num(c.qty), transferId: text(c.transferId) };
  });
}

// ---------------------------------------------------------------- Excel

export interface TransferExportData {
  transfers: Transfer[];
  lines: Array<TransferLine & { transferId: string }>;
  outletName: (id: string) => string;
}

export async function loadTransferExport(deps: BoDeps, transfers: Transfer[], outletName: (id: string) => string): Promise<TransferExportData> {
  const lines: TransferExportData['lines'] = [];
  for (let i = 0; i < transfers.length; i += 100) {
    const ids = transfers.slice(i, i + 100).map((t) => t.id);
    const rows = await selectAll(deps.gw, 'stock_transfer_lines', { filters: [{ col: 'transfer_id', op: 'in', value: ids }], order: [{ col: 'transfer_id' }, { col: 'line_no' }] });
    for (const r of rows) lines.push({ ...asLine(r), transferId: text(r.transfer_id) });
  }
  return { transfers, lines, outletName };
}

const rm = (sen: number): number => sen / 100;
const day = (iso: string | null): string => (iso ? formatDateDMY(iso.slice(0, 10)) : '');

export const transferExportFileName = (today: string): string => `stock-transfers_${today}.xlsx`;

/** A workbook of the transfers and their lines. Every text cell is made formula-safe. */
export async function buildTransferWorkbook(data: TransferExportData): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  const label = new Map(data.transfers.map((t) => [t.id, t.label]));
  const sheet = (name: string, columns: Array<{ key: string; header: string; money?: boolean }>, rows: Array<Record<string, unknown>>) => {
    const ws = wb.addWorksheet(name);
    ws.columns = columns.map((c) => ({ header: neutraliseFormula(c.header), key: c.key, width: Math.max(12, c.header.length + 2), style: c.money ? { numFmt: '0.00' } : {} }));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    for (const r of rows) ws.addRow(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, safeCell(v)])));
  };
  sheet('Transfers', [
    { key: 'no', header: 'Transfer' }, { key: 'from', header: 'From' }, { key: 'to', header: 'To' }, { key: 'status', header: 'Status' }, { key: 'created', header: 'Created' },
    { key: 'sent', header: 'Sent' }, { key: 'received', header: 'Received' }, { key: 'loss', header: 'Shortage written off (RM)', money: true }, { key: 'remark', header: 'Remark' },
  ], data.transfers.map((t) => ({
    no: t.label, from: data.outletName(t.fromOutletId), to: data.outletName(t.toOutletId), status: TRANSFER_STATUS_LABELS[t.status], created: day(t.createdAt),
    sent: day(t.sentAt), received: day(t.receivedAt), loss: rm(t.lossSen), remark: t.remark,
  })));
  sheet('Lines', [
    { key: 'no', header: 'Transfer' }, { key: 'item', header: 'Item' }, { key: 'soldBy', header: 'Sold by' }, { key: 'sent', header: 'Sent (pieces or g)' },
    { key: 'received', header: 'Received (pieces or g)' }, { key: 'short', header: 'Short (pieces or g)' }, { key: 'cost', header: 'Unit cost (RM)', money: true },
  ], data.lines.map((l) => ({
    no: label.get(l.transferId) ?? '', item: l.description, soldBy: l.soldBy, sent: l.qty, received: l.qtyReceived ?? '', short: l.qtyShort, cost: rm(l.unitCostSen),
  })));
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}
