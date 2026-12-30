import { freezeLines, isQuarterHourPickup, parseInstant, priceCart, toMyt, type CartInput, type PricingContext, type Sen, withoutServiceCharge } from '../../domain';
import type { FrozenOrderLine, Preorder, PreorderLine, StockMovementRecord } from '../db/schema';
import { loadPricingContext } from './catalog';
import type { Deps } from './deps';
import { NoOpenShiftError, PriceChangedError, PricingValidationError, REQUEST_REUSED, ValidationError } from './errors';
import { actionTables } from '../sync/actions';
import { queueOutbox } from './outbox';
import { verifyApproverPin } from './pin';
import { assertOwnPreorder } from './tabletLogin';
import { priorRefund, refundTables, writeRefund } from './refunds';
import { saleTables, writeSale, type SaleResult } from './sales';
import type { BuyerDetails } from '../../domain/einvoice';
import { getOpenShift } from './shift';

/** ValidationError message when the caller's expectedVersion no longer matches the stored pre-order. */
export const STALE_PREORDER = 'stale';

export interface CreatePreorderArgs {
  /** Idempotency key: a repeat returns the order already made. One per dialog open. */
  requestId: string;
  staffId: string;
  customerName: string;
  phone: string;
  pickupAt: string;
  notes: string;
  /** The normal checkout cart. Its `paymentMethod` is the one paid now; it is ignored for 'later'. */
  cart: CartInput;
  /** Pay now (cash needs the tendered amount) or `'later'`: pay at collection, no sale yet. */
  payment: { tenderedSen: Sen | null; paymentRef?: string | null } | 'later';
  /** The buyer's details when the customer paying now wants an e-invoice. */
  buyer?: BuyerDetails | null;
  /** The manager (staff id) who allowed a manual discount the staff member's own role did not. */
  approvedBy?: string;
  /** As for a sale (CompleteSaleArgs). */
  shownSen?: Sen;
  priceFrom?: PricingContext;
}

/** Open-price and weighed lines are sold at the counter only, not taken as pre-orders. */
const NO_TYPED_LINES_IN_ORDERS = 'Items sold by weight or at a typed price cannot be taken as a pre-order';
export const DISCOUNTS_AT_PAYMENT = 'Discounts and vouchers are added when the customer pays';
export const ORDER_CLOSED = 'This order is already paid or closed';

const isOpenOrReady = (p: Preorder): boolean => p.status === 'open' || p.status === 'ready';

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The orders with a readable pickup time, earliest first. */
const byPickup = (orders: Preorder[]): Array<{ p: Preorder; at: number }> =>
  orders
    .map((p) => ({ p, at: parseInstant(p.pickupAt) }))
    .filter((r) => !Number.isNaN(r.at))
    .sort((a, b) => a.at - b.at || compareText(a.p.id, b.p.id));

/** The stock that leaves when a line is collected. */
function collectMovement(
  deps: Deps,
  o: { variantId: string; qty: number; unitCostSen: Sen; createdAt: string; staffId: string; preorderId: string },
): StockMovementRecord {
  return {
    id: deps.newId(),
    variantId: o.variantId,
    type: 'preorder_collect',
    qty: -o.qty,
    unitCostSen: o.unitCostSen,
    createdAt: o.createdAt,
    staffId: o.staffId,
    refId: o.preorderId,
    supplierName: null,
    reason: null,
  };
}

/** The pre-order lines (names included) for the cart's lines, in the cart's order. */
async function orderLines(deps: Deps, cart: CartInput): Promise<PreorderLine[]> {
  const { db } = deps;
  const lines: PreorderLine[] = [];
  for (const l of cart.lines) {
    const variant = await db.variants.get(l.variantId);
    if (!variant) throw new ValidationError(`Variant ${l.variantId} not found`);
    const item = await db.items.get(variant.itemId);
    if (!item) throw new ValidationError(`Item ${variant.itemId} not found`);
    lines.push({
      variantId: variant.id,
      qty: l.qty,
      itemName: item.name,
      variantName: variant.name,
      ...(l.addons && l.addons.length > 0 ? { addons: l.addons } : {}),
    });
  }
  return lines;
}

