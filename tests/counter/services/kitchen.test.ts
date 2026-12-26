import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { savePrinterConfig } from '../../../src/counter/printing/config';
import {
  loadKitchenConfig, loadPrintEntries, printAgain, printPendingTickets, refreshKitchen, saveKitchenPrinter,
} from '../../../src/counter/services/kitchen';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { addRound, moveTable, refreshFloor, voidOrderLine } from '../../../src/counter/services/tableOrders';
import { fullResync } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Stage 5c end to end: a tablet's kitchen tickets, offline first, through the outbox to the server. */
type T = ReturnType<typeof testDeps>;
let deps: T;
let server: PGlite;
let device: string;
let other: string;
let aina: string;
const sharedPg = sharedServer();

beforeEach(async () => {
  deps = { ...testDeps(new Date().toISOString()), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  other = await addUser(server, 'device', 'T2');
  await seedServerFromDexie(server, deps.db);
  await server.exec(`update settings set order_types = '{takeaway,dine_in}'`);
  const outlet = (await server.query<{ id: string }>('select id from outlets limit 1')).rows[0]!.id;
  await server.query(`insert into floor_areas (shop_id, id, outlet_id, name) select shop_id, 'a', id, 'Inside' from outlets where id = $1`, [outlet]);
  for (const [id, name] of [['t1', '1'], ['t2', '2']]) {
    await server.query(`insert into dining_tables (shop_id, id, outlet_id, area_id, name) select shop_id, $2, id, 'a', $3 from outlets where id = $1`, [outlet, id, name]);
  }
  for (const [id, name] of [['hot', 'Hot kitchen'], ['bar', 'Drinks']]) {
    await server.query(`insert into kitchen_stations (shop_id, id, outlet_id, name, printer_device_id) select shop_id, $2, id, $3, 'T1' from outlets where id = $1`, [outlet, id, name]);
  }
  const category = async (variant: string) =>
    (await server.query<{ c: string; i: string }>(`select category_id as c, item_id as i from variants where id = $1`, [variant])).rows[0]!;
  await server.query(`insert into kitchen_category_routes (shop_id, outlet_id, category_id, station_id) select shop_id, id, $2, 'hot' from outlets where id = $1`,
    [outlet, (await category('croissant')).c]);
  await server.query(`insert into kitchen_item_routes (shop_id, outlet_id, item_id, station_id) select shop_id, id, $2, 'bar' from outlets where id = $1`,
    [outlet, (await category('muffin')).i]);
  await fullResync(deps, pgliteTransport(server, device));
  await openShift(deps, aina, 10000);
  await refreshFloor(deps, pgliteTransport(server, device));
});

const online = () => pgliteTransport(server, device);
const push = async () => {
  const r = await pushOutbox(deps, online(), 'T1');
  expect(r.problems).toBe(0);
  expect(r.stoppedBy).toBe('done');
};
const printer = () => savePrinterConfig(deps, { connection: { kind: 'lan', host: '192.168.1.50', port: 9100 }, cut: 'full', kickDrawer: false });
const serverTickets = async () =>
  (await server.query<{ x: string }>(
    `select k.kind || ' ' || k.station_id || ' ' || k.number || ' ' || k.by_server || ' ' || string_agg(l.name || 'x' || l.qty, ',' order by l.name) as x
       from kitchen_tickets k join kitchen_ticket_lines l on l.ticket_id = k.id group by k.shop_id, k.id order by k.number, 1`)).rows.map((r) => r.x);
const round = (orderId: string | null, items: Array<{ variantId: string; qty: number }>, notes?: (ids: string[]) => Record<string, string>) => {
  const cart = cartOf(items, null);
  return addRound(deps, { tableId: 't1', orderId, staffId: aina, cart, ...(notes ? { notes: notes(cart.lines.map((l) => l.lineId)) } : {}) });
};

describe('kitchen tickets on the tablet', () => {
  it('makes one ticket per station offline, prints it, and syncs without doubling', async () => {
    await printer();
    expect(await refreshKitchen(deps, online())).toEqual({ unprinted: [] });
    expect((await loadKitchenConfig(deps))!.stations.map((s) => s.name).sort()).toEqual(['Drinks', 'Hot kitchen']);
    const o = await round(null, [{ variantId: 'croissant', qty: 2 }, { variantId: 'muffin', qty: 1 }], ([a]) => ({ [a!]: 'warm\x1b\x70 it\nplease' }));
    let entries = await loadPrintEntries(deps);
    expect(entries.map((e) => [e.slip.stationName, e.slip.tableName, e.status, e.slip.lines.length])).toEqual(
      expect.arrayContaining([['Hot kitchen', '1', 'pending', 1], ['Drinks', '1', 'pending', 1]]));
    expect(entries.flatMap((e) => e.slip.lines.map((l) => l.note)).sort()).toEqual(['', 'warmp it please']);

    // The printer is off: the warning stays until Print again, which is marked.
    await printPendingTickets(deps, null, async () => { throw new Error('off'); }, () => 'Cannot reach the printer.');
    expect((await loadPrintEntries(deps)).map((e) => e.status)).toEqual(['failed', 'failed']);
    await printAgain(deps, entries[0]!.id);
    const printed: boolean[] = [];
    await printPendingTickets(deps, null, async (e) => { printed.push(e.reprint); }, String);
    expect(printed).toEqual([true]);

    await voidOrderLine(deps, { orderId: o.id, lineId: o.lines[0]!.id, qty: 1, reason: 'dropped', staffId: aina });
    await round(o.id, [{ variantId: 'muffin', qty: 3 }]);
    entries = await loadPrintEntries(deps);
    expect(entries.map((e) => e.slip.kind).sort()).toEqual(['new', 'new', 'new', 'void']);

    await completeSale(deps, {
      requestId: 'r1', staffId: aina, tenderedSen: null, cart: { ...cartOf([{ variantId: 'croissant', qty: 1 }], null), paymentMethod: 'card' },
    });
    expect((await loadPrintEntries(deps)).filter((e) => e.slip.queueNo !== null)).toHaveLength(1);

    const before = (await loadPrintEntries(deps)).map((e) => e.slip.number).sort();
    await push();
    const tickets = await serverTickets();
    expect(tickets).toHaveLength(5);
    expect(tickets.every((t) => t.includes(' false '))).toBe(true); // all the tablet's own
    expect((await server.query<{ n: string }>(`select number as n from kitchen_tickets order by 1`)).rows.map((r) => r.n)).toEqual(before);
    expect((await server.query(`select 1 from kitchen_tickets where printed_at is null`)).rows).toEqual([]);
    await push();
    await refreshKitchen(deps, online());
    expect(await serverTickets()).toEqual(tickets);
    expect(await loadPrintEntries(deps)).toHaveLength(5);
  });

  it('prints a ticket the server made, and tells the server', async () => {
    await printer();
    await refreshKitchen(deps, online());
    const o = await round(null, [{ variantId: 'croissant', qty: 1 }]);
    await printPendingTickets(deps, null, async () => {}, String);
    await push();
    await refreshFloor(deps, online());
    await moveTable(deps, online(), (await deps.db.openOrders.get(o.id))!, 't2', aina);
    await refreshKitchen(deps, online());
    const job = (await loadPrintEntries(deps)).find((e) => e.status === 'pending')!;
    expect(job).toMatchObject({ remote: true, slip: { kind: 'moved', fromTableName: '1', tableName: '2' } });
    await printPendingTickets(deps, online(), async () => {}, String);
    expect((await server.query(`select 1 from kitchen_tickets where printed_at is null`)).rows).toEqual([]);
    await refreshKitchen(deps, online());
    expect((await loadPrintEntries(deps)).filter((e) => e.status === 'pending')).toEqual([]);
  });

  it('with no printer, leaves another tablet station to that tablet and flags its own', async () => {
    await server.exec(`update kitchen_stations set printer_device_id = 'T2' where id = 'hot'`);
    await refreshKitchen(deps, online());
    await round(null, [{ variantId: 'croissant', qty: 1 }, { variantId: 'muffin', qty: 1 }]);
    expect((await loadPrintEntries(deps)).map((e) => [e.slip.stationName, e.status])).toEqual([['Drinks', 'failed']]);
    await push();
    const jobs = (await pgliteTransport(server, other).rpc('sync_kitchen', {})) as { jobs: Array<{ lines: unknown[] }> };
    expect(jobs.jobs).toHaveLength(1);

    // A printer of its own for the station: this tablet prints it, with a note where it belongs.
    await saveKitchenPrinter(deps, 'hot', { host: '192.168.1.60', port: 9100 });
    await round(null, [{ variantId: 'croissant', qty: 1 }]);
    const last = (await loadPrintEntries(deps)).find((e) => e.slip.stationName === 'Hot kitchen')!;
    expect(last).toMatchObject({ status: 'pending', note: 'Printer of Hot kitchen is on T2. Take this there.' });
  });

  it('prints a ticket once when its station printer is on another tablet and this one has its own', async () => {
    await server.exec(`update kitchen_stations set printer_device_id = 'T2' where id = 'hot'`);
    await printer();
    await refreshKitchen(deps, online());
    await round(null, [{ variantId: 'croissant', qty: 1 }]);
    await printPendingTickets(deps, null, async () => {}, String);
    await push();
    const t2 = (await pgliteTransport(server, other).rpc('sync_kitchen', {})) as { jobs: unknown[] };
    expect(t2.jobs).toEqual([]);
  });

  it.each([['as queued', false], ['as read back from the server', true]])(
    'sends a void slip to the station that got the line, after the routing changed (line %s)', async (_how, readBack) => {
      await printer();
      await refreshKitchen(deps, online());
      const o = await round(null, [{ variantId: 'croissant', qty: 2 }, { variantId: 'cake6', qty: 1 }]);
      if (readBack) {
        await push();
        await refreshFloor(deps, online());
      }
      await server.exec(`update kitchen_category_routes set station_id = 'bar'`);
      await server.query(`insert into kitchen_item_routes (shop_id, outlet_id, item_id, station_id)
        select s.shop_id, s.outlet_id, v.item_id, 'bar' from kitchen_stations s, variants v where s.id = 'bar' and v.id = 'cake6'`);
      await refreshKitchen(deps, online());
      const lines = (await deps.db.openOrders.get(o.id))!.lines;
      for (const l of lines) await voidOrderLine(deps, { orderId: o.id, lineId: l.id, qty: 1, reason: 'spilt', staffId: aina });
      // The cake went nowhere when it was ordered, so there is nothing to call back.
      expect((await loadPrintEntries(deps)).filter((e) => e.slip.kind === 'void').map((e) => e.slip.stationName)).toEqual(['Hot kitchen']);
      await push();
      // Sent only after the change, the cake is routed by the server as it arrives, and its void follows that.
      expect((await serverTickets()).filter((t) => t.startsWith('void')).map((t) => t.split(' ')[1]).sort()).toEqual(readBack ? ['hot'] : ['bar', 'hot']);
    });

  it('makes nothing for a shop without stations', async () => {
    await server.exec(`delete from kitchen_category_routes; delete from kitchen_item_routes; delete from kitchen_stations`);
    await refreshKitchen(deps, online());
    await round(null, [{ variantId: 'croissant', qty: 1 }]);
    expect(await loadPrintEntries(deps)).toEqual([]);
    await push();
    expect(await serverTickets()).toEqual([]);
  });
});
