import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { ValidationError } from '../../../src/counter/services/errors';
import { refundSale } from '../../../src/counter/services/refunds';
import { createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, getOpenShift, openShift } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { backupFileName, exportBackup, importBackup, type BackupFileV1 } from '../../../src/counter/sync/backup';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps, cartOf as poCart } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;
const OWNER_PIN = '111111';
const pg = sharedServer();

const fresh = (): T => ({ ...testDeps(), newId: () => randomUUID() }) as T;

const sell = (deps: T, staffId: string, requestId: string, qty = 1) =>
  completeSale(deps, {
    requestId,
    staffId,
    cart: {
      lines: [{ lineId: 'l1', variantId: 'muffin', qty, manualDiscount: null }],
      cartManualDiscount: null,
      voucherCode: null,
      paymentMethod: 'card',
    },
    tenderedSen: null,
  });

/** Device A with an open (already pushed) shift, 3 sales and a refund queued. */
async function original(server: PGlite) {
  const a = fresh();
  const aina = (await seedDemo(a)).staffIds[0]!;
  const device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, a.db);
  await openShift(a, aina, 10000);
  await pushOutbox(a, pgliteTransport(server, device), 'T1');
  const s1 = await sell(a, aina, 'r1');
  await sell(a, aina, 'r2', 2);
  await sell(a, aina, 'r3');
  await refundSale(a, {
    requestId: 'rf1',
    staffId: aina,
    ownerPin: OWNER_PIN,
    saleId: s1.sale.id,
    reason: 'stale',
    lines: [{ saleLineId: s1.lines[0]!.id, qty: 1, restock: true }],
  });
  return { a, aina, device };
}

let server: PGlite;
beforeEach(() => {
  server = pg();
});