/** The cart as typed at checkout, without any frozen prices a caller might have attached. */
const liveCart = (cart: CartInput): CartInput => ({
  ...cart,
  lines: cart.lines.map(({ frozen: _frozen, ...l }) => l),
});

/**
 * Takes a pre-order from the normal checkout cart.
 *
 * Pay now: the payment sale (source `preorder`) and the order (status `open`) are written in one
 * transaction, and any cart feature works (variants, promotions, vouchers, manual discounts).
 * Idempotent by requestId (the sale's).
 *
 * Pay later (`'later'`): no sale and no money. The order keeps the cart's priced lines frozen
 * (`frozenLines`) and `dueSen`, the total for a non-cash method (cash rounding is worked out at
 * payment). Vouchers and manual discounts are refused here: they apply only when the customer
 * pays. Idempotent by requestId (the order id is derived from it).
 *
 * Either way stock is only reserved (derived from the order); nothing leaves on hand until
 * collection.
 */
export async function createPreorder(deps: Deps, args: CreatePreorderArgs): Promise<Preorder> {
  const customerName = args.customerName.trim();
  if (customerName === '') throw new ValidationError('A customer name is required');
  if (args.phone.trim() === '') throw new ValidationError('A phone number is required');
  const pickupAt = args.pickupAt.trim();
  if (pickupAt === '') throw new ValidationError('A pickup time is required');
  if (Number.isNaN(parseInstant(pickupAt))) throw new ValidationError('The pickup time is not a valid time');
  if (!isQuarterHourPickup(pickupAt)) throw new ValidationError('The pickup time must be on the hour, or at 15, 30 or 45 minutes past');
  if (args.cart.lines.length === 0) throw new ValidationError('Add at least one item');
  for (const l of args.cart.lines) {
    if (!Number.isInteger(l.qty) || l.qty < 1) throw new ValidationError('Quantity must be a whole number of at least 1');
  }

  const now = deps.now().toISOString();
  const base: NewOrder = {
    customerName,
    phone: args.phone.trim(),
    pickupAt,
    notes: args.notes.trim(),
    status: 'open',
    cancelReason: '',
    cancelledBy: null,
    cancelledAt: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
    staffId: args.staffId,
  };
  const cart = liveCart(args.cart);
  // An order is a list of units for later: a price typed at the counter or a weight cannot be frozen into one.
  if (cart.lines.some((l) => l.openPriceSen !== undefined || l.weightG !== undefined)) {
    throw new ValidationError(NO_TYPED_LINES_IN_ORDERS);
  }

  return args.payment === 'later'
    ? createUnpaid(deps, args, cart, base)
    : createPaid(deps, args, args.payment, cart, base);
}

/** What both kinds of new order hold before lines and money. */
type NewOrder = Omit<Preorder, 'id' | 'lines' | 'saleId' | 'frozenLines' | 'dueSen'>;

async function createUnpaid(deps: Deps, args: CreatePreorderArgs, cart: CartInput, base: NewOrder): Promise<Preorder> {
  if (
    (cart.voucherCode ?? '').trim() !== '' ||
    cart.cartManualDiscount !== null ||
    cart.lines.some((l) => l.manualDiscount !== null)
  ) {
    throw new ValidationError(DISCOUNTS_AT_PAYMENT);
  }
  const { db } = deps;
  // The order has no sale to carry the requestId, so its id is derived from it.
  const preorderId = `po:${args.requestId}`;
  return db.transaction('rw', saleTables(db), async () => {
    const existing = await db.preorders.get(preorderId);
    if (existing) return existing;
    // Frozen at the catalog and promotions of this moment, priced as a non-cash payment.
    const ctx = withoutServiceCharge(args.priceFrom ?? (await loadPricingContext(deps)));
    const priced = priceCart({ ...cart, paymentMethod: 'card' }, ctx);
    if (priced.errors.length > 0) throw new PricingValidationError(priced.errors);
    if (args.shownSen !== undefined && priced.totalSen !== args.shownSen) throw new PriceChangedError(args.shownSen, priced.totalSen);
    const frozen = freezeLines(priced);
    const nonSst = new Set(ctx.nonSstItemIds ?? []);
    const frozenLines: FrozenOrderLine[] = priced.lines.map((l, i) => ({
      lineId: l.lineId,
      variantId: l.variantId,
      qty: l.qty,
      ...frozen[i]!,
      ...(l.addons && l.addons.length > 0 ? { addons: l.addons } : {}),
      ...(nonSst.has(ctx.variants[l.variantId]!.itemId) ? { sstExempt: true } : {}),
    }));
    const preorder: Preorder = {
      ...base,
      id: preorderId,
      lines: await orderLines(deps, cart),
      saleId: null,
      frozenLines,
      dueSen: priced.totalSen,
    };
    await db.preorders.add(preorder);
    await queueOutbox(deps, 'preorder', preorder.id);
    return preorder;
  });
}

