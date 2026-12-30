import { formatRM } from '../../domain/money';
import { formatDateDMY, toMyt } from '../../domain/time';
import { toCamel } from '../../counter/sync/mapping';
import { selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { listDevices, noPermission, type DeviceRow } from './devices';
import { loadIngredientLevels, type IngredientLevel } from './ingredients';
import { listPreorders, type PreorderRow } from './preorders';
import { saleReviewLabel } from './sales';
import { loadStock, loadStockByOutlet, type StockRow } from './stock';
import { addDays } from './dashboardPeriod';

export type Method = string;

export interface DaySummary {
  date: string;
  salesSen: number;
  salesCount: number;
  refundsSen: number;
  refundsCount: number;
  netSen: number;
  revenueSen: number;
  costSen: number;
  profitSen: number;
  sstSen: number;
  roundingSen: number;
  promotionDiscountSen: number;
  voucherDiscountSen: number;
  manualDiscountSen: number;
  /** By payment type id: every type of the shop, plus any id an older sale used. */
  byMethod: Record<Method, { salesSen: number; refundsSen: number }>;
}

export interface TopItem {
  variantId: string;
  name: string;
  qty: number;
  netSen: number;
}

export interface ShiftRow {
  id: string;
  deviceId: string;
  openedAt: string;
  openedBy: string;
  openingFloatSen: number;
  closedAt: string | null;
  closedBy: string | null;
  countedCashSen: number | null;
  expectedCashSen: number | null;
  /** The outlet the shift ran at. */
  outletId?: string;
}

export interface OwnerFlag {
  id: number;
  kind: string;
  deviceId: string;
  recordId: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface DashboardData {
  /** Week is Monday to today (Malaysia time); month is the 1st to today. */
  profit: { todaySen: number; weekSen: number; monthSen: number };
  pickups: PreorderRow[];
  /** Active variants at or under their level by what is available (negative ones are listed apart). */
  lowStock: StockRow[];
  negativeStock: StockRow[];
  /** Ingredients at or under their level, and those below zero (empty when the person may not read ingredient stock). */
  lowIngredients: IngredientLevel[];
  negativeIngredients: IngredientLevel[];
  latestShift: { shift: ShiftRow; cashInSen: number; cashOutSen: number; alsoOpen?: ShiftRow[] } | null;
  flags: OwnerFlag[];
  /** Null when this person's role may not see the tablets. */
  devices: DeviceRow[] | null;
}

const PICKUP_DAYS = 6;

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const nullableNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nullableText = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string => {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? text(v) : d.toISOString();
};
const nullableIso = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));

export function emptyDay(date: string): DaySummary {
  const zero = () => ({ salesSen: 0, refundsSen: 0 });
  return {
    date, salesSen: 0, salesCount: 0, refundsSen: 0, refundsCount: 0, netSen: 0, revenueSen: 0, costSen: 0, profitSen: 0,
    sstSen: 0, roundingSen: 0, promotionDiscountSen: 0, voucherDiscountSen: 0, manualDiscountSen: 0,
    byMethod: { cash: zero(), duitnow: zero(), tng: zero(), card: zero() } as DaySummary['byMethod'],
  };
}

function daySummary(r: Record<string, unknown>): DaySummary {
  const day = emptyDay(text(r.date));
  const by = (r.byMethod ?? {}) as Record<string, { salesSen?: unknown; refundsSen?: unknown } | undefined>;
  day.byMethod = Object.fromEntries(
    Object.entries(by).map(([m, v]) => [m, { salesSen: num(v?.salesSen), refundsSen: num(v?.refundsSen) }]),
  );
  return {
    ...day,
    salesSen: num(r.salesSen), salesCount: num(r.salesCount), refundsSen: num(r.refundsSen), refundsCount: num(r.refundsCount),
    netSen: num(r.netSen), revenueSen: num(r.revenueSen), costSen: num(r.costSen), profitSen: num(r.profitSen),
    sstSen: num(r.sstSen), roundingSen: num(r.roundingSen), promotionDiscountSen: num(r.promotionDiscountSen),
    voucherDiscountSen: num(r.voucherDiscountSen), manualDiscountSen: num(r.manualDiscountSen),
  };
}

