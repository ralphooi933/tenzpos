import { formatReceipt, type PaymentMethod, type ReceiptInput, orderLabels, type OrderType } from '../../domain';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { loadShopHeader } from './settings';
import { mytDayStart } from '../format';

export interface SaleFilter {
  /** First MYT day, `YYYY-MM-DD`, inclusive. */
  from?: string;
  /** Last MYT day, inclusive (the query's upper bound is the start of the next day). */
  to?: string;
  /** Receipt number, voucher code or an item name on any line. */
  text?: string;
  method?: PaymentMethod;
  /** 'flagged' is the sales the server marked for the owner's review (see SALE_REVIEW_LABELS). */
  status?: 'completed' | 'voided' | 'flagged';
  refundedOnly?: boolean;
  /** One outlet's sales only; absent or null is every outlet. */
  outletId?: string | null;
}

export interface SaleSummary {
  id: string;
  receiptNo: string;
  createdAt: string;
  businessDate: string;
  method: PaymentMethod;
  status: 'completed' | 'voided';
  totalSen: number;
  voucherCode: string | null;
  /** Optional payment reference (approval code, transaction id, note). */
  paymentRef: string | null;
  source: 'counter' | 'preorder';
  /** Sum of this sale's refunds (a void counts as a full refund). */
  refundedSen: number;
  /** What differed from the catalog when the sale synced (server-owned); empty for an ordinary sale. */
  reviewFlags: string[];
  /** The outlet the sale was made at. */
  outletId?: string;
  /** The sale paid at least one line a customer ordered from the table's QR code. */
  viaQr?: boolean;
}

/** What each review flag means, in words for the owner. */
export const SALE_REVIEW_LABELS: Record<string, string> = {
  price_differs: 'Price differs from the catalog',
  buyer_dropped: 'Buyer details could not be read and were not kept',
  addon_price_differs: 'Add-on price differs from the catalog',
  sold_by_differs: 'Sold-by unit differs from the catalog',
  open_price_outside_limits: 'Open price outside the current limits',
  qty_outside_limits: 'Quantity outside the current limits',
  payment_type_inactive: 'Payment type was switched off',
  variant_missing: 'Item not in the catalog',
  order_type_differs: 'Order type is not switched on',
  service_charge_differs: 'Service charge differs from the settings',
  refund_service_charge_differs: 'Refunded service charge differs from the expected share',
  paid_twice: 'Table order paid twice',
  open_order_unknown: 'Table order not found',
  deposit_used_twice: 'Reservation deposit used twice',
  deposit_unknown: 'Reservation deposit not found',
  deposit_mismatch: 'Reservation deposit used on another bill',
  sst_differs: 'SST differs from the settings',
  promotion_unknown: 'Discount from a promotion the shop does not have',
  promotion_not_running: 'Promotion was not running at the time',
  voucher_no_code: 'Voucher discount without a voucher code',
  voucher_over_value: 'Voucher discount is more than the voucher is worth',
  voucher_below_min: 'Voucher used below its minimum spend',
  no_shift: 'No shift: the money is in no drawer count',
  other_shift: 'Rung into another tablet\'s shift',
  time_ahead: 'The tablet\'s clock is ahead',
  status_differs: 'The tablet sent an unexpected sale status',
  refund_no_shift: 'Refund with no shift: the money is in no drawer count',
  refund_other_shift: 'Refund put in another tablet\'s shift',
  refund_amount_differs: 'Refund amount differs from what was due',
  refund_void_incomplete: 'Sent as a void but did not cover the whole sale; kept as a refund',
  promotion_over_value: 'Discount is more than the promotion gives',
  closed_shift: 'Arrived after its shift was closed: check that shift\'s cash count',
  promotion_on_table: 'Promotion discount on a table bill, which the till does not give',
  table_lines_differ: 'What was paid is not what is on the table order it names',
  before_shift: 'Made before its shift was opened: check the tablet\'s clock',
  refund_closed_shift: 'Refund arrived after its shift was closed: check that shift\'s cash count',
};

export const saleReviewLabel = (flag: string): string => SALE_REVIEW_LABELS[flag] ?? flag;

export interface SaleLineRow {
  id: string;
  lineIndex: number;
  itemName: string;
  variantName: string;
  /** Add-ons on the line (already inside the unit price). */
  addons: Array<{ name: string; priceSen: number }>;
  qty: number;
  unitPriceSen: number;
  grossSen: number;
  discountSen: number;
  netSen: number;
  sstSen: number;
}

