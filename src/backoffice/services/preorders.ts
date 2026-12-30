import { mytDayBoundsUtc, isQuarterHourPickup, legacyKindOf, parseInstant, priceCart, type PaymentMethod, type PricingContext, type Variant } from '../../domain';
import type { PreorderLine } from '../../counter/db/schema';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Filter, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { loadCatalog } from './catalog';
import { pricingRulesOf } from './promotions';
import { loadPaymentTypes } from './paymentTypes';

export interface PreorderRow {
  id: string;
  customerName: string;
  phone: string;
  pickupAt: string;
  notes: string;
  status: 'open' | 'ready' | 'collected' | 'cancelled';
  lines: PreorderLine[];
  /** Null while the order is not paid; paid is sale_id set. */
  saleId: string | null;
  /** Amount due in sen while unpaid; null once paid. */
  dueSen: number | null;
  cancelReason: string;
  cancelledBy: string | null;
  cancelledAt: string | null;
  version: number;
  deviceId: string;
  createdAt: string;
  updatedAt: string;
  /** The outlet that took the order: it is collected there, and its stock is held there. */
  outletId?: string;
}

export interface PreorderPatch {
  customerName?: string;
  phone?: string;
  pickupAt?: string;
  notes?: string;
  status?: 'ready' | 'collected';
}

export type PreorderOutcome = { status: 'ok' } | { status: 'conflict'; server: PreorderRow };

/** Largest quantity on one line, the same as the counter's (MAX_LINE_QTY in the domain). */
const MAX_QTY = 999;

const REASONS: Record<string, string> = {
  'approver not owner': 'That staff member is not an active owner',
  'bad payload': 'The pre-order details are not valid',
  'bad totals': 'The prices no longer add up; reload and try again',
  'lines mismatch': 'The items do not match the sale; reload and try again',
  'unknown variant': 'An item on the order no longer exists',
  'order closed': 'This order is closed (collected or cancelled) and can no longer be changed',
  'bad status': 'An order can only move forward: ready, then collected',
  'not found': 'This order no longer exists; reload',
  'reason required': 'Enter a reason',
  'phone required': 'A phone number is required',
  'bad method': 'The refund method must be the way it was paid, or cash',
  'over-refund': 'This order has already been refunded',
  'sale missing': 'The payment for this order is missing on the server',
  'id reused': 'That request was already used for something else; reload and try again',
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const iso = (v: unknown): string => {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? text(v) : d.toISOString();
};
const nullableIso = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));
const nullableText = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const nullableNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function asRow(r: Row): PreorderRow {
  const c = toCamel(r);
  return {
    id: text(c.id),
    customerName: text(c.customerName),
    phone: text(c.phone),
    pickupAt: iso(c.pickupAt),
    notes: text(c.notes),
    status: c.status as PreorderRow['status'],
    lines: (Array.isArray(c.lines) ? (c.lines as object[]) : []).map((l) => toCamel(l) as unknown as PreorderLine),
    saleId: nullableText(c.saleId),
    dueSen: nullableNum(c.dueSen),
    cancelReason: text(c.cancelReason),
    cancelledBy: nullableText(c.cancelledBy),
    cancelledAt: nullableIso(c.cancelledAt),
    version: Number(c.version),
    deviceId: text(c.deviceId),
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
    ...(typeof c.outletId === 'string' ? { outletId: c.outletId } : {}),
  };
}

const callRpc = <T>(deps: BoDeps, name: string, p: Record<string, unknown>): Promise<T> => callNamed<T>(deps, name, { p });

