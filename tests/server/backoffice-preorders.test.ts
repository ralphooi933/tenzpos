import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import { count, line, one, preorder, preorderAction, push, refundAction, saleAction, T0, seedPushServer, shift, shiftAction, type Json } from './fixtures';

type Page = { changes: Array<{ seq: number; table: string; id: string; op: string; row: Json | null }>; cursor: number; hasMore: boolean };

/** A priced sale for the back-office pre-order: 2 x RM4.50 card (RM9.00) unless overridden. */
function boSale(id: string, over: Json = {}): Json {
  return {
    id,
    created_at: T0,
    payment_method: 'card',
    tendered_sen: null,
    change_sen: null,
    subtotal_sen: 900,
    promotion_discount_sen: 0,
    voucher_discount_sen: 0,
    manual_discount_sen: 0,
    sst_sen: 0,
    total_before_rounding_sen: 900,
    rounding_adjustment_sen: 0,
    total_sen: 900,
    applied_promotion_ids: [],
    cart_promotion_id: null,
    manual_discount_reasons: [],
    ...over,
  };
}

const LOAF = (qty: number): Json => ({ variant_id: 'v1', qty, item_name: 'Loaf', variant_name: 'Whole', unit_cost_sen: 200 });

function createPayload(over: { sale?: Json; saleLines?: Json[]; preorder?: Json; requestId?: string; id?: string } = {}): Json {
  const id = over.id ?? randomUUID();
  const sale = boSale(`s-${id}`, over.sale);
  return {
    request_id: over.requestId ?? randomUUID(),
    staff_id: 'own1',
    preorder: {
      id,
      customer_name: 'Aisyah',
      phone: '0123',
      pickup_at: '2026-11-26T02:00:00.000Z',
      notes: 'No nuts',
      lines: [LOAF(2)],
      ...over.preorder,
    },
    sale,
    sale_lines: over.saleLines ?? [line(sale.id as string, 0, { qty: 2, gross_sen: 900, net_sen: 900 })],
  };
}

