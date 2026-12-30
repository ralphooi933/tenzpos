import {
  addLines, cleanKitchenText, openLines, payLines, priceCart, voidLine, type CartInput, type LineQty, type LineVoid, type OpenOrder,
  type OrderLine, type PricingContext, type Sen,
} from '../../domain';
import type { LocalOrder, LocalOrderLine, OutboxRow } from '../db/schema';
import { actionTables } from '../sync/actions';
import { toCamel } from '../sync/mapping';
import { isNetworkFailure, RejectedSyncError, type SyncTransport } from '../sync/transport';
import { loadPricingContext } from './catalog';
import type { Deps } from './deps';
import { PricingValidationError, ValidationError } from './errors';
import { kitchenLineName, planTickets, type KitchenTicket, type TicketLine } from './kitchen';
import { queueOutbox } from './outbox';
import { getOpenShift } from './shift';

/*
 * The tablet's side of table orders (server: supabase/migrations/20261222100000_tables_open_orders.sql). Lines and voids are
 * queued and work offline; move, merge and reading other tablets' changes need the server.
 */

async function ownDeviceId(deps: Deps): Promise<string> {
  const s = await deps.db.settings.get('settings');
  if (!s) throw new Error('Settings are missing');
  return s.deviceId;
}

/** The order ids with something still waiting to be sent: the tablet's copy of those is newer than the server's. */
function pendingOrderIds(rows: OutboxRow[]): Set<string> {
  const ids = new Set<string>();
  for (const { payload } of rows) {
    if (payload.kind === 'order') ids.add(payload.order.id);
    if (payload.kind === 'sale' && payload.sale.openOrderId) ids.add(payload.sale.openOrderId);
    if (payload.kind === 'refund' && payload.openOrderId) ids.add(payload.openOrderId);
  }
  return ids;
}

type Row = Record<string, unknown>;
const camelRows = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as Row[]).map((r) => toCamel(r) as unknown as T) : []);

/** The table orders paid by a sale of the open shift that has not been voided: only those can be voided. */
async function voidableOrderIds(deps: Deps): Promise<Set<string>> {
  const shift = await getOpenShift(deps);
  if (!shift) return new Set();
  const sales = await deps.db.sales.where('shiftId').equals(shift.id).filter((s) => s.status === 'completed' && !!s.openOrderId).toArray();
  return new Set(sales.map((s) => s.openOrderId!));
}

/** Reads the floor from the server. False when it cannot be reached; what the tablet holds then stays as it is. */
export async function refreshFloor(deps: Deps, transport: SyncTransport | null): Promise<boolean> {
  if (!transport) return false;
  const { db } = deps;
  let raw: { areas?: unknown; tables?: unknown; orders?: unknown };
  // What was waiting before the server was asked may be missing from its answer.
  const before = pendingOrderIds(await db.outbox.toArray());
  try {
    raw = (await transport.rpc('sync_floor', {})) as typeof raw;
  } catch {
    return false;
  }
  const orders = (Array.isArray(raw.orders) ? (raw.orders as Row[]) : []).map((o): LocalOrder => {
    const c = toCamel(o) as unknown as LocalOrder;
    const lines = camelRows<LocalOrderLine>(o.lines).map((l) => ({ ...l, name: kitchenLineName(l.itemName, l.variantName) }));
    return { ...c, lines, voids: camelRows<LineVoid>(o.voids), paid: (o.paid ?? {}) as Record<string, number> };
  });
  await db.transaction('rw', [db.floorAreas, db.floorTables, db.openOrders, db.outbox, db.shifts, db.sales], async () => {
    const pending = pendingOrderIds(await db.outbox.toArray());
    for (const id of before) pending.add(id);
    await db.floorAreas.clear();
    await db.floorAreas.bulkPut(camelRows(raw.areas));
    await db.floorTables.clear();
    await db.floorTables.bulkPut(camelRows(raw.tables));
    // A paid order this tablet can still void stays, closed, so that the void can put it back on the table.
    const voidable = await voidableOrderIds(deps);
    const there = new Set(orders.map((o) => o.id));
    const gone = (await db.openOrders.toCollection().primaryKeys()).filter((id) => !pending.has(id));
    await db.openOrders.bulkDelete(gone.filter((id) => !voidable.has(id)));
    for (const id of gone.filter((id) => voidable.has(id) && !there.has(id))) {
      const o = (await db.openOrders.get(id))!;
      const paid: Record<string, number> = { ...o.paid };
      for (const l of openLines(o)) paid[l.id] = (paid[l.id] ?? 0) + l.qty;
      await db.openOrders.put({ ...o, paid, status: 'closed' });
    }
    await db.openOrders.bulkPut(orders.filter((o) => !pending.has(o.id)));
  });
  return true;
}