async function callNamed<T>(deps: BoDeps, name: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await deps.gw.rpc<T>(name, args);
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** Pre-orders by pickup time. `from` and `to` are MYT dates (YYYY-MM-DD), both inclusive. */
export async function listPreorders(
  deps: BoDeps,
  f: { from?: string; to?: string; status?: PreorderRow['status'][]; outletId?: string | null },
): Promise<PreorderRow[]> {
  const filters: Filter[] = [];
  if (f.outletId) filters.push({ col: 'outlet_id', op: 'eq', value: f.outletId });
  if (f.from) filters.push({ col: 'pickup_at', op: 'gte', value: mytDayBoundsUtc(f.from).startUtc });
  if (f.to) filters.push({ col: 'pickup_at', op: 'lt', value: mytDayBoundsUtc(f.to).endUtc });
  if (f.status) filters.push({ col: 'status', op: 'in', value: f.status });
  const rows = await selectAll(deps.gw, 'preorders', { filters, order: [{ col: 'pickup_at' }, { col: 'id' }] });
  return rows.map(asRow);
}

export interface CreatePreorderArgs {
  staffId: string;
  customerName: string;
  phone: string;
  pickupAt: string;
  notes: string;
  lines: Array<{ variantId: string; qty: number }>;
  paymentMethod: PaymentMethod;
  /** One per form open: a retry after a lost answer is then a replay, not a second order. */
  requestId?: string;
  /** The outlet the order is taken for (and held at). Required by the server for a shop with more than one outlet. */
  outletId?: string;
}

/**
 * What pricing and recording a pre-order needs, from the server: a manager with only the pre-order permission
 * cannot read settings, promotions or staff, and a hidden table reads as empty, not as refused.
 */
async function preorderSetup(deps: BoDeps) {
  const r = await callNamed<{
    sst: { enabled: boolean; rateBp: number } | null;
    campaigns: Row[];
    promotions: Row[];
    owners: Array<{ id: string; name: string }>;
  }>(deps, 'bo_preorder_pricing', {});
  return { sst: r.sst ?? { enabled: false, rateBp: 0 }, rules: pricingRulesOf(r.campaigns, r.promotions), owners: r.owners };
}

/** The active owners a pre-order change can be recorded under. */
export async function preorderOwners(deps: BoDeps): Promise<Array<{ id: string; name: string }>> {
  return (await preorderSetup(deps)).owners;
}

/**
 * The whole sale of a pre-order as the server takes it, priced in the browser with the same
 * rules as the counter: current promotions, SST from settings, no voucher or manual discount.
 */
export async function pricePreorder(deps: BoDeps, a: Pick<CreatePreorderArgs, 'lines' | 'paymentMethod'>) {
  const [catalog, { rules, sst }, payTypes] = await Promise.all([loadCatalog(deps), preorderSetup(deps), loadPaymentTypes(deps)]);
  const paymentKind = payTypes.find((t) => t.id === a.paymentMethod)?.kind ?? legacyKindOf(a.paymentMethod);
  const items = new Map(catalog.items.map((i) => [i.id, i]));
  const byId = new Map(catalog.variants.map((v) => [v.id, v]));
  const active: Record<string, Variant> = {};
  for (const l of a.lines) {
    const v = byId.get(l.variantId);
    if (!v) throw new ValidationError('An item on the order no longer exists');
    if (!v.active) throw new ValidationError(`${v.name} is archived and cannot be ordered`);
    if (v.isClearance) throw new ValidationError(`${v.name} is a clearance item and cannot be pre-ordered`);
    if (v.openPrice === true || (v.soldBy ?? 'unit') !== 'unit') {
      throw new ValidationError(`${v.name} is priced at the counter (open price or by weight) and cannot be pre-ordered`);
    }
    active[v.id] = v;
  }
  const ctx: PricingContext = {
    variants: active,
    promotions: rules.promotions,
    campaigns: rules.campaigns,
    vouchers: [],
    now: deps.now(),
    sst,
    nonSstItemIds: catalog.items.filter((i) => i.sstApplicable === false).map((i) => i.id),
    itemLimits: Object.fromEntries(
      catalog.items
        .filter((i) => (i.minQty ?? null) !== null || (i.maxQty ?? null) !== null)
        .map((i) => [i.id, { minQty: i.minQty ?? null, maxQty: i.maxQty ?? null }]),
    ),
  };
  const priced = priceCart(
    {
      lines: a.lines.map((l, i) => ({ lineId: `L${i + 1}`, variantId: l.variantId, qty: l.qty, manualDiscount: null })),
      cartManualDiscount: null,
      voucherCode: null,
      paymentMethod: a.paymentMethod,
      paymentKind,
    },
    ctx,
  );
  if (priced.errors.length > 0) {
    throw new ValidationError(`The order cannot be priced: ${priced.errors.map((e) => e.code).join(', ')}`);
  }
  const named = priced.lines.map((l) => {
    const v = byId.get(l.variantId)!;
    return { line: l, itemName: items.get(v.itemId)?.name ?? '', variantName: v.name };
  });
  return { priced, named, paymentKind };
}

function checkFields(a: { customerName: string; pickupAt: string; lines: Array<{ qty: number }> }): void {
  if (a.customerName.trim() === '') throw new ValidationError('A customer name is required');
  if (Number.isNaN(parseInstant(a.pickupAt.trim()))) throw new ValidationError('The pickup time is not a valid time');
  if (!isQuarterHourPickup(a.pickupAt.trim())) throw new ValidationError('The pickup time must be on the hour, or at 15, 30 or 45 minutes past');
  if (a.lines.length === 0) throw new ValidationError('Add at least one item');
  for (const l of a.lines) {
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > MAX_QTY) {
      throw new ValidationError(`Quantity must be a whole number from 1 to ${MAX_QTY}`);
    }
  }
}

