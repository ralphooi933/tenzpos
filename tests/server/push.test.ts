import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import {
  T0, movement, preorder, preorderAction, refundAction, resetReceipts, saleAction, shift, stockAction, type Json,
} from './fixtures';

let db: PGlite;
let owner: string;
let t1: string;
let t2: string;

const push = (user: string, fn: string, p: Json) => fx.push(db, user, fn, p);
const count = (sql: string, params: unknown[] = []) => fx.count(db, sql, params);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);

const server1 = sharedServer();
beforeEach(async () => {
  resetReceipts();
  db = server1();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  await push(t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift() });
});

describe('sync_push_sale', () => {
  it('inserts the sale, its 2 lines and 2 movements', async () => {
    const r = await push(t1, 'sync_push_sale', saleAction('s1'));
    expect(r).toEqual({ status: 'ok', voucherStatus: 'none', voucherUsedCount: null });
    expect(await count('select * from sales')).toBe(1);
    expect(await count('select * from sale_lines')).toBe(2);
    expect(await count(`select * from stock_movements where ref_id = 's1'`)).toBe(2);
    const s = await one<{ business_date: string; device_id: string }>(
      `select business_date::text, device_id from sales where id = 's1'`,
    );
    expect(s).toEqual({ business_date: '2026-11-21', device_id: 'T1' });
  });

  it('sets the business date in Asia/Kuala_Lumpur', async () => {
    await push(t1, 'sync_push_sale', saleAction('s1', { created_at: '2026-11-21T17:30:00.000Z' }));
    const s = await one<{ d: string }>(`select business_date::text as d from sales`);
    expect(s.d).toBe('2026-11-22');
  });

  it('returns duplicate on replay and writes nothing', async () => {
    const a = saleAction('s1');
    await push(t1, 'sync_push_sale', a);
    const r = await push(t1, 'sync_push_sale', a);
    expect(r.status).toBe('duplicate');
    expect(await count('select * from sales')).toBe(1);
    expect(await count('select * from sale_lines')).toBe(2);
    expect(await count('select * from stock_movements')).toBe(2);
    expect(await count('select * from sync_actions')).toBe(2); // shift + sale
  });

  it('rejects an altered payload under the same action_id, and a new action reusing the sale id', async () => {
    const a = saleAction('s1');
    await push(t1, 'sync_push_sale', a);
    const altered = { ...a, sale: { ...(a.sale as Json), total_sen: 800 } };
    await expect(push(t1, 'sync_push_sale', altered)).rejects.toThrow('rejected: id reused');
    const again = { ...a, action_id: randomUUID() };
    await expect(push(t1, 'sync_push_sale', again)).rejects.toThrow('rejected: id reused');
  });

  it('rejects an action_id reused for another kind', async () => {
    const a = saleAction('s1');
    await push(t1, 'sync_push_sale', a);
    await expect(
      push(t1, 'sync_push_shift', { action_id: a.action_id, shift: shift() }),
    ).rejects.toThrow('rejected: id reused');
  });

  it("rejects a payload whose device_id is not the caller's", async () => {
    const a = saleAction('s1');
    (a.sale as Json).device_id = 'T2';
    await expect(push(t1, 'sync_push_sale', a)).rejects.toThrow('rejected: wrong device');
    const b = saleAction('s2');
    ((b.lines as Json[])[1] as Json).device_id = 'T2';
    await expect(push(t1, 'sync_push_sale', b)).rejects.toThrow('rejected: wrong device');
  });

  it("rejects another device's receipt prefix", async () => {
    const a = saleAction('s1', { receipt_no: 'T2-000001' });
    await expect(push(t1, 'sync_push_sale', a)).rejects.toThrow('rejected: wrong device');
  });

  it('keeps a sale sent as voided as completed (only a void voids it), and says so', async () => {
    await push(t1, 'sync_push_sale', saleAction('s1', { status: 'voided' }));
    expect((await one<{ status: string }>(`select status from sales`)).status).toBe('completed');
    expect(await count(`select * from owner_flags where detail -> 'flags' ? 'status_differs'`)).toBe(1);
  });

  it('keeps the original voucherUsedCount in the stored result', async () => {
    await db.exec(`insert into vouchers (id, code, kind, max_uses) values ('vc1', 'SAVE5', '{"type":"amount","sen":500}', 2)`);
    const a = saleAction('s1', { voucher_code: 'SAVE5' });
    expect(await push(t1, 'sync_push_sale', a)).toEqual({ status: 'ok', voucherStatus: 'confirmed', voucherUsedCount: 1 });
    await db.exec(`update vouchers set used_count = 2 where id = 'vc1'`); // a back-office redemption
    const b = await push(t1, 'sync_push_sale', saleAction('s2', { voucher_code: 'SAVE5' }));
    expect(b).toEqual({ status: 'ok', voucherStatus: 'conflict', voucherUsedCount: 2 });
    expect(await push(t1, 'sync_push_sale', a)).toEqual({ status: 'duplicate', voucherStatus: 'confirmed', voucherUsedCount: 1 });
  });

  it('gives conflict for an expired voucher', async () => {
    await db.exec(`insert into vouchers (id, code, kind, max_uses, expires_at)
      values ('vc1', 'SAVE5', '{"type":"amount","sen":500}', 5, '2026-11-21T02:00:00Z')`);
    const r = await push(t1, 'sync_push_sale', saleAction('s1', { voucher_code: 'SAVE5' }));
    expect(r.voucherStatus).toBe('conflict');
    expect(r.voucherUsedCount).toBe(0);
  });

  it('gives conflict with a null count for an unknown voucher', async () => {
    const r = await push(t1, 'sync_push_sale', saleAction('s1', { voucher_code: 'NOPE' }));
    expect(r).toEqual({ status: 'ok', voucherStatus: 'conflict', voucherUsedCount: null });
    expect(await count(`select * from owner_flags where kind = 'voucher_conflict' and record_id = 's1'`)).toBe(1);
  });
});

