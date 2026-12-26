import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { ValidationError } from '../../../src/counter/services/errors';
import { cancelPreorder, createPreorder, openPreorders, setPreorderStatus } from '../../../src/counter/services/preorders';
import { openShift } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, as, sharedServer } from '../../server/harness';
import { testDeps, cartOf as poCart } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;
type Json = Record<string, unknown>;

let deps: T;
let server: PGlite;
let device: string;
let owner: string;
let ownerStaff: string;
let aina: string;

const transport = () => pgliteTransport(server, device);
const pull = () => pullChanges(deps, transport());
const push = () => pushOutbox(deps, transport(), 'T1');

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  owner = await addUser(server, 'owner');
  await seedServerFromDexie(server, deps.db);
  ownerStaff = (await deps.db.staff.toArray()).find((s) => s.role === 'owner')!.id;
  await openShift(deps, aina, 10000);
  await push();
  await pull();
});

/** One RM68.00 cake (cost RM25.00), card, due today at 18:00 MYT. */
async function boCreate(id = 'bo1'): Promise<Json> {
  const saleId = `s-${id}`;
  const p = {
    request_id: `req-${id}`,
    staff_id: ownerStaff,
    preorder: {
      id,
      customer_name: 'Aisyah',
      phone: '0123',
      pickup_at: '2026-11-20T10:00:00.000Z',
      notes: '',
      lines: [{ variant_id: 'cake6', qty: 1, item_name: 'Cake', variant_name: 'Cake 6"', unit_cost_sen: 2500 }],
    },
    sale: {
      id: saleId,
      created_at: '2026-11-20T01:00:00.000Z',
      payment_method: 'card',
      tendered_sen: null,
      change_sen: null,
      subtotal_sen: 6800,
      promotion_discount_sen: 0,
      voucher_discount_sen: 0,
      manual_discount_sen: 0,
      sst_sen: 0,
      total_before_rounding_sen: 6800,
      rounding_adjustment_sen: 0,
      total_sen: 6800,
      applied_promotion_ids: [],
      cart_promotion_id: null,
      manual_discount_reasons: [],
    },
    sale_lines: [
      {
        id: `${saleId}-l0`, line_id: 'L1', variant_id: 'cake6', qty: 1, item_name: 'Cake', variant_name: 'Cake 6"',
        manual_discount_reason: null, unit_price_sen: 6800, unit_cost_sen: 2500, gross_sen: 6800, promotion_id: null,
        promotion_discount_sen: 0, manual_discount_sen: 0, cart_discount_sen: 0, net_sen: 6800, sst_rate_bp: 0, sst_sen: 0,
      },
    ],
  };
  return rpc('bo_create_preorder', p);
}
const rpc = (fn: string, p: Json): Promise<Json> =>
  as(server, owner, async (tx) => (await tx.query<{ r: Json }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
const boUpdate = (id: string, baseVersion: number, patch: Json) =>
  rpc('bo_update_preorder', { id, base_version: baseVersion, staff_id: ownerStaff, patch });
const serverRow = async (id: string) => (await server.query<Json>(`select * from preorders where id = $1`, [id])).rows[0]!;
const onHand = async () => (await currentStock(deps))['cake6']!.onHand;

describe('a back-office pre-order on the tablet', () => {
  it('reaches the tablet by pull, with its line cost, and lists under today', async () => {
    await boCreate();
    await pull();
    const row = await deps.db.preorders.get('bo1');
    expect(row).toMatchObject({
      status: 'open', version: 1, saleId: 's-bo1', customerName: 'Aisyah',
      lines: [{ variantId: 'cake6', qty: 1, itemName: 'Cake', variantName: 'Cake 6"', unitCostSen: 2500 }],
    });
    expect((await openPreorders(deps)).today.map((p) => p.id)).toEqual(['bo1']);
    expect(await deps.db.sales.get('s-bo1')).toBeUndefined();
    expect((await currentStock(deps))['cake6']).toMatchObject({ onHand: 0, reserved: 1 });
  });

  it('can be marked ready and pushed: the server row is ready at version 2', async () => {
    await boCreate();
    await pull();
    await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo1', to: 'ready', expectedVersion: 1 });
    const r = await push();
    expect(r).toMatchObject({ problems: 0, stoppedBy: 'done' });
    expect(await serverRow('bo1')).toMatchObject({ status: 'ready', version: 2, device_id: 'BO' });
    expect(await deps.db.syncProblems.count()).toBe(0);
  });

  it('collected writes a movement at the line cost, which the server accepts; stock is counted once on both sides', async () => {
    await boCreate();
    await pull();
    const before = await onHand();
    await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo1', to: 'collected', expectedVersion: 1 });
    expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect').toArray()).toMatchObject([
      { variantId: 'cake6', qty: -1, unitCostSen: 2500, refId: 'bo1' },
    ]);
    await push();
    expect(await deps.db.syncProblems.count()).toBe(0);
    expect(await serverRow('bo1')).toMatchObject({ status: 'collected', version: 2 });
    const moves = (await server.query<Json>(`select device_id, qty, unit_cost_sen from stock_movements where type = 'preorder_collect'`)).rows;
    expect(moves).toEqual([{ device_id: 'T1', qty: -1, unit_cost_sen: 2500 }]);
    expect(await onHand()).toBe(before - 1);
    // Pulling the echo of its own change adds nothing.
    await pull();
    expect(await onHand()).toBe(before - 1);
    expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect').count()).toBe(1);
  });

  it('cannot be cancelled on the tablet: it points to the back office', async () => {
    await boCreate();
    await pull();
    const err = await cancelPreorder(deps, { requestId: 'c1', staffId: aina, ownerPin: '111111', preorderId: 'bo1', reason: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('This order was entered on the back office; cancel it there');
  });

  it('a back-office cancel reaches the tablet and releases the reservation', async () => {
    await boCreate();
    await pull();
    await rpc('bo_cancel_preorder', { id: 'bo1', base_version: 1, request_id: 'rc', staff_id: ownerStaff, reason: 'No show', method: 'card' });
    await pull();
    expect(await deps.db.preorders.get('bo1')).toMatchObject({ status: 'cancelled', version: 2 });
    expect((await currentStock(deps))['cake6']).toMatchObject({ onHand: 0, reserved: 0 });
  });

  it('a back-office collect reaches the tablet as a collect movement, once, and releases the reservation', async () => {
    await boCreate();
    await pull();
    await boUpdate('bo1', 1, { status: 'collected' });
    await pull();
    expect(await deps.db.preorders.get('bo1')).toMatchObject({ status: 'collected', version: 2 });
    expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect').toArray()).toMatchObject([
      { variantId: 'cake6', qty: -1, unitCostSen: 2500, refId: 'bo1' },
    ]);
    expect((await currentStock(deps))['cake6']).toMatchObject({ onHand: -1, reserved: 0 });
    await deps.db.meta.put({ key: 'pullCursor', value: 0 });
    await pull();
    expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect').count()).toBe(1);
    // The server counts the same unit once.
    expect(await server.query(`select on_hand from stock_levels where variant_id = 'cake6'`).then((r) => r.rows[0])).toEqual({ on_hand: -1 });
  });

  describe('Review Focus 4: both sides edit the same version', () => {
    it('the owner edits notes while the tablet marks ready offline: the tablet is refused, flagged, and takes the server row', async () => {
      await boCreate();
      await pull();
      await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo1', to: 'ready', expectedVersion: 1 });
      expect(await boUpdate('bo1', 1, { notes: 'Gluten free' })).toMatchObject({ status: 'ok', version: 2 });

      await push();
      expect(await serverRow('bo1')).toMatchObject({ status: 'open', notes: 'Gluten free', version: 2 });
      const flags = (await server.query<Json>(`select kind, record_id from owner_flags`)).rows;
      expect(flags).toEqual([{ kind: 'preorder_conflict', record_id: 'bo1' }]);
      expect(await deps.db.syncConflicts.count()).toBeGreaterThan(0);
      expect(await deps.db.outbox.count()).toBe(0);

      await pull();
      expect(await deps.db.preorders.get('bo1')).toMatchObject({ status: 'open', notes: 'Gluten free', version: 2 });
    });

    it('the owner edits first, the tablet pulls it, then marks ready from the new version: no conflict', async () => {
      await boCreate();
      await pull();
      await boUpdate('bo1', 1, { notes: 'Gluten free' });
      await pull();
      await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo1', to: 'ready', expectedVersion: 2 });
      await push();
      expect(await serverRow('bo1')).toMatchObject({ status: 'ready', notes: 'Gluten free', version: 3 });
      expect(await server.query(`select 1 from owner_flags`).then((r) => r.rows.length)).toBe(0);
    });

    it('the tablet collects offline and the owner collects too: one is refused and the unit leaves stock once', async () => {
      await boCreate();
      await pull();
      const before = await onHand();
      await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo1', to: 'collected', expectedVersion: 1 });
      expect(await boUpdate('bo1', 1, { status: 'collected' })).toMatchObject({ status: 'ok' });

      await push();
      await pull();
      expect(await deps.db.preorders.get('bo1')).toMatchObject({ status: 'collected', version: 2 });
      expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect').count()).toBe(1);
      expect(await onHand()).toBe(before - 1);
      expect(await server.query(`select count(*)::int as n from stock_movements where type = 'preorder_collect'`).then((r) => r.rows[0])).toEqual({ n: 1 });
    });

    it('the tablet marks ready offline and the owner collects: the tablet ends collected with the unit gone once', async () => {
      await boCreate();
      await pull();
      const before = await onHand();
      await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo1', to: 'ready', expectedVersion: 1 });
      await boUpdate('bo1', 1, { status: 'collected' });

      await push();
      expect(await deps.db.preorders.get('bo1')).toMatchObject({ status: 'collected', version: 2 });
      await pull();
      expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect').count()).toBe(1);
      expect(await onHand()).toBe(before - 1);
    });
  });

  describe('a pre-order entered on the tablet, then handled in the back office (R1)', () => {
    async function t1Create(): Promise<string> {
      const p = await createPreorder(deps, {
        requestId: 'po-t1',
        staffId: aina,
        customerName: 'Siti',
        phone: '0123',
        pickupAt: '2026-11-20T10:00:00.000Z',
        notes: '',
        cart: poCart([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
      });
      expect((await push()).problems).toBe(0);
      return p.id;
    }

    it('a back-office collect arrives by pull and the unit leaves stock once', async () => {
      const id = await t1Create();
      expect(await serverRow(id)).toMatchObject({ device_id: 'T1', status: 'open' });
      const before = await onHand();
      await boUpdate(id, 1, { status: 'collected' });
      await pull();
      expect(await deps.db.preorders.get(id)).toMatchObject({ status: 'collected', version: 2 });
      expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect' && m.refId === id).count()).toBe(1);
      expect(await onHand()).toBe(before - 1);
      await deps.db.meta.put({ key: 'pullCursor', value: 0 });
      await pull();
      expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect' && m.refId === id).count()).toBe(1);
      expect((await currentStock(deps))['cake6']).toMatchObject({ onHand: before - 1, reserved: 0 });
    });

    it('through a push conflict: the tablet marks ready offline, the owner collects, the unit leaves once', async () => {
      const id = await t1Create();
      const before = await onHand();
      await setPreorderStatus(deps, { staffId: aina, preorderId: id, to: 'ready', expectedVersion: 1 });
      await boUpdate(id, 1, { status: 'collected' });
      await push();
      expect(await deps.db.preorders.get(id)).toMatchObject({ status: 'collected', version: 2 });
      await pull();
      expect(await deps.db.stockMovements.filter((m) => m.type === 'preorder_collect' && m.refId === id).count()).toBe(1);
      expect(await onHand()).toBe(before - 1);
    });

    it('a back-office cancel releases the reservation the tablet held', async () => {
      const id = await t1Create();
      expect((await currentStock(deps))['cake6']).toMatchObject({ reserved: 1 });
      await rpc('bo_cancel_preorder', { id, base_version: 1, request_id: 'rc-t1', staff_id: ownerStaff, reason: 'No show', method: 'card' });
      await pull();
      expect(await deps.db.preorders.get(id)).toMatchObject({ status: 'cancelled', version: 2 });
      expect((await currentStock(deps))['cake6']).toMatchObject({ reserved: 0 });
    });
  });
});
