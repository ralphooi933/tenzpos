import { describe, it, expect, vi } from 'vitest';
import Dexie from 'dexie';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { testDeps } from '../helpers';
import { seedDemo } from '../../../src/counter/db/seed';
import { hashPin } from '../../../src/counter/services/pin';
import { PosDb, SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, type Sale } from '../../../src/counter/db/schema';

function sale(id: string, requestId: string): Sale {
  return {
    id,
    requestId,
    receiptNo: 'T1-000001',
    shiftId: 's1',
    staffId: 'u1',
    createdAt: '2026-11-20T01:00:00Z',
    source: 'counter',
    preorderId: null,
    paymentMethod: 'cash',
    tenderedSen: null,
    changeSen: null,
    summary: {
      subtotalSen: 0,
      promotionDiscountSen: 0,
      voucherDiscountSen: 0,
      manualDiscountSen: 0,
      sstSen: 0,
      totalBeforeRoundingSen: 0,
      roundingAdjustmentSen: 0,
      totalSen: 0,
      appliedPromotionIds: [],
      cartPromotionId: null,
      voucherCode: null,
    },
    voucherProvisional: false,
    voucherStatus: 'none',
    manualDiscountReasons: [],
    status: 'completed',
  };
}

const AT = '2026-11-20T01:00:00.000Z';
const move = (id: string, type: string, qty: number, refId: string | null) => ({
  id,
  variantId: 'croissant',
  type,
  qty,
  unitCostSen: 150,
  createdAt: AT,
  staffId: 'u1',
  refId,
  supplierName: null,
  reason: null,
});
const saleLine = (id: string, saleId: string) => ({
  id,
  saleId,
  lineIndex: 0,
  lineId: 'l1',
  variantId: 'croissant',
  qty: 1,
  unitPriceSen: 450,
  unitCostSen: 150,
  itemName: 'Butter Croissant',
  variantName: 'Butter Croissant',
  manualDiscountReason: null,
});
const oldRow = (table: string, recordId: string) => ({ table, recordId, op: 'put', createdAt: AT });

/** A version 2 database (as Stage 2 shipped it), filled by `fill`, then closed. */
async function v2Database(fill: (db: Dexie) => Promise<void>): Promise<string> {
  const name = `v2-${Math.random().toString(36).slice(2)}`;
  const v2 = new Dexie(name, { indexedDB, IDBKeyRange });
  v2.version(2).stores(SCHEMA_V2);
  await fill(v2);
  v2.close();
  return name;
}

function legacySale(id: string, voucherCode: string | null = null): Record<string, unknown> {
  const s: Record<string, unknown> = { ...sale(id, `req-${id}`), voucherProvisional: true };
  delete s.voucherStatus;
  (s.summary as Sale['summary']).voucherCode = voucherCode;
  return s;
}