describe('vouchers', () => {
  it('confirms the first use of a single-use voucher and flags the second as a conflict', async () => {
    await db.exec(`insert into vouchers (id, code, kind, max_uses) values ('vc1', 'SAVE5', '{"type":"amount","sen":500}', 1)`);
    const a = saleAction('s1', { voucher_code: ' save5 ' });
    expect(await push(t1, 'sync_push_sale', a)).toEqual({ status: 'ok', voucherStatus: 'confirmed', voucherUsedCount: 1 });
    const b = await push(t1, 'sync_push_sale', saleAction('s2', { voucher_code: 'SAVE5' }));
    expect(b).toEqual({ status: 'ok', voucherStatus: 'conflict', voucherUsedCount: 1 });
    expect((await one<{ used_count: number }>(`select used_count from vouchers`)).used_count).toBe(1);
    expect(await count(`select * from owner_flags where kind = 'voucher_conflict'`)).toBe(1);
    const statuses = (await db.query<{ id: string; voucher_status: string }>(
      `select id, voucher_status from sales order by id`,
    )).rows;
    expect(statuses).toEqual([
      { id: 's1', voucher_status: 'confirmed' },
      { id: 's2', voucher_status: 'conflict' },
    ]);

    expect((await push(t1, 'sync_push_sale', a)).status).toBe('duplicate');
    expect((await one<{ used_count: number }>(`select used_count from vouchers`)).used_count).toBe(1);
  });
});

describe('receipts', () => {
  it('keeps the highest receipt sequence per device', async () => {
    await push(t1, 'sync_push_sale', saleAction('s1', { receipt_no: 'T1-000007' }));
    await push(t1, 'sync_push_sale', saleAction('s2', { receipt_no: 'T1-000003' }));
    expect(await one(`select device_id, max_seq from device_receipt_seq`)).toEqual({ device_id: 'T1', max_seq: 7 });
  });
});