async function createPaid(
  deps: Deps,
  args: CreatePreorderArgs,
  { tenderedSen, paymentRef }: Exclude<CreatePreorderArgs['payment'], 'later'>,
  cart: CartInput,
  base: NewOrder,
): Promise<Preorder> {
  const { db } = deps;
  const preorderId = deps.newId();
  return db.transaction('rw', saleTables(db), async () => {
    const prior = await db.sales.where('requestId').equals(args.requestId).first();
    if (prior) {
      const existing = prior.source === 'preorder' && prior.preorderId ? await db.preorders.get(prior.preorderId) : undefined;
      if (!existing) throw new ValidationError(`Request ${args.requestId} was already used for another sale`);
      return existing;
    }

    const { sale } = await writeSale(deps, {
      requestId: args.requestId,
      staffId: args.staffId,
      cart,
      tenderedSen,
      paymentRef,
      buyer: args.buyer,
      source: 'preorder',
      preorderId,
      ...(args.shownSen === undefined ? {} : { shownSen: args.shownSen }),
      ...(args.priceFrom ? { priceFrom: args.priceFrom } : {}),
      ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    });
    const preorder: Preorder = {
      ...base,
      id: preorderId,
      lines: await orderLines(deps, cart),
      saleId: sale.id,
      frozenLines: null,
      dueSen: null,
    };
    await db.preorders.add(preorder);
    await queueOutbox(deps, 'preorder', preorder.id);
    return preorder;
  });
}

/**
 * The cart that collects an unpaid order: its frozen lines with no discounts and no payment
 * method. The cashier may add a voucher or manual discounts and a method before collectAndPay.
 */
export function collectCart(p: Preorder): CartInput {
  if (p.frozenLines === null) throw new ValidationError(ORDER_CLOSED);
  return {
    lines: p.frozenLines.map((l) => ({
      lineId: l.lineId,
      variantId: l.variantId,
      qty: l.qty,
      manualDiscount: null,
      ...(l.addons && l.addons.length > 0 ? { addons: l.addons } : {}),
      frozen: { unitPriceSen: l.unitPriceSen, promotionId: l.promotionId, promotionDiscountSen: l.promotionDiscountSen },
    })),
    cartManualDiscount: null,
    voucherCode: null,
    paymentMethod: null,
  };
}

/**
 * Collect & pay: takes payment for an unpaid open or ready order and collects it, atomically.
 * The sale (source `preorder`, linked to the order) is priced from the order's frozen lines, so
 * the catalog and promotions of today do not matter; of the cart passed in only the voucher,
 * manual discounts and payment method are used, plus the tendered amount. The
 * `preorder_collect` movements are written once, at the sale lines' unit cost, and travel inside
 * the sale's action: no separate pre-order action is queued (the server settles the order when it
 * gets the sale). Idempotent by requestId (the sale's).
 */
