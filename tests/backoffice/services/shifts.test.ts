import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { editShift, listShifts, loadShiftReview } from '../../../src/backoffice/services/shifts';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';

const noon = (d: string) => `${d}T04:00:00Z`;

describe('shifts service', () => {
  let db: PGlite;
  let deps: BoDeps;
  let staffId: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ deps, staffId } = await bootOwner(db));
    await db.exec(`
      insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen, version)
        values ('sh1', 'T1', '2026-11-20T01:00:00Z', 'stf1', 10000, '2026-11-20T11:00:00Z', 'stf1', 10500, 10500, 2),
               ('sh2', 'T1', '2026-11-22T01:00:00Z', 'stf1', 5000, null, null, null, null, 1);
    `);
  });

  /** The worked example: float 10000 + cash sale 900 - cash refund 450 + in 200 - out 100 = 10550. */
  async function seedDrawer() {
    await seedSale(db, { id: 'a', at: noon('2026-11-20'), shiftId: 'sh1', lines: [{ qty: 2, netSen: 900 }], method: 'cash' });
    await seedSale(db, { id: 'card', at: noon('2026-11-20'), shiftId: 'sh1', method: 'card' }); // not cash: ignored
    await seedSale(db, { id: 'other', at: noon('2026-11-22'), shiftId: 'sh2', method: 'cash' }); // another shift: ignored
    await seedRefund(db, { id: 'r1', saleId: 'a', at: noon('2026-11-20'), lines: [{ qty: 1, netSen: 450, costSen: 200 }], method: 'cash', shiftId: 'sh1', approvedBy: staffId });
    await seedRefund(db, { id: 'r2', saleId: 'card', at: noon('2026-11-20'), lines: [{ qty: 1, netSen: 450, costSen: 200 }], method: 'card', shiftId: 'sh1', approvedBy: staffId }); // card refund: ignored
    await db.exec(`
      insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at) values
        ('c1', 'T1', 'sh1', 'cash_in', 200, 'float top up', 'stf1', '2026-11-20T05:00:00Z'),
        ('c2', 'T1', 'sh1', 'cash_out', 100, 'milk', 'stf1', '2026-11-20T06:00:00Z');
    `);
  }

  describe('listShifts', () => {
    it('lists shifts newest first, within a MYT day range', async () => {
      expect((await listShifts(deps, {})).map((s) => s.id)).toEqual(['sh2', 'sh1']);
      expect((await listShifts(deps, { from: '2026-11-21' })).map((s) => s.id)).toEqual(['sh2']);
      expect((await listShifts(deps, { to: '2026-11-20' })).map((s) => s.id)).toEqual(['sh1']);
      // sh1 opened 09:00 MYT on the 20th; a range of that one day includes it, the 21st does not.
      expect((await listShifts(deps, { from: '2026-11-20', to: '2026-11-20' })).map((s) => s.id)).toEqual(['sh1']);
      expect(await listShifts(deps, { from: '2026-11-21', to: '2026-11-21' })).toEqual([]);
    });

    it('maps a row, version included', async () => {
      const [, s1] = await listShifts(deps, {});
      expect(s1).toMatchObject({
        id: 'sh1', deviceId: 'T1', openedAt: '2026-11-20T01:00:00.000Z', closedAt: '2026-11-20T11:00:00.000Z',
        openingFloatSen: 10000, countedCashSen: 10500, expectedCashSen: 10500, version: 2, editedBy: null,
      });
    });

    it('rejects an unreal date', async () => {
      await expect(listShifts(deps, { from: '2026-02-30' })).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe('loadShiftReview', () => {
    it('recomputes expected cash from the events and shows a stored mismatch', async () => {
      await seedDrawer();
      const r = await loadShiftReview(deps, 'sh1');
      expect(r.recomputedExpectedSen).toBe(10550);
      expect(r.storedExpectedSen).toBe(10500);
      expect(r.storedMismatchSen).toBe(50);
      // Counted 10500 against the recomputed 10550 is 50 short.
      expect(r.differenceSen).toBe(-50);
      expect(r.open).toBe(false);
      expect(r.cashEvents.map((e) => [e.kind, e.sen]).sort()).toEqual(
        [['cash_in', 200], ['cash_out', 100], ['cash_refund', 450], ['cash_sale', 900]],
      );
    });

    it('counts a cash deposit taken and the excess given back with the bill', async () => {
      await seedDrawer();
      await db.exec(`
        insert into reservations (shop_id, id, outlet_id, name, party_size, at, device_id, created_at, created_by)
          select shop_id, 'res1', id, 'Aisyah', 4, now(), 'T1', now(), 'stf1' from outlets where is_default limit 1;
        insert into deposits (shop_id, id, reservation_id, outlet_id, sen, method, receipt_no, shift_id, device_id, taken_at, taken_by)
          select shop_id, 'd1', 'res1', outlet_id, 5000, 'cash', 'T1-D1', 'sh1', 'T1', now(), 'stf1' from reservations where id = 'res1';
        insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, staff_id, device_id, created_at)
          select shop_id, 'd1:' || k, 'd1', outlet_id, k, s, 'cash', 'sh1', 'stf1', 'T1', '2026-11-20T07:00:00Z'
          from reservations, (values ('taken', 5000), ('applied', 900), ('refunded', 4100)) v (k, s) where id = 'res1';
      `);
      const r = await loadShiftReview(deps, 'sh1');
      expect(r.recomputedExpectedSen).toBe(10550 + 5000 - 4100);
    });

    it('counts a voided cash sale and its void refund, and a cash pre-order payment', async () => {
      await seedSale(db, { id: 'v', at: noon('2026-11-20'), shiftId: 'sh1', status: 'voided', lines: [{ netSen: 450 }] });
      await seedRefund(db, { id: 'rv', saleId: 'v', at: noon('2026-11-20'), isVoid: true, lines: [{ qty: 1, netSen: 450, costSen: 200 }], shiftId: 'sh1', approvedBy: staffId });
      await seedSale(db, { id: 'p', at: noon('2026-11-20'), shiftId: 'sh1', source: 'preorder', lines: [{ netSen: 1000 }] });
      const r = await loadShiftReview(deps, 'sh1');
      expect(r.cashEvents.map((e) => e.kind).sort()).toEqual(['cash_preorder_payment', 'cash_refund', 'cash_sale']);
      expect(r.recomputedExpectedSen).toBe(10000 + 450 - 450 + 1000);
    });

    it('has no mismatch when the stored figure agrees, and no difference for an open shift', async () => {
      await db.exec(`update shifts set expected_cash_sen = 10000 where id = 'sh1'`);
      const closed = await loadShiftReview(deps, 'sh1');
      expect(closed.recomputedExpectedSen).toBe(10000);
      expect(closed.storedMismatchSen).toBe(0);
      expect(closed.differenceSen).toBe(500);
      const open = await loadShiftReview(deps, 'sh2');
      expect(open).toMatchObject({ open: true, storedExpectedSen: null, storedMismatchSen: null, differenceSen: null, recomputedExpectedSen: 5000 });
    });

    it('includes the edit history, oldest first', async () => {
      await editShift(deps, { shiftId: 'sh1', baseVersion: 2, staffId, reason: 'float was 100', openingFloatSen: 9000 });
      await editShift(deps, { shiftId: 'sh1', baseVersion: 3, staffId, reason: 'recount', countedCashSen: 9500 });
      const r = await loadShiftReview(deps, 'sh1');
      expect(r.edits.map((e) => [e.reason, e.source, e.oldFloatSen, e.newFloatSen, e.oldCountedSen, e.newCountedSen])).toEqual([
        ['float was 100', 'back_office', 10000, 9000, 10500, 10500],
        ['recount', 'back_office', 9000, 9000, 10500, 9500],
      ]);
      expect(r.shift.version).toBe(4);
    });

    it('rejects an unknown shift', async () => {
      await expect(loadShiftReview(deps, 'nope')).rejects.toThrow('Shift not found');
    });
  });

  describe('editShift', () => {
    it('edits the float of a closed shift and moves its stored expected cash', async () => {
      expect(await editShift(deps, { shiftId: 'sh1', baseVersion: 2, staffId, reason: 'float was 120', openingFloatSen: 12000 })).toEqual({ status: 'ok' });
      const r = await loadShiftReview(deps, 'sh1');
      expect(r.shift).toMatchObject({ openingFloatSen: 12000, expectedCashSen: 12500, version: 3, editedBy: staffId });
    });

    it('returns conflict with the server row on a stale version', async () => {
      const r = await editShift(deps, { shiftId: 'sh1', baseVersion: 1, staffId, reason: 'x', openingFloatSen: 1 });
      expect(r).toMatchObject({ status: 'conflict', server: { id: 'sh1', version: 2, openingFloatSen: 10000 } });
    });

    it('checks the input before calling the server', async () => {
      const base = { shiftId: 'sh1', baseVersion: 2, staffId, reason: 'why' };
      await expect(editShift(deps, { ...base, reason: '  ', openingFloatSen: 1 })).rejects.toThrow('Enter a reason');
      await expect(editShift(deps, { ...base, openingFloatSen: -1 })).rejects.toBeInstanceOf(ValidationError);
      await expect(editShift(deps, { ...base, countedCashSen: 1.5 })).rejects.toBeInstanceOf(ValidationError);
      await expect(editShift(deps, { ...base })).rejects.toThrow('Change the opening float or the counted cash');
      await expect(editShift(deps, { ...base, staffId: '', openingFloatSen: 1 })).rejects.toBeInstanceOf(ValidationError);
    });

    it('turns server rejections into readable messages', async () => {
      await expect(editShift(deps, { shiftId: 'sh2', baseVersion: 1, staffId, reason: 'why', countedCashSen: 5 })).rejects.toThrow('An open shift cannot be edited; wait until the tablet closes it');
      await expect(editShift(deps, { shiftId: 'sh1', baseVersion: 2, staffId: 'nobody', reason: 'why', openingFloatSen: 1 })).rejects.toThrow('That staff member is not an active owner');
      await expect(editShift(deps, { shiftId: 'sh1', baseVersion: 2, staffId, reason: 'why', openingFloatSen: 10000 })).rejects.toThrow('Nothing changed');
    });
  });
});
