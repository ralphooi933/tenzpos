import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { describeFlag, lastSyncedText, pickupDayHeading, loadDashboard, resolveFlag, type OwnerFlag } from '../../../src/backoffice/services/dashboard';
import type { DeviceRow } from '../../../src/backoffice/services/devices';
import type { BoDeps } from '../../../src/backoffice/deps';
import { addUser, sharedServer } from '../../server/harness';
import { bootOwner, NOW } from '../helpers';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';

// NOW is 2026-11-25T02:00:00Z: 10:00 on Wednesday 25 November in Malaysia.
const noon = (d: string) => `${d}T04:00:00Z`; // 12:00 MYT

describe('dashboard service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ deps } = await bootOwner(db));
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
        values ('v1', 'L-1', 'i1', 'c1', 'Whole', 450, 200, 3);
    `);
  });

  const preorder = (id: string, status: string, pickupAt: string) =>
    db.query(
      `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
       values ($1, 'T1', $1, '0', $3, $2, '[]', $4, 1, now(), now(), 'x')`,
      [id, status, pickupAt, `s-${id}`],
    );

  describe('flag names', () => {
    it('names the customer and the cashier on pre-order flags read from the server', async () => {
      await db.exec(`
        insert into staff (id, name, role, pin, active) values ('s-aina', 'Aina', 'staff', '{}'::jsonb, true);
      `);
      await preorder('PO-1', 'cancelled', '2026-11-26T02:00:00Z');
      await db.query(
        `insert into owner_flags (kind, device_id, record_id, detail) values
           ('collect_conflict', 'T1', 'PO-1', '{"order_id":"PO-1","sale_id":"x","prior_state":"collected"}'),
           ('unpaid_order_cancelled', 'T1', 'PO-1', '{"order":{"customer_name":"Todd","phone":"0123"},"cancelled_by":"s-aina","reason":"No show","due_sen":1200}')`,
      );
      const d = await loadDashboard(deps);
      const texts = d.flags.map(describeFlag);
      expect(texts).toContain('Order for PO-1 was paid at collection after it was already collected. Check for a double payment and refund if needed.');
      expect(texts).toContain('Aina cancelled the unpaid order for Todd (0123), RM 12.00: No show');
    });
  });

  describe('loadDashboard', () => {
    it('is empty and calm with no data at all', async () => {
      const d = await loadDashboard(deps);
      expect(d.profit).toEqual({ todaySen: 0, weekSen: 0, monthSen: 0 });
      expect(d.pickups).toEqual([]);
      expect(d.latestShift).toBeNull();
      expect(d.flags).toEqual([]);
      expect(d.devices).toEqual([]);
    });

    it('starts the week on Monday 23 November and the month on 1 November', async () => {
      for (const [id, day] of [
        ['m31', '2026-10-31'], ['m1', '2026-11-01'], ['sun', '2026-11-22'], ['mon', '2026-11-23'], ['tue', '2026-11-24'], ['wed', '2026-11-25'],
      ] as const) {
        await seedSale(db, { id, at: noon(day) }); // each is profit 250
      }
      const d = await loadDashboard(deps);
      expect(d.profit).toEqual({ todaySen: 250, weekSen: 750, monthSen: 1250 });
    });

    it('takes refunds out of profit on the day they are made', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-23') });
      await seedRefund(db, { id: 'r', saleId: 'a', at: noon('2026-11-25'), approvedBy: 'staff-owner', lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      const d = await loadDashboard(deps);
      expect(d.profit).toEqual({ todaySen: -250, weekSen: 0, monthSen: 0 });
    });

    it('lists paid or ready pick-ups from today to six days on, by MYT date, soonest first', async () => {
      await preorder('before', 'open', '2026-11-24T15:59:59Z'); // 23:59:59 on the 24th
      await preorder('first', 'open', '2026-11-24T16:00:00Z'); // 00:00 on the 25th
      await preorder('ready', 'ready', '2026-11-26T03:00:00Z');
      await preorder('last', 'open', '2026-12-01T15:59:59Z'); // 23:59:59 on 1 December
      await preorder('after', 'open', '2026-12-01T16:00:00Z'); // 00:00 on 2 December
      await preorder('done', 'collected', '2026-11-26T03:00:00Z');
      await preorder('gone', 'cancelled', '2026-11-26T04:00:00Z');
      const { pickups } = await loadDashboard(deps);
      expect(pickups.map((p) => p.id)).toEqual(['first', 'ready', 'last']);
      expect(pickups[1]).toMatchObject({ status: 'ready', customerName: 'ready' });
    });

    it('splits stock into low (by available) and negative, and ignores inactive variants', async () => {
      await db.exec(`
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
          values ('v2', 'L-2', 'i1', 'c1', 'Plenty', 450, 200, 3), ('v3', 'L-3', 'i1', 'c1', 'Owed', 450, 200, 3);
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold, active)
          values ('v4', 'L-4', 'i1', 'c1', 'Retired', 450, 200, 3, false);
        insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values
          ('m1', 'T1', 'v1', 'supplier_in', 6, now(), 'x'),
          ('m2', 'T1', 'v2', 'supplier_in', 50, now(), 'x'),
          ('m3', 'T1', 'v3', 'sale', -2, now(), 'x');
        insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
          values ('p1', 'T1', 'A', '0', now(), 'open', '[{"variant_id":"v1","qty":3,"item_name":"L","variant_name":"W"}]', 's1', 1, now(), now(), 'x');
      `);
      const d = await loadDashboard(deps);
      // v1: on hand 6, reserved 3, threshold 3: available 3 is low.
      expect(d.lowStock.map((r) => r.variantId)).toEqual(['v1']);
      expect(d.lowStock[0]).toMatchObject({ onHand: 6, reserved: 3, available: 3, threshold: 3 });
      expect(d.negativeStock.map((r) => r.variantId)).toEqual(['v3']);
    });

    it('shows the latest shift with its cash in and out', async () => {
      await db.exec(`
        insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
          values ('old', 'T1', '2026-11-23T00:00:00Z', 'x', 5000, '2026-11-23T10:00:00Z', 'x', 9000, 9000),
                 ('new', 'T1', '2026-11-24T00:00:00Z', 'x', 10000, '2026-11-24T10:00:00Z', 'x', 15800, 16000);
        insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at) values
          ('c1', 'T1', 'new', 'cash_in', 3000, 'float top-up', 'x', '2026-11-24T02:00:00Z'),
          ('c2', 'T1', 'new', 'cash_out', 500, 'milk', 'x', '2026-11-24T03:00:00Z'),
          ('c3', 'T1', 'new', 'cash_out', 250, 'ice', 'x', '2026-11-24T04:00:00Z'),
          ('c4', 'T1', 'old', 'cash_out', 999, 'not this shift', 'x', '2026-11-23T04:00:00Z');
      `);
      const { latestShift } = await loadDashboard(deps);
      expect(latestShift).toMatchObject({ cashInSen: 3000, cashOutSen: 750 });
      expect(latestShift!.shift).toMatchObject({
        id: 'new', deviceId: 'T1', openingFloatSen: 10000, countedCashSen: 15800, expectedCashSen: 16000,
      });
      expect(latestShift!.shift.closedAt).toBe('2026-11-24T10:00:00.000Z');
    });

    it('shows an open shift with nothing counted yet', async () => {
      await db.exec(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('s', 'T1', '2026-11-25T00:00:00Z', 'x', 10000)`);
      const { latestShift } = await loadDashboard(deps);
      expect(latestShift!.shift).toMatchObject({ id: 's', closedAt: null, countedCashSen: null, expectedCashSen: null });
      expect(latestShift).toMatchObject({ cashInSen: 0, cashOutSen: 0 });
    });

    it('lists unresolved flags newest first, and resolveFlag removes one', async () => {
      await db.exec(`
        insert into owner_flags (kind, device_id, record_id, detail, created_at) values
          ('auto_closed_shift', 'T1', 'sh1', '{"new_shift_id":"sh2"}', '2026-11-24T01:00:00Z'),
          ('voucher_conflict', 'T2', 's9', '{"voucher_code":"HELLO","receipt_no":"T2-000009"}', '2026-11-25T01:00:00Z'),
          ('shift_conflict', 'T1', 'sh0', '{}', '2026-11-20T01:00:00Z');
        update owner_flags set resolved_at = now() where kind = 'shift_conflict';
      `);
      const before = await loadDashboard(deps);
      expect(before.flags.map((f) => f.kind)).toEqual(['voucher_conflict', 'auto_closed_shift']);
      expect(before.flags[1]).toMatchObject({ deviceId: 'T1', recordId: 'sh1', detail: { new_shift_id: 'sh2' } });
      await resolveFlag(deps, before.flags[1]!.id);
      const after = await loadDashboard(deps);
      expect(after.flags.map((f) => f.kind)).toEqual(['voucher_conflict']);
      const stored = await db.query<{ resolved_at: string | null }>(`select resolved_at from owner_flags where id = $1`, [before.flags[1]!.id]);
      expect(new Date(stored.rows[0]!.resolved_at!).toISOString()).toBe(NOW.toISOString());
    });

    it('resolving a flag twice, or one that is not there, does nothing', async () => {
      await db.exec(`insert into owner_flags (kind, device_id, record_id) values ('auto_closed_shift', 'T1', 'sh1')`);
      const [f] = (await loadDashboard(deps)).flags;
      await resolveFlag(deps, f!.id);
      await resolveFlag(deps, f!.id);
      await resolveFlag(deps, 99999);
      expect((await loadDashboard(deps)).flags).toEqual([]);
    });

    it('lists the devices', async () => {
      await addUser(db, 'device', 'T1');
      const d = await loadDashboard(deps);
      expect(d.devices).toHaveLength(1);
      expect(d.devices![0]).toMatchObject({ deviceId: 'T1', reportedAt: null });
    });
  });

  describe('lastSyncedText', () => {
    const device = (over: Partial<DeviceRow> = {}): DeviceRow => ({
      userId: 'u', email: null, deviceId: 'T1', revokedAt: null, reportedAt: null, pendingActions: null, problems: null, appVersion: null, ...over,
    });
    const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

    it('says never for a tablet that has not reported', () => {
      expect(lastSyncedText(device(), NOW)).toBe('Never reported');
    });
    it('gives a fresh clean report in minutes', () => {
      expect(lastSyncedText(device({ reportedAt: ago(5 * 60_000), pendingActions: 0, problems: 0 }), NOW)).toBe('Synced 5 min ago, nothing waiting');
    });
    it('gives a stale report in hours with what is waiting', () => {
      expect(lastSyncedText(device({ reportedAt: ago(2 * 3600_000), pendingActions: 3, problems: 0 }), NOW)).toBe('Synced 2 h ago, 3 waiting');
    });
    it('says just now under a minute, and for a clock slightly ahead', () => {
      expect(lastSyncedText(device({ reportedAt: ago(20_000), pendingActions: 0, problems: 0 }), NOW)).toBe('Synced just now, nothing waiting');
      expect(lastSyncedText(device({ reportedAt: ago(-90_000), pendingActions: 0, problems: 0 }), NOW)).toBe('Synced just now, nothing waiting');
    });
    it('uses days from 48 hours', () => {
      expect(lastSyncedText(device({ reportedAt: ago(3 * 24 * 3600_000), pendingActions: 0, problems: 0 }), NOW)).toBe('Synced 3 days ago, nothing waiting');
    });
    it('mentions problems', () => {
      expect(lastSyncedText(device({ reportedAt: ago(60_000), pendingActions: 0, problems: 2 }), NOW)).toBe('Synced 1 min ago, 2 with problems');
      expect(lastSyncedText(device({ reportedAt: ago(60_000), pendingActions: 1, problems: 2 }), NOW)).toBe('Synced 1 min ago, 1 waiting, 2 with problems');
    });
    it('copes with an unreadable time', () => {
      expect(lastSyncedText(device({ reportedAt: 'garbage', pendingActions: 0, problems: 0 }), NOW)).toBe('Never reported');
    });
  });

  describe('describeFlag', () => {
    const flag = (kind: string, detail: Record<string, unknown> = {}): OwnerFlag => ({
      id: 1, kind, deviceId: 'T1', recordId: 'rec1', detail, createdAt: '2026-11-25T01:00:00.000Z',
    });

    it.each([
      ['auto_closed_shift', {}, /shift rec1.*T1.*closed automatically/i],
      ['shift_conflict', {}, /T1.*shift rec1.*server/i],
      ['preorder_conflict', {}, /pre-order rec1.*T1/i],
      ['refund_after_purge', { action: 'refund' }, /T1.*refund.*sale rec1.*deleted history/i],
      ['voucher_conflict', { voucher_code: 'HELLO', receipt_no: 'T1-000009' }, /HELLO.*T1-000009/],
      ['markdown_over_on_hand', { variant_id: 'v1', qty: 5, on_hand: 2 }, /5.*v1.*2/],
      [
        'unpaid_order_cancelled',
        { cancelled_by_name: 'Aina', customer_name: 'Todd', phone: '0123', due_sen: 1200, reason: 'No show' },
        /^Aina cancelled the unpaid order for Todd \(0123\), RM 12\.00: No show$/,
      ],
      [
        'collect_conflict',
        { customer_name: 'Todd', prior_state: 'cancelled' },
        /^Order for Todd was paid at collection after it was already cancelled\. Check for a double payment and refund if needed\.$/,
      ],
      [
        'collect_conflict',
        { customer_name: 'Todd', prior_state: 'collected' },
        /^Order for Todd was paid at collection after it was already collected\./,
      ],
      ['sale_review', { flags: ['price_differs', 'payment_type_inactive'], receipt_no: 'T1-000009' }, /T1-000009.*kept.*price differs from the catalog; payment type was switched off.*Needs review/],
      ['shift_open_orders', {}, /closed while tables were still unpaid/],
      ['topup_payment_type_inactive', {}, /top-up.*switched off.*kept/],
    ])('describes %s in words', (kind, detail, re) => {
      expect(describeFlag(flag(kind, detail))).toMatch(re);
    });

    it('survives missing detail fields without printing undefined or NaN', () => {
      for (const kind of ['voucher_conflict', 'markdown_over_on_hand', 'auto_closed_shift', 'refund_after_purge', 'unpaid_order_cancelled', 'collect_conflict', 'sale_review']) {
        expect(describeFlag(flag(kind, {}))).not.toMatch(/undefined|NaN|null/);
      }
    });

    it('has a generic text for a kind it does not know', () => {
      const t = describeFlag(flag('something_new'));
      expect(t).toContain('something_new');
      expect(t).toContain('T1');
    });
  });
});

describe('pickupDayHeading', () => {
  it('gives the weekday and date, with Today and Tomorrow prefixes', () => {
    expect(pickupDayHeading('2026-12-04', '2026-12-01')).toBe('Friday, 04/12/2026');
    expect(pickupDayHeading('2026-12-03', '2026-12-03')).toBe('Today · Thursday, 03/12/2026');
    expect(pickupDayHeading('2026-12-04', '2026-12-03')).toBe('Tomorrow · Friday, 04/12/2026');
    expect(pickupDayHeading('2026-12-01', '2026-11-30')).toBe('Tomorrow · Tuesday, 01/12/2026');
  });
});