/** The order's lines as a cart, each at the price fixed when it was added. A table order takes no promotions yet. */
export function orderCart(o: LocalOrder, picks: readonly LineQty[]): CartInput {
  return {
    lines: picks.map(({ lineId, qty }) => {
      const l = o.lines.find((x) => x.id === lineId);
      if (!l) throw new ValidationError('That line is no longer on the order');
      return {
        lineId,
        variantId: l.variantId,
        qty,
        manualDiscount: null,
        fixedUnitPriceSen: l.unitPriceSen,
        ...(l.addons.length > 0 ? { addons: l.addons.map((a) => ({ addonId: a.addonId ?? '', name: a.name, priceSen: a.priceSen })) } : {}),
        ...(l.openPriceSen != null ? { openPriceSen: l.openPriceSen } : {}),
        ...(l.weightG != null ? { weightG: l.weightG } : {}),
      };
    }),
    cartManualDiscount: null,
    voucherCode: null,
    paymentMethod: null,
    orderType: 'dine_in',
    noPromotions: true,
  };
}

/** Everything still to be paid on the order. */
export const allPicks = (o: OpenOrder): LineQty[] => openLines(o).map((l) => ({ lineId: l.id, qty: l.qty }));

const queueOrder = (deps: Deps, deviceId: string, o: LocalOrder, lines: LocalOrderLine[], voids: LineVoid[], tickets: KitchenTicket[]) =>
  queueOutbox(deps, 'order', o.id, {
    order: { id: o.id, tableId: o.tableId, openedBy: o.openedBy, createdAt: o.createdAt, deviceId },
    lines,
    voids,
    ...(tickets.length > 0 ? { tickets } : {}),
  });

/** Kitchen tickets for some of an order's lines: the round just added, or one voided line (refId is then the void). */
async function orderTickets(
  deps: Deps,
  o: LocalOrder,
  kind: 'new' | 'void',
  picks: Array<{ refId: string; line: LocalOrderLine; qty: number }>,
  staffId: string,
): Promise<KitchenTicket[]> {
  const lines: TicketLine[] = [];
  for (const { refId, line, qty } of picks) {
    const variant = await deps.db.variants.get(line.variantId);
    const item = variant ? await deps.db.items.get(variant.itemId) : undefined;
    if (!item) continue;
    lines.push({
      refId, itemId: item.id, categoryId: item.categoryId, qty, note: line.note ?? '',
      ...(kind === 'void' && line.stationId !== undefined ? { stationId: line.stationId } : {}),
      name: kitchenLineName(line.itemName, line.variantName, line.weightG), addons: line.addons.map((a) => a.name),
    });
  }
  const table = await deps.db.floorTables.get(o.tableId);
  return planTickets(deps, { kind, lines, tableName: table?.name ?? '?', queueNo: null, orderType: 'dine_in', staffId });
}

/** The stores a round or a void writes. */
const orderStores = (db: Deps['db']) => [...actionTables(db), db.openOrders, db.meta, db.settings, db.staff, db.floorTables, db.items, db.variants];

/**
 * Adds a round: the cart's lines go on the table's order (a new one when `orderId` is null). Works offline; on an order another
 * tablet opened, the caller checks the server was reached.
 */