export interface RefundRow {
  id: string;
  createdAt: string;
  method: PaymentMethod;
  totalSen: number;
  reason: string;
  isVoid: boolean;
  approvedBy: string;
  lines: Array<{ saleLineId: string; name: string; qty: number; netSen: number }>;
}

export interface SaleDetail {
  sale: SaleSummary & { staffId: string; staffName: string; shiftId: string | null; deviceId: string; serviceChargeSen: number };
  lines: SaleLineRow[];
  refunds: RefundRow[];
  /** The receipt as the counter prints it, reprint mark included. */
  receipt: string[];
}

export const PAGE_LIMIT_MAX = 200;

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const nullableText = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string => {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? text(v) : d.toISOString();
};

function summary(r: Row, refundedSen: number): SaleSummary {
  const c = toCamel(r);
  return {
    id: text(c.id),
    receiptNo: text(c.receiptNo),
    createdAt: iso(c.createdAt),
    businessDate: text(c.businessDate).slice(0, 10),
    method: text(c.paymentMethod) as PaymentMethod,
    status: c.status === 'voided' ? 'voided' : 'completed',
    totalSen: num(c.totalSen),
    voucherCode: nullableText(c.voucherCode),
    paymentRef: nullableText(c.paymentRef),
    source: c.source === 'preorder' ? 'preorder' : 'counter',
    refundedSen,
    reviewFlags: Array.isArray(c.reviewFlags) ? (c.reviewFlags as unknown[]).filter((f): f is string => typeof f === 'string') : [],
    ...(typeof c.outletId === 'string' ? { outletId: c.outletId } : {}),
    // Lines that came from a QR order have ids the server made: 'qr-<order>-<n>' (qr_decide).
    ...(Array.isArray(r.open_order_items) && (r.open_order_items as Array<{ line_id?: unknown }>).some((i) => String(i?.line_id).startsWith('qr-'))
      ? { viaQr: true }
      : {}),
  };
}

function validateDates(f: SaleFilter): void {
  if (f.from !== undefined && f.from !== '' && mytDayStart(f.from) === null) throw new ValidationError('From date is not a real date');
  if (f.to !== undefined && f.to !== '' && mytDayStart(f.to) === null) throw new ValidationError('To date is not a real date');
  if (f.from && f.to && f.to < f.from) throw new ValidationError('The to date is before the from date');
}

/**
 * Sales, newest first, a page at a time, searched on the server (`bo_search_sales`): the range is in
 * MYT days, and `text` matches the receipt number, voucher code, item name or variant name of any
 * line. One call per page, whatever the size of the history.
 */
export async function searchSales(
  deps: BoDeps,
  f: SaleFilter,
  page: { limit: number; offset: number },
): Promise<{ rows: SaleSummary[]; hasMore: boolean }> {
  const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Math.floor(page.limit)));
  const offset = Math.max(0, Math.floor(page.offset));
  validateDates(f);
  const r = await deps.gw.rpc<{ rows: Row[]; hasMore: boolean }>('bo_search_sales', {
    p_from: f.from ? f.from : null,
    p_to: f.to ? f.to : null,
    p_text: (f.text ?? '').trim() === '' ? null : (f.text ?? '').trim(),
    p_refunded_only: f.refundedOnly === true,
    p_limit: limit,
    p_offset: offset,
    p_method: f.method ?? null,
    p_status: f.status ?? null,
    ...(f.outletId ? { p_outlet: f.outletId } : {}),
  });
  return { rows: r.rows.map((row) => summary(row, num(row.refunded_sen))), hasMore: r.hasMore === true };
}

function addonsOf(v: unknown): Array<{ name: string; priceSen: number }> {
  if (!Array.isArray(v)) return [];
  return (v as Array<Record<string, unknown>>).flatMap((a) =>
    typeof a?.name === 'string' ? [{ name: a.name, priceSen: typeof a.priceSen === 'number' ? a.priceSen : 0 }] : [],
  );
}

function lineName(itemName: string, variantName: string): string {
  return variantName === itemName || variantName.startsWith(itemName) ? variantName : `${itemName} ${variantName}`;
}