describe('upgrade to version 3', () => {
  it('turns record rows into one row per action, in seq order', async () => {
    const name = await v2Database(async (db) => {
      await db.table('sales').add(legacySale('S1', 'RM5OFF'));
      await db.table('saleLines').add(saleLine('L1', 'S1'));
      await db.table('stockMovements').add(move('M1', 'sale', -1, 'S1'));
      await db.table('refunds').add({
        id: 'R1', requestId: 'rq-R1', saleId: 'S1', shiftId: 's1', staffId: 'u1', approvedBy: 'o1', reason: 'x',
        method: 'cash', isVoid: false, lines: [], totalBeforeRoundingSen: 0, roundingAdjustmentSen: 0, totalSen: 0, createdAt: AT,
      });
      await db.table('stockMovements').add(move('M2', 'baked_in', 5, null));
      await db.table('shifts').add({ id: 'sh1', openedAt: AT, openedBy: 'u1', openingFloatSen: 0, closedAt: null, closedBy: null, countedCashSen: null, expectedCashSen: null });
      await db.table('outbox').bulkAdd([
        oldRow('sales', 'S1'),
        oldRow('saleLines', 'L1'),
        oldRow('stockMovements', 'M1'),
        oldRow('refunds', 'R1'),
        oldRow('variants', 'V1'),
        oldRow('stockMovements', 'M2'),
        oldRow('sales', 'S1'),
      ]);
    });
    const db = new PosDb(name, { indexedDB, IDBKeyRange });
    await db.open();
    expect(db.verno).toBe(14);
    const rows = await db.outbox.orderBy('seq').toArray();
    expect(rows.map((r) => [r.kind, r.recordId])).toEqual([
      ['sale', 'S1'],
      ['refund', 'R1'],
      ['stock', 'M2'],
    ]);
    expect(new Set(rows.map((r) => r.actionId)).size).toBe(3);
    const salePayload = rows[0]!.payload;
    if (salePayload.kind !== 'sale') throw new Error('expected a sale payload');
    expect(salePayload.lines.map((l) => l.id)).toEqual(['L1']);
    expect(salePayload.movements.map((m) => m.id)).toEqual(['M1']);
    expect(salePayload.sale.voucherStatus).toBe('provisional');
    expect((await db.sales.where('voucherStatus').equals('provisional').toArray()).map((s) => s.id)).toEqual(['S1']);
    expect((await db.sales.get('S1'))!.voucherStatus).toBe('provisional');
    expect((await db.shifts.get('sh1'))!.editedBy).toBeNull();
    db.close();
  });

  it('a child row whose parent row is missing still produces the parent action', async () => {
    const name = await v2Database(async (db) => {
      await db.table('sales').add(legacySale('S2'));
      await db.table('saleLines').add(saleLine('L2', 'S2'));
      await db.table('outbox').add(oldRow('saleLines', 'L2'));
    });
    const db = new PosDb(name, { indexedDB, IDBKeyRange });
    await db.open();
    const rows = await db.outbox.toArray();
    expect(rows.map((r) => [r.kind, r.recordId])).toEqual([['sale', 'S2']]);
    expect((await db.sales.get('S2'))!.voucherStatus).toBe('none');
    expect((await db.sales.get('S2'))!.voucherProvisional).toBe(false); // kept in step
    db.close();
  });

  it('drops, with a warning, an action whose root record is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const name = await v2Database(async (db) => {
        await db.table('outbox').add(oldRow('refunds', 'R-gone'));
      });
      const db = new PosDb(name, { indexedDB, IDBKeyRange });
      await db.open();
      expect(await db.outbox.count()).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('refund R-gone'));
      db.close();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('schema and seed', () => {
  it('seeds catalog, staff, settings and the RM5OFF voucher', async () => {
    const deps = testDeps();
    const { ownerId, staffIds } = await seedDemo(deps);
    expect(await deps.db.variants.count()).toBe(6);
    expect(await deps.db.categories.count()).toBe(3);
    expect(await deps.db.staff.count()).toBe(3);
    expect(staffIds).toHaveLength(2);
    expect((await deps.db.staff.get(ownerId))?.role).toBe('owner');
    expect((await deps.db.settings.get('settings'))?.deviceId).toBe('T1');
    expect((await deps.db.vouchers.get('v-rm5off'))?.code).toBe('RM5OFF');
  });

  it('rejects two sales with the same requestId', async () => {
    const deps = testDeps();
    await deps.db.sales.add(sale('a', 'r1'));
    await expect(deps.db.sales.add(sale('b', 'r1'))).rejects.toMatchObject({ name: 'ConstraintError' });
  });


  it('upgrades a version 1 database: rows are kept and requestId is unique on movements', async () => {
    const name = `migrate-${Math.random().toString(36).slice(2)}`;
    const v1 = new Dexie(name, { indexedDB, IDBKeyRange });
    v1.version(1).stores(SCHEMA_V1);
    const move = { variantId: 'croissant', type: 'baked_in', qty: 3, unitCostSen: 150, createdAt: '2026-11-20T01:00:00Z', staffId: 'u1', refId: null, supplierName: null, reason: null };
    await v1.table('stockMovements').add({ ...move, id: 'old' });
    await v1.table('cashMovements').add({ id: 'cm-old', shiftId: 's1', kind: 'cash_in', sen: 100, reason: 'x', staffId: 'u1', createdAt: move.createdAt });
    v1.close();

    const db = new PosDb(name, { indexedDB, IDBKeyRange });
    await db.open();
    expect(db.verno).toBe(14);
    expect(await db.stockMovements.get('old')).toMatchObject({ qty: 3 });
    expect(await db.cashMovements.get('cm-old')).toMatchObject({ sen: 100 });
    await db.stockMovements.add({ ...move, type: 'baked_in', id: 'a', requestId: 'r' });
    await expect(db.stockMovements.add({ ...move, type: 'baked_in', id: 'b', requestId: 'r' })).rejects.toMatchObject({ name: 'ConstraintError' });
    const cm = { shiftId: 's1', kind: 'cash_in' as const, sen: 100, reason: 'x', staffId: 'u1', createdAt: move.createdAt };
    await db.cashMovements.add({ ...cm, id: 'c1', requestId: 'q' });
    await expect(db.cashMovements.add({ ...cm, id: 'c2', requestId: 'q' })).rejects.toMatchObject({ name: 'ConstraintError' });
    db.close();
  });
  it('seed is idempotent', async () => {
    const deps = testDeps();
    const first = await seedDemo(deps);
    const second = await seedDemo(deps);
    expect(second).toEqual(first);
    expect(await deps.db.staff.count()).toBe(3);
  });

  it('seed uses the configured iterations; hashPin defaults to 100000', async () => {
    const deps = testDeps();
    const { ownerId } = await seedDemo(deps);
    expect((await deps.db.staff.get(ownerId))?.pin.iterations).toBe(1000);
    expect((await hashPin('123456')).iterations).toBe(100000);
  });
});

