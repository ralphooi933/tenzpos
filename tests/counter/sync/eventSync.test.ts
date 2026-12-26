import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { endEvent, eventStock, lastEvent, runningEvent, setBrought, startEvent } from '../../../src/counter/services/events';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { fullResync, pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

/* An event day done with no signal, then sent once the signal is back, with answers lost on the way. */

type T = ReturnType<typeof testDeps>;
const shared = sharedServer();
let deps: T;
let server: PGlite;
let device: string;
let aina: string;

beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = shared();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await fullResync(deps, pgliteTransport(server, device));
});

const rows = async <R,>(sql: string) => (await server.query<R>(sql)).rows;

async function push(mode: 'ok' | 'drop-after' | 'fail-before' = 'ok', failTimes?: number) {
  return pushOutbox(deps, pgliteTransport(server, device, { mode, ...(failTimes ? { failTimes } : {}) }), 'T1');
}

describe('an event offline, then synced', () => {
  it('arrives exactly once, and the counts match on both sides', async () => {
    const event = await startEvent(deps, { name: 'Night market', startsOn: '2026-11-20', endsOn: '2026-11-21', floatSen: 10000, staffId: aina });
    deps.advance(60_000);
    await setBrought(deps, { counts: [{ variantId: 'croissant', brought: 20 }, { variantId: 'muffin', brought: 2 }], staffId: aina });
    deps.advance(60_000);
    await openShift(deps, aina, event.floatSen);
    await completeSale(deps, { cart: cartOf([{ variantId: 'croissant', qty: 3 }, { variantId: 'muffin', qty: 2 }]), staffId: aina, tenderedSen: null, requestId: randomUUID() });
    deps.advance(60_000);
    await setBrought(deps, { counts: [{ variantId: 'croissant', brought: 25 }], staffId: aina });
    expect(await eventStock(deps)).toMatchObject({ croissant: { left: 22, soldOut: false }, muffin: { left: 0, soldOut: true } });

    await push('fail-before');
    expect(await rows('select 1 from events')).toHaveLength(0);
    await push('drop-after', 1);
    await push('drop-after', 1);
    await push();
    expect(await deps.db.outbox.count()).toBe(0);
    expect(await deps.db.syncProblems.toArray()).toEqual([]);
    expect(await rows('select name, status, float_sen from events')).toEqual([{ name: 'Night market', status: 'running', float_sen: 10000 }]);
    expect(await rows('select variant_id, brought from event_items order by variant_id')).toEqual([
      { variant_id: 'croissant', brought: 25 },
      { variant_id: 'muffin', brought: 2 },
    ]);
    expect(await rows("select variant_id, sum(qty)::int as qty from stock_movements where reason = 'Event count' group by 1 order by 1")).toEqual([
      { variant_id: 'croissant', qty: 25 },
      { variant_id: 'muffin', qty: 2 },
    ]);

    // What comes back from the server is the same event.
    await pullChanges(deps, pgliteTransport(server, device));
    expect(await runningEvent(deps)).toMatchObject({ id: event.id, name: 'Night market', startsOn: '2026-11-20', floatSen: 10000, status: 'running' });
    expect(await eventStock(deps)).toMatchObject({ croissant: { brought: 25, left: 22 } });

    await expect(endEvent(deps, { staffId: aina })).rejects.toThrow(/Close today first/);
    await closeShift(deps, aina, 10000);
    deps.advance(60_000);
    await endEvent(deps, { staffId: aina });
    await push();
    expect(await deps.db.syncProblems.toArray()).toEqual([]);
    expect(await rows('select status, ends_on::text as ends_on from events')).toEqual([{ status: 'ended', ends_on: '2026-11-20' }]);
  });

  it('starts the next event from the last menu, offline, and the server agrees', async () => {
    const first = await startEvent(deps, { name: 'Bazaar', startsOn: '2026-11-20', endsOn: '2026-11-20', floatSen: 0, staffId: aina });
    await setBrought(deps, { counts: [{ variantId: 'croissant', brought: 40 }], staffId: aina });
    deps.advance(60_000);
    await endEvent(deps, { staffId: aina });
    const price = (await deps.db.variants.get('croissant'))!.priceSen;
    await deps.db.variants.update('croissant', { priceSen: price + 100, active: false });
    deps.advance(86_400_000);
    const next = await startEvent(deps, { name: 'Fair', startsOn: '2026-11-21', endsOn: '2026-11-22', floatSen: 500, staffId: aina, copyFrom: first.id });
    expect((await deps.db.variants.get('croissant'))!).toMatchObject({ priceSen: price, active: true });
    expect((await eventStock(deps)).croissant).toMatchObject({ brought: 40, left: 40 });
    expect((await lastEvent(deps))!.id).toBe(first.id);
    await push();
    expect(await deps.db.syncProblems.toArray()).toEqual([]);
    expect(await rows(`select variant_id, brought from event_items where event_id = '${next.id}' and brought is not null`)).toEqual([{ variant_id: 'croissant', brought: 40 }]);
    expect(await rows(`select price_sen, active from variants where id = 'croissant'`)).toEqual([{ price_sen: price, active: true }]);
    // One receipt of stock per count, not a second copy from the server.
    expect(await rows("select sum(qty)::int as qty from stock_movements where reason = 'Event count'")).toEqual([{ qty: 80 }]);
    await pullChanges(deps, pgliteTransport(server, device));
    expect((await runningEvent(deps))!.id).toBe(next.id);
  });

  it('corrects a count downwards, and the server accepts it', async () => {
    await startEvent(deps, { name: 'Pop-up', startsOn: '2026-11-20', endsOn: '2026-11-20', floatSen: 0, staffId: aina });
    await setBrought(deps, { counts: [{ variantId: 'croissant', brought: 10 }], staffId: aina });
    await setBrought(deps, { counts: [{ variantId: 'croissant', brought: 4 }], staffId: aina });
    expect((await eventStock(deps)).croissant).toMatchObject({ brought: 4, left: 4 });
    await push();
    expect(await deps.db.syncProblems.toArray()).toEqual([]);
    expect(await rows("select sum(qty)::int as qty from stock_movements where reason = 'Event count'")).toEqual([{ qty: 4 }]);
  });

  it('keeps the queued event over a stale copy from the server', async () => {
    const event = await startEvent(deps, { name: 'Market', startsOn: '2026-11-20', endsOn: '2026-11-20', floatSen: 0, staffId: aina });
    await push();
    deps.advance(60_000);
    await endEvent(deps, { staffId: aina });
    await server.query(`update events set name = 'Renamed', version = version + 1 where id = $1`, [event.id]);
    await pullChanges(deps, pgliteTransport(server, device));
    expect((await deps.db.events.get(event.id))!.status).toBe('ended');
  });
});
