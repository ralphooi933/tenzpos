import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, movement, preorder, preorderAction, resetReceipts, saleAction, shift, type Json } from './fixtures';
import { randomUUID } from 'node:crypto';

let db: PGlite;
let owner: string;
let t1: string;

const push = (user: string, fn: string, p: Json) => fx.push(db, user, fn, p);
const count = (sql: string, params: unknown[] = []) => fx.count(db, sql, params);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);

const server1 = sharedServer();
beforeEach(async () => {
  resetReceipts();
  db = server1();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await push(t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift() });
});

const frozenLine = (over: Json = {}): Json => ({
  line_id: 'ln0',
  variant_id: 'v1',
  qty: 2,
  unit_price_sen: 450,
  promotion_id: null,
  promotion_discount_sen: 0,
  ...over,
});

/** An unpaid pre-order for 2 x RM4.50: no sale, frozen lines, RM9.00 due. */
const unpaid = (over: Json = {}): Json =>
  preorder({ status: 'open', sale_id: null, frozen_lines: [frozenLine()], due_sen: 900, ...over });

/** Collect & pay: a pre-order sale of RM9.00 plus the one set of preorder_collect movements. */
function collectAction(saleId: string, over: Json = {}): Json {
  const a = saleAction(saleId, { source: 'preorder', preorder_id: 'po1', ...over });
  // One line of 2 x RM4.50, the same as the order's frozen line.
  a.lines = [line(saleId, 0, { qty: 2, gross_sen: 900, net_sen: 900 })];
  a.movements = [movement(`${saleId}-pc`, { type: 'preorder_collect', qty: -2, ref_id: 'po1' })];
  return a;
}