describe('wrong device on the other RPCs', () => {
  beforeEach(async () => {
    await db.exec(`
      insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen)
        values ('shT2', 'T2', '2026-11-20T01:00:00Z', 'stf1', 0, '2026-11-20T09:00:00Z', 'stf1', 0);
      insert into sales (id, device_id, request_id, receipt_no, shift_id, staff_id, created_at, source, payment_method,
          subtotal_sen, promotion_discount_sen, voucher_discount_sen, manual_discount_sen, sst_sen,
          total_before_rounding_sen, rounding_adjustment_sen, total_sen, voucher_status, status)
        values ('sT2', 'T2', 'req-sT2', 'T2-000001', 'shT2', 'stf1', '2026-11-20T03:00:00Z', 'counter', 'cash',
          450, 0, 0, 0, 0, 450, 0, 450, 'none', 'completed');
      insert into sale_lines (id, device_id, sale_id, line_index, item_name, variant_name, line_id, variant_id, qty,
          unit_price_sen, unit_cost_sen, gross_sen, promotion_discount_sen, manual_discount_sen, cart_discount_sen,
          net_sen, sst_rate_bp, sst_sen)
        values ('sT2-l0', 'T2', 'sT2', 0, 'Loaf', 'Whole', 'ln0', 'v1', 1, 450, 200, 450, 0, 0, 0, 450, 0, 0);
    `);
  });

  it('rejects cash pushed onto another device’s shift', async () => {
    const p = {
      action_id: randomUUID(),
      movement: {
        id: 'cm1', device_id: 'T1', request_id: 'req-cm1', shift_id: 'shT2', kind: 'cash_in',
        sen: 500, reason: 'float', staff_id: 'stf1', created_at: T0,
      },
    };
    await expect(push(t1, 'sync_push_cash', p)).rejects.toThrow('rejected: wrong device');
  });

  it('rejects a refund for another device’s sale', async () => {
    const r = refundAction('r1', 'sT2', [['sT2-l0', 1]]);
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow('rejected: wrong device');
  });
});

describe('sync_push_cash', () => {
  it('inserts a movement once and requires its shift', async () => {
    const p = {
      action_id: randomUUID(),
      movement: {
        id: 'cm1', device_id: 'T1', request_id: 'req-cm1', shift_id: 'sh1', kind: 'cash_out',
        sen: 500, reason: 'milk', staff_id: 'stf1', created_at: T0,
      },
    };
    expect(await push(t1, 'sync_push_cash', p)).toEqual({ status: 'ok' });
    expect(await push(t1, 'sync_push_cash', p)).toEqual({ status: 'duplicate' });
    expect(await count('select * from cash_movements')).toBe(1);
    const reuse = { ...p, action_id: randomUUID(), movement: { ...p.movement, id: 'cm2' } };
    await expect(push(t1, 'sync_push_cash', reuse)).rejects.toThrow('rejected: id reused');
    const orphan = { action_id: randomUUID(), movement: { ...p.movement, id: 'cm3', request_id: 'req-cm3', shift_id: 'nope' } };
    await expect(push(t1, 'sync_push_cash', orphan)).rejects.toThrow('rejected: shift missing');
  });
});