/** One sale with its lines, refunds (and their lines) and the receipt text the counter would print. */
export async function loadSale(deps: BoDeps, id: string): Promise<SaleDetail> {
  const [saleRow] = await deps.gw.select('sales', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
  if (!saleRow) throw new ValidationError('Sale not found');
  const [lineRows, refundRows, [staffRow], s] = await Promise.all([
    selectAll(deps.gw, 'sale_lines', {
      filters: [{ col: 'sale_id', op: 'eq', value: id }],
      order: [{ col: 'line_index' }, { col: 'id' }],
    }),
    selectAll(deps.gw, 'refunds', {
      filters: [{ col: 'sale_id', op: 'eq', value: id }],
      order: [{ col: 'created_at' }, { col: 'id' }],
    }),
    deps.gw.select('staff', { filters: [{ col: 'id', op: 'eq', value: text(saleRow.staff_id) }], limit: 1 }),
    loadShopHeader(deps),
  ]);
  const refundIds = refundRows.map((r) => text(r.id));
  const refundLineRows = refundIds.length === 0 ? [] : await selectAll(deps.gw, 'refund_lines', {
    filters: [{ col: 'refund_id', op: 'in', value: refundIds }],
    order: [{ col: 'refund_id' }, { col: 'sale_line_id' }],
  });

  const lines: SaleLineRow[] = lineRows.map((r) => {
    const c = toCamel(r);
    const discountSen = num(c.promotionDiscountSen) + num(c.manualDiscountSen) + num(c.cartDiscountSen);
    return {
      id: text(c.id), lineIndex: num(c.lineIndex), itemName: text(c.itemName), variantName: text(c.variantName),
      addons: addonsOf(c.addons),
      qty: num(c.qty), unitPriceSen: num(c.unitPriceSen), grossSen: num(c.grossSen), discountSen,
      netSen: num(c.netSen), sstSen: num(c.sstSen),
    };
  });
  const nameOf = new Map(lines.map((l) => [l.id, lineName(l.itemName, l.variantName)]));

  const refunds: RefundRow[] = refundRows.map((r) => ({
    id: text(r.id),
    createdAt: iso(r.created_at),
    method: text(r.method) as PaymentMethod,
    totalSen: num(r.total_sen),
    reason: text(r.reason),
    isVoid: r.is_void === true,
    approvedBy: text(r.approved_by),
    lines: refundLineRows
      .filter((l) => text(l.refund_id) === text(r.id))
      .map((l) => ({
        saleLineId: text(l.sale_line_id),
        name: nameOf.get(text(l.sale_line_id)) ?? text(l.sale_line_id),
        qty: num(l.qty),
        netSen: num(l.net_sen),
      })),
  }));

  const refundedSen = refunds.reduce((a, r) => a + r.totalSen, 0);
  const c = toCamel(saleRow);
  const staffName = staffRow ? text(staffRow.name) : text(saleRow.staff_id);
  const width = s.receipt_width === 48 ? 48 : 32;
  const input: ReceiptInput = {
    businessName: text(s.business_name),
    ssmNo: text(s.ssm_no),
    address: text(s.address),
    phone: text(s.phone),
    sstNo: s.sst_enabled === true ? text(s.sst_no) : null,
    footerMessage: text(s.footer_message),
    receiptNo: text(saleRow.receipt_no),
    createdAt: iso(saleRow.created_at),
    staffName,
    paymentMethod: text(saleRow.payment_method) as PaymentMethod,
    lines: lines.map((l) => ({
      name: lineName(l.itemName, l.variantName),
      qty: l.qty,
      grossSen: l.grossSen,
      discountSen: l.discountSen,
      ...(l.addons.length > 0 ? { addons: l.addons } : {}),
    })),
    subtotalSen: num(c.subtotalSen),
    discountSen: num(c.promotionDiscountSen) + num(c.voucherDiscountSen) + num(c.manualDiscountSen),
    sstSen: num(c.sstSen),
    ...(num(c.serviceChargeSen) > 0 ? { serviceChargeSen: num(c.serviceChargeSen) } : {}),
    ...orderLabels((nullableText(c.orderType) ?? undefined) as OrderType | undefined, nullableText(c.queueNo)),
    roundingAdjustmentSen: num(c.roundingAdjustmentSen),
    totalSen: num(c.totalSen),
    tenderedSen: typeof c.tenderedSen === 'number' ? c.tenderedSen : null,
    changeSen: typeof c.changeSen === 'number' ? c.changeSen : null,
    paymentRef: nullableText(c.paymentRef),
    isReprint: true,
  };

  return {
    sale: {
      ...summary(saleRow, refundedSen),
      staffId: text(saleRow.staff_id),
      staffName,
      shiftId: nullableText(saleRow.shift_id),
      deviceId: text(saleRow.device_id),
      serviceChargeSen: num(c.serviceChargeSen),
    },
    lines,
    refunds,
    receipt: formatReceipt(input, width),
  };
}