describe('exportBackup / importBackup', () => {
  it('restores 4 outbox rows in order, the sales, the refund and the stock level on a fresh DB', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    expect(file).toMatchObject({ format: 'bakery-pos-backup', version: 1, deviceId: 'T1' });
    const order = (await a.db.outbox.orderBy('seq').toArray()).map((r) => r.actionId);
    expect(order).toHaveLength(4);
    const stock = await currentStock(a);

    const b = fresh();
    await seedDemo(b);
    const wire = JSON.parse(JSON.stringify(file)) as unknown;
    expect(wire).toEqual(file);
    expect(await importBackup(b, wire)).toEqual({ imported: 4, skipped: 0 });

    expect((await b.db.outbox.orderBy('seq').toArray()).map((r) => r.actionId)).toEqual(order);
    expect(await b.db.sales.count()).toBe(3);
    expect(await b.db.refunds.count()).toBe(1);
    expect(await currentStock(b)).toEqual(stock);
    expect(await b.db.saleLines.count()).toBe(await a.db.saleLines.count());
  });

  it('importing again is idempotent', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    const b = fresh();
    await seedDemo(b);
    await importBackup(b, file);
    expect(await importBackup(b, file)).toEqual({ imported: 0, skipped: 4 });
    expect(await b.db.outbox.count()).toBe(4);
    expect(await b.db.sales.count()).toBe(3);
  });

  it('rejects a file that is not a bakery POS backup', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    const b = fresh();
    await seedDemo(b);
    for (const bad of [
      null,
      'text',
      [],
      {},
      { ...file, format: 'other' },
      { ...file, version: 2 },
      { ...file, outbox: 'nope' },
      { ...file, syncProblems: undefined },
      { ...file, catalog: { ...file.catalog, items: 1 } },
      { ...file, outbox: [{ ...file.outbox[0]!, actionId: '' }] },
      { ...file, outbox: [{ ...file.outbox[0]!, kind: 'bogus' }] },
      { ...file, outbox: [{ ...file.outbox[0]!, payload: null }] },
      { ...file, outbox: [{ ...file.outbox[0]!, payload: { kind: 'cash' } }] },
      { ...file, outbox: [{ ...file.outbox[0]!, recordId: 'different' }] },
    ]) {
      const e = await importBackup(b, bad).catch((x: unknown) => x);
      expect(e, JSON.stringify(bad)?.slice(0, 60)).toBeInstanceOf(ValidationError);
      expect((e as Error).message).toBe('Not a bakery POS backup');
    }
    expect(await b.db.outbox.count()).toBe(0);
    expect(await b.db.sales.count()).toBe(0);
  });

  it('refuses a backup from another device and writes nothing', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    const b = fresh();
    await seedDemo(b);
    await b.db.settings.update('settings', { deviceId: 'T2' });
    const e = await importBackup(b, file).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe('Backup is from device T1');
    expect(await b.db.outbox.count()).toBe(0);
    expect(await b.db.sales.count()).toBe(0);
  });

  it('never overwrites catalog data', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    const tampered: BackupFileV1 = JSON.parse(JSON.stringify(file));
    tampered.catalog.variants = tampered.catalog.variants.map((v) => ({ ...v, priceSen: 1 }));
    tampered.catalog.items = tampered.catalog.items.map((i) => ({ ...i, name: 'HACKED' }));
    const b = fresh();
    await seedDemo(b);
    const before = await b.db.variants.toArray();
    const beforeItems = await b.db.items.toArray();
    await importBackup(b, tampered);
    expect(await b.db.variants.toArray()).toEqual(before);
    expect(await b.db.items.toArray()).toEqual(beforeItems);
  });

  it('keeps receiptSeq at least the highest imported receipt number', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    const b = fresh();
    await seedDemo(b);
    await importBackup(b, file);
    expect((await b.db.meta.get('receiptSeq'))!.value).toBe(3);
    // A higher local value is kept.
    await b.db.meta.put({ key: 'receiptSeq', value: 9 });
    await importBackup(b, file);
    expect((await b.db.meta.get('receiptSeq'))!.value).toBe(9);
  });

  it('import then pushOutbox puts the 3 sales on the server', async () => {
    const { a, device } = await original(server);
    const file = await exportBackup(a);
    const b = fresh();
    await seedDemo(b);
    await importBackup(b, file);
    expect(await pushOutbox(b, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 4, problems: 0, stoppedBy: 'done' });
    expect((await server.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n).toBe(3);
    expect((await server.query<{ n: number }>('select count(*)::int as n from refunds')).rows[0]!.n).toBe(1);
  });

  it('item 15: actions whose records already exist are re-queued all the same, and the server dedupes them', async () => {
    const { a, device } = await original(server);
    const file = await exportBackup(a);
    await pushOutbox(a, pgliteTransport(server, device), 'T1');
    expect(await a.db.outbox.count()).toBe(0);
    expect(await importBackup(a, file)).toEqual({ imported: 4, skipped: 0 });
    expect(await a.db.outbox.count()).toBe(4);
    expect(await a.db.sales.count()).toBe(3);
    expect(await pushOutbox(a, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 4, problems: 0, stoppedBy: 'done' });
    expect((await server.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n).toBe(3);
  });
});