describe('backoffice pre-orders', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  let t2: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    ({ owner, t1, t2 } = await seedPushServer(db));
  });

  const rpc = (user: string | null, fn: string, p: Json) =>
    as(db, user, async (tx) => (await tx.query<{ r: Json }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
  const create = (over: Parameters<typeof createPayload>[0] = {}) => rpc(owner, 'bo_create_preorder', createPayload(over));
  const update = (id: string, baseVersion: number, patch: Json, user: string | null = owner) =>
    rpc(user, 'bo_update_preorder', { id, base_version: baseVersion, staff_id: 'own1', patch });
  const cancel = (id: string, baseVersion: number, over: Json = {}) =>
    rpc(owner, 'bo_cancel_preorder', { id, base_version: baseVersion, request_id: randomUUID(), staff_id: 'own1', reason: 'Changed mind', method: 'card', ...over });
  const po = async (id: string) => one<Json>(db, `select * from preorders where id = $1`, [id]);
  const pull = async (user: string): Promise<Page> =>
    as(db, user, async (tx) => (await tx.query<{ r: Page }>(`select sync_pull(0, 1000) as r`)).rows[0]!.r);
  const rejected = (p: Promise<unknown>, reason: string) => expect(p).rejects.toThrow(`rejected: ${reason}`);

  describe('bo_create_preorder', () => {
    it('creates the sale, its lines and the pre-order, with receipts BO-000001 then BO-000002', async () => {
      const first = await create({ id: 'p1' });
      expect(first).toEqual({ status: 'ok', preorderId: 'p1', receiptNo: 'BO-000001' });
      const second = await create({ id: 'p2' });
      expect(second).toMatchObject({ status: 'ok', receiptNo: 'BO-000002' });

      expect(
        await one(db, `select device_id, shift_id, source, voucher_code, voucher_status, status, receipt_no, preorder_id, total_sen, business_date::text as d from sales where id = 's-p1'`),
      ).toEqual({ device_id: 'BO', shift_id: null, source: 'preorder', voucher_code: null, voucher_status: 'none', status: 'completed', receipt_no: 'BO-000001', preorder_id: 'p1', total_sen: 900, d: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10) }); // the server's date, not the browser's
      expect(await one(db, `select device_id, sale_id, line_index, qty from sale_lines where sale_id = 's-p1'`)).toEqual({
        device_id: 'BO', sale_id: 's-p1', line_index: 0, qty: 2,
      });
      const p = await po('p1');
      expect(p).toMatchObject({ device_id: 'BO', status: 'open', version: 1, sale_id: 's-p1', customer_name: 'Aisyah', notes: 'No nuts', staff_id: 'own1' });
      expect(p.lines).toEqual([LOAF(2)]);
      expect(await one(db, `select max_seq from device_receipt_seq where device_id = 'BO'`)).toEqual({ max_seq: 2 });
    });

    it('answers a replay by request_id with duplicate and creates nothing', async () => {
      await create({ id: 'p1', requestId: 'r1' });
      const again = await create({ id: 'p-other', requestId: 'r1' });
      expect(again).toEqual({ status: 'duplicate', preorderId: 'p1', receiptNo: 'BO-000001', at: expect.any(String) });
      expect(await count(db, `select 1 from preorders`)).toBe(1);
      expect(await count(db, `select 1 from sales`)).toBe(1);
      expect(await one(db, `select max_seq from device_receipt_seq where device_id = 'BO'`)).toEqual({ max_seq: 1 });
    });

    it('refuses an empty phone', async () => {
      await rejected(create({ preorder: { phone: '' } }), 'phone required');
      await rejected(create({ preorder: { phone: '  ' } }), 'phone required');
      expect(await count(db, `select 1 from preorders`)).toBe(0);
    });

    it('refuses wrong totals and writes nothing', async () => {
      await rejected(create({ sale: { total_sen: 800 } }), 'bad totals');
      expect(await count(db, `select 1 from sales`)).toBe(0);
      expect(await count(db, `select 1 from device_receipt_seq`)).toBe(0);
    });

    it('refuses a voucher discount, since the order carries no voucher', async () => {
      await rejected(
        create({
          sale: { voucher_discount_sen: 100, total_before_rounding_sen: 800, total_sen: 800 },
          saleLines: [line('x', 0, { qty: 2, gross_sen: 900, cart_discount_sen: 100, net_sen: 800 })],
        }),
        'bad totals',
      );
    });

    it('refuses sale lines that do not match the pre-order lines by position, variant and qty', async () => {
      await rejected(create({ saleLines: [line('x', 0, { variant_id: 'v1c', qty: 2, gross_sen: 900, net_sen: 900 })] }), 'lines mismatch');
      await rejected(create({ preorder: { lines: [LOAF(3)] } }), 'lines mismatch');
      await rejected(create({ preorder: { lines: [LOAF(2), LOAF(1)] } }), 'lines mismatch');
    });

    it('requires a customer name, a valid pickup time and at least one line', async () => {
      await rejected(create({ preorder: { customer_name: '  ' } }), 'bad payload');
      await rejected(create({ preorder: { pickup_at: 'tomorrow' } }), 'bad payload');
      await rejected(create({ preorder: { pickup_at: null } }), 'bad payload');
      await rejected(create({ preorder: { lines: [] }, saleLines: [] }), 'bad payload');
    });

    it('refuses an unknown variant', async () => {
      await rejected(
        create({
          preorder: { lines: [{ ...LOAF(2), variant_id: 'nope' }] },
          saleLines: [line('x', 0, { variant_id: 'nope', qty: 2, gross_sen: 900, net_sen: 900 })],
        }),
        'unknown variant',
      );
    });

    it('is owner only: a device gets not owner', async () => {
      await rejected(rpc(t1, 'bo_create_preorder', createPayload()), 'not owner');
    });

    it('lets a device pull it, reserves its stock, and leaves every shift untouched', async () => {
      await create({ id: 'p1' });
      const page = await pull(t1);
      const c = page.changes.find((x) => x.table === 'preorders' && x.id === 'p1')!;
      expect(c.row).toMatchObject({ device_id: 'BO', status: 'open', version: 1 });
      expect(await one(db, `select reserved, available from stock_levels where variant_id = 'v1'`)).toEqual({ reserved: 2, available: -2 });
      expect(await count(db, `select 1 from sales where shift_id is not null`)).toBe(0);
      expect(await count(db, `select 1 from stock_movements`)).toBe(0);
    });
  });

  describe('bo_update_preorder', () => {
    beforeEach(async () => {
      await create({ id: 'p1' });
    });

    it('returns a conflict with the server row for a stale base_version, and writes nothing', async () => {
      await update('p1', 1, { notes: 'First' });
      const r = await update('p1', 1, { notes: 'Second' });
      expect(r).toMatchObject({ status: 'conflict', server: { id: 'p1', notes: 'First', version: 2 } });
      expect(await po('p1')).toMatchObject({ notes: 'First', version: 2 });
    });

    it('edits notes, bumps the version and shows in the next pull', async () => {
      expect(await update('p1', 1, { notes: 'Gluten free', customer_name: 'Siti', phone: '999', pickup_at: '2026-11-27T04:00:00.000Z' })).toMatchObject({ status: 'ok', version: 2 });
      expect(await po('p1')).toMatchObject({ notes: 'Gluten free', customer_name: 'Siti', phone: '999', version: 2 });
      const row = (await pull(t1)).changes.find((x) => x.table === 'preorders')!.row!;
      expect(row).toMatchObject({ notes: 'Gluten free', version: 2 });
    });

    it('moves open to ready, and refuses ready back to open, ready to ready, or cancelled', async () => {
      expect(await update('p1', 1, { status: 'ready' })).toMatchObject({ status: 'ok' });
      expect(await po('p1')).toMatchObject({ status: 'ready', version: 2 });
      await rejected(update('p1', 2, { status: 'open' }), 'bad status');
      await rejected(update('p1', 2, { status: 'ready' }), 'bad status');
      await rejected(update('p1', 2, { status: 'cancelled' }), 'bad status');
      expect(await po('p1')).toMatchObject({ status: 'ready', version: 2 });
    });

    it('refuses a patch of lines, payment or nothing, and bad values', async () => {
      await rejected(update('p1', 1, { lines: [] }), 'bad payload');
      await rejected(update('p1', 1, { sale_id: 'x' }), 'bad payload');
      await rejected(update('p1', 1, {}), 'bad payload');
      await rejected(update('p1', 1, { customer_name: ' ' }), 'bad payload');
      await rejected(update('p1', 1, { pickup_at: 'soon' }), 'bad payload');
    });

    it('collects: one preorder_collect per line at the sale-time cost, taking stock off on_hand', async () => {
      await db.query(`insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('in1', 'T1', 'v1', 'supplier_in', 10, now(), 'stf1')`);
      await db.query(`update variants set cost_sen = 999 where id = 'v1'`);
      expect(await update('p1', 1, { status: 'collected' })).toMatchObject({ status: 'ok', version: 2 });
      const ms = (await db.query<Json>(`select device_id, type, qty, unit_cost_sen, ref_id, variant_id, staff_id from stock_movements where type = 'preorder_collect'`)).rows;
      expect(ms).toEqual([{ device_id: 'BO', type: 'preorder_collect', qty: -2, unit_cost_sen: 200, ref_id: 'p1', variant_id: 'v1', staff_id: 'own1' }]);
      expect(await one(db, `select on_hand, reserved from stock_levels where variant_id = 'v1'`)).toEqual({ on_hand: 8, reserved: 0 });
    });

    it('does not log its collect movements: a tablet derives them from the collected pre-order row', async () => {
      await update('p1', 1, { status: 'collected' });
      const page = await pull(t1);
      expect(page.changes.filter((x) => x.table === 'stock_movements')).toHaveLength(0);
      expect(page.changes.find((x) => x.table === 'preorders')!.row).toMatchObject({ status: 'collected', device_id: 'BO' });
    });

    it('refuses a collected or cancelled order as closed', async () => {
      await update('p1', 1, { status: 'collected' });
      await rejected(update('p1', 2, { notes: 'late' }), 'order closed');
      await create({ id: 'p2' });
      await cancel('p2', 1);
      await rejected(update('p2', 2, { notes: 'late' }), 'order closed');
    });

    it('is owner only and needs an active owner staff', async () => {
      await rejected(update('p1', 1, { notes: 'x' }, t1), 'not owner');
      await rejected(rpc(owner, 'bo_update_preorder', { id: 'p1', base_version: 1, staff_id: 'stf1', patch: { notes: 'x' } }), 'approver not owner');
    });

    it('cannot find a missing order', async () => {
      await rejected(update('zzz', 1, { notes: 'x' }), 'not found');
    });
  });

  describe('bo_cancel_preorder', () => {
    const refundOf = async (saleId: string) => one<Json>(db, `select * from refunds where sale_id = $1`, [saleId]);
    const odd = (over: Json = {}) => ({
      id: 'p1',
      sale: { subtotal_sen: 1003, total_before_rounding_sen: 1003, total_sen: 1003, ...over },
      saleLines: [line('x', 0, { qty: 1, unit_price_sen: 1003, gross_sen: 1003, net_sen: 1003 })],
      preorder: { lines: [LOAF(1)] },
    });

    it('refunds a card sale in full, unrounded, with a refund line per sale line and no stock movement', async () => {
      await create({ id: 'p1' });
      expect(await cancel('p1', 1)).toMatchObject({ status: 'ok' });
      expect(await refundOf('s-p1')).toMatchObject({
        device_id: 'BO', shift_id: null, approved_by: 'own1', staff_id: 'own1', is_void: false, method: 'card',
        total_before_rounding_sen: 900, rounding_adjustment_sen: 0, total_sen: 900, reason: 'Changed mind',
      });
      expect(await one(db, `select qty, net_sen, sst_sen, cost_sen, restock, device_id from refund_lines`)).toEqual({
        qty: 2, net_sen: 900, sst_sen: 0, cost_sen: 400, restock: false, device_id: 'BO',
      });
      expect(await po('p1')).toMatchObject({ status: 'cancelled', version: 2, cancel_reason: 'Changed mind', cancelled_by: 'own1' });
      expect((await po('p1')).cancelled_at).not.toBeNull();
      expect(await count(db, `select 1 from stock_movements`)).toBe(0);
      expect(await one(db, `select status from sales where id = 's-p1'`)).toEqual({ status: 'completed' });
    });

    it('refunds a cash sale exactly its total', async () => {
      await create({ id: 'p1', sale: { payment_method: 'cash', tendered_sen: 1000, change_sen: 100 } });
      await cancel('p1', 1, { method: 'cash' });
      expect(await refundOf('s-p1')).toMatchObject({ method: 'cash', total_sen: 900, rounding_adjustment_sen: 0 });
    });

    it('refunds a rounded cash sale exactly what it took (1003 paid as 1005)', async () => {
      await create(odd({ payment_method: 'cash', tendered_sen: 1100, change_sen: 95, rounding_adjustment_sen: 2, total_sen: 1005 }));
      await cancel('p1', 1, { method: 'cash' });
      expect(await refundOf('s-p1')).toMatchObject({ total_before_rounding_sen: 1003, rounding_adjustment_sen: 2, total_sen: 1005 });
    });

    it('rounds a cash refund of a duitnow sale to 5 sen: 1003 refunds 1005 (+2)', async () => {
      await create(odd({ payment_method: 'duitnow' }));
      await cancel('p1', 1, { method: 'cash' });
      expect(await refundOf('s-p1')).toMatchObject({ method: 'cash', total_before_rounding_sen: 1003, rounding_adjustment_sen: 2, total_sen: 1005 });
    });

    it('refuses a method that is neither the sale\'s own nor cash', async () => {
      await create({ id: 'p1' });
      await rejected(cancel('p1', 1, { method: 'tng' }), 'bad method');
    });

    it('answers a replay by request_id with duplicate and refunds once', async () => {
      await create({ id: 'p1' });
      await cancel('p1', 1, { request_id: 'rq' });
      expect(await cancel('p1', 1, { request_id: 'rq' })).toEqual({ status: 'duplicate' });
      expect(await count(db, `select 1 from refunds`)).toBe(1);
    });

    it('returns a conflict for a stale version and refuses a closed order', async () => {
      await create({ id: 'p1' });
      await update('p1', 1, { notes: 'edited' });
      expect(await cancel('p1', 1)).toMatchObject({ status: 'conflict', server: { id: 'p1', version: 2 } });
      expect(await count(db, `select 1 from refunds`)).toBe(0);
      await update('p1', 2, { status: 'collected' });
      await rejected(cancel('p1', 3), 'order closed');
    });

    it('needs a reason, an active owner and the owner role', async () => {
      await create({ id: 'p1' });
      await rejected(cancel('p1', 1, { reason: '  ' }), 'reason required');
      await rejected(cancel('p1', 1, { staff_id: 'stf1' }), 'approver not owner');
      await rejected(
        rpc(t1, 'bo_cancel_preorder', { id: 'p1', base_version: 1, request_id: 'x', staff_id: 'own1', reason: 'r', method: 'card' }),
        'not owner',
      );
    });
  });

  describe('with the tablet', () => {
    it('lets a tablet mark a back-office pre-order ready (begin_action allows device BO)', async () => {
      await create({ id: 'p1' });
      const ready = preorder({ id: 'p1', status: 'ready', version: 2, sale_id: 's-p1', lines: [LOAF(2)] });
      expect(await push(db, t1, 'sync_push_preorder', preorderAction(ready))).toMatchObject({ status: 'ok' });
      expect(await po('p1')).toMatchObject({ status: 'ready', version: 2, device_id: 'BO' });
    });

    it('refuses a tablet refund of a back-office sale (cancel it in the back office)', async () => {
      await create({ id: 'p1' });
      await push(db, t1, 'sync_push_shift', shiftAction(shift()));
      await expect(
        push(db, t1, 'sync_push_refund', refundAction('r1', 's-p1', [['s-p1-l0', 1]])),
      ).rejects.toThrow('rejected: wrong device');
      expect(await count(db, `select 1 from refunds where sale_id = 's-p1'`)).toBe(0);
    });

    it('refuses a tablet pre-order that points at a back-office sale', async () => {
      await create({ id: 'p1' });
      await expect(
        push(db, t1, 'sync_push_preorder', preorderAction(preorder({ id: 'steal', sale_id: 's-p1' }))),
      ).rejects.toThrow('rejected: wrong device');
      expect(await count(db, `select 1 from preorders where id = 'steal'`)).toBe(0);
    });

    it('lets a tablet change only the status of a back-office order: lines, sale, creation and staff stay', async () => {
      await create({ id: 'p1' });
      await push(db, t1, 'sync_push_shift', shiftAction(shift()));
      await push(db, t1, 'sync_push_sale', saleAction('ps1'));
      const before = await po('p1');
      const tampered = preorder({
        id: 'p1', status: 'ready', version: 2, sale_id: 'ps1', staff_id: 'stf1', created_at: '2026-01-01T00:00:00.000Z',
        lines: [{ variant_id: 'v1', qty: 9, item_name: 'Loaf', variant_name: 'Whole' }],
      });
      expect(await push(db, t1, 'sync_push_preorder', preorderAction(tampered))).toMatchObject({ status: 'ok' });
      expect(await po('p1')).toMatchObject({
        status: 'ready', version: 2, device_id: 'BO', sale_id: 's-p1', staff_id: before.staff_id,
        lines: before.lines, created_at: before.created_at,
      });
      const collected = preorder({ id: 'p1', status: 'collected', version: 3, sale_id: 'ps1', lines: [LOAF(9)] });
      expect(await push(db, t1, 'sync_push_preorder', preorderAction(collected))).toMatchObject({ status: 'ok' });
      expect(await po('p1')).toMatchObject({ status: 'collected', version: 3, sale_id: 's-p1', lines: before.lines });
    });

    it('still refuses a tablet that edits another tablet\'s pre-order', async () => {
      await push(db, t1, 'sync_push_shift', shiftAction(shift()));
      await push(db, t1, 'sync_push_sale', saleAction('ps1'));
      await push(db, t1, 'sync_push_preorder', preorderAction(preorder()));
      await expect(
        push(db, t2, 'sync_push_preorder', preorderAction(preorder({ device_id: 'T2', status: 'ready', version: 2 }))),
      ).rejects.toThrow('rejected: wrong device');
    });
  });
});
