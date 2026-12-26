import { toMyt, type Sen } from '../../domain';
import {
  COUNT_MAX,
  EVENT_COUNT_REASON,
  eventLeft,
  eventProblem,
  storedCount,
  type EventItem,
  type EventLeft,
  type EventRecord,
} from '../../domain/events';
import type { OutboxRow, PosDb, StockMovementRecord } from '../db/schema';
import { actionTables } from '../sync/actions';
import type { Deps } from './deps';
import { ValidationError } from './errors';
import { loadRoles, staffCan } from './permissions';
import { queueOutbox } from './outbox';
import { getOpenShift } from './shift';

/*
 * The event on the tablet. It works offline: each step is written here and queued, like a shift. A day of the event is an
 * ordinary shift; stock "I brought" is an ordinary receive movement; what is left is read from the stock ledger.
 */

const tables = (db: PosDb) => [db.staff, db.roles, ...actionTables(db), db.settings, db.meta];

const today = (deps: Deps): string => toMyt(deps.now()).dateISO;

/** The event that is on now, if any. */
export function runningEvent(deps: Deps): Promise<EventRecord | null> {
  return deps.db.events
    .where('status')
    .equals('running')
    .toArray()
    .then((rows) => rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null);
}

/** The most recent finished event: what "start from my last event's menu" copies. */
export function lastEvent(deps: Deps): Promise<EventRecord | null> {
  return deps.db.events
    .where('status')
    .equals('ended')
    .toArray()
    .then((rows) => rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null);
}

/** Which day of the event today is, from 1. */
export function eventDayNumber(event: EventRecord, todayISO: string): number {
  return Math.max(1, Math.round((Date.parse(todayISO) - Date.parse(event.startsOn)) / 86_400_000) + 1);
}

const BAD_COUNT = `Type a whole number from 0 to ${COUNT_MAX}`;
const BAD_WEIGHT = `Type the weight in kg, from 0 to ${COUNT_MAX / 1000}`;

/** The stored number for what was typed about this variant. */
function toStored(typed: number, weighed: boolean): number {
  const n = storedCount(typed, weighed);
  if (n === null) throw new ValidationError(weighed ? BAD_WEIGHT : BAD_COUNT);
  return n;
}

/** How far behind another device's clock this one may be and still count the sales made since that device started the event. */
const CLOCK_SLACK_MS = 15 * 60_000;

/*
 * "How many you brought", typed in the setup guide before there is an event to count against. Kept on the tablet and written to
 * the event when it starts.
 */
const PLANNED = 'eventPlannedCounts';

export async function loadPlannedCounts(deps: Deps): Promise<Record<string, number>> {
  return ((await deps.db.meta.get(PLANNED))?.value as Record<string, number> | undefined) ?? {};
}

export async function savePlannedCounts(deps: Deps, counts: Record<string, number>): Promise<void> {
  // Kilograms for a weighed item, so a fraction is allowed here; a whole number is checked against the item when it is used.
  for (const n of Object.values(counts)) if (!Number.isFinite(n) || n < 0 || n > COUNT_MAX) throw new ValidationError(BAD_COUNT);
  await deps.db.meta.put({ key: PLANNED, value: counts });
}

/**
 * Writes the difference in what was brought to this tablet's own stock ledger. It is not sent: the server works the movement out
 * from the count itself, so two tablets (or a refused start) never move stock twice.
 */
async function moveStock(deps: Deps, eventId: string, variantId: string, qty: number, costSen: Sen, staffId: string): Promise<StockMovementRecord | null> {
  if (qty === 0) return null;
  const movement: StockMovementRecord = {
    id: deps.newId(),
    requestId: deps.newId(),
    variantId,
    type: qty > 0 ? 'baked_in' : 'disposal',
    qty,
    unitCostSen: costSen,
    createdAt: deps.now().toISOString(),
    staffId,
    refId: eventId,
    supplierName: null,
    reason: EVENT_COUNT_REASON,
  };
  await deps.db.stockMovements.add(movement);
  return movement;
}