function shiftRow(r: Row): ShiftRow {
  const c = toCamel(r);
  return {
    id: text(c.id), deviceId: text(c.deviceId), openedAt: iso(c.openedAt), openedBy: text(c.openedBy),
    openingFloatSen: num(c.openingFloatSen), closedAt: nullableIso(c.closedAt), closedBy: nullableText(c.closedBy),
    countedCashSen: nullableNum(c.countedCashSen), expectedCashSen: nullableNum(c.expectedCashSen),
    ...(typeof c.outletId === 'string' ? { outletId: c.outletId } : {}),
  };
}

function ownerFlag(r: Row): OwnerFlag {
  const d = r.detail;
  return {
    id: num(r.id),
    kind: text(r.kind),
    deviceId: text(r.device_id),
    recordId: text(r.record_id),
    detail: d !== null && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {},
    createdAt: iso(r.created_at),
  };
}

async function loadLatestShift(deps: BoDeps, outletId?: string | null): Promise<DashboardData['latestShift']> {
  const rows = await deps.gw.select('shifts', {
    ...(outletId ? { filters: [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] } : {}),
    order: [{ col: 'opened_at', desc: true }, { col: 'id', desc: true }], limit: 1 });
  if (rows[0] === undefined) return null;
  const shift = shiftRow(rows[0]);
  const moves = await selectAll(deps.gw, 'cash_movements', {
    filters: [{ col: 'shift_id', op: 'eq', value: shift.id }],
    order: [{ col: 'id' }],
  });
  let cashInSen = 0;
  let cashOutSen = 0;
  for (const m of moves) {
    if (m.kind === 'cash_in') cashInSen += num(m.sen);
    else if (m.kind === 'cash_out') cashOutSen += num(m.sen);
  }
  // Each cash drawer has its own shift: any other one that is open is named too.
  const open = await deps.gw.select('shifts', {
    filters: [{ col: 'closed_at', op: 'is_null' }, ...(outletId ? [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] : [])],
    order: [{ col: 'opened_at', desc: true }, { col: 'id', desc: true }], limit: 20 });
  const alsoOpen = open.map(shiftRow).filter((s) => s.id !== shift.id);
  return { shift, cashInSen, cashOutSen, ...(alsoOpen.length ? { alsoOpen } : {}) };
}

/** The side panels of the dashboard (profit, pickups, stock, shift, flags, tablets), read as the owner. "Today" is the Malaysia day of `deps.now()`. */
export async function loadDashboard(deps: BoDeps, o: { outletId?: string | null; multi?: boolean } = {}): Promise<DashboardData> {
  const outletId = o.outletId ?? null;
  const { dateISO: today, dayOfWeek } = toMyt(deps.now());
  const weekStart = addDays(today, -((dayOfWeek + 6) % 7)); // Monday
  const monthStart = `${today.slice(0, 8)}01`;
  const from = weekStart < monthStart ? weekStart : monthStart;

  const [summary, pickups, stock, latestShift, flagRows, devices, ingredientLevels] = await Promise.all([
    deps.gw.rpc<Array<Record<string, unknown>> | null>('bo_sales_summary', { p_from: from, p_to: today, ...(outletId ? { p_outlet: outletId } : {}) }),
    listPreorders(deps, { from: today, to: addDays(today, PICKUP_DAYS), status: ['open', 'ready'], outletId }),
    // More than one outlet: low and negative stock are judged per outlet (a row says which), never on the shop total.
    o.multi || outletId ? loadStockByOutlet(deps, outletId) : loadStock(deps),
    loadLatestShift(deps, outletId),
    selectAll(deps.gw, 'owner_flags', {
      filters: [{ col: 'resolved_at', op: 'is_null' }],
      order: [{ col: 'created_at', desc: true }, { col: 'id', desc: true }],
    }),
    listDevices(deps).catch((e: unknown) => {
      if (noPermission(e)) return null;
      throw e;
    }),
    // Ingredient stock is the stock permission's: a dashboard for someone without it simply has no ingredient lines.
    loadIngredientLevels(deps, outletId).catch(() => [] as IngredientLevel[]),
  ]);

  const days = new Map<string, DaySummary>();
  for (const r of summary ?? []) {
    const d = daySummary(r);
    days.set(d.date, d);
  }
  const profitFrom = (start: string): number => {
    let sum = 0;
    for (const d of days.values()) if (d.date >= start && d.date <= today) sum += d.profitSen;
    return sum;
  };

  return {
    profit: { todaySen: days.get(today)?.profitSen ?? 0, weekSen: profitFrom(weekStart), monthSen: profitFrom(monthStart) },
    pickups,
    lowStock: stock.filter((s) => s.active && s.low && !s.negative),
    negativeStock: stock.filter((s) => s.negative),
    lowIngredients: ingredientLevels.filter((l) => l.active && l.low && !l.negative),
    negativeIngredients: ingredientLevels.filter((l) => l.negative),
    latestShift,
    flags: await nameFlags(deps, flagRows.map(ownerFlag)),
    devices,
  };
}