/** `savedAt` is set when an earlier send of this form had already saved it: nothing was added now. */
export async function createPreorder(deps: BoDeps, a: CreatePreorderArgs): Promise<{ preorderId: string; receiptNo: string; savedAt?: string }> {
  checkFields(a);
  if (a.phone.trim() === '') throw new ValidationError('A phone number is required');
  const { priced, named, paymentKind } = await pricePreorder(deps, a);
  const now = deps.now().toISOString();
  const cash = paymentKind === 'cash';
  const saleId = deps.newId();
  const preorderId = deps.newId();
  const { lines: _lines, errors: _errors, voucherCode: _voucher, ...totals } = priced;
  const payload = {
    request_id: a.requestId ?? deps.newId(),
    staff_id: a.staffId,
    ...(a.outletId ? { outlet_id: a.outletId } : {}),
    preorder: {
      id: preorderId,
      customer_name: a.customerName.trim(),
      phone: a.phone.trim(),
      pickup_at: a.pickupAt.trim(),
      notes: a.notes.trim(),
      lines: named.map((n) => ({
        variant_id: n.line.variantId,
        qty: n.line.qty,
        item_name: n.itemName,
        variant_name: n.variantName,
        unit_cost_sen: n.line.unitCostSen,
      })),
    },
    sale: {
      id: saleId,
      created_at: now,
      payment_method: a.paymentMethod,
      tendered_sen: cash ? totals.totalSen : null,
      change_sen: cash ? 0 : null,
      subtotal_sen: totals.subtotalSen,
      promotion_discount_sen: totals.promotionDiscountSen,
      voucher_discount_sen: totals.voucherDiscountSen,
      manual_discount_sen: totals.manualDiscountSen,
      sst_sen: totals.sstSen,
      total_before_rounding_sen: totals.totalBeforeRoundingSen,
      rounding_adjustment_sen: totals.roundingAdjustmentSen,
      total_sen: totals.totalSen,
      applied_promotion_ids: totals.appliedPromotionIds,
      cart_promotion_id: totals.cartPromotionId,
      manual_discount_reasons: [],
    },
    sale_lines: named.map((n) => ({
      id: deps.newId(),
      line_id: n.line.lineId,
      variant_id: n.line.variantId,
      qty: n.line.qty,
      item_name: n.itemName,
      variant_name: n.variantName,
      manual_discount_reason: null,
      unit_price_sen: n.line.unitPriceSen,
      unit_cost_sen: n.line.unitCostSen,
      gross_sen: n.line.grossSen,
      promotion_id: n.line.promotionId,
      promotion_discount_sen: n.line.promotionDiscountSen,
      manual_discount_sen: n.line.manualDiscountSen,
      cart_discount_sen: n.line.cartDiscountSen,
      net_sen: n.line.netSen,
      sst_rate_bp: n.line.sstRateBp,
      sst_sen: n.line.sstSen,
    })),
  };
  const res = await callRpc<{ status: string; preorderId: string; receiptNo: string; at?: string }>(deps, 'bo_create_preorder', payload);
  return { preorderId: res.preorderId, receiptNo: res.receiptNo, ...(res.status === 'duplicate' && res.at ? { savedAt: res.at } : {}) };
}