export async function collectAndPay(
  deps: Deps,
  args: { requestId: string; staffId: string; preorderId: string; cart: CartInput; tenderedSen: Sen | null; paymentRef?: string | null; approvedBy?: string; buyer?: BuyerDetails | null; shownSen?: Sen; priceFrom?: PricingContext },
): Promise<SaleResult> {
  const { db } = deps;
  return db.transaction('rw', saleTables(db), async () => {
    const prior = await db.sales.where('requestId').equals(args.requestId).first();
    if (prior) {
      if (prior.source !== 'preorder' || prior.preorderId !== args.preorderId) throw new ValidationError(REQUEST_REUSED);
      const lines = await db.saleLines.where('saleId').equals(prior.id).toArray();
      lines.sort((a, b) => a.lineIndex - b.lineIndex);
      return { sale: prior, lines };
    }
    const p = await db.preorders.get(args.preorderId);
    if (!p) throw new ValidationError(`Pre-order ${args.preorderId} not found`);
    if (p.saleId !== null || !isOpenOrReady(p)) throw new ValidationError(ORDER_CLOSED);

    // The order's own frozen lines, whatever the caller's cart holds for them.
    const base = collectCart(p);
    const discounts = new Map(args.cart.lines.map((l) => [l.lineId, l.manualDiscount]));
    const cart: CartInput = {
      lines: base.lines.map((l) => ({ ...l, manualDiscount: discounts.get(l.lineId) ?? null })),
      cartManualDiscount: args.cart.cartManualDiscount,
      voucherCode: args.cart.voucherCode,
      paymentMethod: args.cart.paymentMethod,
    };

    return writeSale(deps, {
      requestId: args.requestId,
      staffId: args.staffId,
      cart,
      tenderedSen: args.tenderedSen,
      paymentRef: args.paymentRef,
      buyer: args.buyer,
      source: 'preorder',
      preorderId: p.id,
      ...(args.shownSen === undefined ? {} : { shownSen: args.shownSen }),
      ...(args.priceFrom ? { priceFrom: args.priceFrom } : {}),
      ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
      beforeQueue: async ({ sale, lines }) => {
        for (const l of lines) {
          await db.stockMovements.add(collectMovement(deps, {
            variantId: l.variantId, qty: l.qty, unitCostSen: l.unitCostSen, createdAt: sale.createdAt, staffId: args.staffId, preorderId: p.id,
          }));
        }
        const collected: Preorder = {
          ...p,
          status: 'collected',
          saleId: sale.id,
          frozenLines: null,
          dueSen: null,
          version: p.version + 1,
          updatedAt: sale.createdAt,
        };
        await db.preorders.put(collected);
      },
    });
  });
}

/**
 * Cancels an unpaid open or ready order. No PIN and no refund (no money was taken), but the
 * cashier and reason are recorded on the order, and the server raises an owner flag.
 */
export async function cancelUnpaidPreorder(
  deps: Deps,
  args: { preorderId: string; staffId: string; reason: string },
): Promise<Preorder> {
  const { db } = deps;
  const before = await db.preorders.get(args.preorderId);
  if (before) await assertOwnPreorder(deps, before);
  return db.transaction('rw', actionTables(db), async () => {
    const p = await db.preorders.get(args.preorderId);
    if (!p) throw new ValidationError(`Pre-order ${args.preorderId} not found`);
    if (p.saleId !== null) throw new ValidationError('A paid order is cancelled with a refund and the owner PIN');
    if (p.status === 'cancelled') throw new ValidationError('This order is already cancelled');
    if (!isOpenOrReady(p)) throw new ValidationError(`A ${p.status} pre-order cannot be cancelled`);
    const now = deps.now().toISOString();
    const updated: Preorder = {
      ...p,
      status: 'cancelled',
      cancelReason: args.reason.trim(),
      cancelledBy: args.staffId,
      cancelledAt: now,
      version: p.version + 1,
      updatedAt: now,
    };
    await db.preorders.put(updated);
    await queueOutbox(deps, 'preorder', updated.id);
    return updated;
  });
}

const ALLOWED: Record<Preorder['status'], ReadonlyArray<'ready' | 'collected'>> = {
  open: ['ready', 'collected'],
  ready: ['collected'],
  collected: [],
  cancelled: [],
};

