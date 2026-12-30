import {
  type PricingContext,
  BASE_MULTIPLIER_BP,
  cashChange,
  splitDeposit,
  earnBaseSen,
  earnPoints,
  pointsValueSen,
  lineStockQty,
  effectiveOrderType,
  legacyKindOf,
  formatQueueNo,
  usesOrderTypes,
  withoutServiceCharge,
  toMyt,
  priceCart,
  validateCreditPayment,
  validateRedeem,
  type CartInput,
  type LineQty,
  type PaymentKind,
  type Sen,
} from '../../domain';
import type { LocalDeposit, PosDb, Sale, SaleLine, StockMovementRecord } from '../db/schema';
import { cleanBuyer, type BuyerDetails } from '../../domain/einvoice';
import { loadPricingContext } from './catalog';
import type { Deps } from './deps';
import { PriceChangedError, NoOpenShiftError, PricingValidationError, ValidationError } from './errors';
import { actionTables } from '../sync/actions';
import { findPaymentType } from './paymentTypes';
import { kitchenLineName, planTickets, type TicketLine } from './kitchen';
import { queueOutbox } from './outbox';
import { getOpenShift } from './shift';
import { recordOrderPayment } from './tableOrders';
import { loadLoyalty, pendingDeltas } from './members';

export interface CompleteSaleArgs {
  requestId: string;
  staffId: string;
  cart: CartInput;
  tenderedSen: Sen | null;
  /** Optional payment reference (approval code, transaction id, note); trimmed, at most 60 characters. */
  paymentRef?: string | null;
  /** The buyer's details when the customer wants an e-invoice. */
  buyer?: BuyerDetails | null;
  source?: 'counter' | 'preorder';
  preorderId?: string | null;
  /** The table order this sale pays, and how much of which lines (the cart's lines). */
  tableOrder?: { id: string; picks: LineQty[] };
  /** A held deposit of a seated reservation, coming off this bill. */
  deposit?: { reservationId: string; depositId: string };
  /**
   * Runs inside the sale's transaction after the sale and its lines are written and before the
   * outbox row is built, so what it writes (Collect & pay's stock movements) is in the snapshot.
   */
  beforeQueue?: (result: SaleResult) => Promise<void>;
  /** The manager (staff id) whose permission allowed a manual discount the cashier's own role did not. */
  approvedBy?: string;
  /** The total on the screen. A different one now stops the sale (PriceChangedError). Before any deposit comes off. */
  shownSen?: Sen;
  /** The prices the screen was made from: for a customer who has already paid that amount. Else today's are read. */
  priceFrom?: PricingContext;
}

/** Longest payment reference the till and the server accept. */
export const PAYMENT_REF_MAX = 60;

/** Trims a payment reference; empty becomes null; over-long is refused. */
export function cleanPaymentRef(ref: string | null | undefined): string | null {
  const t = (ref ?? '').trim();
  if (t === '') return null;
  if (t.length > PAYMENT_REF_MAX) throw new ValidationError(`Reference is at most ${PAYMENT_REF_MAX} characters`);
  return t;
}

export interface SaleResult {
  sale: Sale;
  lines: SaleLine[];
}

/** Tables writeSale touches. A caller's own transaction must include all of them. */
export function saleTables(db: PosDb) {
  return [
    ...actionTables(db),
    db.settings,
    db.items,
    db.variants,
    db.promotions,
    db.campaigns,
    db.vouchers,
    db.meta,
    db.memberTiers,
    db.loyaltySettings,
    db.openOrders,
    db.staff,
    db.reservations,
  ];
}

async function existingSale(deps: Deps, requestId: string): Promise<SaleResult | null> {
  const sale = await deps.db.sales.where('requestId').equals(requestId).first();
  if (!sale) return null;
  const lines = await deps.db.saleLines.where('saleId').equals(sale.id).toArray();
  lines.sort((a, b) => a.lineIndex - b.lineIndex);
  return { sale, lines };
}

/**
 * The kind of the payment type a sale is paid with. The type must be one of the shop's active types (a tablet that has
 * not pulled the types yet still has the four it started with); a type that asks for a reference needs one.
 */
function paymentKindFor(deps: Deps, method: string, ref: string | null): Promise<PaymentKind> {
  return findPaymentType(deps, method).then((type) => {
    if (!type) throw new ValidationError('That payment type is not available');
    if (!type.active) throw new ValidationError(`${type.name} is switched off`);
    if (type.needsReference && ref === null) throw new ValidationError(`${type.name} needs a reference`);
    return type.kind;
  });
}