/**
 * Edits customer, phone, pickup time, notes or status. `baseVersion` is the version the screen
 * showed: if the order has changed since (here or on a tablet), nothing is written and the
 * server's current row comes back, for the caller to show.
 */
export async function updatePreorder(deps: BoDeps, id: string, baseVersion: number, patch: PreorderPatch): Promise<PreorderOutcome> {
  const out: Record<string, unknown> = {};
  if (patch.customerName !== undefined) {
    if (patch.customerName.trim() === '') throw new ValidationError('A customer name is required');
    out.customer_name = patch.customerName.trim();
  }
  if (patch.phone !== undefined) out.phone = patch.phone.trim();
  if (patch.notes !== undefined) out.notes = patch.notes.trim();
  if (patch.pickupAt !== undefined) {
    if (Number.isNaN(parseInstant(patch.pickupAt.trim()))) throw new ValidationError('The pickup time is not a valid time');
    if (!isQuarterHourPickup(patch.pickupAt.trim())) throw new ValidationError('The pickup time must be on the hour, or at 15, 30 or 45 minutes past');
    out.pickup_at = patch.pickupAt.trim();
  }
  if (patch.status !== undefined) out.status = patch.status;
  if (Object.keys(out).length === 0) throw new ValidationError('Nothing to change');
  const res = await callRpc<{ status: string; server?: Row }>(deps, 'bo_update_preorder', {
    id,
    base_version: baseVersion,
    staff_id: await ownerStaffId(deps),
    patch: out,
  });
  return res.status === 'conflict' && res.server ? { status: 'conflict', server: asRow(res.server) } : { status: 'ok' };
}

/**
 * Cancels an open or ready order. A paid one refunds its sale, by the way it was paid or by cash, so
 * `method` is needed. An unpaid one has nothing to refund: leave `method` out, and the cancel is logged.
 */
export async function cancelPreorder(
  deps: BoDeps,
  a: { id: string; baseVersion: number; staffId: string; reason: string; method?: PaymentMethod; requestId?: string },
): Promise<PreorderOutcome> {
  const reason = a.reason.trim();
  // A refund needs a reason; an unpaid cancel (no method) does not.
  if (reason === '' && a.method !== undefined) throw new ValidationError(REASONS['reason required']!);
  const res = await callRpc<{ status: string; server?: Row }>(deps, 'bo_cancel_preorder', {
    id: a.id,
    base_version: a.baseVersion,
    request_id: a.requestId ?? deps.newId(),
    staff_id: a.staffId,
    reason,
    ...(a.method === undefined ? {} : { method: a.method }),
  });
  return res.status === 'conflict' && res.server ? { status: 'conflict', server: asRow(res.server) } : { status: 'ok' };
}

/** An active owner staff row to record an edit under (the owner is signed in by email, not PIN). */
async function ownerStaffId(deps: BoDeps): Promise<string> {
  const id = (await preorderOwners(deps))[0]?.id;
  if (id === undefined) throw new ValidationError('There is no active owner to record the change under');
  return id;
}

export interface PreorderConflict {
  preorderId: string;
  deviceId: string;
  at: string;
}

/** Unresolved tablet conflicts on pre-orders: a tablet's edit was refused because the order had moved on. */
export async function listPreorderConflicts(deps: BoDeps): Promise<PreorderConflict[]> {
  const rows = await selectAll(deps.gw, 'owner_flags', {
    filters: [
      { col: 'kind', op: 'eq', value: 'preorder_conflict' },
      { col: 'resolved_at', op: 'is_null' },
    ],
    order: [{ col: 'id' }],
  });
  return rows.map((r) => ({ preorderId: text(r.record_id), deviceId: text(r.device_id), at: iso(r.created_at) }));
}

/** How a pre-order's sale was paid, so a cancel offers that method (or cash). Null when the sale is not found. */
export async function loadPreorderPayment(deps: BoDeps, saleId: string): Promise<{ paymentMethod: PaymentMethod } | null> {
  const m = await callNamed<string | null>(deps, 'bo_preorder_payment', { p_sale_id: saleId });
  return typeof m === 'string' ? { paymentMethod: m as PaymentMethod } : null;
}