/**
 * Moves a pre-order to `ready` or `collected` (optimistic concurrency on `version`).
 * Collection writes one `preorder_collect` movement (-qty) per line, at the unit cost stored on
 * the matching sale line (the cost when it was sold).
 */
export async function setPreorderStatus(
  deps: Deps,
  args: { staffId: string; preorderId: string; to: 'ready' | 'collected'; expectedVersion: number },
): Promise<Preorder> {
  const { db } = deps;
  const before = await db.preorders.get(args.preorderId);
  if (before) await assertOwnPreorder(deps, before);
  return db.transaction('rw', [...actionTables(db), db.variants], async () => {
    const p = await db.preorders.get(args.preorderId);
    if (!p) throw new ValidationError(`Pre-order ${args.preorderId} not found`);
    if (p.version !== args.expectedVersion) throw new ValidationError(STALE_PREORDER);
    if (!ALLOWED[p.status].includes(args.to)) {
      throw new ValidationError(`A ${p.status} pre-order cannot be marked ${args.to}`);
    }
    const now = deps.now().toISOString();

    if (args.to === 'collected') {
      if (p.saleId === null) throw new ValidationError('An unpaid order is collected with Collect & pay');
      if (!(await getOpenShift(deps))) throw new NoOpenShiftError('No shift is open');
      const saleLines = await db.saleLines.where('saleId').equals(p.saleId).toArray();
      for (const [i, l] of p.lines.entries()) {
        // createPreorder sells pre-order line i as sale line i.
        const sl = saleLines.find((x) => x.lineIndex === i && x.variantId === l.variantId);
        let unitCostSen: Sen;
        if (sl) {
          unitCostSen = sl.unitCostSen;
        } else if (saleLines.length === 0) {
          // Entered on the back office: its sale is not in local history. The line carries the cost
          // from when it was sold; an older row without one takes the variant's current cost.
          const cost = l.unitCostSen ?? (await db.variants.get(l.variantId))?.costSen;
          if (cost === undefined) throw new ValidationError(`No cost for ${l.variantName}`);
          unitCostSen = cost;
        } else {
          throw new ValidationError(`No sale line for ${l.variantName}`);
        }
        // Travels inside the preorder action.
        await db.stockMovements.add(collectMovement(deps, {
          variantId: l.variantId, qty: l.qty, unitCostSen, createdAt: now, staffId: args.staffId, preorderId: p.id,
        }));
      }
    }

    const updated: Preorder = { ...p, status: args.to, version: p.version + 1, updatedAt: now };
    await db.preorders.put(updated);
    await queueOutbox(deps, 'preorder', updated.id);
    return updated;
  });
}

/**
 * Owner-approved cancellation of a paid or ready pre-order: refunds the whole sale and sets
 * status `cancelled`, atomically. It writes no stock movement, since stock never left.
 * Idempotent by requestId (the refund's).
 */