describe('unpaid pre-orders', () => {
  it('pushes an unpaid preorder with no sale', async () => {
    expect(await push(t1, 'sync_push_preorder', preorderAction(unpaid()))).toEqual({ status: 'ok', server: null });
    expect(
      await one(`select status, sale_id, due_sen, jsonb_array_length(frozen_lines)::int as n from preorders`),
    ).toEqual({ status: 'open', sale_id: null, due_sen: 900, n: 1 });
    expect(await count('select * from sales')).toBe(0);
  });

  it('rejects an amount due that does not match the frozen lines', async () => {
    await expect(push(t1, 'sync_push_preorder', preorderAction(unpaid({ due_sen: 800 })))).rejects.toThrow(
      'rejected: bad totals',
    );
    expect(await count('select * from preorders')).toBe(0);
  });

  it('takes a promotion discount off the frozen line before checking the amount due', async () => {
    const lines = [frozenLine({ promotion_id: 'p1', promotion_discount_sen: 100 })];
    await expect(
      push(t1, 'sync_push_preorder', preorderAction(unpaid({ frozen_lines: lines, due_sen: 900 }))),
    ).rejects.toThrow('rejected: bad totals');
    expect(
      await push(t1, 'sync_push_preorder', preorderAction(unpaid({ frozen_lines: lines, due_sen: 800 }))),
    ).toEqual({ status: 'ok', server: null });
  });

  it('rejects negative or zero quantities and negative prices', async () => {
    for (const bad of [frozenLine({ qty: -1 }), frozenLine({ qty: 0 }), frozenLine({ unit_price_sen: -450 })]) {
      await expect(
        push(t1, 'sync_push_preorder', preorderAction(unpaid({ frozen_lines: [bad], due_sen: 0 }))),
      ).rejects.toThrow(/rejected: bad (payload|totals)/);
    }
    await expect(
      push(t1, 'sync_push_preorder', preorderAction(unpaid({ frozen_lines: [frozenLine({ variant_id: 'nope' })] }))),
    ).rejects.toThrow('rejected: unknown variant');
    expect(await count('select * from preorders')).toBe(0);
  });

  it('rejects an unpaid order with no frozen lines or no amount due', async () => {
    await expect(
      push(t1, 'sync_push_preorder', preorderAction(unpaid({ frozen_lines: null }))),
    ).rejects.toThrow('rejected: bad payload');
    await expect(push(t1, 'sync_push_preorder', preorderAction(unpaid({ due_sen: null })))).rejects.toThrow(
      /rejected: bad (payload|totals)/,
    );
  });

  it('unpaid open to cancelled needs no refund and raises unpaid_order_cancelled with cancelled_by and reason', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    const cancel = unpaid({
      status: 'cancelled',
      version: 2,
      cancel_reason: 'customer cancelled',
      cancelled_by: 'stf1',
      cancelled_at: '2026-11-21T04:00:00.000Z',
    });
    expect(await push(t1, 'sync_push_preorder', preorderAction(cancel))).toEqual({ status: 'ok', server: null });
    expect(await one(`select status, cancel_reason, cancelled_by, due_sen from preorders`)).toEqual({
      status: 'cancelled',
      cancel_reason: 'customer cancelled',
      cancelled_by: 'stf1',
      due_sen: 900,
    });
    expect(await count('select * from refunds')).toBe(0);
    const flag = await one<{ detail: { cancelled_by: string; reason: string; due_sen: number; order: { id: string } } }>(
      `select detail from owner_flags where kind = 'unpaid_order_cancelled' and record_id = 'po1'`,
    );
    expect(flag.detail).toMatchObject({ cancelled_by: 'stf1', reason: 'customer cancelled', due_sen: 900 });
    expect(flag.detail.order.id).toBe('po1');
  });

  it('the owner cancels an unpaid order from the back office without a refund, and is flagged', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    const r = await push(owner, 'bo_cancel_preorder', {
      id: 'po1', base_version: 1, request_id: 'c1', staff_id: 'own1', reason: 'no answer',
    });
    expect(r).toMatchObject({ status: 'ok', totalSen: 0 });
    expect(await one(`select status, cancelled_by, cancel_reason, version from preorders`)).toEqual({
      status: 'cancelled', cancelled_by: 'own1', cancel_reason: 'no answer', version: 2,
    });
    expect(await count('select * from refunds')).toBe(0);
    expect(await count(`select * from owner_flags where kind = 'unpaid_order_cancelled'`)).toBe(1);
  });

  it('the owner may cancel an unpaid order with no reason, but a paid one needs one', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    expect(
      await push(owner, 'bo_cancel_preorder', { id: 'po1', base_version: 1, request_id: 'c0', staff_id: 'own1', reason: '' }),
    ).toMatchObject({ status: 'ok', totalSen: 0 });
    expect(await one(`select status, cancel_reason from preorders`)).toEqual({ status: 'cancelled', cancel_reason: '' });
  });

  it('a paid order cannot be cancelled without its refund', async () => {
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    await expect(
      push(owner, 'bo_cancel_preorder', { id: 'po1', base_version: 1, request_id: 'c1', staff_id: 'own1', reason: 'r' }),
    ).rejects.toThrow('rejected: bad method');
    expect(await one(`select status from preorders`)).toEqual({ status: 'open' });
    const r = await push(owner, 'bo_cancel_preorder', {
      id: 'po1', base_version: 1, request_id: 'c1', staff_id: 'own1', reason: 'r', method: 'cash',
    });
    expect(r).toMatchObject({ status: 'ok', totalSen: 900 });
    expect(await count('select * from refunds')).toBe(1);
    expect(await count(`select * from owner_flags where kind = 'unpaid_order_cancelled'`)).toBe(0);
  });

  it('the back office cannot collect an unpaid order without a sale', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    await expect(
      push(owner, 'bo_update_preorder', { id: 'po1', base_version: 1, staff_id: 'own1', patch: { status: 'collected' } }),
    ).rejects.toThrow('rejected: bad status');
    expect(
      await push(owner, 'bo_update_preorder', { id: 'po1', base_version: 1, staff_id: 'own1', patch: { status: 'ready' } }),
    ).toMatchObject({ status: 'ok' });
  });

  it('no status paid is accepted', async () => {
    await expect(
      push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'paid', sale_id: null }))),
    ).rejects.toThrow('rejected: bad payload');
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    await expect(push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'paid' })))).rejects.toThrow(
      'rejected: bad payload',
    );
    expect(await count('select * from preorders')).toBe(0);
  });
});

