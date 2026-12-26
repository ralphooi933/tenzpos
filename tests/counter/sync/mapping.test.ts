import { describe, expect, it } from 'vitest';
import type { Variant } from '../../../src/domain';
import type { Preorder, Sale, SaleLine, StockMovementRecord } from '../../../src/counter/db/schema';
import { fromServerRow, toServer, toSnake } from '../../../src/counter/sync/mapping';

const T0 = '2026-11-21T03:00:00.000Z';

const sale: Sale = {
  id: 's1',
  requestId: 'req1',
  receiptNo: 'T1-000001',
  shiftId: 'sh1',
  staffId: 'stf1',
  createdAt: T0,
  source: 'counter',
  preorderId: null,
  paymentMethod: 'cash',
  tenderedSen: 1000,
  changeSen: 600,
  paymentRef: 'AUTH 77',
  summary: {
    subtotalSen: 900,
    promotionDiscountSen: 0,
    voucherDiscountSen: 500,
    manualDiscountSen: 0,
    sstSen: 0,
    totalBeforeRoundingSen: 400,
    roundingAdjustmentSen: 0,
    totalSen: 400,
    appliedPromotionIds: [],
    cartPromotionId: null,
    voucherCode: 'RM5OFF',
  },
  voucherProvisional: true,
  voucherStatus: 'provisional',
  manualDiscountReasons: [],
  status: 'completed',
};

const line: SaleLine = {
  id: 'sl1',
  saleId: 's1',
  lineIndex: 0,
  itemName: 'Butter Croissant',
  variantName: 'Butter Croissant',
  manualDiscountReason: null,
  lineId: 'l1',
  variantId: 'croissant',
  qty: 2,
  unitPriceSen: 450,
  unitCostSen: 150,
  grossSen: 900,
  promotionId: null,
  promotionDiscountSen: 0,
  manualDiscountSen: 0,
  cartDiscountSen: 500,
  netSen: 400,
  sstRateBp: 0,
  sstSen: 0,
};

const movement: StockMovementRecord = {
  id: 'm1',
  variantId: 'croissant',
  type: 'sale',
  qty: -2,
  unitCostSen: 150,
  createdAt: T0,
  staffId: 'stf1',
  refId: 's1',
  supplierName: null,
  reason: null,
};

const isSnake = (k: string) => /^[a-z][a-z0-9_]*$/.test(k);
const keys = (o: unknown) => Object.keys(o as object).sort();

const MOVEMENT_KEYS = [
  'created_at', 'device_id', 'id', 'qty', 'reason', 'ref_id', 'request_id', 'staff_id', 'supplier_name', 'type',
  'unit_cost_sen', 'variant_id',
];