describe('sync_push_refund', () => {
  beforeEach(async () => {
    await push(t1, 'sync_push_sale', saleAction('s1'));
  });

  it('inserts the refund, its lines and movements', async () => {
    const r = await push(t1, 'sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1]]));
    expect(r).toEqual({ status: 'ok' });
    expect(await count('select * from refunds')).toBe(1);
    expect(await one(`select refund_id, sale_line_id, qty from refund_lines`)).toEqual({
      refund_id: 'r1', sale_line_id: 's1-l0', qty: 1,
    });
    expect(await count(`select * from stock_movements where ref_id = 'r1' and type = 'refund_return'`)).toBe(1);
  });

  it('keeps a refund approved by someone without the refund permission, and says so; an unknown approver is refused', async () => {
    await db.exec(`insert into staff (id, name, role, pin) values ('csh1', 'Cashier', 'staff', '{}')`);
    const ghost = refundAction('r0', 's1', [['s1-l0', 1]], { approved_by: 'nobody' });
    await expect(push(t1, 'sync_push_refund', ghost)).rejects.toThrow('rejected: approver lacks permission (refund)');
    const r = refundAction('r1', 's1', [['s1-l0', 1]], { approved_by: 'csh1' });
    expect(await push(t1, 'sync_push_refund', r)).toEqual({ status: 'ok' });
    expect(await count(`select * from owner_flags where kind = 'no_permission' and record_id = 'r1'`)).toBe(1);
  });

  it('rejects a refund for a sale the server does not have', async () => {
    const r = refundAction('r1', 'nope', [['nope-l0', 1]]);
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow('rejected: sale missing');
  });

  it('rejects refunding more than was sold, also across refunds', async () => {
    await expect(push(t1, 'sync_push_refund', refundAction('r1', 's1', [['s1-l0', 2]]))).rejects.toThrow(
      'rejected: over-refund',
    );
    await push(t1, 'sync_push_refund', refundAction('r2', 's1', [['s1-l0', 1]]));
    await expect(push(t1, 'sync_push_refund', refundAction('r3', 's1', [['s1-l0', 1]]))).rejects.toThrow(
      'rejected: over-refund',
    );
  });

  it('voids the sale and leaves the voucher used_count alone', async () => {
    await db.exec(`insert into vouchers (id, code, kind, max_uses) values ('vc1', 'SAVE5', '{"type":"amount","sen":500}', 3)`);
    await push(t1, 'sync_push_sale', saleAction('s2', { voucher_code: 'SAVE5' }));
    const r = refundAction('r1', 's2', [['s2-l0', 1], ['s2-l1', 1]], { is_void: true });
    expect(await push(t1, 'sync_push_refund', r)).toEqual({ status: 'ok' });
    expect((await one<{ status: string }>(`select status from sales where id = 's2'`)).status).toBe('voided');
    expect((await one<{ used_count: number }>(`select used_count from vouchers`)).used_count).toBe(1);
  });
});

describe('sync_push_stock', () => {
  const markdown = (qty: number): Json[] => [
    movement('md-out', { type: 'markdown_out', qty: -qty, request_id: 'req-md' }),
    movement('md-in', { type: 'markdown_in', variant_id: 'v1c', qty, request_id: 'req-md:in' }),
  ];

  it('inserts both rows of a mark-down', async () => {
    await push(t1, 'sync_push_stock', stockAction([movement('in1', { type: 'baked_in', qty: 10, request_id: 'req-in1' })]));
    expect(await push(t1, 'sync_push_stock', stockAction(markdown(3)))).toEqual({ status: 'ok' });
    expect(await count(`select * from stock_movements where id in ('md-out', 'md-in')`)).toBe(2);
    expect(await count(`select * from owner_flags`)).toBe(0);
  });

  it('rejects a lone markdown_out', async () => {
    await expect(push(t1, 'sync_push_stock', stockAction([markdown(1)[0]!]))).rejects.toThrow('rejected: bad markdown');
  });

  it('rejects a mark-down whose quantities do not match', async () => {
    const [out, inn] = markdown(2);
    await expect(push(t1, 'sync_push_stock', stockAction([out!, { ...inn!, qty: 1 }]))).rejects.toThrow(
      'rejected: bad markdown',
    );
  });

  it('sets the variant cost on a costed supplier_in and logs the change', async () => {
    const before = await count(`select * from change_log where table_name = 'variants' and row_id = 'v1'`);
    await push(
      t1,
      'sync_push_stock',
      stockAction([movement('sup1', { type: 'supplier_in', qty: 12, unit_cost_sen: 250, supplier_name: 'Mill' })]),
    );
    expect((await one<{ cost_sen: number }>(`select cost_sen from variants where id = 'v1'`)).cost_sen).toBe(250);
    expect(await count(`select * from change_log where table_name = 'variants' and row_id = 'v1'`)).toBe(before + 1);
  });

  it('accepts a mark-down beyond server on-hand and flags it', async () => {
    await push(t1, 'sync_push_stock', stockAction([movement('sup1', { type: 'supplier_in', qty: 2, unit_cost_sen: 0 })]));
    expect(await push(t1, 'sync_push_stock', stockAction(markdown(5)))).toEqual({ status: 'ok' });
    expect(await count(`select * from stock_movements where id in ('md-out', 'md-in')`)).toBe(2);
    expect(await count(`select * from owner_flags where kind = 'markdown_over_on_hand' and record_id = 'md-out'`)).toBe(1);
  });
});

describe('sync_push_shift', () => {
  // Each update names the version it was built from (legacy rows: hardening.test.ts).
  const act = (s: Json, base: number) => ({ action_id: randomUUID(), shift: s, base_version: base });

  it('closes a shift, and changing a closed shift’s cash needs an owner', async () => {
    const closed = shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 15000, expected_cash_sen: 15000, version: 2 });
    expect(await push(t1, 'sync_push_shift', act(closed, 1))).toEqual({ status: 'ok' });
    const edited = { ...closed, counted_cash_sen: 14000, version: 3 };
    await expect(push(t1, 'sync_push_shift', act(edited, 2))).rejects.toThrow('rejected: approver not owner');
    await expect(push(t1, 'sync_push_shift', act({ ...edited, edited_by: 'stf1' }, 2))).rejects.toThrow('rejected: approver not owner');
    expect(await push(t1, 'sync_push_shift', act({ ...edited, edited_by: 'own1' }, 2))).toEqual({ status: 'ok' });
    expect((await one<{ c: number }>(`select counted_cash_sen as c from shifts`)).c).toBe(14000);
  });

  it('never reopens a closed shift', async () => {
    const closed = shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 15000, version: 2 });
    await push(t1, 'sync_push_shift', act(closed, 1));
    await expect(push(t1, 'sync_push_shift', act(shift('sh1', { version: 3 }), 2))).rejects.toThrow('rejected: shift reopened');
  });

  it('allows one open shift at a time in a shared drawer', async () => {
    expect(await push(t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift() })).toEqual({ status: 'ok' });
    await db.query(`insert into device_drawers (shop_id, device_id, outlet_id, drawer_id) select shop_id, 'T2', outlet_id, drawer_id from shifts where id = 'sh1'`);
    await expect(
      push(t2, 'sync_push_shift', { action_id: randomUUID(), shift: shift('sh3', { device_id: 'T2' }) }),
    ).rejects.toThrow('rejected: shift already open');
    // The same device's second open shift closes the first instead (hardening.test.ts, item 4).
    expect(await push(t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift('sh2') })).toEqual({ status: 'ok' });
    expect(await count(`select * from shifts where closed_at is null`)).toBe(1);
  });

  it('accepts a shift that arrives already closed', async () => {
    const closed = shift('sh9', { closed_at: '2026-11-20T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 100 });
    expect(await push(t1, 'sync_push_shift', { action_id: randomUUID(), shift: closed })).toEqual({ status: 'ok' });
  });

  it('rejects pushing another device’s shift', async () => {
    await expect(
      push(t2, 'sync_push_shift', { action_id: randomUUID(), shift: shift('sh1', { device_id: 'T2' }) }),
    ).rejects.toThrow('rejected: wrong device');
  });
});

