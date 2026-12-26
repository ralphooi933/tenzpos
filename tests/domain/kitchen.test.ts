import { describe, expect, it } from 'vitest';
import {
  cleanKitchenText, encodeKitchenTicket, formatKitchenRows, groupByStation, kitchenStationFor, type KitchenConfig, type KitchenSlip,
} from '../../src/domain';

const cfg: KitchenConfig = {
  stations: [{ id: 'hot', name: 'Hot kitchen', printerDeviceId: 'T1' }, { id: 'bar', name: 'Drinks', printerDeviceId: null }],
  categoryRoutes: { food: 'hot', drinks: 'bar', old: 'switched-off' },
  itemRoutes: { bag: null, iced: 'bar' },
};

const slip: KitchenSlip = {
  kind: 'new', number: 'T1-K1', stationName: 'Hot kitchen', tableName: '5', fromTableName: null, queueNo: null, orderType: 'dine_in',
  staffName: 'Mei', sentAt: '2026-12-24T04:00:00.000Z',
  lines: [{ name: 'Nasi lemak', qty: 2, addons: ['Egg'], note: 'no sambal' }],
};

describe('routing', () => {
  it('lets the item override its category, and leaves unrouted lines out', () => {
    expect(kitchenStationFor(cfg, 'x', 'food')?.id).toBe('hot');
    expect(kitchenStationFor(cfg, 'iced', 'food')?.id).toBe('bar');
    expect(kitchenStationFor(cfg, 'bag', 'food')).toBeNull();
    expect(kitchenStationFor(cfg, 'x', 'old')).toBeNull();
    expect(kitchenStationFor(cfg, 'x', 'none')).toBeNull();
    const lines = [['a', 'food'], ['iced', 'food'], ['bag', 'food'], ['b', 'drinks'], ['c', 'food']]
      .map(([itemId, categoryId]) => ({ itemId: itemId!, categoryId: categoryId! }));
    expect(groupByStation(cfg, lines).map((g) => [g.station.id, g.lines.map((l) => l.itemId)])).toEqual([['hot', ['a', 'c']], ['bar', ['iced', 'b']]]);
  });
});

describe('a ticket on paper', () => {
  it('shows the table, type, number, staff, lines, add-ons and remark, and no price', () => {
    const text = formatKitchenRows(slip, 32).map((r) => r.text).join('\n');
    for (const part of ['Table 5', 'Hot kitchen', 'Dine in', '#T1-K1', 'Staff: Mei', '2x Nasi lemak', '+ Egg', '* no sambal']) expect(text).toContain(part);
    expect(text).not.toMatch(/RM|\d\.\d\d/);
    expect(formatKitchenRows({ ...slip, kind: 'void' }, 32, { reprint: true }).slice(0, 2).map((r) => r.text)).toEqual(['REPRINT', '** VOID **']);
    expect(formatKitchenRows({ ...slip, kind: 'moved', fromTableName: '2' }, 48).map((r) => r.text).join(' ')).toContain('Table 2 > Table 5');
  });

  it('strips control bytes from a remark so it cannot command the printer', () => {
    const attack = 'less\x1b\x70\x00\x19\xfa ice\x1d\x56\x00\nplease\x10\x14\u009d';
    expect(cleanKitchenText(attack)).toBe('lessp\u00fa iceV please');
    const plain = encodeKitchenTicket(formatKitchenRows({ ...slip, lines: [{ name: 'Tea', qty: 1, addons: [], note: 'x' }] }, 32), { width: 32, cut: 'full' });
    const bad = encodeKitchenTicket(formatKitchenRows({ ...slip, lines: [{ name: 'Tea\x1b\x70', qty: 1, addons: ['\x1d\x56\x00'], note: attack }] }, 32), { width: 32, cut: 'full' });
    // Only the printer's own commands remain.
    for (const byte of [0x10, 0x14, 0xfa]) expect([...bad]).not.toContain(byte);
    expect(plain.length).toBeGreaterThan(0);
    const commands = (b: Uint8Array) => [...b].flatMap((x, i) => (x === 0x1b || x === 0x1d ? [`${x} ${b[i + 1]}`] : []));
    expect(commands(bad).filter((c) => c === '27 112')).toEqual([]); // no drawer kick
    expect(commands(bad).filter((c) => c === '29 86')).toHaveLength(1); // one cut, the ticket's own
  });
});
