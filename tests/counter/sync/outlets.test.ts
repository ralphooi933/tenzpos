import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { receiptInputFromSale } from '../../../src/counter/services/receipt';
import { completeSale } from '../../../src/counter/services/sales';
import { currentStock } from '../../../src/counter/services/stock';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { fullResync, OUTLET_ASSIGNMENT, pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, as, DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let owner: string;
let aina: string;
let ownerStaff: string;
let A: string;
let B: string;

const transport = () => pgliteTransport(server, device);
const pull = () => pullChanges(deps, transport());
const rows = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []): Promise<T[]> => (await server.query<T>(sql, p)).rows;

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  ownerStaff = (await deps.db.staff.filter((x) => x.role === 'owner').first())!.id;
  owner = await addUser(server, 'owner');
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  A = (await rows<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [DEFAULT_SHOP]))[0]!.id;
  B = await as(server, owner, async (tx) =>
    ((await tx.query<{ r: { id: string } }>(`select bo_save_outlet('{"name":"Mall branch","code":"MALL","address":"1 Mall Rd","phone":"03-1111"}'::jsonb) as r`)).rows[0]!.r.id),
  );
});

const adjust = (variant: string, qty: number, outlet: string) =>
  as(server, owner, (tx) =>
    tx.query(`select bo_adjust_stock($1::jsonb)`, [
      JSON.stringify({ id: randomUUID(), request_id: randomUUID(), variant_id: variant, qty, reason: 'Count', staff_id: ownerStaff, outlet_id: outlet }),
    ]),
  );
const move = (outlet: string) => as(server, owner, (tx) => tx.query(`select bo_move_device('T1', $1::uuid)`, [outlet]));
const onHand = async (variant: string) => (await currentStock(deps))[variant]?.onHand ?? 0;

describe('the tablet and its outlet', () => {
  it('learns its outlet, and shows the outlet name and the outlet address on the receipt only for a multi-outlet shop', async () => {
    await pull();
    const s = (await deps.db.settings.get('settings'))!;
    expect(s.outlet).toMatchObject({ id: A, name: 'Test shop', multi: true });
    expect(await deps.db.meta.get(OUTLET_ASSIGNMENT)).toBeDefined();
    const sale = { receiptNo: 'T1-1', createdAt: new Date().toISOString(), paymentMethod: 'cash', summary: {} } as never;
    const input = receiptInputFromSale(sale, [], { ...s, address: 'Shop Rd', phone: '1' }, 'Aina', false);
    expect(input).toMatchObject({ outletName: 'Test shop', address: 'Shop Rd', phone: '1' });
    // a single-outlet shop prints nothing extra
    const solo = receiptInputFromSale(sale, [], { ...s, address: 'Shop Rd', phone: '1', outlet: { ...s.outlet!, multi: false } }, 'Aina', false);
    expect('outletName' in solo).toBe(false);
  });

  it('gets only its own outlet\'s stock adjustments, and a full correct refresh after it is moved', async () => {
    await pull();
    await adjust('cake6', 5, A);
    await adjust('cake6', 7, B);
    await pull();
    expect(await onHand('cake6')).toBe(5);
    // sell one at A (pushed), then the owner moves the tablet (no open shift)
    await openShift(deps, aina, 0);
    await completeSale(deps, {
      requestId: 'r1', staffId: aina,
      cart: { lines: [{ lineId: 'l1', variantId: 'cake6', qty: 1, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
      tenderedSen: 10000,
    });
    expect(await onHand('cake6')).toBe(4);
    await closeShift(deps, aina, 10000 + 0);
    await pushOutbox(deps, transport(), 'T1');
    await move(B);
    await pull(); // the pull notices the new assignment and starts over from cursor 0
    expect((await deps.db.settings.get('settings'))!.outlet).toMatchObject({ id: B, name: 'Mall branch', address: '1 Mall Rd' });
    expect(await onHand('cake6')).toBe(7);
    expect((await deps.db.preorders.toArray()).length).toBe(0);
    // a second pull changes nothing
    await pull();
    expect(await onHand('cake6')).toBe(7);
    // and a full resync keeps it
    await fullResync(deps, transport());
    expect(await onHand('cake6')).toBe(7);
  });
});