describe('sync_push_preorder', () => {
  const collect = [movement('pc1', { type: 'preorder_collect', qty: -2, ref_id: 'po1' })];

  beforeEach(async () => {
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
  });

  it('creates, readies and collects, inserting the collect movements', async () => {
    expect(await push(t1, 'sync_push_preorder', preorderAction(preorder()))).toEqual({ status: 'ok', server: null });
    const v2 = preorderAction(preorder({ status: 'ready', version: 2 }));
    expect(await push(t1, 'sync_push_preorder', v2)).toEqual({ status: 'ok', server: null });
    const v3 = preorderAction(preorder({ status: 'collected', version: 3 }), collect);
    expect(await push(t1, 'sync_push_preorder', v3)).toEqual({ status: 'ok', server: null });
    expect(await one(`select status, version from preorders`)).toEqual({ status: 'collected', version: 3 });
    expect(await count(`select * from stock_movements where type = 'preorder_collect' and ref_id = 'po1'`)).toBe(1);

    expect((await push(t1, 'sync_push_preorder', v2)).status).toBe('duplicate');
    expect(await one(`select status, version from preorders`)).toEqual({ status: 'collected', version: 3 });
  });

  it('returns duplicate for an older version equal to the server row', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    expect(await push(t1, 'sync_push_preorder', preorderAction(preorder()))).toEqual({ status: 'duplicate', server: null });
  });

  it('flags a stale device update as a conflict and keeps the server row', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    await db.exec(`update preorders set status = 'ready', version = 2, notes = 'back office' where id = 'po1'`);
    const r = await push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'cancelled', version: 2 })));
    expect(r.status).toBe('conflict');
    expect(r.server).toMatchObject({ id: 'po1', status: 'ready', version: 2, notes: 'back office' });
    expect(await one(`select status, version, notes from preorders`)).toEqual({ status: 'ready', version: 2, notes: 'back office' });
    expect(await count(`select * from owner_flags where kind = 'preorder_conflict' and record_id = 'po1'`)).toBe(1);
  });

  it('never moves the status backwards', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'ready', version: 2 })));
    const r = await push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'open', version: 3 })));
    expect(r.status).toBe('conflict');
    expect(await one(`select status, version from preorders`)).toEqual({ status: 'ready', version: 2 });
  });

  it('inserts a pre-order that first arrives cancelled or collected', async () => {
    const c = preorderAction(preorder({ status: 'collected', version: 3 }), collect);
    expect(await push(t1, 'sync_push_preorder', c)).toEqual({ status: 'ok', server: null });
    expect(await count(`select * from stock_movements where type = 'preorder_collect'`)).toBe(1);
    await push(t1, 'sync_push_sale', saleAction('ps2', { source: 'preorder', preorder_id: 'po2' }));
    const x = preorderAction(preorder({ id: 'po2', sale_id: 'ps2', status: 'cancelled', version: 2 }));
    expect(await push(t1, 'sync_push_preorder', x)).toEqual({ status: 'ok', server: null });
  });

  it('requires the payment sale', async () => {
    const p = preorderAction(preorder({ id: 'po2', sale_id: 'nope' }));
    await expect(push(t1, 'sync_push_preorder', p)).rejects.toThrow('rejected: sale missing');
  });

  it('logs pre-order changes', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    expect(await count(`select * from change_log where table_name = 'preorders' and row_id = 'po1'`)).toBe(1);
  });
});