/** What a start changed on this tablet, kept until the server takes it. */
interface StartUndo {
  variants: Array<{ id: string; priceSen: Sen; active: boolean; setPriceSen: Sen }>;
  items: Array<{ id: string; active: boolean }>;
  planned: Record<string, number>;
}

export const startUndoKey = (eventId: string): string => `eventStartUndo:${eventId}`;

export interface StartEventArgs {
  name: string;
  startsOn: string;
  endsOn: string;
  floatSen: Sen;
  staffId: string;
  /** The manager who allowed it, when the staff member's own role did not. */
  approvedBy?: string;
  /** Start from this earlier event's menu: its items, prices and counts. */
  copyFrom?: string;
}

export async function startEvent(deps: Deps, args: StartEventArgs): Promise<EventRecord> {
  const problem = eventProblem(args);
  if (problem) throw new ValidationError(problem);
  const { db } = deps;
  return db.transaction('rw', tables(db), async () => {
    if (await runningEvent(deps)) throw new ValidationError('An event is already running. End it first.');
    // Copying a menu: the server asks for both of whoever did it or approved it, so a start it would refuse is not made at all.
    if (args.copyFrom) {
      const who = await db.staff.get(args.approvedBy ?? args.staffId);
      const roles = await loadRoles(deps);
      if (who && !(['stock_in', 'catalog'] as const).every((p) => staffCan(who, roles, p))) {
        throw new ValidationError('You do not have permission to copy the menu');
      }
    }
    const day = today(deps);
    const event: EventRecord = {
      id: deps.newId(),
      name: args.name.trim(),
      // Starting early moves the first day to today, so today's sales are the event's.
      startsOn: args.startsOn > day ? day : args.startsOn,
      endsOn: args.endsOn < day ? day : args.endsOn,
      floatSen: args.floatSen,
      status: 'running',
      deviceId: (await db.settings.get('settings'))?.deviceId ?? '',
      openedBy: args.staffId,
      closedBy: null,
      startedAt: deps.now().toISOString(),
      endedAt: null,
      version: 1,
    };
    await db.events.add(event);
    const planned = await loadPlannedCounts(deps);
    const undo: StartUndo = { variants: [], items: [], planned };
    const copied = args.copyFrom ? await copyMenu(deps, args.copyFrom, event.id, undo) : new Map<string, number>();
    // A number typed before the event wins over the last one's.
    const typed: Array<{ variantId: string; brought: number }> = [];
    for (const v of await db.variants.bulkGet(Object.keys(planned))) {
      if (!v?.active) continue;
      const brought = storedCount(planned[v.id]!, (v.soldBy ?? 'unit') !== 'unit');
      if (brought === null) continue;
      typed.push({ variantId: v.id, brought });
      copied.set(v.id, brought);
      await db.eventItems.put({ id: `${event.id}:${v.id}`, eventId: event.id, variantId: v.id, priceSen: v.priceSen, brought });
    }
    const movements: StockMovementRecord[] = [];
    for (const [variantId, brought] of copied) {
      const m = await moveStock(deps, event.id, variantId, brought, (await db.variants.get(variantId))!.costSen, args.staffId);
      if (m) movements.push(m);
    }
    await db.meta.put({ key: startUndoKey(event.id), value: undo });
    await db.meta.delete(PLANNED);
    // One action: the server takes the event, its menu and its counts together, or none of them.
    await queueOutbox(deps, 'event', event.id, {
      op: 'start',
      staffId: args.staffId,
      counts: typed,
      movements,
      ...(args.copyFrom ? { copyFrom: args.copyFrom } : {}),
      ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    });
    return event;
  });
}

/**
 * The server does the same when it gets the start (app.event_copy_menu). Returns the copied counts. Call inside the start's
 * transaction.
 */
