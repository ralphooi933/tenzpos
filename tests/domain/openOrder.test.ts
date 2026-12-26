import { describe, expect, it } from 'vitest';
import {
  addLines, evenShares, isSettled, linesTotalSen, mergeOrders, moveOrder, newOrder, openLines, payLines, splitByItem, voidLine,
  type OrderLine,
} from '../../src/domain';

const line = (id: string, qty: number, unitPriceSen = 450): OrderLine => ({
  id, variantId: 'v1', name: 'Loaf', qty, unitPriceSen, addons: [], addedAt: '2026-12-22T02:00:00Z',
});
const v = (id: string, lineId: string, qty: number) => ({ id, lineId, qty, reason: 'wrong item', staffId: 's1', at: '2026-12-22T02:10:00Z' });
const order = (...ls: OrderLine[]) => addLines(newOrder('o1', 't1'), ls);

describe('open orders', () => {
  it('adds lines once however often they are sent', () => {
    const a = order(line('a', 2));
    const b = addLines(a, [line('a', 2)]);
    expect(b).toBe(a);
    expect(addLines(a, [line('a', 2), line('b', 1)]).lines.map((l) => l.id)).toEqual(['a', 'b']);
    expect(a.version).toBe(2);
  });

  it('voids part of a line with a reason, once, and never more than is left', () => {
    let o = order(line('a', 3));
    o = voidLine(o, v('x', 'a', 1));
    expect(voidLine(o, v('x', 'a', 1))).toBe(o);
    expect(openLines(o)).toMatchObject([{ id: 'a', qty: 2 }]);
    expect(() => voidLine(o, v('y', 'a', 3))).toThrow(/Only 2/);
    expect(() => voidLine(o, { ...v('z', 'a', 1), reason: ' ' })).toThrow(/reason/);
    expect(() => voidLine(o, v('w', 'nope', 1))).toThrow(/Unknown/);
  });

  it('moves only at the version the tablet saw', () => {
    const o = order(line('a', 1));
    expect(moveOrder(o, 't2', o.version)).toMatchObject({ tableId: 't2', version: o.version + 1 });
    expect(() => moveOrder(o, 't2', o.version - 1)).toThrow(/changed/);
  });

  it('merges lines and voids into the target and closes the source', () => {
    const s = voidLine(order(line('a', 2)), v('x', 'a', 1));
    const t = addLines(newOrder('o2', 't2'), [line('b', 1, 100)]);
    const m = mergeOrders(s, t, s.version, t.version);
    expect(linesTotalSen(openLines(m.target))).toBe(550);
    expect(m.source).toMatchObject({ status: 'merged', mergedInto: 'o2' });
    expect(openLines(m.source)).toEqual([]);
    expect(() => mergeOrders(m.source, m.target, m.source.version, m.target.version)).toThrow(/not open/);
    expect(() => mergeOrders(s, s, s.version, s.version)).toThrow(/itself/);
    expect(() => mergeOrders(s, t, 0, t.version)).toThrow(/changed/);
  });

  it('splits by item with every sen in exactly one part, and is settled when all is paid', () => {
    let o = order(line('a', 3, 333), line('b', 1, 101));
    const total = linesTotalSen(openLines(o));
    const { part, rest } = splitByItem(o, [{ lineId: 'a', qty: 2 }]);
    expect(linesTotalSen(part) + linesTotalSen(rest)).toBe(total);
    o = payLines(o, [{ lineId: 'a', qty: 2 }]);
    expect(isSettled(o)).toBe(false);
    expect(openLines(o)).toEqual(rest);
    o = payLines(o, rest.map((l) => ({ lineId: l.id, qty: l.qty })));
    expect(o.status).toBe('closed');
    expect(isSettled(o)).toBe(true);
    expect(() => payLines(o, [{ lineId: 'a', qty: 1 }])).toThrow(/not open/);
  });

  it('refuses a split that takes more than is left, or the same line twice over', () => {
    const o = order(line('a', 2));
    expect(() => splitByItem(o, [{ lineId: 'a', qty: 3 }])).toThrow(/Only 2/);
    expect(() => splitByItem(o, [{ lineId: 'a', qty: 1 }, { lineId: 'a', qty: 2 }])).toThrow(/Only 2/);
    expect(() => splitByItem(o, [{ lineId: 'a', qty: 0 }])).toThrow();
  });

  it('reopens a paid order when a tablet that was offline adds to it, so nothing is lost', () => {
    const paid = payLines(order(line('a', 1)), [{ lineId: 'a', qty: 1 }]);
    const again = addLines(paid, [line('b', 1)]);
    expect(again.status).toBe('open');
    expect(openLines(again)).toMatchObject([{ id: 'b' }]);
  });

  it('shares a bill evenly with the leftover sen on the first part', () => {
    expect(evenShares(1000, 3)).toEqual([334, 333, 333]);
    expect(evenShares(5, 3)).toEqual([3, 1, 1]);
    expect(evenShares(900, 1)).toEqual([900]);
    for (const [t, n] of [[0, 4], [1, 7], [99999, 13]] as const) expect(evenShares(t, n).reduce((a, b) => a + b, 0)).toBe(t);
    expect(() => evenShares(100, 0)).toThrow();
  });
});
