import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import type { Refund } from '../../../src/counter/db/schema';
import { loadPricingContext } from '../../../src/counter/services/catalog';
import { createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { addCashMovement, closeShift, editShiftCash, getOpenShift, openShift } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { toSnake } from '../../../src/counter/sync/mapping';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps, cartOf as poCart } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

const OWNER_PIN = '111111';
type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let aina: string;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return (await server.query<{ n: number }>(`select count(*)::int as n from (${sql}) q`, params)).rows[0]!.n;
}

const sharedPg = sharedServer();
beforeEach(async () => {
  // The server's idempotency keys are uuids.
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await openShift(deps, aina, 10000);
  // The shift goes first, so each test starts with only its own actions queued.
  expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 1, problems: 0, stoppedBy: 'done' });
});

const sellWithVoucher = (requestId = 'r1', voucherCode: string | null = 'RM5OFF') =>
  completeSale(deps, {
    requestId,
    staffId: aina,
    cart: {
      lines: [
        { lineId: 'l1', variantId: 'croissant', qty: 2, manualDiscount: null },
        { lineId: 'l2', variantId: 'muffin', qty: 1, manualDiscount: null },
      ],
      cartManualDiscount: null,
      voucherCode,
      paymentMethod: 'card',
    },
    tenderedSen: null,
  });

async function saleThenRefund() {
  const { sale, lines } = await sellWithVoucher();
  const refund = await refundSale(deps, {
    requestId: 'rf1',
    staffId: aina,
    ownerPin: OWNER_PIN,
    saleId: sale.id,
    reason: 'stale',
    lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: true }],
  });
  return { sale, lines, refund };
}