describe('upgrade to version 7 (campaign module)', () => {
  const old = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: id, rule: { type: 'percent_off', bp: 1000 }, scope: { kind: 'cart' },
    startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-12-01T00:00:00+08:00',
    daysOfWeek: null, startTime: null, endTime: null, active: true, ...over,
  });

  async function openAt6(name: string, fill: (v6: Dexie) => Promise<void>): Promise<PosDb> {
    const v6 = new Dexie(name, { indexedDB, IDBKeyRange });
    v6.version(1).stores(SCHEMA_V1);
    v6.version(2).stores(SCHEMA_V2);
    v6.version(3).stores(SCHEMA_V3);
    v6.version(4).stores({});
    v6.version(5).stores({ campaigns: 'id' });
    v6.version(6).stores({ itemAddons: 'id, itemId' });
    await fill(v6);
    v6.close();
    const db = new PosDb(name, { indexedDB, IDBKeyRange });
    await db.open();
    return db;
  }

  it('gives every old promotion its own campaign with the same schedule and switch', async () => {
    const name = `migrate-campaigns-${Math.random().toString(36).slice(2)}`;
    const db = await openAt6(name, async (v) => {
      await v.table('promotions').bulkAdd([
        old('p1'),
        old('p2', { active: false, daysOfWeek: [1], startTime: '17:00', endTime: '19:00', rule: { type: 'buy_x_get_y', buyQty: 2, freeQty: 1 }, scope: { kind: 'items', variantIds: ['a'], categoryIds: [] } }),
      ]);
    });
    expect(db.verno).toBe(14);
    expect(await db.promotions.get('p1')).toMatchObject({ campaignId: 'cmp-p1', discountType: 'bill_discount', displayOrder: 0, optionalSettings: {} });
    expect(await db.campaigns.get('cmp-p1')).toMatchObject({
      name: 'p1', active: true, isDraft: false, timeLimitationType: 'all_time', targetAudienceType: 'all',
      startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-12-01T00:00:00+08:00',
    });
    expect(await db.promotions.get('p2')).toMatchObject({
      discountType: 'bxgy_mixed', rule: { type: 'buy_x_get_y', buyQty: 2, getQty: 1, reward: { type: 'free' } },
    });
    expect(await db.campaigns.get('cmp-p2')).toMatchObject({
      active: false, timeLimitationType: 'custom', daysOfWeek: [1], startTime: '17:00', endTime: '19:00',
    });
    db.close();
  });

  it('keeps a promotion that covers its campaign in it, and narrows the rest into their own', async () => {
    const name = `migrate-campaigns-${Math.random().toString(36).slice(2)}`;
    const db = await openAt6(name, async (v) => {
      await v.table('campaigns').bulkAdd([
        { id: 'k1', name: 'Nov', startsAt: '2026-11-10T00:00:00+08:00', endsAt: '2026-11-20T00:00:00+08:00', daysOfWeek: null, startTime: null, endTime: null, active: true },
        { id: 'k2', name: 'Empty', startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-11-05T00:00:00+08:00', daysOfWeek: null, startTime: null, endTime: null, active: true },
      ]);
      await v.table('promotions').bulkAdd([
        old('in1', { campaignId: 'k1' }),
        old('in2', { campaignId: 'k2', startsAt: '2026-11-10T00:00:00+08:00' }),
        old('orphan', { campaignId: 'gone' }),
      ]);
    });
    expect(await db.campaigns.get('k1')).toMatchObject({ name: 'Nov', isDraft: false });
    // in1 ran at least as widely as k1 and was on, so (like the SQL migration) it stays in k1.
    expect(await db.campaigns.get('cmp-in1')).toBeUndefined();
    expect((await db.promotions.get('in1'))!.campaignId).toBe('k1');
    // in2 starts after k2 ends: its own campaign, off.
    expect((await db.campaigns.get('cmp-in2'))!.active).toBe(false);
    expect((await db.promotions.get('in2'))!.campaignId).toBe('cmp-in2');
    expect((await db.campaigns.get('cmp-orphan'))!.active).toBe(false);
    db.close();
  });

  it('leaves an empty database and already-new rows alone', async () => {
    const db = await openAt6(`migrate-campaigns-${Math.random().toString(36).slice(2)}`, async () => {});
    expect(await db.promotions.count()).toBe(0);
    expect(await db.campaigns.count()).toBe(0);
    db.close();
  });
});

