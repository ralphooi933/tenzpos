import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { endEvent, eventStock, runningEvent, setBrought, startEvent } from '../../../src/counter/services/events';
import { completeSale } from '../../../src/counter/services/sales';
import { voidSale } from '../../../src/counter/services/refunds';
import { openShift } from '../../../src/counter/services/shift';
import { fullResync, pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, as, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Attack: the Event edition with two tablets, a refused start, a late end and weighed items. */

type T = ReturnType<typeof testDeps>;
const shared = sharedServer();
let server: PGlite;
let owner: string;
let a: T;
let b: T;
let aina: string;
const users = new Map<T, [string, string]>();

beforeEach(async () => {
  server = shared();
  owner = await addUser(server, 'owner');
  a = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(a)).staffIds[0]!;
  await seedServerFromDexie(server, a.db);
  b = { ...testDeps(), newId: () => randomUUID() } as T;
  await seedDemo(b);
  await b.db.settings.update('settings', { deviceId: 'T2' });
  users.set(a, [await addUser(server, 'device', 'T1'), 'T1']);
  users.set(b, [await addUser(server, 'device', 'T2'), 'T2']);
  for (const d of [a, b]) await fullResync(d, pgliteTransport(server, users.get(d)![0]));
});

const push = (d: T) => pushOutbox(d, pgliteTransport(server, users.get(d)![0]), users.get(d)![1]);
const pull = (d: T) => pullChanges(d, pgliteTransport(server, users.get(d)![0]));
const sync = async (d: T) => {
  const r = await push(d);
  await pull(d);
  return r;
};
const rows = async <R,>(sql: string) => (await server.query<R>(sql)).rows;
const event = (name: string, over = {}) => ({ name, startsOn: '2026-11-20', endsOn: '2026-11-21', floatSen: 0, staffId: aina, ...over });
const countedStock = async () => (await rows<{ q: number }>(`select coalesce(sum(qty), 0)::int as q from stock_movements where reason = 'Event count' and variant_id = 'croissant'`))[0]!.q;

describe('two tablets at one stall', () => {
  it('EV-1 both say they brought the same 200: the stock ledger holds 200, not 400', async () => {
    await startEvent(a, event('Market'));
    await sync(a);
    await sync(b);
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 200 }], staffId: aina });
    await setBrought(b, { counts: [{ variantId: 'croissant', brought: 200 }], staffId: aina });
    await sync(a);
    await sync(b);
    const brought = (await rows<{ brought: number }>(`select brought from event_items where variant_id = 'croissant'`))[0]!.brought;
    expect(brought).toBe(200);
    expect(await countedStock()).toBe(brought);
  });

  it('EV-2 a start the server refuses leaves no stock behind and no prices of its own', async () => {
    const old = await startEvent(a, event('Old', { endsOn: '2026-11-20' }));
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 40 }], staffId: aina });
    a.advance(60_000);
    await endEvent(a, { staffId: aina });
    await sync(a);
    await sync(b);
    const before = await countedStock();
    // The owner raises the price; both tablets have it.
    await server.query(`update variants set price_sen = 600 where id = 'croissant'`);
    await sync(a);
    await sync(b);
    a.advance(3_600_000);
    b.advance(3_700_000);
    await startEvent(a, event('Fair'));
    await sync(a);
    // The second tablet has no signal and starts it as well, from the last menu.
    await startEvent(b, event('Fair', { copyFrom: old.id }));
    const r = await sync(b);
    expect(r.problems).toBeGreaterThan(0); // refused: an event is already running
    const server_ = (await rows<{ price_sen: number }>(`select price_sen from variants where id = 'croissant'`))[0]!.price_sen;
    const tablet = (await b.db.variants.get('croissant'))!.priceSen;
    expect({ stockAdded: (await countedStock()) - before, tabletPrice: tablet }).toEqual({ stockAdded: 0, tabletPrice: server_ });
  });

  it('EV-3 the tablet whose start was refused joins the event that is on', async () => {
    const first = await startEvent(a, event('Fair'));
    await sync(a);
    b.advance(60_000);
    await startEvent(b, event('Fair'));
    await sync(b);
    await sync(b);
    expect((await runningEvent(b))!.id).toBe(first.id);
  });
});

describe('an end in the back office', () => {
  it('EV-4 reaches a tablet that had a count waiting when it pulled', async () => {
    const e = await startEvent(a, event('Market'));
    await sync(a);
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 5 }], staffId: aina });
    await as(server, owner, (tx) => tx.query(`select bo_event($1::jsonb)`, [JSON.stringify({ op: 'end', id: e.id })]));
    await pull(a); // the count was typed between this sync's push and its pull
    await sync(a);
    await sync(a);
    expect(await a.db.outbox.count()).toBe(0);
    expect((await a.db.events.get(e.id))!.status).toBe('ended');
  });
});

