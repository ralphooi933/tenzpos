import { assertSen, type Sen } from './money';

/**
 * A table's unpaid order. Lines are append-only and carry ids made by the tablet, so sending one twice adds it once. Nothing is
 * removed: a sent line is voided (with a reason), and a paid quantity is counted against it. The server's copy of these rules:
 * supabase/migrations/20261222100000_tables_open_orders.sql.
 */
export interface OrderLine {
  id: string;
  variantId: string;
  name: string;
  qty: number;
  /** Fixed when the line is added; add-ons are inside it. */
  unitPriceSen: Sen;
  addons: ReadonlyArray<{ addonId?: string; name: string; priceSen: Sen }>;
  note?: string;
  addedAt: string;
}

export interface LineVoid {
  id: string;
  lineId: string;
  qty: number;
  reason: string;
  staffId: string;
  at: string;
}

export interface LineQty {
  lineId: string;
  qty: number;
}

export type OpenOrderStatus = 'open' | 'closed' | 'merged';

export interface OpenOrder {
  id: string;
  tableId: string;
  /** Goes up with every change; move, merge and pay are refused at an old one. */
  version: number;
  status: OpenOrderStatus;
  lines: readonly OrderLine[];
  voids: readonly LineVoid[];
  /** Quantity paid for, by line id. */
  paid: Readonly<Record<string, number>>;
  mergedInto?: string;
}

export const newOrder = (id: string, tableId: string): OpenOrder => ({
  id, tableId, version: 1, status: 'open', lines: [], voids: [], paid: {},
});

const wholeQty = (n: number): number => {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`Quantity must be a whole number of at least 1, got ${n}`);
  return n;
};

/** Units (or grams, for a weighed line) of a line that are neither voided nor paid. */
export function remainingQty(o: OpenOrder, lineId: string): number {
  const line = o.lines.find((l) => l.id === lineId);
  if (!line) throw new RangeError(`Unknown order line ${lineId}`);
  const voided = o.voids.reduce((a, v) => a + (v.lineId === lineId ? v.qty : 0), 0);
  return Math.max(0, line.qty - voided - (o.paid[lineId] ?? 0));
}

/** The lines still to be paid, each with its remaining quantity. */
export function openLines(o: OpenOrder): OrderLine[] {
  if (o.status === 'merged') return [];
  return o.lines.map((l) => ({ ...l, qty: remainingQty(o, l.id) })).filter((l) => l.qty > 0);
}

/** Before discounts: unit price times quantity. */
export const linesTotalSen = (lines: ReadonlyArray<{ qty: number; unitPriceSen: Sen }>): Sen =>
  assertSen(lines.reduce((a, l) => a + l.qty * l.unitPriceSen, 0));

export const isSettled = (o: OpenOrder): boolean => openLines(o).length === 0;

const assertOpen = (o: OpenOrder): void => {
  if (o.status !== 'open') throw new Error('The order is not open');
};
const assertVersion = (o: OpenOrder, seen: number): void => {
  if (o.version !== seen) throw new Error('The order changed on another tablet. Open it again.');
};

/**
 * Lines already there (by id) are ignored. A closed order that gets new lines (a tablet that was offline) is open again, so that
 * nothing ordered is lost.
 */
export function addLines(o: OpenOrder, lines: readonly OrderLine[]): OpenOrder {
  if (o.status === 'merged') throw new Error('The order is not open');
  const have = new Set(o.lines.map((l) => l.id));
  const fresh: OrderLine[] = [];
  for (const l of lines) {
    if (have.has(l.id)) continue;
    wholeQty(l.qty);
    assertSen(l.unitPriceSen);
    have.add(l.id);
    fresh.push(l);
  }
  if (fresh.length === 0) return o;
  return { ...o, status: 'open', lines: [...o.lines, ...fresh], version: o.version + 1 };
}

export function voidLine(o: OpenOrder, v: LineVoid): OpenOrder {
  if (o.voids.some((x) => x.id === v.id)) return o;
  assertOpen(o);
  if (v.reason.trim() === '') throw new Error('A void needs a reason');
  const left = remainingQty(o, v.lineId);
  if (wholeQty(v.qty) > left) throw new RangeError(`Only ${left} left to void`);
  const next: OpenOrder = { ...o, voids: [...o.voids, v], version: o.version + 1 };
  return isSettled(next) ? { ...next, status: 'closed' } : next;
}

export function moveOrder(o: OpenOrder, tableId: string, seenVersion: number): OpenOrder {
  assertOpen(o);
  assertVersion(o, seenVersion);
  return o.tableId === tableId ? o : { ...o, tableId, version: o.version + 1 };
}

/** Everything on `source` (lines, voids, what was paid) goes to `target`; the source is closed. */
export function mergeOrders(
  source: OpenOrder, target: OpenOrder, seenSource: number, seenTarget: number,
): { source: OpenOrder; target: OpenOrder } {
  if (source.id === target.id) throw new Error('An order cannot be merged with itself');
  assertOpen(source);
  assertOpen(target);
  assertVersion(source, seenSource);
  assertVersion(target, seenTarget);
  return {
    source: { ...source, status: 'merged', mergedInto: target.id, lines: [], voids: [], paid: {}, version: source.version + 1 },
    target: {
      ...target,
      lines: [...target.lines, ...source.lines],
      voids: [...target.voids, ...source.voids],
      paid: { ...target.paid, ...source.paid },
      version: target.version + 1,
    },
  };
}

/** The chosen quantities as one part of the bill, and what stays. Refuses more than is left. */
export function splitByItem(o: OpenOrder, pick: readonly LineQty[]): { part: OrderLine[]; rest: OrderLine[] } {
  const want = new Map<string, number>();
  for (const p of pick) want.set(p.lineId, (want.get(p.lineId) ?? 0) + wholeQty(p.qty));
  for (const [id, qty] of want) {
    const left = remainingQty(o, id);
    if (qty > left) throw new RangeError(`Only ${left} left to pay`);
  }
  const open = openLines(o);
  return {
    part: open.filter((l) => want.has(l.id)).map((l) => ({ ...l, qty: want.get(l.id)! })),
    rest: open.map((l) => ({ ...l, qty: l.qty - (want.get(l.id) ?? 0) })).filter((l) => l.qty > 0),
  };
}

export function payLines(o: OpenOrder, pick: readonly LineQty[]): OpenOrder {
  assertOpen(o);
  const { part, rest } = splitByItem(o, pick);
  const paid = { ...o.paid };
  for (const l of part) paid[l.id] = (paid[l.id] ?? 0) + l.qty;
  return { ...o, paid, status: rest.length === 0 ? 'closed' : 'open', version: o.version + 1 };
}

/** A voided sale gives back what it had paid: those units are to be paid again. */
export function unpayLines(o: OpenOrder, back: readonly LineQty[]): OpenOrder {
  const paid = { ...o.paid };
  for (const { lineId, qty } of back) {
    const n = (paid[lineId] ?? 0) - qty;
    if (n > 0) paid[lineId] = n;
    else delete paid[lineId];
  }
  const next: OpenOrder = { ...o, paid, status: 'open', version: o.version + 1 };
  return openLines(next).length > 0 ? next : { ...next, status: 'closed' };
}

/** A bill shared evenly by `people`: whole sen each, the leftover on the first. */
export function evenShares(totalSen: Sen, people: number): Sen[] {
  assertSen(totalSen);
  wholeQty(people);
  const each = Math.floor(totalSen / people);
  return Array.from({ length: people }, (_, i) => (i === 0 ? totalSen - each * (people - 1) : each));
}