/**
 * Writes one sale. Opens no transaction: call it inside one that includes saleTables(db).
 * Returns the stored sale unchanged when one with the same requestId already exists.
 * The pricing context (including effective voucher use counts) is loaded inside the active
 * transaction, so concurrent sales cannot both consume a single-use voucher.
 */
export async function writeSale(deps: Deps, args: CompleteSaleArgs): Promise<SaleResult> {
  const { db } = deps;
  const existing = await existingSale(deps, args.requestId);
  if (existing) return existing;

  const shift = await getOpenShift(deps);
  if (!shift) throw new NoOpenShiftError('No shift is open');
  const { cart } = args;
  const paymentMethod = cart.paymentMethod;
  if (paymentMethod === null) throw new ValidationError('A payment method is required');

  const paymentRef = cleanPaymentRef(args.paymentRef);
  const booking = args.deposit ? await db.reservations.get(args.deposit.reservationId) : undefined;
  const held = booking?.deposits.find((d) => d.id === args.deposit?.depositId);
  if (args.deposit && held?.status !== 'held') throw new ValidationError('That deposit is no longer held');
  // A deposit comes off its own reservation's bill only: the seated party's table order. With no table, the cashier chose it.
  if (booking && args.deposit) {
    if (booking.status !== 'seated') throw new ValidationError('The party of that deposit is not seated');
    if (booking.tableId !== null) {
      const order = args.tableOrder ? await db.openOrders.get(args.tableOrder.id) : undefined;
      if (order?.tableId !== booking.tableId) throw new ValidationError('That deposit is for another table');
    }
  }
  // A bill the deposit covers whole takes no money now, so its own method needs no check and no reference.
  const heldKind = held ? (await findPaymentType(deps, held.method))?.kind ?? legacyKindOf(held.method) : null;
  const covered = !!held && paymentMethod === held.method;
  const paymentKind = covered ? heldKind! : await paymentKindFor(deps, paymentMethod, paymentRef);
  if (held && paymentKind === 'store_credit') throw new ValidationError('Store credit cannot be used with a deposit');
  const loaded = args.priceFrom ?? (await loadPricingContext(deps));
  // A pre-order is takeaway with no service charge, as the back office prices it.
  const forPreorder = args.source === 'preorder';
  const ctx = forPreorder ? withoutServiceCharge(loaded) : loaded;
  const orderType = forPreorder ? 'takeaway' : effectiveOrderType(cart.orderType, ctx.orderTypes);
  const priced = priceCart({ ...cart, paymentKind, orderType }, ctx);
  if (priced.errors.length > 0) {
    throw new PricingValidationError(priced.errors);
  }
  if (args.shownSen !== undefined && priced.totalSen !== args.shownSen) throw new PriceChangedError(args.shownSen, priced.totalSen);

  // No await when there is no member: a promise that settles without touching the database would let the
  // surrounding Dexie transaction commit early.
  const loyalty = cart.memberId ? await loyaltyFor(deps, cart, priced) : noMember(cart);

  const split = held ? splitDeposit(priced.totalSen, held.sen) : null;
  const dueSen = split ? split.dueSen : priced.totalSen;
  if (covered && dueSen > 0) {
    // The deposit's method was offered only for a bill it covers: the rest is paid like any other bill.
    await paymentKindFor(deps, paymentMethod, paymentRef);
  }
  let tenderedSen: Sen | null = null;
  let changeSen: Sen | null = null;
  if (paymentKind === 'cash') {
    if (args.tenderedSen === null && dueSen > 0) throw new ValidationError('A tendered amount is required for cash');
    tenderedSen = args.tenderedSen ?? 0;
    changeSen = cashChange(dueSen, tenderedSen);
  }

  const settings = await db.settings.get('settings');
  if (!settings) throw new Error('Settings are missing');
  const prevSeq = (await db.meta.get('receiptSeq'))?.value;
  const seq = (typeof prevSeq === 'number' ? prevSeq : 0) + 1;
  await db.meta.put({ key: 'receiptSeq', value: seq });

  const createdAt = deps.now().toISOString();
  const queueNo = !forPreorder && usesOrderTypes(ctx.orderTypes) ? await nextQueueNo(deps, settings.deviceId, createdAt) : null;
  const source = args.source ?? 'counter';
  const cartLines = new Map(cart.lines.map((l) => [l.lineId, l]));
  const lineReason = (lineId: string): string | null => {
    const reason = (cartLines.get(lineId)?.manualDiscount?.reason ?? '').trim();
    return reason === '' ? null : reason;
  };

  const { lines: pricedLines, errors: _errors, ...summary } = priced;
  const cartReason = (cart.cartManualDiscount?.reason ?? '').trim();
  const sale: Sale = {
    id: deps.newId(),
    requestId: args.requestId,
    receiptNo: `${settings.deviceId}-${String(seq).padStart(6, '0')}`,
    shiftId: shift.id,
    staffId: args.staffId,
    createdAt,
    source,
    preorderId: args.preorderId ?? null,
    ...(args.tableOrder
      ? { openOrderId: args.tableOrder.id, openOrderItems: args.tableOrder.picks.map((x) => ({ line_id: x.lineId, qty: x.qty })) }
      : {}),
    orderType,
    ...(queueNo === null ? {} : { queueNo }),
    ...(held && split
      ? { depositId: held.id, reservationId: args.deposit!.reservationId, depositSen: split.appliedSen, depositReturnedSen: split.returnedSen }
      : {}),
    paymentMethod,
    tenderedSen,
    changeSen,
    paymentRef,
    ...(args.buyer ? { buyer: cleanBuyer(args.buyer) } : {}),
    ...(loyalty ? loyalty.fields : {}),
    summary,
    voucherProvisional: summary.voucherCode !== null, // in step with voucherStatus
    voucherStatus: summary.voucherCode !== null ? 'provisional' : 'none',
    manualDiscountReasons: [
      ...pricedLines.map((l) => lineReason(l.lineId)).filter((r): r is string => r !== null),
      ...(cartReason === '' ? [] : [cartReason]),
    ],
    status: 'completed',
  };
  await db.sales.add(sale);

  const lines: SaleLine[] = [];
  // A counter sale goes to the kitchen; a table order's rounds went already, and a pre-order is made ahead.
  const toKitchen: TicketLine[] = [];
  const kitchen = source === 'counter' && !args.tableOrder;
  for (const [lineIndex, pl] of pricedLines.entries()) {
    // A line fixed when ordered may be of a size archived since.
    const variant = (ctx.variants[pl.variantId] ?? ctx.allVariants?.[pl.variantId])!;
    const item = await db.items.get(variant.itemId);
    if (!item) throw new ValidationError(`Item ${variant.itemId} not found`);
    const saleLine: SaleLine = {
      ...pl,
      id: deps.newId(),
      saleId: sale.id,
      lineIndex,
      itemName: item.name,
      variantName: variant.name,
      manualDiscountReason: lineReason(pl.lineId),
      itemNameAlt: item.nameAlt ?? null,
    };
    await db.saleLines.add(saleLine);
    lines.push(saleLine);
    if (kitchen) {
      toKitchen.push({
        refId: saleLine.id, itemId: item.id, categoryId: item.categoryId, qty: pl.qty, note: '',
        name: kitchenLineName(item.name, variant.name, pl.weightG), addons: (pl.addons ?? []).map((a) => a.name),
      });
    }

    if (source === 'preorder') continue; // pre-order stock is handled at collection
    const movement: StockMovementRecord = {
      id: deps.newId(),
      variantId: pl.variantId,
      type: 'sale',
      qty: -lineStockQty(pl),
      // A weighed variant's stock is in grams and its cost is per kg (or 100 g): the movement carries the variant's cost, and
      // the whole movement is costed at once (movementCostSen), so nothing is rounded per gram.
      unitCostSen: pl.weightG !== undefined ? variant.costSen : pl.unitCostSen,
      createdAt,
      staffId: args.staffId,
      refId: sale.id,
      supplierName: null,
      reason: null,
    };
    await db.stockMovements.add(movement);
  }
  if (args.tableOrder) await recordOrderPayment(deps, args.tableOrder.id, args.tableOrder.picks);
  if (held && split) await useDeposit(deps, sale, held, split.returnedSen);
  if (args.beforeQueue) await args.beforeQueue({ sale, lines });
  const tickets = kitchen
    ? await planTickets(deps, {
        kind: 'new', lines: toKitchen, tableName: null, queueNo: queueNo ?? sale.receiptNo, orderType, staffId: args.staffId,
      })
    : [];
  await queueOutbox(deps, 'sale', sale.id, {
    ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    ...(tickets.length > 0 ? { tickets } : {}),
  }); // last write: the snapshot holds the lines and movements
  return { sale, lines };
}