describe('privileges', () => {
  it('denies a device direct table writes', async () => {
    await expect(
      as(db, t1, (tx) =>
        tx.query(`insert into sales (id, device_id, request_id, receipt_no, staff_id, created_at, source, payment_method,
            subtotal_sen, promotion_discount_sen, voucher_discount_sen, manual_discount_sen, sst_sen,
            total_before_rounding_sen, rounding_adjustment_sen, total_sen, voucher_status, status)
          values ('x', 'T1', 'rx', 'T1-000099', 'stf1', now(), 'counter', 'cash', 0,0,0,0,0,0,0,0, 'none', 'completed')`),
      ),
    ).rejects.toThrow(/row-level security|permission denied/);
  });

  it('rejects the owner calling a push RPC', async () => {
    await expect(push(owner, 'sync_push_sale', saleAction('s1'))).rejects.toThrow('rejected: not a device');
  });

  it('does not expose the helper functions', async () => {
    await expect(
      as(db, t1, (tx) => tx.query(`select begin_action('{}'::jsonb, 'sale')`)),
    ).rejects.toThrow(/permission denied/);
  });

  it('keeps RLS on every table', async () => {
    expect(await count(`select * from pg_tables where schemaname = 'public' and not rowsecurity`)).toBe(0);
  });
});