describe('pushOutbox', () => {
  it('pushes a voucher sale then its refund, confirming the voucher locally', async () => {
    const { sale } = await saleThenRefund();
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({
      pushed: 2,
      problems: 0,
      stoppedBy: 'done',
    });
    expect(await count('select 1 from sales')).toBe(1);
    expect(await count('select 1 from refunds')).toBe(1);
    expect(await deps.db.outbox.count()).toBe(0);
    const local = (await deps.db.sales.get(sale.id))!;
    expect(local.voucherProvisional).toBe(false);
    expect(local.voucherStatus).toBe('confirmed');
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(1);
    // The effective count (base + still-provisional) is 1, not 2.
    const ctx = await loadPricingContext(deps);
    expect(ctx.vouchers.find((v) => v.code === 'RM5OFF')!.usedCount).toBe(1);
    expect(await deps.db.syncConflicts.count()).toBe(0);
  });

  it('a response lost after commit is retried without a second sale, voucher use or movement', async () => {
    const { lines } = await saleThenRefund();
    const flaky = pgliteTransport(server, device, { mode: 'drop-after', failTimes: 1 });
    expect(await pushOutbox(deps, flaky, 'T1')).toEqual({ pushed: 0, problems: 0, stoppedBy: 'transient' });
    expect(await deps.db.outbox.count()).toBe(2);
    expect(await count('select 1 from sales')).toBe(1); // it did commit

    expect(await pushOutbox(deps, flaky, 'T1')).toEqual({ pushed: 2, problems: 0, stoppedBy: 'done' });
    expect(await deps.db.outbox.count()).toBe(0);
    expect(await count('select 1 from sales')).toBe(1);
    expect(await count('select 1 from refunds')).toBe(1);
    expect((await server.query<{ used_count: number }>(`select used_count from vouchers where code = 'RM5OFF'`)).rows[0]!.used_count).toBe(1);
    expect(await count(`select 1 from stock_movements where type = 'sale'`)).toBe(lines.length);
    expect(await count('select 1 from sale_lines')).toBe(lines.length);
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(1);
    expect((await deps.db.sales.toArray())[0]!.voucherStatus).toBe('confirmed');
  });

  it('fail-before sends nothing and leaves the outbox as it was', async () => {
    await saleThenRefund();
    const before = await deps.db.outbox.toArray();
    const down = pgliteTransport(server, device, { mode: 'fail-before' });
    expect(await pushOutbox(deps, down, 'T1')).toEqual({ pushed: 0, problems: 0, stoppedBy: 'transient' });
    expect(down.calls).toBe(0);
    expect(await count('select 1 from sales')).toBe(0);
    expect(await deps.db.outbox.toArray()).toEqual(before);
  });

  it('a rejected refund lands in syncProblems and the next action still goes', async () => {
    const { refund } = await saleThenRefund();
    // Forced: the refund claims a staff member approved it.
    await deps.db.refunds.update(refund.id, { approvedBy: aina });
    await deps.db.outbox
      .where('kind')
      .equals('refund')
      .modify((row) => {
        (row.payload as { refund: Refund }).refund.approvedBy = aina;
      });
    // Aina is a cashier on the server: no refund permission, so her approval does not count.
    await server.exec(`update staff set role_id = (select id from shop_roles where preset = 'cashier') where id = '${aina}'`);
    await addCashMovement(deps, aina, 'cash_in', 500, 'float top-up', 'cash-1');

    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({
      pushed: 2,
      problems: 1,
      stoppedBy: 'done',
    });
    const problems = await deps.db.syncProblems.toArray();
    expect(problems).toHaveLength(1);
    expect(problems[0]!.row.kind).toBe('refund');
    expect(problems[0]!.row.recordId).toBe(refund.id);
    expect(problems[0]!.error).toContain('approver lacks permission');
    expect(await deps.db.outbox.count()).toBe(0);
    expect(await count('select 1 from refunds')).toBe(0);
    expect(await count('select 1 from cash_movements')).toBe(1);
  });

  it("an action the server answers 'rejected: sale purged' goes to syncProblems and the next one still goes", async () => {
    const { refund } = await saleThenRefund();
    const real = pgliteTransport(server, device);
    const purgedRefunds: SyncTransport = {
      rpc: async (fn, args) => (fn === 'sync_push_refund' ? { status: 'rejected', reason: 'sale purged' } : real.rpc(fn, args)),
    };
    await addCashMovement(deps, aina, 'cash_in', 500, 'float top-up', 'cash-1');
    expect(await pushOutbox(deps, purgedRefunds, 'T1')).toMatchObject({ problems: 1, stoppedBy: 'done' });
    const problems = await deps.db.syncProblems.toArray();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ error: 'rejected: sale purged', row: { kind: 'refund', recordId: refund.id } });
    expect(await deps.db.outbox.count()).toBe(0);
    expect(await count('select 1 from cash_movements')).toBe(1);
  });

  it('a revoked device stops with auth, loses no outbox row, and selling still works', async () => {
    await saleThenRefund();
    const before = await deps.db.outbox.toArray();
    await server.query(`update app_users set revoked_at = now() where device_id = 'T1'`);
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({
      pushed: 0,
      problems: 0,
      stoppedBy: 'auth',
    });
    expect(await deps.db.outbox.toArray()).toEqual(before);
    expect(await deps.db.syncProblems.count()).toBe(0);
    await sellWithVoucher('r2', null);
    expect(await deps.db.outbox.count()).toBe(before.length + 1);
  });

  it('a voucher the server finds used up comes back conflict and is listed', async () => {
    await server.query(`update vouchers set used_count = 1 where code = 'RM5OFF'`);
    const { sale } = await sellWithVoucher();
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1, stoppedBy: 'done' });
    const local = (await deps.db.sales.get(sale.id))!;
    expect(local.voucherStatus).toBe('conflict');
    expect(local.voucherProvisional).toBe(false);
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(1);
    const conflicts = await deps.db.syncConflicts.toArray();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'voucher', recordId: sale.id });
  });

  it('a stale pre-order update takes the server row locally and is listed', async () => {
    const p = await createPreorder(deps, {
      requestId: 'po-1',
      staffId: aina,
      customerName: 'Siti',
      phone: '0123456789',
      pickupAt: '2026-11-20T07:00:00.000Z',
      notes: 'Happy birthday',
      cart: poCart([{ variantId: 'cake6', qty: 1 }], 'duitnow'), payment: { tenderedSen: null },
    });
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 2, stoppedBy: 'done' });
    // The back office moves it on first.
    await server.query(`update preorders set status = 'ready', version = 2, notes = 'from back office' where id = $1`, [p.id]);
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });

    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 1, problems: 0, stoppedBy: 'done' });
    const local = (await deps.db.preorders.get(p.id))!;
    expect(local).toMatchObject({ status: 'ready', version: 2, notes: 'from back office', pickupAt: p.pickupAt });
    expect(local).not.toHaveProperty('deviceId');
    expect(local.lines).toEqual(p.lines);
    const conflicts = await deps.db.syncConflicts.toArray();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'preorder', recordId: p.id });
  });
});

async function preorderPushed() {
  const p = await createPreorder(deps, {
    requestId: 'po-1',
    staffId: aina,
    customerName: 'Siti',
    phone: '0123456789',
    pickupAt: '2026-11-20T07:00:00.000Z',
    notes: '',
    cart: poCart([{ variantId: 'cake6', qty: 1 }], 'duitnow'), payment: { tenderedSen: null },
  });
  expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 2, stoppedBy: 'done' });
  return p;
}