async function copyMenu(deps: Deps, from: string, to: string, undo: StartUndo): Promise<Map<string, number>> {
  const { db } = deps;
  const source = await db.eventItems.where('eventId').equals(from).toArray();
  if (source.length === 0) throw new ValidationError('The last event has no menu to copy');
  const counts = new Map<string, number>();
  for (const s of source.sort((a, b) => a.variantId.localeCompare(b.variantId))) {
    const variant = await db.variants.get(s.variantId);
    if (!variant) continue;
    const item = await db.items.get(variant.itemId);
    if (item && !item.active && !undo.items.some((x) => x.id === item.id)) undo.items.push({ id: item.id, active: item.active });
    undo.variants.push({ id: variant.id, priceSen: variant.priceSen, active: variant.active, setPriceSen: s.priceSen });
    await db.items.update(variant.itemId, { active: true });
    await db.variants.put({ ...variant, active: true, priceSen: s.priceSen });
    await db.eventItems.put({ id: `${to}:${s.variantId}`, eventId: to, variantId: s.variantId, priceSen: s.priceSen, brought: s.brought });
    if (s.brought) counts.set(s.variantId, s.brought);
  }
  return counts;
}

/**
 * The server refused this tablet's start (another tablet's event is on, usually): the event, its counts, its queued steps and
 * the prices it set are taken back. Sales made meanwhile stay, and the pull that follows brings the event that is on.
 * Call inside a transaction holding undoTables(db).
 */
export async function undoRefusedStart(deps: Deps, row: OutboxRow): Promise<void> {
  const { db } = deps;
  const id = row.recordId;
  await db.events.delete(id);
  await db.eventItems.where('eventId').equals(id).delete();
  await db.stockMovements.filter((m) => m.refId === id && m.reason === EVENT_COUNT_REASON).delete();
  await db.outbox.where('kind').equals('event').filter((r) => r.recordId === id).delete();
  const undo = (await db.meta.get(startUndoKey(id)))?.value as StartUndo | undefined;
  if (!undo) return;
  for (const u of undo.variants) {
    const now = await db.variants.get(u.id);
    // Only what still is as the start left it: a later pull's price is the server's own.
    if (now && now.priceSen === u.setPriceSen) await db.variants.put({ ...now, priceSen: u.priceSen, active: u.active });
  }
  for (const u of undo.items) await db.items.update(u.id, { active: u.active });
  const planned = { ...undo.planned, ...(await loadPlannedCounts(deps)) };
  if (Object.keys(planned).length > 0) await db.meta.put({ key: PLANNED, value: planned });
  await db.meta.delete(startUndoKey(id));
}

export const undoTables = (db: PosDb) => [db.events, db.eventItems, db.stockMovements, db.outbox, db.items, db.variants, db.meta];

/**
 * "I brought N" for some items, in units or, for a weighed item, in kilograms. The number is what the whole stall brought, and
 * typing a new one corrects the old.
 */
export async function setBrought(
  deps: Deps,
  args: { counts: Array<{ variantId: string; brought: number }>; staffId: string; approvedBy?: string },
): Promise<void> {
  const { db } = deps;
  await db.transaction('rw', tables(db), async () => {
    const event = await runningEvent(deps);
    if (!event) throw new ValidationError('No event is running');
    const changed: typeof args.counts = [];
    const movements: StockMovementRecord[] = [];
    for (const c of args.counts) {
      const variant = await db.variants.get(c.variantId);
      if (!variant) throw new ValidationError('That item is not on this tablet');
      const brought = toStored(c.brought, (variant.soldBy ?? 'unit') !== 'unit');
      const prior = await db.eventItems.get(`${event.id}:${c.variantId}`);
      if (prior?.brought === brought) continue;
      const item: EventItem = {
        id: `${event.id}:${c.variantId}`,
        eventId: event.id,
        variantId: c.variantId,
        priceSen: variant.priceSen,
        brought,
      };
      await db.eventItems.put(item);
      changed.push({ variantId: c.variantId, brought });
      const m = await moveStock(deps, event.id, c.variantId, brought - (prior?.brought ?? 0), variant.costSen, args.staffId);
      if (m) movements.push(m);
    }
    if (changed.length === 0) return;
    await db.meta.delete(PLANNED);
    await queueOutbox(deps, 'event', event.id, {
      op: 'count',
      staffId: args.staffId,
      counts: changed,
      movements,
      ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    });
  });
}

