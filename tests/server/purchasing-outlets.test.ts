import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, as, sharedServer } from './harness';
import * as fx from './fixtures';
import type { Json } from './fixtures';

/*
 * Purchasing meets outlets: an order is delivered to one outlet, and receiving it adds stock to that outlet only.
 */
let db: PGlite;
let owner: string;
let A: string;
let B: string;
let sup: string;
const server = sharedServer({ supabaseDefaults: true });
const rows = async <T = Json>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;
const call = <T = Json>(fn: string, p: unknown, user = owner): Promise<T> =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
const fail = (fn: string, p: unknown, user = owner): Promise<string> => call(fn, p, user).then(() => 'did not fail', (e: Error) => e.message);
const onHand = async (outlet: string, v = 'v1') =>
  (await rows<{ on_hand: number }>(`select on_hand from stock_levels_by_outlet where outlet_id = $1 and variant_id = $2`, [outlet, v]))[0]!.on_hand;
const newPo = (over: Json = {}) =>
  call<{ id: string; outletId: string }>('bo_po_save', {
    request_id: randomUUID(), supplier_id: sup, reference: '', remark: '', lines: [{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }], ...over,
  });
const sent = async (over: Json = {}) => {
  const po = await newPo(over);
  await call('bo_po_transition', { id: po.id, action: 'send' });
  return po;
};
const receive = async (po: string, qty = 4) => {
  const [l] = await rows<{ id: string }>(`select id from purchase_order_lines where po_id = $1`, [po]);
  return call<{ outletId: string }>('bo_po_receive', { po_id: po, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty }] });
};

beforeEach(async () => {
  db = server();
  ({ owner } = await fx.seedPushServer(db));
  A = (await rows<{ id: string }>(`select id from outlets where is_default`))[0]!.id;
  B = (await call<{ id: string }>('bo_save_outlet', { name: 'Mall branch', code: 'MALL' })).id;
  sup = (await call<{ id: string }>('bo_supplier_save', { name: 'Sweet Supplies' })).id;
});

describe('purchase orders and outlets', () => {
  it('delivers to the default outlet unless one is named, and receiving adds stock there only', async () => {
    const a0 = await onHand(A);
    const b0 = await onHand(B);
    const po = await sent();
    expect(po.outletId).toBe(A);
    expect((await receive(po.id)).outletId).toBe(A);
    expect(await onHand(A)).toBe(a0 + 4);
    expect(await onHand(B)).toBe(b0);
  });

  it('receives into the chosen outlet and records it on the receipt and the stock movement', async () => {
    const a0 = await onHand(A);
    const b0 = await onHand(B);
    const po = await sent({ outlet_id: B });
    expect(po.outletId).toBe(B);
    expect((await receive(po.id, 6)).outletId).toBe(B);
    expect(await onHand(B)).toBe(b0 + 6);
    expect(await onHand(A)).toBe(a0);
    expect((await rows(`select outlet_id from purchase_receipts where po_id = $1`, [po.id]))[0]).toEqual({ outlet_id: B });
    expect((await rows(`select outlet_id, type from stock_movements where id like 'po-%'`))).toEqual([{ outlet_id: B, type: 'supplier_in' }]);
    // The shop total is still the sum of the outlets.
    const total = (await rows<{ on_hand: number }>(`select on_hand from stock_levels where variant_id = 'v1'`))[0]!.on_hand;
    expect(total).toBe((await onHand(A)) + (await onHand(B)));
  });

  it('lets a draft change its outlet, and refuses it once sent', async () => {
    const po = await newPo();
    const edited = await call<{ outletId: string }>('bo_po_save', { id: po.id, supplier_id: sup, lines: [{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }], outlet_id: B });
    expect(edited.outletId).toBe(B);
    // An edit that names no outlet keeps it.
    expect((await call<{ outletId: string }>('bo_po_save', { id: po.id, supplier_id: sup, lines: [{ variant_id: 'v1', qty: 9, unit_cost_sen: 200 }] })).outletId).toBe(B);
    await call('bo_po_transition', { id: po.id, action: 'send' });
    await expect(db.query(`update purchase_orders set outlet_id = $1 where id = $2`, [A, po.id])).rejects.toThrow(/only a draft/);
  });

  it('refuses an outlet of another shop, an unknown one, and a switched-off one', async () => {
    const other = await addShop(db, 'Other shop');
    const foreign = (await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]))[0]!.id;
    expect(await fail('bo_po_save', { request_id: randomUUID(), supplier_id: sup, outlet_id: foreign, lines: [{ variant_id: 'v1', qty: 1, unit_cost_sen: 1 }] })).toContain('unknown outlet');
    expect(await fail('bo_po_save', { request_id: randomUUID(), supplier_id: sup, outlet_id: randomUUID(), lines: [{ variant_id: 'v1', qty: 1, unit_cost_sen: 1 }] })).toContain('unknown outlet');
    await as(db, owner, (tx) => tx.query(`select bo_set_outlet_active($1, false)`, [B]));
    expect(await fail('bo_po_save', { request_id: randomUUID(), supplier_id: sup, outlet_id: B, lines: [{ variant_id: 'v1', qty: 1, unit_cost_sen: 1 }] })).toContain('switched off');
  });

  it('refuses to receive into an outlet that was switched off after the order was made', async () => {
    const po = await sent({ outlet_id: B });
    await db.query(`update outlets set active = false where id = $1`, [B]); // (the RPC now refuses while an order is on its way)
    const [l] = await rows<{ id: string }>(`select id from purchase_order_lines where po_id = $1`, [po.id]);
    expect(await fail('bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty: 1 }] })).toContain('switched off');
    expect(await rows(`select 1 from purchase_receipts where po_id = $1`, [po.id])).toHaveLength(0);
  });

  it('backfills existing orders and receipts to the shop default outlet (columns are NOT NULL)', async () => {
    const nulls = await rows<{ t: string }>(
      `select 'o' as t from purchase_orders where outlet_id is null union all select 'r' from purchase_receipts where outlet_id is null`);
    expect(nulls).toHaveLength(0);
    const col = await rows<{ is_nullable: string }>(
      `select is_nullable from information_schema.columns where table_name = 'purchase_orders' and column_name = 'outlet_id'`);
    expect(col[0]!.is_nullable).toBe('NO');
  });
});