describe('fix wave: push results', () => {
  it('item 10: a pre-order conflict holds back the later queued actions for it, and their stock', async () => {
    const p = await preorderPushed();
    const stockBefore = (await currentStock(deps)).cake6!;
    // The back office edits it to v2; the tablet, offline, marks it ready and then collected.
    await server.query(`update preorders set notes = 'from back office', version = 2 where id = $1`, [p.id]);
    const ready = await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: ready.version });
    expect((await currentStock(deps)).cake6).toMatchObject({ onHand: stockBefore.onHand - 1, reserved: 0 });

    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 1, problems: 0, stoppedBy: 'done' });
    expect(await deps.db.outbox.count()).toBe(0);
    expect(await count(`select 1 from stock_movements where type = 'preorder_collect'`)).toBe(0);
    expect((await server.query('select status, version from preorders')).rows).toEqual([{ status: 'open', version: 2 }]);
    // Locally the server row stands, the collect is undone in the ledger, and both actions are listed.
    expect(await deps.db.preorders.get(p.id)).toMatchObject({ status: 'open', version: 2, notes: 'from back office' });
    expect((await currentStock(deps)).cake6).toEqual(stockBefore); // counted once: reserved, still on hand
    const conflicts = await deps.db.syncConflicts.toArray();
    expect(conflicts.map((c) => [c.kind, c.recordId])).toEqual([['preorder', p.id], ['preorder', p.id]]);
    expect(conflicts[1]!.local).toMatchObject({ kind: 'preorder', preorder: { status: 'collected', version: 3 } });
    expect((conflicts[1]!.local as { movements: unknown[] }).movements).toHaveLength(1);
  });

  it('item 14.1: a conflict whose server row is older than the local one keeps the local row', async () => {
    const p = await preorderPushed();
    const ready = await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });
    await deps.db.preorders.update(p.id, { version: 5 }); // the tablet has moved further since
    const stale = { ...toSnake(p), device_id: 'T1', lines: p.lines.map(toSnake), notes: 'old', version: 1 };
    const t: SyncTransport = { rpc: async () => ({ status: 'conflict', server: stale }) };
    expect(await pushOutbox(deps, t, 'T1')).toEqual({ pushed: 1, problems: 0, stoppedBy: 'done' });
    expect(await deps.db.preorders.get(p.id)).toMatchObject({ status: ready.status, version: 5, notes: '' });
    expect(await deps.db.syncConflicts.count()).toBe(1);
  });

  it('item 14.2: a duplicate result does not lower a newer pulled voucher count', async () => {
    await deps.db.vouchers.update('v-rm5off', { maxUses: 9 });
    await server.query(`update vouchers set max_uses = 9 where code = 'RM5OFF'`);
    await sellWithVoucher();
    const flaky = pgliteTransport(server, device, { mode: 'drop-after', failTimes: 1 });
    expect(await pushOutbox(deps, flaky, 'T1')).toMatchObject({ stoppedBy: 'transient' }); // committed: used_count 1
    await server.query(`update vouchers set used_count = 4 where code = 'RM5OFF'`); // back-office redemptions
    await pullChanges(deps, pgliteTransport(server, device));
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(4);
    expect(await pushOutbox(deps, flaky, 'T1')).toEqual({ pushed: 1, problems: 0, stoppedBy: 'done' }); // 'duplicate', count 1
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(4);
    expect((await deps.db.sales.toArray())[0]!.voucherStatus).toBe('confirmed');
  });

  it('item 14.4: a payload the mapping cannot read stops the run as transient, keeping the row', async () => {
    await deps.db.outbox.add({
      actionId: randomUUID(), kind: 'sale', recordId: 'x', createdAt: deps.now().toISOString(),
      payload: { kind: 'sale' } as never,
    });
    const t = pgliteTransport(server, device);
    expect(await pushOutbox(deps, t, 'T1')).toEqual({ pushed: 0, problems: 0, stoppedBy: 'transient' });
    expect(t.calls).toBe(0);
    expect(await deps.db.outbox.count()).toBe(1);
  });

  it('item 3: a shift edit built on a stale version comes back conflict and is listed', async () => {
    const open = (await getOpenShift(deps))!;
    await closeShift(deps, aina, 10_000);
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1, stoppedBy: 'done' });
    // The owner corrects the count on the back office; the tablet edits it too, unaware.
    await server.query(`update shifts set counted_cash_sen = 9000 where id = $1`, [open.id]);
    await editShiftCash(deps, OWNER_PIN, open.id, { countedCashSen: 9500 });
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 1, problems: 0, stoppedBy: 'done' });
    expect((await server.query('select counted_cash_sen from shifts')).rows).toEqual([{ counted_cash_sen: 9000 }]);
    expect((await deps.db.shifts.get(open.id))!.countedCashSen).toBe(9500);
    const conflicts = await deps.db.syncConflicts.toArray();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'shift', recordId: open.id, server: { counted_cash_sen: 9000 } });
  });

  it('item 3: open, close and edit go through in order with their versions', async () => {
    const open = (await getOpenShift(deps))!;
    expect(open.version).toBe(1);
    await closeShift(deps, aina, 10_000);
    await editShiftCash(deps, OWNER_PIN, open.id, { countedCashSen: 9500 });
    expect((await deps.db.shifts.get(open.id))!.version).toBe(3);
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 2, problems: 0, stoppedBy: 'done' });
    expect((await server.query('select counted_cash_sen, version from shifts')).rows).toEqual([{ counted_cash_sen: 9500, version: 3 }]);
    expect(await deps.db.syncConflicts.count()).toBe(0);
  });
});