/** Without a member there is nothing to work out, and nothing that needs one may be on the cart. */
function noMember(cart: CartInput): null {
  if ((cart.redeemPoints ?? 0) !== 0 || (cart.pointsDiscountSen ?? 0) !== 0) throw new ValidationError('Points need a member on the sale');
  if (cart.paymentMethod === 'credit') throw new ValidationError('Store credit needs a member on the sale');
  return null;
}

/**
 * The member's part of a sale: checks the redemption and the credit payment against what the tablet knows of the member
 * (the server's balances plus what is queued here), and works out the points earned. Null when there is no member.
 * The server checks again and is the authority: an overdrawn redemption or credit is refused there.
 */
async function loyaltyFor(
  deps: Deps,
  cart: CartInput,
  priced: ReturnType<typeof priceCart>,
): Promise<{
  fields: Pick<Sale, 'memberId' | 'pointsRedeemed' | 'pointsEarned' | 'creditUsedSen' | 'loyaltyReceipt'>;
} | null> {
  const redeem = cart.redeemPoints ?? 0;
  const wantSen = cart.pointsDiscountSen ?? 0;
  if (!cart.memberId) return noMember(cart);
  const member = await deps.db.members.get(cart.memberId);
  if (!member) throw new ValidationError('The member was not found');
  const [{ settings, tiers }, pending] = await Promise.all([loadLoyalty(deps), pendingDeltas(deps, member.id)]);
  const pointsAvail = member.pointsBalance + pending.points; // negative: points owed
  const creditAvail = Math.max(0, member.creditBalanceSen + pending.creditSen);
  const tier = tiers.find((t) => t.id === member.tierId) ?? null;

  const pointsDiscount = priced.pointsDiscountSen ?? 0;
  if (redeem > 0) {
    // The bill the points come off: after promotions, voucher and manual discounts, before SST.
    const billNet = priced.totalBeforeRoundingSen - priced.sstSen - (priced.serviceChargeSen ?? 0) + pointsDiscount;
    const why = validateRedeem(redeem, pointsAvail, billNet, settings);
    if (why) throw new ValidationError(why);
    if (wantSen !== pointsValueSen(redeem, settings) || pointsDiscount !== wantSen) {
      throw new ValidationError('The points discount does not match the points');
    }
  } else if (wantSen !== 0) {
    throw new ValidationError('The points discount does not match the points');
  }

  let creditUsedSen = 0;
  if (cart.paymentMethod === 'credit') {
    const why = validateCreditPayment(creditAvail, priced.totalSen);
    if (why) throw new ValidationError(why);
    creditUsedSen = priced.totalSen;
  }

  const earned = earnPoints(earnBaseSen(priced), settings, tier?.multiplierBp ?? BASE_MULTIPLIER_BP);
  return {
    fields: {
      memberId: member.id,
      pointsRedeemed: redeem,
      pointsEarned: earned,
      creditUsedSen,
      loyaltyReceipt: {
        memberName: member.name,
        tierName: tier?.name ?? null,
        pointsBalance: pointsAvail - redeem + earned,
        creditBalanceSen: creditAvail - creditUsedSen,
        provisional: pending.points !== 0 || pending.creditSen !== 0 || member.phone !== undefined,
      },
    },
  };
}