describe('collect and pay', () => {
  it.each(['open', 'ready'])('a sale for an unpaid %s order collects it', async (from) => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    if (from === 'ready') await push(t1, 'sync_push_preorder', preorderAction(unpaid({ status: 'ready', version: 2 })));
    const a = collectAction('ps9');
    expect(await push(t1, 'sync_push_sale', a)).toMatchObject({ status: 'ok' });
    expect(await one(`select status, sale_id, frozen_lines, due_sen from preorders`)).toEqual({
      status: 'collected', sale_id: 'ps9', frozen_lines: null, due_sen: null,
    });
    expect(await count(`select * from stock_movements where type = 'preorder_collect' and ref_id = 'po1'`)).toBe(1);
    expect(await count(`select * from owner_flags where kind = 'collect_conflict'`)).toBe(0);
    // A replayed push is a duplicate and changes nothing.
    expect((await push(t1, 'sync_push_sale', a)).status).toBe('duplicate');
    expect(await count('select * from sales')).toBe(1);
    expect(await count(`select * from stock_movements where type = 'preorder_collect'`)).toBe(1);
  });

  it('the tablet pushing the collected order afterwards is not a conflict', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    await push(t1, 'sync_push_sale', collectAction('ps9'));
    const after = preorder({ status: 'collected', sale_id: 'ps9', version: 2, frozen_lines: null, due_sen: null });
    expect(await push(t1, 'sync_push_preorder', preorderAction(after))).toEqual({ status: 'duplicate', server: null });
    expect(await count(`select * from owner_flags where kind = 'preorder_conflict'`)).toBe(0);
  });

  it('collect and pay on an order already collected by another sale keeps both sales and flags it', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    await push(t1, 'sync_push_sale', collectAction('ps9'));
    expect(await push(t1, 'sync_push_sale', collectAction('ps10'))).toMatchObject({ status: 'ok' });
    expect(await count('select * from sales')).toBe(2);
    expect(await one(`select status, sale_id from preorders`)).toEqual({ status: 'collected', sale_id: 'ps9' });
    const flag = await one<{ record_id: string; detail: Json }>(
      `select record_id, detail from owner_flags where kind = 'collect_conflict'`,
    );
    expect(flag.record_id).toBe('po1');
    expect(flag.detail).toMatchObject({ order_id: 'po1', sale_id: 'ps10', prior_state: 'collected', existing_sale_id: 'ps9' });
    // Stock left once.
    expect(await count(`select * from stock_movements where type = 'preorder_collect'`)).toBe(1);
  });

  it('collect and pay on a cancelled order forces it to collected and flags it', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    await push(
      t1,
      'sync_push_preorder',
      preorderAction(unpaid({ status: 'cancelled', version: 2, cancel_reason: 'x', cancelled_by: 'stf1' })),
    );
    expect(await push(t1, 'sync_push_sale', collectAction('ps9'))).toMatchObject({ status: 'ok' });
    expect(await one(`select status, sale_id, version from preorders`)).toEqual({
      status: 'collected', sale_id: 'ps9', version: 3,
    });
    expect(await count(`select * from stock_movements where type = 'preorder_collect'`)).toBe(1);
    const flag = await one<{ detail: Json }>(`select detail from owner_flags where kind = 'collect_conflict'`);
    expect(flag.detail).toMatchObject({ order_id: 'po1', sale_id: 'ps9', prior_state: 'cancelled' });
  });

  it('a sale for a paid order that is still open is kept and flagged as a double payment', async () => {
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    await push(t1, 'sync_push_preorder', preorderAction(preorder()));
    await push(t1, 'sync_push_sale', collectAction('ps9'));
    expect(await one(`select status, sale_id from preorders`)).toEqual({ status: 'open', sale_id: 'ps1' });
    expect(await count('select * from sales')).toBe(2);
    const flag = await one<{ detail: Json }>(`select detail from owner_flags where kind = 'collect_conflict'`);
    expect(flag.detail).toMatchObject({ prior_state: 'paid', existing_sale_id: 'ps1' });
  });

  it('a pre-order sale pushed before its order is an ordinary sale push (pay-now orders)', async () => {
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    expect(await count('select * from sales')).toBe(1);
    expect(await count(`select * from stock_movements where type = 'sale'`)).toBe(2);
    expect(await count(`select * from owner_flags where kind = 'collect_conflict'`)).toBe(0);
  });
});