describe('items sold by weight', () => {
  it('EV-5 "I brought 5" of a per-kg item is not sold out after 500 g', async () => {
    await a.db.variants.update('croissant', { soldBy: 'kg' });
    await openShift(a, aina, 0);
    await startEvent(a, event('Market'));
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 5 }], staffId: aina });
    a.advance(1000);
    const cart = cartOf([{ variantId: 'croissant', qty: 1 }]);
    await completeSale(a, { cart: { ...cart, lines: cart.lines.map((l) => ({ ...l, weightG: 500 })) }, staffId: aina, tenderedSen: null, requestId: randomUUID() });
    expect((await eventStock(a)).croissant).toMatchObject({ soldOut: false });
  });
});

describe('permissions', () => {
  it('EV-6 whoever the tablet lets start from the last menu can also start it on the server', async () => {
    const old = await startEvent(a, event('Old', { endsOn: '2026-11-20' }));
    a.advance(60_000);
    await endEvent(a, { staffId: aina });
    await sync(a);
    // EventStart asks for "Catalog" alone when it copies a menu.
    await server.query(`update shop_roles set permissions = array_remove(permissions, 'stock_in') where preset = 'manager'`);
    await sync(a); // the tablet hears of the role
    // The tablet no longer lets this manager copy a menu (it asks for both permissions, as the server does)...
    await expect(startEvent(a, event('Next', { copyFrom: old.id }))).rejects.toThrow(/permission/);
    // ...and whoever it does let, the server takes.
    const boss = (await a.db.staff.toArray()).find((s) => s.role === 'owner')!.id;
    await startEvent(a, event('Next', { copyFrom: old.id, approvedBy: boss }));
    const r = await push(a);
    expect({ problems: r.problems, why: (await a.db.syncProblems.toArray()).map((p) => p.error) }).toEqual({ problems: 0, why: [] });
  });
});

describe('held up', () => {
  it('HELD a count sent twice or after the event ended keeps ledger and count equal', async () => {
    await startEvent(a, event('Market'));
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 10 }], staffId: aina });
    await pushOutbox(a, pgliteTransport(server, users.get(a)![0], { mode: 'drop-after', failTimes: 1 }), 'T1');
    await pushOutbox(a, pgliteTransport(server, users.get(a)![0], { mode: 'drop-after', failTimes: 1 }), 'T1');
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 7 }], staffId: aina });
    const id = (await runningEvent(a))!.id;
    await as(server, owner, (tx) => tx.query(`select bo_event($1::jsonb)`, [JSON.stringify({ op: 'end', id })]));
    await sync(a);
    expect(await a.db.syncProblems.toArray()).toEqual([]);
    expect(await countedStock()).toBe(7);
    expect(await rows(`select brought from event_items where variant_id = 'croissant'`)).toEqual([{ brought: 7 }]);
  });

  it('HELD selling more than was brought is counted below zero, and a void gives it back', async () => {
    await openShift(a, aina, 0);
    await startEvent(a, event('Market'));
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 2 }], staffId: aina });
    a.advance(1000);
    const { sale } = await completeSale(a, { cart: cartOf([{ variantId: 'croissant', qty: 3 }]), staffId: aina, tenderedSen: null, requestId: randomUUID() });
    expect((await eventStock(a)).croissant).toMatchObject({ left: -1, soldOut: true });
    a.advance(1000);
    await voidSale(a, { requestId: randomUUID(), saleId: sale.id, staffId: aina, ownerPin: '111111' });
    expect((await eventStock(a)).croissant).toMatchObject({ left: 2, soldOut: false });
  });

  it('HELD sales rung up under a refused start still reach the server', async () => {
    await startEvent(a, event('Fair'));
    await sync(a);
    b.advance(60_000);
    const staff = (await b.db.staff.toArray()).find((s) => s.name === 'Aina')!.id;
    await startEvent(b, event('Fair', { staffId: staff }));
    await openShift(b, staff, 0);
    await completeSale(b, { cart: cartOf([{ variantId: 'croissant', qty: 1 }]), staffId: staff, tenderedSen: null, requestId: randomUUID() });
    await sync(b);
    expect(await rows(`select total_sen::int as t from sales`)).toEqual([{ t: 450 }]);
  });
});

describe('clocks', () => {
  it('EV-13 a tablet whose clock is 10 minutes slow counts sales of an event started in the back office', async () => {
    await as(server, owner, (tx) => tx.query(`select bo_event($1::jsonb)`, [JSON.stringify({ op: 'start', id: 'bo1', name: 'Fair', starts_on: '2026-11-20', ends_on: '2026-11-21', float_sen: 0 })]));
    const id = (await rows<{ id: string }>(`select id from events`))[0]!.id;
    await server.query(`update events set started_at = $1`, [new Date(a.now().getTime() + 600_000).toISOString()]);
    await sync(a);
    expect((await runningEvent(a))!.id).toBe(id);
    await openShift(a, aina, 0);
    await setBrought(a, { counts: [{ variantId: 'croissant', brought: 3 }], staffId: aina });
    a.advance(1000);
    await completeSale(a, { cart: cartOf([{ variantId: 'croissant', qty: 3 }]), staffId: aina, tenderedSen: null, requestId: randomUUID() });
    expect((await eventStock(a)).croissant).toMatchObject({ left: 0, soldOut: true });
  });
});