describe('fix wave: backup import', () => {
  const preorder = (deps: T, staffId: string) =>
    createPreorder(deps, {
      requestId: 'po-1',
      staffId,
      customerName: 'Siti',
      phone: '0123456789',
      pickupAt: '2026-11-20T07:00:00.000Z',
      notes: '',
      cart: poCart([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
    });

  it('item 15: a queued collect for a pre-order already on the server is restored and pushed after a wipe and pull', async () => {
    const { a, aina, device } = await original(server);
    const t = pgliteTransport(server, device);
    const po = await preorder(a, aina);
    expect(await pushOutbox(a, t, 'T1')).toMatchObject({ problems: 0, stoppedBy: 'done' });
    const ready = await setPreorderStatus(a, { staffId: aina, preorderId: po.id, to: 'ready', expectedVersion: po.version });
    await setPreorderStatus(a, { staffId: aina, preorderId: po.id, to: 'collected', expectedVersion: ready.version });
    const file = await exportBackup(a);

    const b = fresh();
    await seedDemo(b);
    await pullChanges(b, t); // the server's pre-order arrives: still 'open', version 1
    expect((await b.db.preorders.get(po.id))!.status).toBe('open');
    expect(await importBackup(b, file)).toEqual({ imported: 2, skipped: 0 });
    // The newer snapshot replaces the pulled row.
    expect(await b.db.preorders.get(po.id)).toMatchObject({ status: 'collected', version: 3 });
    expect(await pushOutbox(b, t, 'T1')).toEqual({ pushed: 2, problems: 0, stoppedBy: 'done' });
    expect((await server.query('select status, version from preorders')).rows).toEqual([{ status: 'collected', version: 3 }]);
  });

  it('item 15: an older snapshot never replaces a newer local pre-order', async () => {
    const { a, aina, device } = await original(server);
    const po = await preorder(a, aina);
    const file = await exportBackup(a); // the create (version 1) is queued
    await pushOutbox(a, pgliteTransport(server, device), 'T1');
    await setPreorderStatus(a, { staffId: aina, preorderId: po.id, to: 'ready', expectedVersion: 1 });
    await pushOutbox(a, pgliteTransport(server, device), 'T1');
    await importBackup(a, file);
    expect(await a.db.preorders.get(po.id)).toMatchObject({ status: 'ready', version: 2 });
  });

  it('item 16 / 21: a shift-close row for a shift already pushed is restored closed, and pushes', async () => {
    const { a, aina, device } = await original(server);
    const shift = (await getOpenShift(a))!;
    await closeShift(a, aina, 10_000);
    const file = await exportBackup(a);
    expect(file.shifts.map((s) => [s.id, s.closedAt !== null, s.version])).toEqual([[shift.id, true, 2]]);

    const b = fresh();
    await seedDemo(b);
    expect(await importBackup(b, file)).toEqual({ imported: 5, skipped: 0 });
    expect(await b.db.shifts.get(shift.id)).toMatchObject({ closedBy: aina, countedCashSen: 10_000, version: 2 });
    expect(await getOpenShift(b)).toBeNull();
    expect(await pushOutbox(b, pgliteTransport(server, device), 'T1')).toEqual({ pushed: 5, problems: 0, stoppedBy: 'done' });
    expect((await server.query('select counted_cash_sen, version from shifts')).rows).toEqual([{ counted_cash_sen: 10_000, version: 2 }]);
  });

  it('item 16: the open shift comes along as a current row, without being queued', async () => {
    const { a } = await original(server);
    const shift = (await getOpenShift(a))!;
    const file = await exportBackup(a);
    expect(file.shifts).toEqual([shift]);
    const b = fresh();
    await seedDemo(b);
    expect(await importBackup(b, file)).toEqual({ imported: 4, skipped: 0 });
    expect(await getOpenShift(b)).toEqual(shift);
    expect((await b.db.outbox.toArray()).some((r) => r.kind === 'shift')).toBe(false);
  });

  it('item 16: an open shift in the file never reopens a closed local one, or adds a second open shift', async () => {
    const { a, aina } = await original(server);
    const shift = (await getOpenShift(a))!;
    const file = await exportBackup(a);

    const b = fresh();
    await seedDemo(b);
    await b.db.shifts.put({
      ...shift,
      closedAt: '2026-11-20T10:00:00.000Z',
      closedBy: aina,
      countedCashSen: 1,
      expectedCashSen: 1,
      version: 2,
    });
    await importBackup(b, file);
    expect((await b.db.shifts.get(shift.id))!.closedAt).toBe('2026-11-20T10:00:00.000Z');

    const c = fresh();
    await seedDemo(c);
    await c.db.shifts.put({ ...shift, id: 'other-open' });
    await importBackup(c, file);
    expect(await c.db.shifts.get(shift.id)).toBeUndefined();
    expect((await getOpenShift(c))!.id).toBe('other-open');
  });

  it('item 17 / 21: refuses while this tablet has made sales the backup does not have', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    const b = fresh();
    const bAina = (await seedDemo(b)).staffIds[0]!;
    await openShift(b, bAina, 0);
    await sell(b, bAina, 'b-r1'); // T1-000001 again: it would clash with the backup's
    const refuse = async () => {
      const e = await importBackup(b, file).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as Error).message).toBe('Import the backup before making new sales');
    };
    await refuse(); // queued rows the file does not have
    await b.db.outbox.clear();
    await refuse(); // no queue, but a local sale not in the file with a receipt number the file used
    expect(await b.db.sales.count()).toBe(1);
    expect(await b.db.outbox.count()).toBe(0);
  });

  it('item 18: sync problems are restored, deduped and validated', async () => {
    const { a } = await original(server);
    const [first] = await a.db.outbox.orderBy('seq').toArray();
    await a.db.transaction('rw', a.db.outbox, a.db.syncProblems, async () => {
      await a.db.syncProblems.add({ row: first!, error: 'rejected: bad totals', at: a.now().toISOString() });
      await a.db.outbox.delete(first!.seq!);
    });
    const file = await exportBackup(a);
    expect(file.syncProblems).toHaveLength(1);

    const b = fresh();
    await seedDemo(b);
    expect(await importBackup(b, file)).toEqual({ imported: 3, skipped: 0 });
    await importBackup(b, file);
    const problems = await b.db.syncProblems.toArray();
    expect(problems.map((p) => [p.row.actionId, p.error])).toEqual([[first!.actionId, 'rejected: bad totals']]);
    // Its record comes back too, so the owner can retry it.
    expect(await b.db.sales.get(first!.recordId)).toBeDefined();

    const problem = file.syncProblems[0]!;
    for (const bad of [
      { ...file, syncProblems: [{ ...problem, row: { ...first!, payload: { kind: 'sale' } } }] },
      { ...file, syncProblems: [{ ...problem, error: 7 }] },
      { ...file, syncProblems: [{ ...problem, at: undefined }] },
    ]) {
      const c = fresh();
      await seedDemo(c);
      await expect(importBackup(c, bad)).rejects.toThrow('Not a bakery POS backup');
      expect(await c.db.syncProblems.count()).toBe(0);
    }
  });

  it('item 19 / 21: a malformed nested record is rejected and nothing is written', async () => {
    const { a } = await original(server);
    const file = await exportBackup(a);
    const sale = file.outbox.find((r) => r.kind === 'sale')!;
    const p = sale.payload as Extract<BackupFileV1['outbox'][number]['payload'], { kind: 'sale' }>;
    const withSale = (payload: object) => ({ ...file, outbox: [{ ...sale, payload: { ...p, ...payload } }] });
    const m0 = p.movements[0]!;
    const cases: [string, unknown][] = [
      ['fractional qty', withSale({ movements: [{ ...m0, qty: 1.5 }] })],
      ['string qty', withSale({ movements: [{ ...m0, qty: '1' }] })],
      ['unknown type', withSale({ movements: [{ ...m0, type: 'gift' }] })],
      ['no variant', withSale({ movements: [{ ...m0, variantId: '' }] })],
      ['fractional cost', withSale({ movements: [{ ...m0, unitCostSen: 1.2 }] })],
      ['bad movement date', withSale({ movements: [{ ...m0, createdAt: 'yesterday' }] })],
      ['numeric shift id', withSale({ sale: { ...p.sale, shiftId: 7 } })],
      ['unknown status', withSale({ sale: { ...p.sale, status: 'lost' } })],
      ['empty sale date', withSale({ sale: { ...p.sale, createdAt: '' } })],
      ['fractional line qty', withSale({ lines: [{ ...p.lines[0]!, qty: 0.5 }] })],
      ['negative float', { ...file, shifts: [{ ...file.shifts[0]!, openingFloatSen: -1 }] }],
      ['shifts not a list', { ...file, shifts: 'nope' }],
    ];
    for (const [what, bad] of cases) {
      const b = fresh();
      await seedDemo(b);
      const e = await importBackup(b, bad).catch((x: unknown) => x);
      expect((e as Error).message, what).toBe('Not a bakery POS backup');
      expect(await b.db.outbox.count()).toBe(0);
      expect(await b.db.stockMovements.count()).toBe(0);
    }
  });
});

describe('backupFileName', () => {
  it('uses device id and Malaysia time', () => {
    expect(backupFileName('T1', new Date('2026-11-20T16:05:00Z'))).toBe('tenzpos-backup-T1-20261121-0005.json');
  });
});
