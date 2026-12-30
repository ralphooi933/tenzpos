import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { priceCart } from '../../../src/domain';
import {
  cancelPreorder,
  createPreorder,
  listPreorderConflicts,
  listPreorders,
  updatePreorder,
} from '../../../src/backoffice/services/preorders';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';

describe('pre-orders service', () => {
  let db: PGlite;
  let deps: BoDeps;
  let staffId: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    ({ deps, staffId } = await bootOwner(db));
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
        values ('v1', 'LOAF-1', 'i1', 'c1', 'Whole', 450, 200),
               ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 250, 100);
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, is_clearance, clearance_of_variant_id)
        values ('v1c', 'LOAF-1C', 'i1', 'c1', 'Whole (clearance)', 200, 200, true, 'v1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, active)
        values ('vx', 'LOAF-X', 'i1', 'c1', 'Archived', 450, 200, false);
    `);
  });

  const args = (over: Partial<Parameters<typeof createPreorder>[1]> = {}): Parameters<typeof createPreorder>[1] => ({
    staffId,
    customerName: 'Aisyah',
    phone: '0123',
    pickupAt: '2026-11-26T02:00:00.000Z',
    notes: 'No nuts',
    lines: [{ variantId: 'v1', qty: 2 }],
    paymentMethod: 'card',
    ...over,
  });
  const sale = async (id: string) => (await db.query<Record<string, unknown>>(`select * from sales where id = $1`, [id])).rows[0]!;

  describe('createPreorder', () => {
    it('prices 2 x a 450-sen variant paid by card at 900 and returns the receipt number', async () => {
      const r = await createPreorder(deps, args());
      expect(r.receiptNo).toBe('BO-000001');
      const [p] = (await db.query<Record<string, unknown>>(`select * from preorders where id = $1`, [r.preorderId])).rows;
      expect(p).toMatchObject({ status: 'open', version: 1, device_id: 'BO', customer_name: 'Aisyah' });
      expect(await sale(p!.sale_id as string)).toMatchObject({
        total_sen: 900, payment_method: 'card', tendered_sen: null, change_sen: null, device_id: 'BO', shift_id: null,
      });
      expect(p!.lines).toEqual([{ variant_id: 'v1', qty: 2, item_name: 'Loaf', variant_name: 'Whole', unit_cost_sen: 200 }]);
    });

    it('sends the discounted lines of an active promotion, matching priceCart', async () => {
      await db.exec(`
        insert into campaigns (id, name, starts_at, ends_at, active)
          values ('cmp1', '10% off', '2026-11-01T00:00:00Z', '2026-12-31T00:00:00Z', true);
        insert into promotions (id, campaign_id, name, discount_type, rule, scope)
          values ('pr1', 'cmp1', '10% off', 'item_discount', '{"type":"percent_off","bp":1000}',
                  '{"kind":"items","variantIds":["v1"],"categoryIds":[]}')`);
      const r = await createPreorder(deps, args());
      const priced = priceCart(
        { lines: [{ lineId: 'L1', variantId: 'v1', qty: 2, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'card' },
        {
          variants: { v1: { id: 'v1', sku: 'LOAF-1', itemId: 'i1', categoryId: 'c1', name: 'Whole', priceSen: 450, costSen: 200, lowStockThreshold: 0, isClearance: false, clearanceOfVariantId: null, active: true } },
          promotions: [makeCondition('pr1', { type: 'percent_off', bp: 1000 }, { kind: 'items', variantIds: ['v1'], categoryIds: [] }, { campaignId: 'cmp1', name: '10% off' })],
          campaigns: [makeCampaign({ id: 'cmp1', name: '10% off', startsAt: '2026-11-01T00:00:00Z', endsAt: '2026-12-31T00:00:00Z' })],
          vouchers: [],
          now: deps.now(),
          sst: { enabled: false, rateBp: 600 },
        },
      );
      expect(priced.promotionDiscountSen).toBe(90);
      const [p] = (await db.query<Record<string, unknown>>(`select sale_id from preorders where id = $1`, [r.preorderId])).rows;
      expect(await sale(p!.sale_id as string)).toMatchObject({
        total_sen: priced.totalSen, promotion_discount_sen: priced.promotionDiscountSen, subtotal_sen: priced.subtotalSen,
        applied_promotion_ids: priced.appliedPromotionIds,
      });
      const lines = (await db.query<Record<string, unknown>>(`select * from sale_lines where sale_id = $1`, [p!.sale_id])).rows;
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ net_sen: priced.lines[0]!.netSen, promotion_id: 'pr1', line_index: 0 });
    });

    it('adds SST from settings', async () => {
      await db.exec(`update settings set sst_enabled = true, sst_rate_bp = 600`);
      const r = await createPreorder(deps, args());
      const [p] = (await db.query<Record<string, unknown>>(`select sale_id from preorders where id = $1`, [r.preorderId])).rows;
      expect(await sale(p!.sale_id as string)).toMatchObject({ sst_sen: 54, total_before_rounding_sen: 954 });
    });

    it('refuses an archived variant and a clearance variant', async () => {
      await expect(createPreorder(deps, args({ lines: [{ variantId: 'vx', qty: 1 }] }))).rejects.toBeInstanceOf(ValidationError);
      await expect(createPreorder(deps, args({ lines: [{ variantId: 'v1c', qty: 1 }] }))).rejects.toThrow(/clearance/i);
      await expect(createPreorder(deps, args({ lines: [{ variantId: 'nope', qty: 1 }] }))).rejects.toBeInstanceOf(ValidationError);
      expect((await db.query(`select 1 from sales`)).rows).toHaveLength(0);
    });

    it('sets tendered and change for cash: tendered equals the rounded total, change 0', async () => {
      await db.exec(`update variants set price_sen = 451 where id = 'v1'`);
      const r = await createPreorder(deps, args({ paymentMethod: 'cash', lines: [{ variantId: 'v1', qty: 1 }] }));
      const [p] = (await db.query<Record<string, unknown>>(`select sale_id from preorders where id = $1`, [r.preorderId])).rows;
      expect(await sale(p!.sale_id as string)).toMatchObject({
        payment_method: 'cash', total_sen: 450, rounding_adjustment_sen: -1, tendered_sen: 450, change_sen: 0,
      });
    });

    it('validates the form fields before calling the server', async () => {
      await expect(createPreorder(deps, args({ customerName: ' ' }))).rejects.toThrow('A customer name is required');
      await expect(createPreorder(deps, args({ pickupAt: 'tomorrow' }))).rejects.toThrow(/pickup/i);
      await expect(createPreorder(deps, args({ pickupAt: '2026-11-26T10:10:00+08:00' }))).rejects.toThrow(/15, 30 or 45/);
      await expect(createPreorder(deps, args({ lines: [] }))).rejects.toThrow(/at least one item/i);
      await expect(createPreorder(deps, args({ lines: [{ variantId: 'v1', qty: 0 }] }))).rejects.toThrow(/quantity/i);
      await expect(createPreorder(deps, args({ lines: [{ variantId: 'v1', qty: 1.5 }] }))).rejects.toThrow(/quantity/i);
    });

    it('replays by request id without creating a second order', async () => {
      const a = await createPreorder(deps, args({ requestId: 'same' }));
      const b = await createPreorder(deps, args({ requestId: 'same' }));
      expect(b).toEqual({ ...a, savedAt: expect.any(String) });
      expect((await db.query(`select 1 from preorders`)).rows).toHaveLength(1);
    });
  });

  describe('listPreorders', () => {
    it('filters by MYT pickup date (inclusive) and status, ordered by pickup time', async () => {
      // 2026-11-25 23:30 MYT, 2026-11-26 00:30 MYT, 2026-11-27 10:00 MYT
      const a = await createPreorder(deps, args({ pickupAt: '2026-11-25T15:30:00.000Z', customerName: 'A' }));
      const b = await createPreorder(deps, args({ pickupAt: '2026-11-25T16:30:00.000Z', customerName: 'B' }));
      const c = await createPreorder(deps, args({ pickupAt: '2026-11-27T02:00:00.000Z', customerName: 'C' }));
      await updatePreorder(deps, c.preorderId, 1, { status: 'ready' });

      expect((await listPreorders(deps, {})).map((p) => p.id)).toEqual([a.preorderId, b.preorderId, c.preorderId]);
      expect((await listPreorders(deps, { from: '2026-11-26', to: '2026-11-26' })).map((p) => p.id)).toEqual([b.preorderId]);
      expect((await listPreorders(deps, { from: '2026-11-26' })).map((p) => p.id)).toEqual([b.preorderId, c.preorderId]);
      expect((await listPreorders(deps, { to: '2026-11-25' })).map((p) => p.id)).toEqual([a.preorderId]);
      expect((await listPreorders(deps, { status: ['ready'] })).map((p) => p.id)).toEqual([c.preorderId]);
    });

    it('maps rows into the PreorderRow shape', async () => {
      const r = await createPreorder(deps, args());
      const [row] = await listPreorders(deps, {});
      expect(row).toEqual({
        id: r.preorderId, customerName: 'Aisyah', phone: '0123', pickupAt: '2026-11-26T02:00:00.000Z', notes: 'No nuts',
        status: 'open', lines: [{ variantId: 'v1', qty: 2, itemName: 'Loaf', variantName: 'Whole', unitCostSen: 200 }],
        saleId: expect.any(String), dueSen: null, cancelReason: '', cancelledBy: null, cancelledAt: null,
        version: 1, deviceId: 'BO', createdAt: expect.any(String), updatedAt: expect.any(String),
        outletId: expect.any(String),
      });
    });
  });

  describe('updatePreorder', () => {
    it('edits, moves forward, and returns ok', async () => {
      const r = await createPreorder(deps, args());
      expect(await updatePreorder(deps, r.preorderId, 1, { notes: 'Gluten free', status: 'ready' })).toEqual({ status: 'ok' });
      expect((await listPreorders(deps, {}))[0]).toMatchObject({ notes: 'Gluten free', status: 'ready', version: 2 });
    });

    it('returns the conflict row for a stale version, so the caller can show it', async () => {
      const r = await createPreorder(deps, args());
      await updatePreorder(deps, r.preorderId, 1, { notes: 'First' });
      const res = await updatePreorder(deps, r.preorderId, 1, { notes: 'Second' });
      expect(res).toMatchObject({ status: 'conflict', server: { id: r.preorderId, notes: 'First', version: 2, customerName: 'Aisyah' } });
      expect((await listPreorders(deps, {}))[0]!.notes).toBe('First');
    });

    it('validates before calling the server, and trims', async () => {
      const r = await createPreorder(deps, args());
      await expect(updatePreorder(deps, r.preorderId, 1, { customerName: '  ' })).rejects.toBeInstanceOf(ValidationError);
      await expect(updatePreorder(deps, r.preorderId, 1, { pickupAt: 'soon' })).rejects.toBeInstanceOf(ValidationError);
      await expect(updatePreorder(deps, r.preorderId, 1, { pickupAt: '2026-11-26T10:20:00+08:00' })).rejects.toThrow(/15, 30 or 45/);
      await expect(updatePreorder(deps, r.preorderId, 1, {})).rejects.toBeInstanceOf(ValidationError);
      await updatePreorder(deps, r.preorderId, 1, { customerName: '  Siti  ' });
      expect((await listPreorders(deps, {}))[0]!.customerName).toBe('Siti');
    });

    it('turns a closed order into a readable error', async () => {
      const r = await createPreorder(deps, args());
      await updatePreorder(deps, r.preorderId, 1, { status: 'collected' });
      await expect(updatePreorder(deps, r.preorderId, 2, { notes: 'late' })).rejects.toThrow(/closed/i);
    });
  });

  it('createPreorder refuses an empty phone', async () => {
    await expect(createPreorder(deps, args({ phone: ' ' }))).rejects.toThrow('A phone number is required');
    expect((await db.query(`select 1 from preorders`)).rows).toEqual([]);
  });

  describe('cancelPreorder', () => {
    it('cancels and refunds by the chosen method', async () => {
      const r = await createPreorder(deps, args());
      expect(await cancelPreorder(deps, { id: r.preorderId, baseVersion: 1, staffId, reason: 'No show', method: 'card' })).toEqual({ status: 'ok' });
      expect((await listPreorders(deps, {}))[0]).toMatchObject({ status: 'cancelled', version: 2 });
      expect((await db.query(`select total_sen from refunds`)).rows).toEqual([{ total_sen: 900 }]);
    });

    it('needs no reason for an unpaid order', async () => {
      const r = await createPreorder(deps, args());
      await db.query(`update preorders set sale_id = null, frozen_lines = lines, due_sen = 900 where id = $1`, [r.preorderId]);
      expect(await cancelPreorder(deps, { id: r.preorderId, baseVersion: 1, staffId, reason: '  ' })).toEqual({ status: 'ok' });
      expect((await listPreorders(deps, {}))[0]).toMatchObject({ status: 'cancelled', version: 2 });
    });

    it('requires a reason, and returns the conflict row for a stale version', async () => {
      const r = await createPreorder(deps, args());
      await expect(cancelPreorder(deps, { id: r.preorderId, baseVersion: 1, staffId, reason: ' ', method: 'card' })).rejects.toThrow(/reason/i);
      await updatePreorder(deps, r.preorderId, 1, { notes: 'edited' });
      const res = await cancelPreorder(deps, { id: r.preorderId, baseVersion: 1, staffId, reason: 'x', method: 'card' });
      expect(res).toMatchObject({ status: 'conflict', server: { version: 2 } });
    });

    it('refuses a method the sale cannot be refunded by', async () => {
      const r = await createPreorder(deps, args());
      await expect(cancelPreorder(deps, { id: r.preorderId, baseVersion: 1, staffId, reason: 'x', method: 'tng' })).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe('listPreorderConflicts', () => {
    it('lists unresolved preorder_conflict flags by pre-order', async () => {
      const r = await createPreorder(deps, args());
      await db.query(`insert into owner_flags (kind, device_id, record_id, detail) values ('preorder_conflict', 'T1', $1, '{}'), ('voucher_conflict', 'T1', $1, '{}')`, [r.preorderId]);
      await db.query(`insert into owner_flags (kind, device_id, record_id, detail, resolved_at) values ('preorder_conflict', 'T1', $1, '{}', now())`, [r.preorderId]);
      expect(await listPreorderConflicts(deps)).toEqual([{ preorderId: r.preorderId, deviceId: 'T1', at: expect.any(String) }]);
    });
  });
});