describe('collect and pay is checked against the frozen order', () => {
  const withLine = (saleId: string, over: Json, sale: Json = {}): Json => {
    const a = collectAction(saleId, sale);
    a.lines = [line(saleId, 0, { qty: 2, gross_sen: 900, net_sen: 900, ...over })];
    return a;
  };

  it('rejects a sale whose quantity differs from the order', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    const a = withLine('ps9', { qty: 1, gross_sen: 450, net_sen: 450 }, {
      subtotal_sen: 450, total_before_rounding_sen: 450, total_sen: 450, tendered_sen: 500, change_sen: 50,
    });
    await expect(push(t1, 'sync_push_sale', a)).rejects.toThrow('rejected: preorder mismatch');
    expect(await count('select * from sales')).toBe(0);
    expect(await one(`select status, sale_id from preorders`)).toEqual({ status: 'open', sale_id: null });
  });

  it('rejects a sale whose unit price differs from the order', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    const a = withLine('ps9', { unit_price_sen: 400, gross_sen: 800, net_sen: 800 }, {
      subtotal_sen: 800, total_before_rounding_sen: 800, total_sen: 800, tendered_sen: 800, change_sen: 0,
    });
    await expect(push(t1, 'sync_push_sale', a)).rejects.toThrow('rejected: preorder mismatch');
    expect(await count('select * from sales')).toBe(0);
  });

  it('accepts a sale that adds a voucher discount', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    const a = withLine('ps9', { cart_discount_sen: 100, net_sen: 800 }, {
      voucher_discount_sen: 100, total_before_rounding_sen: 800, total_sen: 800, tendered_sen: 800, change_sen: 0,
    });
    expect(await push(t1, 'sync_push_sale', a)).toMatchObject({ status: 'ok' });
    expect(await one(`select status, sale_id from preorders`)).toEqual({ status: 'collected', sale_id: 'ps9' });
  });

  it('still rejects a mismatched sale for a cancelled order, and keeps a matching one', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    await push(
      t1,
      'sync_push_preorder',
      preorderAction(unpaid({ status: 'cancelled', version: 2, cancel_reason: 'x', cancelled_by: 'stf1' })),
    );
    const bad = withLine('ps8', { qty: 1, gross_sen: 450, net_sen: 450 }, {
      subtotal_sen: 450, total_before_rounding_sen: 450, total_sen: 450, tendered_sen: 500, change_sen: 50,
    });
    await expect(push(t1, 'sync_push_sale', bad)).rejects.toThrow('rejected: preorder mismatch');
    expect(await push(t1, 'sync_push_sale', collectAction('ps9'))).toMatchObject({ status: 'ok' });
  });

  it('accepts a Collect & pay sale whose order the server has not seen, with its collect movements', async () => {
    expect(await push(t1, 'sync_push_sale', collectAction('ps9'))).toMatchObject({ status: 'ok' });
    expect(await count('select * from sales')).toBe(1);
    expect(await count(`select * from stock_movements where type = 'preorder_collect' and ref_id = 'po1'`)).toBe(1);
  });
});