/** Ends the running event. Today's cash must be counted first (the day closed). */
export async function endEvent(
  deps: Deps,
  /** `lastDay`: asked for when the event is ended after its planned last day; without it that planned day stays. */
  args: { staffId: string; approvedBy?: string; lastDay?: string },
): Promise<EventRecord> {
  const { db } = deps;
  return db.transaction('rw', tables(db), async () => {
    const event = await runningEvent(deps);
    if (!event) throw new ValidationError('No event is running');
    if (await getOpenShift(deps)) throw new ValidationError('Close today first: count the cash, then end the event.');
    const day = today(deps);
    if (args.lastDay !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(args.lastDay) || args.lastDay < event.startsOn || args.lastDay > day)) {
      throw new ValidationError('Choose the last day of the event, not later than today');
    }
    const last = args.lastDay ?? (day < event.endsOn ? day : event.endsOn);
    const ended: EventRecord = {
      ...event,
      status: 'ended',
      closedBy: args.staffId,
      endedAt: deps.now().toISOString(),
      endsOn: last < event.startsOn ? event.startsOn : last,
      version: event.version + 1,
    };
    await db.events.put(ended);
    // The menu as it is now, for "start from my last event's menu" while offline.
    const activeItems = new Set((await db.items.toArray()).filter((i) => i.active).map((i) => i.id));
    for (const v of await db.variants.toArray()) {
      if (!v.active || v.isClearance || !activeItems.has(v.itemId)) continue;
      const id = `${event.id}:${v.id}`;
      const prior = await db.eventItems.get(id);
      await db.eventItems.put({ id, eventId: event.id, variantId: v.id, priceSen: v.priceSen, brought: prior?.brought ?? null });
    }
    await queueOutbox(deps, 'event', event.id, {
      op: 'end',
      staffId: args.staffId,
      ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    });
    return ended;
  });
}

/**
 * What is left of each counted item of the running event: what was brought, plus every later stock movement (sales, refunds,
 * wastage, more stock in) except the counts themselves. This tablet's own ledger.
 */
export async function eventStock(deps: Deps): Promise<Record<string, EventLeft>> {
  const event = await runningEvent(deps);
  if (!event) return {};
  const { db } = deps;
  // An event started elsewhere carries that device's clock: allow for this tablet's being behind it.
  const own = event.deviceId === ((await db.settings.get('settings'))?.deviceId ?? '');
  const since = own ? event.startedAt : new Date(Date.parse(event.startedAt) - CLOCK_SLACK_MS).toISOString();
  const counted = (await db.eventItems.where('eventId').equals(event.id).toArray()).filter((i) => i.brought !== null);
  if (counted.length === 0) return {};
  const ids = counted.map((i) => i.variantId);
  const [movements, variants] = await Promise.all([
    db.stockMovements.where('variantId').anyOf(ids).toArray(),
    db.variants.bulkGet(ids),
  ]);
  const changes = new Map<string, number>();
  for (const m of movements) {
    if (m.createdAt < since || m.reason === EVENT_COUNT_REASON) continue;
    changes.set(m.variantId, (changes.get(m.variantId) ?? 0) + m.qty);
  }
  const out: Record<string, EventLeft> = {};
  counted.forEach((i, n) => {
    const left = eventLeft(i.brought!, changes.get(i.variantId) ?? 0, variants[n]?.lowStockThreshold ?? 0);
    out[i.variantId] = (variants[n]?.soldBy ?? 'unit') === 'unit' ? left : { ...left, weighed: true };
  });
  return out;
}