describe('sync mapping', () => {
  it('maps a full sale action to an all-snake_case payload with the summary flattened', () => {
    const { rpc, payload } = toServer({ kind: 'sale', sale, lines: [line], movements: [movement] }, 'T1');
    expect(rpc).toBe('sync_push_sale');
    expect(Object.keys(payload).sort()).toEqual(['lines', 'movements', 'sale']);
    const s = payload.sale as Record<string, unknown>;
    const l = (payload.lines as Record<string, unknown>[])[0]!;
    const m = (payload.movements as Record<string, unknown>[])[0]!;
    for (const obj of [s, l, m]) for (const k of Object.keys(obj)) expect(isSnake(k), k).toBe(true);
    expect(s.total_sen).toBe(400);
    expect(s.total_before_rounding_sen).toBe(400);
    expect(s.voucher_code).toBe('RM5OFF');
    expect(s.applied_promotion_ids).toEqual([]);
    expect(s.device_id).toBe('T1');
    expect(s.payment_ref).toBe('AUTH 77');
    expect(s).not.toHaveProperty('summary');
    expect(s).not.toHaveProperty('voucher_provisional');
    expect(l).toMatchObject({ device_id: 'T1', sale_id: 's1', line_index: 0, sst_rate_bp: 0, unit_price_sen: 450 });
    expect(m).toMatchObject({ device_id: 'T1', variant_id: 'croissant', ref_id: 's1', request_id: null });
    // Exactly the columns the server reads (events.sql header), nothing more or less.
    expect(keys(s)).toEqual([
      'applied_promotion_ids', 'cart_promotion_id', 'change_sen', 'created_at', 'device_id', 'id',
      'manual_discount_reasons', 'manual_discount_sen', 'payment_method', 'payment_ref', 'preorder_id', 'promotion_discount_sen',
      'receipt_no', 'request_id', 'rounding_adjustment_sen', 'shift_id', 'source', 'sst_sen', 'staff_id', 'status',
      'subtotal_sen', 'tendered_sen', 'total_before_rounding_sen', 'total_sen', 'voucher_code',
      'voucher_discount_sen', 'voucher_status',
    ]);
    expect(keys(l)).toEqual([
      'cart_discount_sen', 'device_id', 'gross_sen', 'id', 'item_name', 'line_id', 'line_index',
      'manual_discount_reason', 'manual_discount_sen', 'net_sen', 'promotion_discount_sen', 'promotion_id', 'qty',
      'sale_id', 'sst_rate_bp', 'sst_sen', 'unit_cost_sen', 'unit_price_sen', 'variant_id', 'variant_name',
    ]);
    expect(keys(m)).toEqual(MOVEMENT_KEYS);
  });

  it('sends the add-ons snapshot of a line as an addons array, unchanged inside', () => {
    const addons = [{ addonId: 'milk', name: 'Milk', priceSen: 100 }];
    const { payload } = toServer({ kind: 'sale', sale, lines: [{ ...line, addons }], movements: [movement] }, 'T1');
    const l = (payload.lines as Record<string, unknown>[])[0]!;
    expect(l.addons).toEqual(addons);
    expect(keys(l)).toContain('addons');
  });

  it('maps a refund to refund and refund_lines, without refund.lines', () => {
    const { rpc, payload } = toServer(
      {
        kind: 'refund',
        refund: {
          id: 'rf1',
          requestId: 'rq',
          saleId: 's1',
          shiftId: 'sh1',
          staffId: 'stf1',
          approvedBy: 'own',
          reason: 'stale',
          method: 'cash',
          isVoid: false,
          lines: [{ saleLineId: 'sl1', qty: 1, netSen: 200, sstSen: 0, costSen: 150, restock: true }],
          totalBeforeRoundingSen: 200,
          roundingAdjustmentSen: 0,
          totalSen: 200,
          createdAt: T0,
        },
        movements: [],
      },
      'T1',
    );
    expect(rpc).toBe('sync_push_refund');
    expect(payload.refund).toMatchObject({ id: 'rf1', is_void: false, approved_by: 'own', device_id: 'T1' });
    expect(payload.refund).not.toHaveProperty('lines');
    expect(keys(payload)).toEqual(['movements', 'refund', 'refund_lines']);
    expect(keys(payload.refund)).toEqual([
      'approved_by', 'created_at', 'device_id', 'id', 'is_void', 'method', 'reason', 'request_id', 'rounding_adjustment_sen',
      'sale_id', 'shift_id', 'staff_id', 'total_before_rounding_sen', 'total_sen',
    ]);
    expect(payload.refund_lines).toEqual([
      { device_id: 'T1', sale_line_id: 'sl1', qty: 1, net_sen: 200, sst_sen: 0, cost_sen: 150, restock: true },
    ]);
  });

  it('maps the other kinds to their RPCs', () => {
    expect(
      toServer(
        {
          kind: 'cash',
          movement: { id: 'c1', shiftId: 'sh1', kind: 'cash_in', sen: 100, reason: 'x', staffId: 's', createdAt: T0 },
        },
        'T1',
      ),
    ).toEqual({
      rpc: 'sync_push_cash',
      payload: {
        movement: {
          id: 'c1', device_id: 'T1', request_id: null, shift_id: 'sh1', kind: 'cash_in', sen: 100,
          reason: 'x', staff_id: 's', created_at: T0,
        },
      },
    });
    const stock = toServer({ kind: 'stock', movements: [movement] }, 'T1');
    expect(stock.rpc).toBe('sync_push_stock');
    expect(keys(stock.payload)).toEqual(['movements']);
    expect(keys((stock.payload.movements as unknown[])[0])).toEqual(MOVEMENT_KEYS);
    const shift = toServer(
      {
        kind: 'shift',
        shift: {
          id: 'sh1', openedAt: T0, openedBy: 's', openingFloatSen: 0, closedAt: null, closedBy: null,
          countedCashSen: null, expectedCashSen: null, editedBy: null,
        },
      },
      'T1',
    );
    // A shift snapshot queued before versions existed: no version, so no base (the server applies
    // it only while its shift is open).
    expect(shift).toEqual({
      rpc: 'sync_push_shift',
      payload: {
        shift: {
          id: 'sh1', device_id: 'T1', opened_at: T0, opened_by: 's', opening_float_sen: 0, closed_at: null,
          closed_by: null, counted_cash_sen: null, expected_cash_sen: null, edited_by: null,
        },
        base_version: null,
      },
    });
  });

  it('sends a versioned shift with the version it was built from', () => {
    const base = {
      id: 'sh1', openedAt: T0, openedBy: 's', openingFloatSen: 0, closedAt: null, closedBy: null,
      countedCashSen: null, expectedCashSen: null, editedBy: null,
    };
    const open = toServer({ kind: 'shift', shift: { ...base, version: 1 } }, 'T1').payload;
    expect(open.base_version).toBe(0);
    const closed = toServer({ kind: 'shift', shift: { ...base, closedAt: T0, version: 2 } }, 'T1').payload;
    expect(closed.base_version).toBe(1);
    expect(keys(closed)).toEqual(['base_version', 'shift']);
    expect(keys(closed.shift)).toEqual([
      'closed_at', 'closed_by', 'counted_cash_sen', 'device_id', 'edited_by', 'expected_cash_sen', 'id', 'opened_at',
      'opened_by', 'opening_float_sen', 'version',
    ]);
  });

  it('round-trips a pre-order, with snake_case line keys on the wire', () => {
    const p: Preorder = {
      id: 'p1', customerName: 'Mei', phone: '012', pickupAt: T0, notes: '', status: 'open',
      lines: [{ variantId: 'cake6', qty: 1, itemName: 'Cake', variantName: 'Cake 6"' }],
      saleId: 's1', frozenLines: null, dueSen: null, cancelReason: '', cancelledBy: null, cancelledAt: null,
      version: 1, createdAt: T0, updatedAt: T0, staffId: 'stf1',
    };
    const { rpc, payload } = toServer({ kind: 'preorder', preorder: p, movements: [] }, 'T1');
    expect(rpc).toBe('sync_push_preorder');
    const wire = payload.preorder as Record<string, unknown>;
    expect(wire.lines).toEqual([{ variant_id: 'cake6', qty: 1, item_name: 'Cake', variant_name: 'Cake 6"' }]);
    expect(keys(payload)).toEqual(['movements', 'preorder']);
    expect(keys(wire)).toEqual([
      'cancel_reason', 'cancelled_at', 'cancelled_by', 'created_at', 'customer_name', 'device_id', 'due_sen',
      'frozen_lines', 'id', 'lines', 'notes', 'phone', 'pickup_at', 'sale_id', 'staff_id', 'status', 'updated_at',
      'version',
    ]);
    // As Postgres returns it: device_id present, timestamptz in its text form.
    const server = { ...wire, pickup_at: '2026-11-21 11:00:00+08', created_at: '2026-11-21T03:00:00+00:00', updated_at: T0 };
    expect(fromServerRow('preorders', server)).toEqual(p);
  });

  it('fromServerRow(stock_movements) camel-cases the row, drops deviceId and normalises createdAt', () => {
    const server = {
      id: 'adj1', device_id: 'BO', variant_id: 'muffin', type: 'adjustment', qty: -3, unit_cost_sen: null,
      created_at: '2026-11-25 10:00:00+08', request_id: 'req-1', staff_id: 'own1', ref_id: null, supplier_name: null,
      reason: 'Count',
    };
    expect(fromServerRow('stock_movements', server)).toEqual({
      id: 'adj1', variantId: 'muffin', type: 'adjustment', qty: -3, unitCostSen: null,
      createdAt: '2026-11-25T02:00:00.000Z', requestId: 'req-1', staffId: 'own1', refId: null, supplierName: null,
      reason: 'Count',
    });
  });

  it('fromServerRow(stock_movements) leaves requestId off when the server has none', () => {
    const out = fromServerRow('stock_movements', {
      id: 'a', device_id: 'BO', variant_id: 'v', type: 'adjustment', qty: 1, unit_cost_sen: null,
      created_at: '2026-11-25T02:00:00+00:00', request_id: null, staff_id: 's', ref_id: null, supplier_name: null, reason: 'x',
    }) as Record<string, unknown>;
    expect('requestId' in out).toBe(false);
  });

  it('fromServerRow(variants, toSnake(v)) gives back v', () => {
    const v: Variant = {
      id: 'croissantClr', sku: 'CROISSANTCLR', itemId: 'croissant', categoryId: 'pastry',
      name: 'Butter Croissant (Clearance)', priceSen: 200, costSen: 150, lowStockThreshold: 5,
      isClearance: true, clearanceOfVariantId: 'croissant', active: true,
    };
    expect(toSnake(v)).toHaveProperty('clearance_of_variant_id', 'croissant');
    expect(fromServerRow('variants', toSnake(v))).toEqual(v);
    // A real server row also has updated_at, which the tablet does not keep.
    expect(fromServerRow('variants', { ...toSnake(v), updated_at: '2026-11-21 03:00:00+00' })).toEqual(v);
  });

  it('passes nested JSON through and normalises timestamps', () => {
    const row = {
      id: 'pr1', name: 'B2G1', rule: { type: 'buy_x_get_y', buyQty: 2, freeQty: 1 },
      scope: { kind: 'items', variantIds: ['croissant'], categoryIds: [] },
      starts_at: '2026-11-01 00:00:00+08', ends_at: '2026-12-01T00:00:00+00:00',
      days_of_week: null, start_time: '07:00', end_time: null, active: true, updated_at: T0,
    };
    expect(fromServerRow('promotions', row)).toEqual({
      id: 'pr1', name: 'B2G1', rule: { type: 'buy_x_get_y', buyQty: 2, freeQty: 1 },
      scope: { kind: 'items', variantIds: ['croissant'], categoryIds: [] },
      startsAt: '2026-10-31T16:00:00.000Z', endsAt: '2026-12-01T00:00:00.000Z',
      daysOfWeek: null, startTime: '07:00', endTime: null, active: true,
    });
    const pin = { saltB64: 'a', hashB64: 'b', iterations: 1000 };
    expect(fromServerRow('staff', { id: 'o', name: 'Owner', role: 'owner', pin, active: true, updated_at: T0 })).toEqual({
      id: 'o', name: 'Owner', role: 'owner', pin, active: true,
    });
  });

  it('maps settings SST columns into sst, without a deviceId', () => {
    expect(
      fromServerRow('settings', {
        id: 'settings', business_name: 'B', ssm_no: '1', address: 'A', phone: 'P', footer_message: 'F',
        sst_enabled: true, sst_rate_bp: 600, sst_no: 'W10', payment_methods: ['cash'], receipt_width: 48,
        updated_at: T0,
      }),
    ).toEqual({
      id: 'settings', businessName: 'B', ssmNo: '1', address: 'A', phone: 'P', footerMessage: 'F',
      sst: { enabled: true, rateBp: 600, sstNo: 'W10' }, paymentMethods: ['cash'], receiptWidth: 48,
    });
  });
});