describe('upgrade to version 11 (member phone privacy)', () => {
  it('deletes stored phone hashes and the salt, and keeps a full phone only while the create action waits', async () => {
    const name = `migrate-members-${Math.random().toString(36).slice(2)}`;
    const old = new Dexie(name, { indexedDB, IDBKeyRange });
    old.version(1).stores(SCHEMA_V1);
    old.version(2).stores(SCHEMA_V2);
    old.version(3).stores(SCHEMA_V3);
    old.version(4).stores({});
    old.version(5).stores({ campaigns: 'id' });
    old.version(6).stores({ itemAddons: 'id, itemId' });
    old.version(7).stores({});
    old.version(8).stores({ members: 'id, &phoneHash', memberTiers: 'id', loyaltySettings: 'id', memberTopups: 'id, &requestId, memberId' });
    old.version(9).stores({ roles: 'id' });
    old.version(10).stores({ paymentTypes: 'id' });
    const m = (id: string, extra: object) => ({ id, name: id, phoneMask: '012-***-6789', phoneHash: `h-${id}`, tierId: null, pointsBalance: 0, creditBalanceSen: 0, active: true, ...extra });
    await old.table('members').bulkAdd([m('synced', { phone: '+60123456789' }), m('waiting', { phone: '+60187654321' }), m('plain', {})]);
    await old.table('loyaltySettings').put({ id: 'loyalty', enabled: true, earnPointsPerRm: 1, redeemPointsPerRm: 100, minRedeemPoints: 100, expiryMonths: null, phoneSalt: 'salty' });
    await old.table('outbox').add({
      actionId: 'a1', kind: 'member', recordId: 'waiting', createdAt: '2026-11-20T01:00:00Z',
      payload: { kind: 'member', member: m('waiting', { phone: '+60187654321' }) },
    });
    old.close();

    const db = new PosDb(name, { indexedDB, IDBKeyRange });
    await db.open();
    expect(db.verno).toBe(14);
    const rows = await db.members.toArray();
    expect(JSON.stringify(rows)).not.toMatch(/phoneHash|h-synced|h-waiting|h-plain/);
    expect(rows.find((r) => r.id === 'synced')!.phone).toBeUndefined();
    expect(rows.find((r) => r.id === 'waiting')!.phone).toBe('+60187654321');
    expect(JSON.stringify(await db.loyaltySettings.toArray())).not.toMatch(/salt/i);
    const queued = (await db.outbox.toArray())[0]!;
    expect(JSON.stringify(queued)).not.toMatch(/phoneHash/);
    expect((queued.payload as { member: { phone: string } }).member.phone).toBe('+60187654321');
    db.close();
  });
});