describe('permanent rejections and conflict replay', () => {
  it('keeps a sale whose shift the server does not have, or with no shift, and says it is in no drawer count', async () => {
    expect((await push(t1, 'sync_push_sale', saleAction('s1', { shift_id: 'nope' }))).status).toBe('ok');
    expect((await push(t1, 'sync_push_sale', saleAction('s2', { shift_id: null }))).status).toBe('ok');
    expect(await count(`select * from owner_flags where kind = 'sale_review' and detail -> 'flags' ? 'no_shift'`)).toBe(2);
  });

  it('replays a lost pre-order conflict as a conflict', async () => {
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    await db.exec(`update preorders set status = 'ready', version = 2 where id = 'po1'`);
    const a = preorderAction(preorder({ status: 'cancelled', version: 2 }));
    const first = await push(t1, 'sync_push_preorder', a);
    expect(first.status).toBe('conflict');
    const again = await push(t1, 'sync_push_preorder', a);
    expect(again).toEqual(first);
    expect(await count(`select * from owner_flags where kind = 'preorder_conflict'`)).toBe(1);
  });

  it('rejects lines sent as an object', async () => {
    const a = saleAction('s1');
    a.lines = (a.lines as Json[])[0]!;
    await expect(push(t1, 'sync_push_sale', a)).rejects.toThrow('rejected: bad payload');
  });

  it('rejects refund_lines or movements that are not arrays', async () => {
    await push(t1, 'sync_push_sale', saleAction('s1'));
    const r = refundAction('r1', 's1', [['s1-l0', 1]]);
    r.refund_lines = (r.refund_lines as Json[])[0]!;
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow('rejected: bad payload');
    const m = refundAction('r2', 's1', [['s1-l0', 1]]);
    m.movements = (m.movements as Json[])[0]!;
    await expect(push(t1, 'sync_push_refund', m)).rejects.toThrow('rejected: bad payload');
  });

  it('rejects an impossible timestamp as a bad payload', async () => {
    const a = saleAction('s1', { created_at: '2026-02-30T00:00:00Z' });
    await expect(push(t1, 'sync_push_sale', a)).rejects.toThrow('rejected: bad payload');
    const c = {
      action_id: randomUUID(),
      movement: {
        id: 'cm1', device_id: 'T1', request_id: 'req-cm1', shift_id: 'sh1', kind: 'cash_in',
        sen: 5, reason: 'x', staff_id: 'stf1', created_at: '2026-02-30T00:00:00Z',
      },
    };
    await expect(push(t1, 'sync_push_cash', c)).rejects.toThrow('rejected: bad payload');
  });

  it('rejects a bad value inside a stored jsonb-to-int cast as a bad payload', async () => {
    const s = stockAction([movement('in1', { type: 'baked_in', qty: 'many' })]);
    await expect(push(t1, 'sync_push_stock', s)).rejects.toThrow('rejected: bad payload');
  });

  it('allows pre-order movements only when the pre-order becomes collected', async () => {
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    const mv = [movement('pc1', { type: 'preorder_collect', qty: -2, ref_id: 'po1' })];
    await expect(push(t1, 'sync_push_preorder', preorderAction(preorder(), mv))).rejects.toThrow('rejected: bad payload');
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    await expect(
      push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'ready', version: 2 }), mv)),
    ).rejects.toThrow('rejected: bad payload');
  });

  it('checks the payment sale again when an update changes it', async () => {
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    await expect(
      push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'ready', version: 2, sale_id: 'nope' }))),
    ).rejects.toThrow('rejected: sale missing');
  });

  it('rejects a refund naming one sale line twice as a bad payload', async () => {
    await push(t1, 'sync_push_sale', saleAction('s1'));
    const r = refundAction('r1', 's1', [['s1-l0', 1]]);
    (r.refund_lines as Json[]).push({ ...(r.refund_lines as Json[])[0]! });
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow('rejected: bad payload');
  });
});
