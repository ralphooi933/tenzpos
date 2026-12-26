import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { collectAndPay, collectCart, createPreorder } from '../../../src/counter/services/preorders';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { emptyBuyer } from '../../../src/domain/einvoice';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

/* Buyer details typed offline at payment travel with the sale, then leave the tablet. */

type T = ReturnType<typeof testDeps>;
let deps: T;
let server: PGlite;
let device: string;
let aina: string;
const sharedPg = sharedServer();

const rows = async <R>(sql: string): Promise<R[]> => (await server.query<R>(sql)).rows;
const buyer = { ...emptyBuyer(), name: '  Siti  ', tin: 'ig1234567890', idType: 'NRIC' as const, idNo: '880101-01-1234', phone: '0123456789' };

beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await openShift(deps, aina, 10000);
  await pushOutbox(deps, pgliteTransport(server, device), 'T1');
});

const sell = () =>
  completeSale(deps, {
    requestId: randomUUID(), staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 1 }], 'card'), tenderedSen: null, buyer,
  });

describe('buyer details offline', () => {
  it('are queued with the sale, stored by the server and then forgotten by the tablet', async () => {
    const { sale } = await sell();
    expect(sale.buyer).toMatchObject({ name: 'Siti', tin: 'IG1234567890', idNo: '880101011234' });
    const offline = pgliteTransport(server, device, { mode: 'drop-after', failTimes: 1 });
    expect(await pushOutbox(deps, offline, 'T1')).toMatchObject({ stoppedBy: 'transient' });
    expect((await deps.db.sales.get(sale.id))!.buyer).toBeDefined();
    expect(await pushOutbox(deps, offline, 'T1')).toMatchObject({ pushed: 1, problems: 0 });
    expect(await rows(`select sale_id, name, tin, id_type, id_no, source from sale_buyers`)).toEqual([
      { sale_id: sale.id, name: 'Siti', tin: 'IG1234567890', id_type: 'NRIC', id_no: '880101011234', source: 'counter' },
    ]);
    expect(await deps.db.sales.get(sale.id)).not.toHaveProperty('buyer');
    expect(await deps.db.outbox.count()).toBe(0);
    await pullChanges(deps, pgliteTransport(server, device));
    expect(JSON.stringify(await deps.db.sales.toArray())).not.toContain('880101011234');
  });

  it('also travel with a pre-order collected and paid', async () => {
    const p = await createPreorder(deps, {
      requestId: 'po-1', staffId: aina, customerName: 'Siti', phone: '0123456789', pickupAt: '2026-11-21T02:00:00.000Z', notes: '',
      cart: cartOf([{ variantId: 'croissant', qty: 1 }], null), payment: 'later',
    });
    await pushOutbox(deps, pgliteTransport(server, device), 'T1');
    await collectAndPay(deps, {
      requestId: 'pay-1', staffId: aina, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null, buyer,
    });
    await pushOutbox(deps, pgliteTransport(server, device), 'T1');
    expect(await rows(`select name from sale_buyers`)).toEqual([{ name: 'Siti' }]);
  });
});