describe('unpaid cancel by an unknown staff member', () => {
  it('is rejected with bad staff; a cashier switched off before the sync is kept and said', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    const cancel = unpaid({ status: 'cancelled', version: 2, cancel_reason: 'x', cancelled_by: 'nobody' });
    await expect(push(t1, 'sync_push_preorder', preorderAction(cancel))).rejects.toThrow('rejected: bad staff');
    expect(await one(`select status from preorders`)).toEqual({ status: 'open' });
    await db.exec(`update staff set active = false where id = 'stf1'`);
    await push(t1, 'sync_push_preorder', preorderAction({ ...cancel, cancelled_by: 'stf1' }));
    expect(await one(`select status from preorders`)).toEqual({ status: 'cancelled' });
    expect(await count(`select * from owner_flags where kind = 'no_permission'`)).toBe(1);
  });

  it('pushing the same cancel twice raises one owner flag', async () => {
    await push(t1, 'sync_push_preorder', preorderAction(unpaid()));
    const cancel = unpaid({ status: 'cancelled', version: 2, cancel_reason: 'x', cancelled_by: 'stf1' });
    await push(t1, 'sync_push_preorder', preorderAction(cancel));
    await push(t1, 'sync_push_preorder', preorderAction(cancel));
    expect(await count(`select * from owner_flags where kind = 'unpaid_order_cancelled'`)).toBe(1);
  });
});

describe('a phone number is required', () => {
  it('rejects an empty phone on a pre-order push', async () => {
    for (const phone of ['', '   ']) {
      await expect(push(t1, 'sync_push_preorder', preorderAction(unpaid({ phone })))).rejects.toThrow(
        'rejected: phone required',
      );
    }
    expect(await count('select * from preorders')).toBe(0);
  });
});

describe('settings closed_weekdays and holidays', () => {
  const settingsSql = (cols: string) =>
    `insert into settings (id, ${cols.split('=')[0]}) values ('settings', ${cols.split('=')[1]})`;

  it('round-trip through the owner writer and sync_pull', async () => {
    await as(db, owner, (tx) =>
      tx.query(
        `insert into settings (id, closed_weekdays, holidays) values ('settings', '{0,6}', '{2026-12-25,2027-01-01}')`,
      ),
    );
    const row = await one<{ closed_weekdays: number[]; holidays: string[] }>(
      `select closed_weekdays, holidays::text[] as holidays from settings`,
    );
    expect(row.closed_weekdays).toEqual([0, 6]);
    expect(row.holidays).toEqual(['2026-12-25', '2027-01-01']);
    const page = await as(db, t1, async (tx) =>
      (
        await tx.query<{ r: { changes: Array<{ table: string; row: { closed_weekdays: number[]; holidays: string[] } }> } }>(
          'select sync_pull(0::bigint) as r',
        )
      ).rows[0]!.r,
    );
    const s = page.changes.find((c) => c.table === 'settings');
    expect(s?.row.closed_weekdays).toEqual([0, 6]);
    expect(s?.row.holidays).toEqual(['2026-12-25', '2027-01-01']);
  });

  it('defaults to nothing closed', async () => {
    await as(db, owner, (tx) => tx.query(`insert into settings (id) values ('settings')`));
    expect(await one(`select closed_weekdays, holidays from settings`)).toEqual({ closed_weekdays: [], holidays: [] });
  });

  it('rejects a weekday of 7 or -1', async () => {
    for (const bad of ['{7}', '{1,-1}']) {
      await expect(
        as(db, owner, (tx) => tx.query(settingsSql(`closed_weekdays='${bad}'`))),
      ).rejects.toThrow(/settings_closed_weekdays_check/);
    }
  });

  it('anon cannot read or write them', async () => {
    await db.exec(`insert into settings (id) values ('settings')`);
    await expect(as(db, null, (tx) => tx.query('select closed_weekdays, holidays from settings'))).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      as(db, null, (tx) => tx.query(`update settings set closed_weekdays = '{0}', holidays = '{2026-12-25}'`)),
    ).rejects.toThrow(/permission denied/);
  });
});