/** Flags about a pre-order (the record id) that do not keep the customer's name themselves. */
const NAMED_ORDER_FLAGS = new Set(['collect_conflict', 'preorder_price', 'preorder_sale_reused', 'preorder_lines_differ']);

/**
 * Adds the names a pre-order flag's sentence needs, which the server does not put in its payload:
 * the cashier who cancelled an unpaid order, and the customer of a pre-order named by its id.
 */
async function nameFlags(deps: BoDeps, flags: OwnerFlag[]): Promise<OwnerFlag[]> {
  const staffIds = [...new Set(flags.filter((f) => f.kind === 'unpaid_order_cancelled').map((f) => detailText(f, 'cancelled_by')))]
    .filter((id): id is string => id !== null);
  const orderIds = [...new Set(flags.filter((f) => NAMED_ORDER_FLAGS.has(f.kind)).map((f) => f.recordId))];
  const [staff, orders] = await Promise.all([
    staffIds.length > 0 ? deps.gw.select('staff', { filters: [{ col: 'id', op: 'in', value: staffIds }] }) : [],
    orderIds.length > 0 ? deps.gw.select('preorders', { filters: [{ col: 'id', op: 'in', value: orderIds }] }) : [],
  ]);
  const staffName = new Map(staff.map((s) => [text(s.id), text(s.name)]));
  const customer = new Map(orders.map((o) => [text(o.id), text(o.customer_name)]));
  return flags.map((f) => {
    if (f.kind === 'unpaid_order_cancelled') {
      const by = detailText(f, 'cancelled_by');
      const name = by === null ? undefined : staffName.get(by);
      return name ? { ...f, detail: { ...f.detail, cancelled_by_name: name } } : f;
    }
    if (NAMED_ORDER_FLAGS.has(f.kind)) {
      const name = customer.get(f.recordId);
      return name ? { ...f, detail: { ...f.detail, customer_name: name } } : f;
    }
    return f;
  });
}

/** Marks a flag resolved now. A flag already resolved, or not there, is left alone. */
export async function resolveFlag(deps: BoDeps, id: number): Promise<void> {
  await deps.gw.update('owner_flags', { resolved_at: deps.now().toISOString() }, [
    { col: 'id', op: 'eq', value: id },
    { col: 'resolved_at', op: 'is_null' },
  ]);
}

const detailText = (f: OwnerFlag, key: string): string | null => {
  const v = f.detail[key];
  return typeof v === 'string' && v !== '' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
};

