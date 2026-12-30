import { formatDateDMY } from '../../domain';
import { PO_STATUS_LABELS, poLabel, suggestReorderQty, type PoStatus } from '../../domain/purchasing';
import type { SoldBy } from '../../domain/types';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { selectAll, type Filter, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { assertUnchanged, snapshot } from './unchanged';
import { mytDayAfter, mytDayStart } from '../format';
import { loadExcelJs, neutraliseFormula, safeCell } from './exportData';

/*
 * Suppliers and purchase orders in the back office. Reads are plain table selects (row-level security and the `purchasing`
 * permission decide what comes back); every write goes through an RPC, which works the totals out again on the server.
 */

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => Number(v ?? 0);

// ---------------------------------------------------------------- suppliers

export interface Supplier {
  id: string;
  name: string;
  contactPerson: string;
  phone: string;
  email: string;
  address: string;
  notes: string;
  active: boolean;
}

export interface SupplierInput {
  id?: string;
  name: string;
  contactPerson?: string;
  phone?: string;
  email?: string;
  address?: string;
  notes?: string;
  active?: boolean;
  /** The supplier as the screen showed it, so a stale form cannot put back a newer change. */
  was?: Supplier;
}

const asSupplier = (r: Row): Supplier => {
  const c = toCamel(r);
  return {
    id: text(c.id), name: text(c.name), contactPerson: text(c.contactPerson), phone: text(c.phone), email: text(c.email),
    address: text(c.address), notes: text(c.notes), active: c.active !== false,
  };
};

const EMAIL = /^[^@\s]+@[^@\s]+$/;

export async function listSuppliers(deps: BoDeps): Promise<Supplier[]> {
  const rows = await selectAll(deps.gw, 'suppliers', { order: [{ col: 'name' }, { col: 'id' }] });
  return rows.map(asSupplier);
}

/** Adds or changes a supplier; returns its id. */
export async function saveSupplier(deps: BoDeps, s: SupplierInput): Promise<string> {
  const name = s.name.trim();
  if (name === '') throw new ValidationError('Enter the supplier name');
  if (name.length > 120) throw new ValidationError('The name is too long');
  const email = (s.email ?? '').trim();
  if (email !== '' && !EMAIL.test(email)) throw new ValidationError('That email does not look right');
  if (s.id && s.was) {
    const was = s.was;
    assertUnchanged(snapshot(was), (await listSuppliers(deps)).find((x) => x.id === s.id), {
      ...was, name, contactPerson: (s.contactPerson ?? '').trim(), phone: (s.phone ?? '').trim(), email,
      address: (s.address ?? '').trim(), notes: (s.notes ?? '').trim(), active: s.active ?? was.active,
    });
  }
  const r = await deps.gw.rpc<{ id: string }>('bo_supplier_save', {
    p: {
      id: s.id ?? null, name, contact_person: (s.contactPerson ?? '').trim(), phone: (s.phone ?? '').trim(), email,
      address: (s.address ?? '').trim(), notes: (s.notes ?? '').trim(), ...(s.active === undefined ? {} : { active: s.active }),
    },
  });
  return r.id;
}

/** Deletes a supplier nobody ordered from; the server refuses one with orders (switch it off instead). */
export async function deleteSupplier(deps: BoDeps, id: string): Promise<void> {
  await deps.gw.rpc('bo_supplier_delete', { p_id: id });
}

// ---------------------------------------------------------------- orders

export interface PurchaseOrder {
  id: string;
  poNo: number;
  label: string;
  supplierId: string;
  /** The outlet the goods are delivered to (and the stock goes to when received). */
  outletId: string;
  reference: string;
  remark: string;
  expectedDate: string | null;
  status: PoStatus;
  totalSen: number;
  version: number;
  closedShort: boolean;
  closeReason: string;
  cancelReason: string;
  createdByLabel: string;
  createdAt: string;
  sentAt: string | null;
  closedAt: string | null;
}

export interface PoLine {
  id: string;
  lineNo: number;
  /** The item's variant; empty for an ingredient line. */
  variantId: string;
  /** Set for an ingredient line: then the quantities are PURCHASE UNITS and the cost is per purchase unit. */
  ingredientId: string | null;
  /** An ingredient line: base units in one purchase unit when the order was made. */
  packSize: number | null;
  description: string;
  soldBy: SoldBy;
  qtyOrdered: number;
  unitCostSen: number;
  lineTotalSen: number;
  qtyReceived: number;
}

export interface ReceiptLine {
  id: string;
  poLineId: string;
  variantId: string;
  ingredientId: string | null;
  qty: number;
  unitCostSen: number;
  lineTotalSen: number;
  overQty: number;
  costUpdated: boolean;
}

export interface Receipt {
  id: string;
  receiptNo: number;
  receivedAt: string;
  receivedByLabel: string;
  note: string;
  totalSen: number;
  overConfirmed: boolean;
  lines: ReceiptLine[];
}

export interface OrderDetail {
  order: PurchaseOrder;
  lines: PoLine[];
  receipts: Receipt[];
}

const asOrder = (r: Row): PurchaseOrder => {
  const c = toCamel(r);
  return {
    id: text(c.id), poNo: num(c.poNo), label: poLabel(num(c.poNo)), supplierId: text(c.supplierId), outletId: text(c.outletId), reference: text(c.reference),
    remark: text(c.remark), expectedDate: typeof c.expectedDate === 'string' ? c.expectedDate.slice(0, 10) : null,
    status: text(c.status) as PoStatus, totalSen: num(c.totalSen), version: num(c.version), closedShort: c.closedShort === true,
    closeReason: text(c.closeReason), cancelReason: text(c.cancelReason), createdByLabel: text(c.createdByLabel),
    createdAt: text(c.createdAt), sentAt: typeof c.sentAt === 'string' ? c.sentAt : null, closedAt: typeof c.closedAt === 'string' ? c.closedAt : null,
  };
};

const asLine = (r: Row): PoLine => {
  const c = toCamel(r);
  return {
    id: text(c.id), lineNo: num(c.lineNo), variantId: text(c.variantId), ingredientId: typeof c.ingredientId === 'string' ? c.ingredientId : null,
    packSize: typeof c.packSize === 'number' ? c.packSize : null, description: text(c.description), soldBy: (text(c.soldBy) || 'unit') as SoldBy,
    qtyOrdered: num(c.qtyOrdered), unitCostSen: num(c.unitCostSen), lineTotalSen: num(c.lineTotalSen), qtyReceived: num(c.qtyReceived),
  };
};

export interface OrderFilter {
  status?: PoStatus | '';
  supplierId?: string;
  /** Only orders delivered to this outlet (leave out for every outlet). */
  outletId?: string | null;
  /** Order date (MYT calendar day), both ends inclusive. */
  from?: string;
  to?: string;
}

/** Orders, newest first, narrowed by status, supplier and the day they were made. */
export async function listOrders(deps: BoDeps, f: OrderFilter = {}): Promise<PurchaseOrder[]> {
  const filters: Filter[] = [];
  if (f.status) filters.push({ col: 'status', op: 'eq', value: f.status });
  if (f.supplierId) filters.push({ col: 'supplier_id', op: 'eq', value: f.supplierId });
  if (f.outletId) filters.push({ col: 'outlet_id', op: 'eq', value: f.outletId });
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
  const rows = await selectAll(deps.gw, 'purchase_orders', { filters, order: [{ col: 'po_no', desc: true }] });
  return rows.map(asOrder);
}

const IN_CHUNK = 100;
async function selectIn(deps: BoDeps, table: string, col: string, ids: string[], order: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    out.push(...(await selectAll(deps.gw, table, { filters: [{ col, op: 'in', value: ids.slice(i, i + IN_CHUNK) }], order: [{ col: order }, { col: 'id' }] })));
  }
  return out;
}