/** Marks the deposit used on this tablet and records what went back to the customer. Call inside the sale's transaction. */
async function useDeposit(deps: Deps, sale: Sale, held: LocalDeposit, returnedSen: Sen): Promise<void> {
  const { db } = deps;
  const r = (await db.reservations.get(sale.reservationId!))!;
  await db.reservations.put({ ...r, deposits: r.deposits.map((d) => (d.id === held.id ? { ...d, status: 'applied' as const } : d)) });
  if (returnedSen > 0) {
    await db.depositMoves.put({
      id: `${sale.id}:excess`, shiftId: sale.shiftId, kind: 'refunded', sen: returnedSen, method: held.method, createdAt: sale.createdAt,
    });
  }
}

/** How many business days keep their last queue number, so a wrong clock cannot give one out twice. */
const QUEUE_DAYS = 7;

/** This tablet's next queue number; each business day (Malaysia time) counts for itself. Call inside the sale's transaction. */
async function nextQueueNo(deps: Deps, deviceId: string, createdAt: string): Promise<string> {
  const date = toMyt(new Date(createdAt)).dateISO;
  type Day = { date: string; seq: number };
  const stored = (await deps.db.meta.get('queueSeq'))?.value as Day | Day[] | undefined;
  // One day alone is what earlier versions stored. Kept in the order last used: the oldest go first.
  const days = stored === undefined ? [] : Array.isArray(stored) ? stored : [stored];
  const seq = (days.find((d) => d.date === date)?.seq ?? 0) + 1;
  await deps.db.meta.put({ key: 'queueSeq', value: [...days.filter((d) => d.date !== date), { date, seq }].slice(-QUEUE_DAYS) });
  return formatQueueNo(deviceId, seq);
}

export async function completeSale(deps: Deps, args: CompleteSaleArgs): Promise<SaleResult> {
  const { db } = deps;
  return db.transaction('rw', saleTables(db), () => writeSale(deps, args));
}