const detailNumber = (f: OwnerFlag, key: string): number | null => {
  const v = f.detail[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};

/** A field of the pre-order snapshot an unpaid-cancel flag carries (`order`), as text. */
const orderText = (f: OwnerFlag, key: string): string | null => {
  const order = f.detail.order;
  if (order === null || typeof order !== 'object' || Array.isArray(order)) return null;
  const v = (order as Record<string, unknown>)[key];
  return typeof v === 'string' && v !== '' ? v : null;
};

const ACTION_WORDS: Record<string, string> = {
  sale: 'A sale',
  discount: 'A discount',
  own_discount: 'A discount',
  refund: 'A refund',
  stock: 'A stock change',
  cash: 'A cash movement',
  shift_close: 'A shift close',
  shift_edit: 'A change to a shift\'s cash',
  preorder: 'A cancelled pre-order',
  reservation: 'A reservation or deposit step',
};

/** One readable sentence for an owner flag. */
export function describeFlag(f: OwnerFlag): string {
  const tablet = `tablet ${f.deviceId}`;
  switch (f.kind) {
    case 'unpaid_order_cancelled': {
      const who = detailText(f, 'cancelled_by_name') ?? 'A staff member';
      const name = detailText(f, 'customer_name') ?? orderText(f, 'customer_name') ?? 'a customer';
      const phone = detailText(f, 'phone') ?? orderText(f, 'phone');
      const due = detailNumber(f, 'due_sen');
      const reason = detailText(f, 'reason') ?? 'no reason given';
      return `${who} cancelled the unpaid order for ${name}${phone ? ` (${phone})` : ''}${due !== null ? `, ${formatRM(due)}` : ''}: ${reason}`;
    }
    case 'collect_conflict': {
      const name = detailText(f, 'customer_name') ?? 'a customer';
      const state = detailText(f, 'prior_state') === 'cancelled' ? 'cancelled' : 'collected';
      return `Order for ${name} was paid at collection after it was already ${state}. Check for a double payment and refund if needed.`;
    }
    case 'deposit_conflict': {
      const sen = detailNumber(f, 'sen');
      if (detailText(f, 'action') === 'taken') {
        return `A reservation deposit from ${tablet} was sent again with different details${sen !== null ? ` (${formatRM(sen)})` : ''}. The first record was kept. Check that the money is right.`;
      }
      return `A reservation deposit${sen !== null ? ` of ${formatRM(sen)}` : ''} was used or given back twice (${tablet}). Both records were kept. Check that the money is right.`;
    }
    case 'reservation_conflict':
      if (detailText(f, 'action') === 'take') {
        return `${tablet} took one deposit too many: the reservation already had one held, or was cancelled. The money is held: give it back or keep it under Reservations.`;
      }
      return `A change to a reservation from ${tablet} no longer fitted: it is now ${detailText(f, 'status')?.replace('_', '-') ?? 'different'}. Check it under Reservations.`;
    case 'auto_closed_shift':
      if (f.detail.unpaired === true) return `Shift ${f.recordId} on ${tablet} was closed without a cash count because that tablet was unpaired. Count its drawer.`;
      return `Shift ${f.recordId} on ${tablet} was closed automatically when a new shift opened. Check its cash count.`;
    case 'shift_conflict':
      return `${tablet} and the server disagree about shift ${f.recordId}. The server's version was kept.`;
    case 'preorder_conflict':
      return `A change to pre-order ${f.recordId} from ${tablet} was refused because the order had moved on. The server's version was kept.`;
    case 'refund_after_purge': {
      const action = detailText(f, 'action') ?? 'action';
      return `${tablet} sent a ${action} for sale ${f.recordId}, which the deleted history had already removed. It was not applied; check it by hand.`;
    }
    case 'voucher_conflict': {
      const code = detailText(f, 'voucher_code');
      const receipt = detailText(f, 'receipt_no');
      return `Voucher${code ? ` ${code}` : ''} was used more often than allowed${receipt ? ` on receipt ${receipt}` : ''} (${tablet}).`;
    }
    case 'markdown_over_on_hand': {
      const qty = detailText(f, 'qty');
      const variant = detailText(f, 'variant_id') ?? f.recordId;
      const onHand = detailText(f, 'on_hand');
      return `${tablet} marked down ${qty ?? 'more'} of ${variant}${onHand ? ` but only ${onHand} were on hand` : ' than were on hand'}.`;
    }
    case 'sale_review': {
      const receipt = detailText(f, 'receipt_no');
      const what = Array.isArray(f.detail.flags) ? (f.detail.flags as unknown[]).filter((x): x is string => typeof x === 'string').map(saleReviewLabel) : [];
      return `Sale${receipt ? ` ${receipt}` : ''} on ${tablet} was kept, but ${what.length > 0 ? what.join('; ').toLowerCase() : 'it differs from the catalog'}. Find it in Sales under "Needs review".`;
    }
    case 'shift_open_orders':
      return `Shift ${f.recordId} on ${tablet} was closed while tables were still unpaid, without a manager's approval. Check the open tables.`;
    case 'topup_payment_type_inactive':
      return `A store-credit top-up on ${tablet} used a payment type that has since been switched off. It was kept.`;
    case 'topup_not_permitted':
      return `A store-credit top-up on ${tablet} was taken by someone who may not sell, or who is not known. It was kept. Check the money is there.`;
    case 'topup_no_cash':
      return `A cash store-credit top-up on ${tablet} arrived without its cash record. The credit was added. Check the cash is in the drawer.`;
    case 'member_switched_off':
      return `${tablet} signed up the number of a member who is switched off. The member stays off; switch them on under Members if they should be on.`;
    case 'member_lookup_limit':
      return `${tablet} looked up 60 phone numbers in one hour, the most allowed. Check what it is being used for.`;
    case 'stock_after_count': {
      const receipt = detailText(f, 'receipt_no');
      return `${receipt ? `Sale ${receipt}` : 'A stock change'} from ${tablet} was made before ${detailText(f, 'item') ?? 'an item'} was counted in ${detailText(f, 'take') ?? 'a stock-take'} but arrived after. The counted figure may be wrong: count the item again.`;
    }
    case 'no_permission': {
      const who = detailText(f, 'name') ?? detailText(f, 'staff_id') ?? 'someone unknown';
      const why = { off: 'is switched off', unknown: 'is not on the staff list', not_allowed: 'is not allowed to' }[detailText(f, 'reason') ?? ''];
      return `${who} ${why ?? 'may not'}${why === 'is not allowed to' ? ' do this' : ''}: ${ACTION_WORDS[detailText(f, 'action') ?? ''] ?? 'an action'} on ${tablet} (record ${f.recordId}). It was kept.`;
    }
    case 'stock_mismatch': {
      const receipt = detailText(f, 'receipt_no');
      const items = Array.isArray(f.detail.items) ? (f.detail.items as Array<Record<string, unknown>>) : [];
      const what = items.map((i) => `${String(i.name ?? i.variant_id)} (expected ${String(i.expected)}, moved ${String(i.moved)})`).join('; ');
      return `The stock moved on ${tablet} does not match what was sold or returned${receipt ? ` on ${receipt}` : ''}: ${what}.`;
    }
    case 'preorder_sale_reused':
      return `${tablet} used one payment for two pre-orders (${detailText(f, 'customer_name') ?? f.recordId}). Check that both were paid.`;
    case 'preorder_lines_differ':
      return `The items on the pre-order for ${detailText(f, 'customer_name') ?? 'a customer'} from ${tablet} are not the items that were paid for. Check what was handed over.`;
    case 'preorder_missing': {
      const receipt = detailText(f, 'receipt_no');
      return `${receipt ? `Sale ${receipt}` : 'A sale'} on ${tablet} was paid for a pre-order that has not arrived. If it is still missing after the tablet has synced, check that sale.`;
    }
    case 'expected_differs': {
      const theirs = detailNumber(f, 'tablet_sen');
      const ours = detailNumber(f, 'server_sen');
      return `The cash expected in the drawer for shift ${f.recordId} does not add up: ${tablet} says ${theirs !== null ? formatRM(theirs) : 'nothing'}, its sales, refunds and cash records add up to ${ours !== null ? formatRM(ours) : 'something else'}. Check the drawer and the shift.`;
    }
    case 'late_cash': {
      const sen = detailNumber(f, 'sen');
      return `Cash ${detailText(f, 'kind') === 'cash_out' ? 'taken out' : 'put in'}${sen !== null ? ` (${formatRM(sen)})` : ''} on ${tablet} arrived after its shift was closed. Check that shift's cash count.`;
    }
    case 'time_ahead':
      return `${tablet} sent a ${detailText(f, 'what') === 'stock' ? 'stock change' : 'cash record'} dated later than now. Check the date and time on that tablet.`;
    case 'shift_time':
      return `The opening and closing times of shift ${f.recordId} on ${tablet} do not fit what was rung up in it. Check the date and time on that tablet.`;
    case 'preorder_price': {
      const what = Array.isArray(f.detail.flags) ? (f.detail.flags as unknown[]).filter((x): x is string => typeof x === 'string').map(saleReviewLabel) : [];
      return `The pre-order for ${detailText(f, 'customer_name') ?? 'a customer'} on ${tablet} was kept, but ${what.join('; ').toLowerCase()}.`;
    }
    case 'loyalty_short': {
      const receipt = detailText(f, 'receipt_no') ?? f.recordId;
      const points = detailNumber(f, 'points_short') ?? 0;
      const credit = detailNumber(f, 'credit_short_sen') ?? 0;
      const short = [points > 0 ? `${points} points` : '', credit > 0 ? `${formatRM(credit)} store credit` : ''].filter(Boolean).join(' and ');
      return `Sale ${receipt} on ${tablet} was kept, but ${short ? `the member was ${short} short` : 'its points did not follow the loyalty settings'}.`;
    }
    case 'approval_unverified': {
      const action = detailText(f, 'action') ?? 'sale';
      if (action !== 'sale') {
        const who = detailText(f, 'name') ?? detailText(f, 'claimed_approver') ?? 'someone';
        return `${ACTION_WORDS[action] ?? 'An action'} on ${tablet} (record ${f.recordId}) names ${who}, but their PIN could not be verified. It was kept. Check it with them.`;
      }
      const by = detailText(f, 'claimed_approver') ?? 'a manager';
      return `A discounted sale on ${tablet} (record ${f.recordId}) claims approval by ${by}, but their PIN approval could not be verified. The sale was kept. Check it with ${by}.`;
    }
    default:
      return `Needs a look: ${f.kind} (${tablet}, record ${f.recordId}).`;
  }
}

/** "Never reported", "Synced 5 min ago, nothing waiting", "Synced 2 h ago, 3 waiting". */
export function lastSyncedText(d: DeviceRow, now: Date): string {
  const at = d.reportedAt === null ? NaN : Date.parse(d.reportedAt);
  if (Number.isNaN(at)) return 'Never reported';
  const minutes = Math.floor((now.getTime() - at) / 60_000);
  let ago: string;
  if (minutes < 1) ago = 'just now';
  else if (minutes < 60) ago = `${minutes} min ago`;
  else if (minutes < 48 * 60) ago = `${Math.floor(minutes / 60)} h ago`;
  else ago = `${Math.floor(minutes / (24 * 60))} days ago`;
  const waiting = d.pendingActions ?? 0;
  const problems = d.problems ?? 0;
  const parts: string[] = [];
  if (waiting > 0) parts.push(`${waiting} waiting`);
  if (problems > 0) parts.push(`${problems} with problems`);
  return `Synced ${ago}, ${parts.length === 0 ? 'nothing waiting' : parts.join(', ')}`;
}

const PLAIN_VARIANTS = new Set(['', 'regular', 'standard', 'default', 'single', 'normal']);

/** `Tausa Bun`, or `Muffin (Chocolate)` when the variant says something. */
export function skuName(l: { itemName: string; variantName: string }): string {
  const v = l.variantName.trim();
  return PLAIN_VARIANTS.has(v.toLowerCase()) || v.toLowerCase() === l.itemName.trim().toLowerCase() ? l.itemName : `${l.itemName} (${v})`;
}

/** `2x Tausa Bun, 1x Muffin (Chocolate)` for one pre-order; add-ons are listed apart by the screen. */
export function pickupItems(p: PreorderRow): Array<{ qty: number; name: string; addons: string[] }> {
  return p.lines.map((l) => ({ qty: num(l.qty), name: skuName(l), addons: (l.addons ?? []).map((a) => a.name) }));
}

/** `Thursday, 04/12/2026`, prefixed `Today · ` or `Tomorrow · ` for those two days. */
export function pickupDayHeading(dateISO: string, todayISO: string): string {
  const [y, m, d] = dateISO.split('-').map(Number);
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const name = names[new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()]!;
  const text = `${name}, ${formatDateDMY(dateISO)}`;
  if (dateISO === todayISO) return `Today · ${text}`;
  if (dateISO === addDays(todayISO, 1)) return `Tomorrow · ${text}`;
  return text;
}

export interface PickupDay {
  date: string;
  orders: PreorderRow[];
  /** Units to bake for the day, per SKU, biggest first. */
  totals: Array<{ name: string; qty: number }>;
}

/** The pre-orders grouped by MYT pickup day, oldest first, each with its per-SKU total. */
export function groupPickups(pickups: PreorderRow[]): PickupDay[] {
  const days = new Map<string, PickupDay>();
  for (const p of [...pickups].sort((a, b) => Date.parse(a.pickupAt) - Date.parse(b.pickupAt))) {
    const date = toMyt(new Date(p.pickupAt)).dateISO;
    const day = days.get(date) ?? { date, orders: [], totals: [] };
    day.orders.push(p);
    for (const it of pickupItems(p)) {
      const t = day.totals.find((x) => x.name === it.name);
      if (t) t.qty += it.qty;
      else day.totals.push({ name: it.name, qty: it.qty });
    }
    days.set(date, day);
  }
  for (const d of days.values()) d.totals.sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));
  return [...days.values()];
}