async function loadReceipts(deps: BoDeps, poIds: string[]): Promise<Array<Receipt & { poId: string }>> {
  const rcs = await selectIn(deps, 'purchase_receipts', 'po_id', poIds, 'receipt_no');
  const lines = await selectIn(deps, 'purchase_receipt_lines', 'receipt_id', rcs.map((r) => text(r.id)), 'id');
  return rcs.map((r) => {
    const c = toCamel(r);
    return {
      id: text(c.id), poId: text(c.poId), receiptNo: num(c.receiptNo), receivedAt: text(c.receivedAt), receivedByLabel: text(c.receivedByLabel),
      note: text(c.note), totalSen: num(c.totalSen), overConfirmed: c.overConfirmed === true,
      lines: lines.filter((l) => l.receipt_id === r.id).map((l) => {
        const k = toCamel(l);
        return {
          id: text(k.id), poLineId: text(k.poLineId), variantId: text(k.variantId), ingredientId: typeof k.ingredientId === 'string' ? k.ingredientId : null, qty: num(k.qty), unitCostSen: num(k.unitCostSen),
          lineTotalSen: num(k.lineTotalSen), overQty: num(k.overQty), costUpdated: k.costUpdated === true,
        };
      }),
    };
  });
}

/** One order with its lines and its receipts (oldest first). */
export async function loadOrder(deps: BoDeps, id: string): Promise<OrderDetail> {
  const [row] = await deps.gw.select('purchase_orders', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
  if (!row) throw new ValidationError('That purchase order was not found');
  const lines = await selectAll(deps.gw, 'purchase_order_lines', { filters: [{ col: 'po_id', op: 'eq', value: id }], order: [{ col: 'line_no' }] });
  const receipts = (await loadReceipts(deps, [id])).map(({ poId: _poId, ...r }) => r);
  return { order: asOrder(row), lines: lines.map(asLine), receipts };
}

export interface OrderLineInput {
  /** An item line names the variant; an ingredient line names the ingredient instead (never both). */
  variantId?: string;
  ingredientId?: string;
  /** Pieces or grams for an item line; PURCHASE UNITS (3 bags) for an ingredient line. */
  qty: number;
  /** Sen per piece / kg / 100 g for an item line; sen per PURCHASE UNIT for an ingredient line. */
  unitCostSen: number;
}

export interface OrderInput {
  /** Set to change a draft; leave out to make a new order. */
  id?: string;
  /** Makes creating safe to retry: send the same one again after a failed attempt. */
  requestId?: string;
  baseVersion?: number;
  supplierId: string;
  /** Deliver-to outlet; leave out for the shop's default outlet (a draft being edited keeps its own). Only a multi-outlet shop needs to send it. */
  outletId?: string;
  reference: string;
  remark: string;
  expectedDate: string | null;
  lines: OrderLineInput[];
}

export interface OrderHead {
  id: string;
  poNo: number;
  label: string;
  status: PoStatus;
  totalSen: number;
  version: number;
  duplicate?: boolean;
}

/** Creates a draft order or replaces the contents of a draft. The server numbers it and works the totals out. */
export async function saveOrder(deps: BoDeps, o: OrderInput): Promise<OrderHead> {
  if (!o.supplierId) throw new ValidationError('Choose the supplier');
  if (o.lines.length === 0) throw new ValidationError('Add at least one item');
  return deps.gw.rpc<OrderHead>('bo_po_save', {
    p: {
      id: o.id ?? null, request_id: o.id ? null : (o.requestId ?? deps.newId()), base_version: o.baseVersion ?? null,
      supplier_id: o.supplierId, ...(o.outletId ? { outlet_id: o.outletId } : {}), reference: o.reference.trim(), remark: o.remark.trim(), expected_date: o.expectedDate || null,
      lines: o.lines.map((l) => {
        if ((l.variantId === undefined) === (l.ingredientId === undefined)) throw new ValidationError('Each line is an item or an ingredient');
        return { ...(l.ingredientId ? { ingredient_id: l.ingredientId } : { variant_id: l.variantId }), qty: l.qty, unit_cost_sen: l.unitCostSen };
      }),
    },
  });
}

export type OrderAction = 'send' | 'cancel' | 'close_short';

export async function changeOrderStatus(deps: BoDeps, id: string, action: OrderAction, reason = '', baseVersion?: number): Promise<OrderHead> {
  return deps.gw.rpc<OrderHead>('bo_po_transition', { p: { id, action, reason, base_version: baseVersion ?? null } });
}

export interface ReceiveLineInput {
  poLineId: string;
  qty: number;
  /** The price on the delivery note; leave out for the order's own price. */
  unitCostSen?: number;
  updateCost?: boolean;
}

export interface ReceiveInput {
  poId: string;
  /** Send the same request id again to retry safely. */
  requestId: string;
  note?: string;
  /** The person confirmed that some quantity is more than the order still expected. */
  confirmOver?: boolean;
  lines: ReceiveLineInput[];
}

export interface ReceiveResult {
  status: 'ok' | 'duplicate';
  receiptId: string;
  receiptNo: number;
  poStatus: PoStatus;
  totalSen: number;
}

export async function receiveOrder(deps: BoDeps, r: ReceiveInput): Promise<ReceiveResult> {
  const lines = r.lines.filter((l) => l.qty > 0);
  if (lines.length === 0) throw new ValidationError('Enter what arrived');
  return deps.gw.rpc<ReceiveResult>('bo_po_receive', {
    p: {
      po_id: r.poId, request_id: r.requestId, note: (r.note ?? '').trim(), confirm_over: r.confirmOver === true,
      lines: lines.map((l) => ({
        po_line_id: l.poLineId, qty: l.qty, ...(l.unitCostSen === undefined ? {} : { unit_cost_sen: l.unitCostSen }),
        update_cost: l.updateCost === true,
      })),
    },
  });
}

// ---------------------------------------------------------------- picking items

export interface OrderableItem {
  variantId: string;
  label: string;
  sku: string;
  soldBy: SoldBy;
  costSen: number;
}

/** Every active variant, as "Item - Variant", with its weighing and its current cost. */
export async function loadOrderableItems(deps: BoDeps): Promise<OrderableItem[]> {
  const [variants, items] = await Promise.all([
    selectAll(deps.gw, 'variants', { filters: [{ col: 'active', op: 'eq', value: true }], order: [{ col: 'sku' }, { col: 'id' }] }),
    selectAll(deps.gw, 'items', { order: [{ col: 'name' }, { col: 'id' }] }),
  ]);
  const itemName = new Map(items.map((i) => [text(i.id), text(i.name)]));
  return variants
    .map((v) => ({
      variantId: text(v.id), label: `${itemName.get(text(v.item_id)) ?? ''} - ${text(v.name)}`, sku: text(v.sku),
      soldBy: (text(v.sold_by) || 'unit') as SoldBy, costSen: num(v.cost_sen),
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.variantId.localeCompare(b.variantId));
}

export interface ReorderSuggestion extends OrderableItem {
  available: number;
  lowStockLevel: number;
  suggestedQty: number;
}

/**
 * The active items at or below their low-stock level, with how many to order to get back to twice that level.
 * With an outlet, the levels are that outlet's own (what an order delivered there would top up); without, the shop's total.
 */
export async function loadReorderSuggestions(deps: BoDeps, outletId?: string | null): Promise<ReorderSuggestion[]> {
  const source = outletId ? 'stock_levels_by_outlet' : 'stock_levels';
  const filters: Filter[] = outletId ? [{ col: 'outlet_id', op: 'eq', value: outletId }] : [];
  const [levels, items] = await Promise.all([selectAll(deps.gw, source, { filters, order: [{ col: 'item_name' }, { col: 'name' }, { col: 'variant_id' }] }), loadOrderableItems(deps)]);
  const byId = new Map(items.map((i) => [i.variantId, i]));
  const out: ReorderSuggestion[] = [];
  for (const l of levels) {
    const item = byId.get(text(l.variant_id));
    if (!item || l.active !== true || l.low !== true) continue;
    const available = num(l.available);
    const lowStockLevel = num(l.low_stock_threshold);
    out.push({ ...item, available, lowStockLevel, suggestedQty: suggestReorderQty(available, lowStockLevel, item.soldBy) });
  }
  return out;
}

// ---------------------------------------------------------------- Excel

export interface OrderExportData {
  orders: PurchaseOrder[];
  lines: Array<PoLine & { poId: string }>;
  receipts: Array<Receipt & { poId: string }>;
  supplierName: (id: string) => string;
  /** Present only for a shop with more than one outlet: the workbook then has an Outlet column. */
  outletName?: (id: string) => string;
}

export async function loadOrderExport(
  deps: BoDeps, orders: PurchaseOrder[], suppliers: Supplier[], outletName?: (id: string) => string,
): Promise<OrderExportData> {
  const ids = orders.map((o) => o.id);
  const lineRows = await selectIn(deps, 'purchase_order_lines', 'po_id', ids, 'line_no');
  const lines = lineRows.map((r) => ({ ...asLine(r), poId: text(r.po_id) }));
  const receipts = await loadReceipts(deps, ids);
  const names = new Map(suppliers.map((s) => [s.id, s.name]));
  return { orders, lines, receipts, supplierName: (id) => names.get(id) ?? '', ...(outletName ? { outletName } : {}) };
}

const rm = (sen: number): number => sen / 100;
const day = (iso: string | null): string => (iso ? formatDateDMY(iso.slice(0, 10)) : '');

export function orderExportFileName(today: string): string {
  return `purchase-orders_${today}.xlsx`;
}

/** A workbook of the orders, their lines and their receipts. Every text cell is made formula-safe. */
export async function buildOrderWorkbook(data: OrderExportData): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  const label = new Map(data.orders.map((o) => [o.id, o.label]));
  const sheet = (name: string, columns: Array<{ key: string; header: string; money?: boolean }>, rows: Array<Record<string, unknown>>) => {
    const ws = wb.addWorksheet(name);
    ws.columns = columns.map((c) => ({
      header: neutraliseFormula(c.header), key: c.key, width: Math.max(12, c.header.length + 2), style: c.money ? { numFmt: '0.00' } : {},
    }));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    for (const r of rows) ws.addRow(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, safeCell(v)])));
  };
  sheet('Orders', [
    { key: 'po', header: 'PO' }, { key: 'supplier', header: 'Supplier' }, ...(data.outletName ? [{ key: 'outlet', header: 'Deliver to' }] : []),
    { key: 'reference', header: 'Reference' }, { key: 'status', header: 'Status' },
    { key: 'created', header: 'Created' }, { key: 'expected', header: 'Expected' }, { key: 'total', header: 'Total (RM)', money: true },
    { key: 'remark', header: 'Remark' },
  ], data.orders.map((o) => ({
    po: o.label, supplier: data.supplierName(o.supplierId), outlet: data.outletName?.(o.outletId) ?? '', reference: o.reference, status: PO_STATUS_LABELS[o.status] + (o.closedShort ? ' (closed short)' : ''),
    created: day(o.createdAt), expected: day(o.expectedDate), total: rm(o.totalSen), remark: o.remark,
  })));
  sheet('Lines', [
    { key: 'po', header: 'PO' }, { key: 'item', header: 'Item' }, { key: 'soldBy', header: 'Sold by' }, { key: 'ordered', header: 'Ordered (pieces, g or purchase units)' },
    { key: 'received', header: 'Received (pieces, g or purchase units)' }, { key: 'cost', header: 'Unit cost (RM)', money: true }, { key: 'total', header: 'Line total (RM)', money: true },
  ], data.lines.map((l) => ({
    po: label.get(l.poId) ?? '', item: l.description, soldBy: l.ingredientId ? 'purchase unit' : l.soldBy, ordered: l.qtyOrdered, received: l.qtyReceived, cost: rm(l.unitCostSen), total: rm(l.lineTotalSen),
  })));
  const lineById = new Map(data.lines.map((l) => [l.id, l]));
  sheet('Receipts', [
    { key: 'po', header: 'PO' }, { key: 'receipt', header: 'Receipt' }, { key: 'at', header: 'Received' }, { key: 'by', header: 'Received by' },
    { key: 'item', header: 'Item' }, { key: 'qty', header: 'Quantity (pieces, g or purchase units)' }, { key: 'cost', header: 'Unit cost (RM)', money: true },
    { key: 'total', header: 'Line total (RM)', money: true }, { key: 'over', header: 'Over ordered' }, { key: 'note', header: 'Note' },
  ], data.receipts.flatMap((r) => r.lines.map((l) => ({
    po: label.get(r.poId) ?? '', receipt: r.receiptNo, at: day(r.receivedAt), by: r.receivedByLabel, item: lineById.get(l.poLineId)?.description ?? '',
    qty: l.qty, cost: rm(l.unitCostSen), total: rm(l.lineTotalSen), over: l.overQty, note: r.note,
  }))));
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}