export async function addRound(
  deps: Deps,
  /** `notes`: a remark for the kitchen per cart line id. */
  args: { tableId: string; orderId: string | null; cart: CartInput; staffId: string; notes?: Record<string, string> },
): Promise<LocalOrder> {
  const { db } = deps;
  const { cart } = args;
  if (cart.lines.length === 0) throw new ValidationError('Add at least one item');
  if (cart.voucherCode || cart.cartManualDiscount || cart.lines.some((l) => l.manualDiscount) || cart.memberId) {
    throw new ValidationError('Vouchers, discounts and members are not added to a table order. Remove them first.');
  }
  const ctx = await loadPricingContext(deps);
  // The limits are for the whole order, not one round: checked below against what is already on it.
  const priced = priceCart({ ...cart, paymentMethod: null, orderType: 'dine_in' }, { ...ctx, itemLimits: {} });
  if (priced.errors.length > 0) throw new PricingValidationError(priced.errors);
  const deviceId = await ownDeviceId(deps);
  const now = deps.now().toISOString();
  const lines: LocalOrderLine[] = [];
  for (const [i, l] of cart.lines.entries()) {
    const variant = ctx.variants[l.variantId]!;
    const item = await db.items.get(variant.itemId);
    if (!item) throw new ValidationError(`Item ${variant.itemId} not found`);
    lines.push({
      id: deps.newId(),
      variantId: variant.id,
      itemName: item.name,
      variantName: variant.name,
      name: kitchenLineName(item.name, variant.name),
      qty: l.qty,
      unitPriceSen: priced.lines[i]!.unitPriceSen as Sen,
      addons: l.addons ?? [],
      openPriceSen: l.openPriceSen ?? null,
      weightG: l.weightG ?? null,
      note: cleanKitchenText(args.notes?.[l.lineId] ?? '').slice(0, 200),
      staffId: args.staffId,
      addedAt: now,
    });
  }
  return db.transaction('rw', orderStores(db), async () => {
    const existing = args.orderId === null ? undefined : await db.openOrders.get(args.orderId);
    if (args.orderId !== null && !existing) throw new ValidationError('That order is no longer open');
    const base: LocalOrder = existing ?? {
      id: deps.newId(), tableId: args.tableId, deviceId, openedBy: args.staffId, createdAt: now,
      version: 1, status: 'open', lines: [], voids: [], paid: {},
    };
    const next = addLines(base, lines) as LocalOrder;
    assertItemLimits(ctx, next, lines);
    await db.openOrders.put(next);
    const tickets = await orderTickets(deps, next, 'new', lines.map((l) => ({ refId: l.id, line: l, qty: l.qty })), args.staffId);
    // Remember where each line went, so that voiding it later calls back the same station.
    const sent: LocalOrder = {
      ...next,
      lines: next.lines.map((l) => lines.some((x) => x.id === l.id)
        ? { ...l, stationId: tickets.find((t) => t.lineIds.includes(l.id))?.stationId ?? null }
        : l),
    };
    await db.openOrders.put(sent);
    await queueOrder(deps, deviceId, sent, lines, [], tickets);
    return sent;
  });
}

/** The items of the round just added must be inside their limits, counting what is already on the order. */
function assertItemLimits(ctx: PricingContext, order: LocalOrder, round: LocalOrderLine[]): void {
  const itemOf = (variantId: string) => (ctx.allVariants ?? ctx.variants)[variantId]?.itemId;
  const open = openLines(order) as LocalOrderLine[];
  for (const line of round) {
    const itemId = itemOf(line.variantId)!;
    const limit = ctx.itemLimits?.[itemId];
    if (!limit) continue;
    const units = open.filter((l) => itemOf(l.variantId) === itemId).reduce((sum, l) => sum + (l.weightG ?? l.qty), 0);
    if (limit.minQty !== null && units < limit.minQty) throw new ValidationError(`${line.itemName}: the minimum for one order is ${limit.minQty}.`);
    if (limit.maxQty !== null && units > limit.maxQty) {
      throw new ValidationError(`${line.itemName}: the maximum for one order is ${limit.maxQty}. This would make ${units}.`);
    }
  }
}