export async function cancelPreorder(
  deps: Deps,
  args: { requestId: string; staffId: string; ownerPin: string; preorderId: string; reason: string },
): Promise<Preorder> {
  const { db } = deps;
  const load = async (): Promise<Preorder> => {
    const p = await db.preorders.get(args.preorderId);
    if (!p) throw new ValidationError(`Pre-order ${args.preorderId} not found`);
    return p;
  };

  // Reads and validation before the PIN check. A replayed requestId must be this pre-order's refund.
  const p0 = await load();
  if (p0.saleId === null) throw new ValidationError('This order is not paid; cancel it without a refund');
  if (!(await db.sales.get(p0.saleId))) {
    throw new ValidationError('This order was entered on the back office; cancel it there');
  }
  if (await priorRefund(db, args.requestId, p0.saleId)) return p0;
  await assertOwnPreorder(deps, p0);
  if (p0.status !== 'open' && p0.status !== 'ready') {
    throw new ValidationError(`A ${p0.status} pre-order cannot be cancelled`);
  }
  const reason = args.reason.trim();
  if (reason === '') throw new ValidationError('A cancellation reason is required');

  // WebCrypto is async, so the PIN check stays outside the Dexie transaction.
  const owner = await verifyApproverPin(deps, args.ownerPin, ['edit_preorders', 'refund']);

  return db.transaction('rw', refundTables(db), async () => {
    const p = await load();
    if (p.saleId === null) throw new ValidationError('This order is not paid; cancel it without a refund');
    if (await priorRefund(db, args.requestId, p.saleId)) return p;
    if (p.status !== 'open' && p.status !== 'ready') {
      throw new ValidationError(`A ${p.status} pre-order cannot be cancelled`);
    }
    const sale = await db.sales.get(p.saleId);
    if (!sale) throw new ValidationError(`Sale ${p.saleId} not found`);
    const saleLines = await db.saleLines.where('saleId').equals(sale.id).toArray();
    saleLines.sort((a, b) => a.lineIndex - b.lineIndex);

    await writeRefund(deps, {
      requestId: args.requestId,
      staffId: args.staffId,
      approvedBy: owner.id,
      saleId: sale.id,
      reason,
      method: sale.paymentMethod,
      lines: saleLines.map((l) => ({ saleLineId: l.id, qty: l.qty, restock: false })),
      skipStock: true,
    });

    const at = deps.now().toISOString();
    const updated: Preorder = {
      ...p,
      status: 'cancelled',
      cancelReason: reason,
      cancelledBy: args.staffId,
      cancelledAt: at,
      version: p.version + 1,
      updatedAt: at,
    };
    await db.preorders.put(updated);
    await queueOutbox(deps, 'preorder', updated.id, { approvedBy: owner.id });
    return updated;
  });
}

export interface OpenPreorders {
  /** Pickup date is today (MYT), any status but cancelled. */
  today: Preorder[];
  /** Pickup date after today, still open or ready. */
  upcoming: Preorder[];
  /** Pickup date before today, still open or ready: the cashier follows these up. */
  overdue: Preorder[];
}

/**
 * Pre-orders grouped by MYT pickup date against today, each group sorted by pickup time.
 * A pre-order whose pickupAt cannot be parsed is left out.
 */
export async function openPreorders(deps: Deps): Promise<OpenPreorders> {
  const today = toMyt(deps.now()).dateISO;
  const out: OpenPreorders = { today: [], upcoming: [], overdue: [] };
  const rows = byPickup((await deps.db.preorders.toArray()).filter((p) => p.status !== 'cancelled'));
  for (const { p, at } of rows) {
    const date = toMyt(new Date(at)).dateISO;
    const open = isOpenOrReady(p);
    if (date === today) out.today.push(p);
    else if (open) (date > today ? out.upcoming : out.overdue).push(p);
  }
  return out;
}

/** Pre-orders whose MYT pickup date is today, excluding cancelled ones, sorted by pickup time. */
export async function todaysPickups(deps: Deps): Promise<Preorder[]> {
  return (await openPreorders(deps)).today;
}

export interface SkuTotal {
  variantId: string;
  itemName: string;
  variantName: string;
  qty: number;
}

/**
 * The open and ready orders (paid or not) whose MYT pickup date is `dateISO`, sorted by pickup
 * time, with the quantity to have ready per variant (sorted by item name, then variant name).
 */
export async function pickupDay(deps: Deps, dateISO: string): Promise<{ orders: Preorder[]; skuTotals: SkuTotal[] }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) throw new ValidationError(`Not a date: ${dateISO}`);
  const orders = byPickup(await deps.db.preorders.where('status').anyOf(['open', 'ready']).toArray())
    .filter((r) => toMyt(new Date(r.at)).dateISO === dateISO)
    .map((r) => r.p);
  const totals = new Map<string, SkuTotal>();
  for (const p of orders) {
    for (const l of p.lines) {
      const t = totals.get(l.variantId);
      if (t) t.qty += l.qty;
      else totals.set(l.variantId, { variantId: l.variantId, itemName: l.itemName, variantName: l.variantName, qty: l.qty });
    }
  }
  const skuTotals = [...totals.values()].sort(
    (a, b) => compareText(a.itemName, b.itemName) || compareText(a.variantName, b.variantName) || compareText(a.variantId, b.variantId),
  );
  return { orders, skuTotals };
}