export async function voidOrderLine(
  deps: Deps,
  args: { orderId: string; lineId: string; qty: number; reason: string; staffId: string; approvedBy?: string },
): Promise<void> {
  const { db } = deps;
  const deviceId = await ownDeviceId(deps);
  await db.transaction('rw', orderStores(db), async () => {
    const o = await db.openOrders.get(args.orderId);
    if (!o) throw new ValidationError('That order is no longer open');
    const v: LineVoid & { approvedBy?: string } = {
      id: deps.newId(), lineId: args.lineId, qty: args.qty, reason: args.reason.trim(), staffId: args.staffId,
      at: deps.now().toISOString(), ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    };
    let next: LocalOrder;
    try {
      next = voidLine(o, v) as LocalOrder;
    } catch (e) {
      throw new ValidationError(e instanceof Error ? e.message : String(e));
    }
    await db.openOrders.put(next);
    const line = o.lines.find((l) => l.id === args.lineId)!;
    const tickets = await orderTickets(deps, next, 'void', [{ refId: v.id, line, qty: args.qty }], args.staffId);
    await queueOrder(deps, deviceId, next, [], [v], tickets);
  });
}

/** Counts a payment against the tablet's copy. Call inside the sale's transaction. */
export async function recordOrderPayment(deps: Deps, orderId: string, picks: readonly LineQty[]): Promise<void> {
  const o = await deps.db.openOrders.get(orderId);
  if (!o) throw new ValidationError('That order is no longer open');
  try {
    await deps.db.openOrders.put(payLines(o, picks) as LocalOrder);
  } catch (e) {
    throw new ValidationError(e instanceof Error ? e.message : String(e));
  }
}

const signature = (o: LocalOrder | undefined): string =>
  o && o.status === 'open' ? JSON.stringify(openLines(o).map((l: OrderLine) => [l.id, l.qty]).sort()) : '';

/**
 * The check before taking payment: with the server, the order must still be what was shown; without it, only the tablet that
 * opened the order may take payment.
 */
export async function assertPayable(deps: Deps, transport: SyncTransport | null, shown: LocalOrder): Promise<void> {
  const online = await refreshFloor(deps, transport);
  const now = await deps.db.openOrders.get(shown.id);
  if (!online && shown.deviceId !== (await ownDeviceId(deps))) {
    throw new ValidationError('No connection. Only the tablet that opened this order can take payment offline.');
  }
  if (signature(now) !== signature(shown)) throw new ValidationError('This order changed. Close this and open it again.');
}

async function online(deps: Deps, transport: SyncTransport | null, orderIds: string[], call: (t: SyncTransport) => Promise<unknown>): Promise<void> {
  if (!transport) throw new ValidationError('This needs a connection to the server');
  const pending = pendingOrderIds(await deps.db.outbox.toArray());
  if (orderIds.some((id) => pending.has(id))) throw new ValidationError('Still sending this order. Try again in a moment.');
  try {
    await call(transport);
  } catch (e) {
    await refreshFloor(deps, transport);
    if (isNetworkFailure(e)) throw new ValidationError('This needs a connection to the server');
    if (e instanceof RejectedSyncError && e.reason.startsWith('no permission')) throw new ValidationError('Your role may not sell, so you cannot move or merge orders.');
    throw new ValidationError('The order changed on another tablet. Check it and try again.');
  }
  await refreshFloor(deps, transport);
}

export const moveTable = (deps: Deps, transport: SyncTransport | null, o: LocalOrder, tableId: string, staffId: string): Promise<void> =>
  online(deps, transport, [o.id], (t) =>
    t.rpc('order_move', { p: { order_id: o.id, table_id: tableId, base_version: o.version, staff_id: staffId } }));

export const mergeTables = (deps: Deps, transport: SyncTransport | null, source: LocalOrder, target: LocalOrder, staffId: string): Promise<void> =>
  online(deps, transport, [source.id, target.id], (t) =>
    t.rpc('order_merge', {
      p: { source_id: source.id, target_id: target.id, source_version: source.version, target_version: target.version, staff_id: staffId },
    }));
