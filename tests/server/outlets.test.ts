import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, movement, preorder, preorderAction, refundAction, resetReceipts, saleAction, shift, shiftAction, stockAction, type Json } from './fixtures';

/*
 * Multiple outlets (stage 4b): outlets, the device assignment log, per-outlet stock, and the reports' outlet filter.
 */
const SUPABASE = join(import.meta.dirname, '..', '..', 'supabase');

let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
let A: string; // the default outlet
let B: string; // a second outlet

const server = sharedServer({ supabaseDefaults: true });

const push = (user: string, fn: string, p: Json) => fx.push(db, user, fn, p);
const count = (sql: string, params: unknown[] = []) => fx.count(db, sql, params);
const rows = async <T = Json>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;
const rpc = <T = Json>(user: string, sql: string, params: unknown[] = []): Promise<T> =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(sql, params)).rows[0]!.r);
const pull = (user: string, after = 0) => rpc<Json & { changes: Json[]; outlet: Json; openingStock?: Json[] }>(user, `select sync_pull($1, 500) as r`, [after]);

const ago = (ms = 1000) => new Date(Date.now() - ms).toISOString();
const ahead = (ms = 60_000) => new Date(Date.now() + ms).toISOString();

/** The same action, written by another device (ids of the device inside it change, nothing else). */
function forDevice(a: Json, dev: string): Json {
  const out = JSON.parse(JSON.stringify(a)) as Json;
  const fix = (o: unknown) => {
    if (o && typeof o === 'object' && 'device_id' in (o as Json)) (o as Json).device_id = dev;
  };
  for (const v of Object.values(out)) Array.isArray(v) ? v.forEach(fix) : fix(v);
  const s = out.sale as Json | undefined;
  if (s) s.receipt_no = String(s.receipt_no).replace(/^T1/, dev);
  return out;
}

async function saveOutlet(p: Json, user = owner): Promise<Json> {
  return rpc(user, `select bo_save_outlet($1::jsonb) as r`, [JSON.stringify(p)]);
}
const moveDevice = (dev: string, outlet: string, user = owner) =>
  rpc(user, `select bo_move_device($1, $2::uuid) as r`, [dev, outlet]);
const adjust = (variant: string, qty: number, outlet: string | null, over: Json = {}) =>
  rpc(owner, `select bo_adjust_stock($1::jsonb) as r`, [
    JSON.stringify({ id: randomUUID(), request_id: randomUUID(), variant_id: variant, qty, reason: 'Count', staff_id: 'own1', ...(outlet ? { outlet_id: outlet } : {}), ...over }),
  ]);
const onHand = async (outlet: string, variant = 'v1'): Promise<number> =>
  (await rows<{ on_hand: number }>(`select on_hand from stock_levels_by_outlet where outlet_id = $1 and variant_id = $2`, [outlet, variant]))[0]?.on_hand ?? 0;
const totalOnHand = async (variant = 'v1'): Promise<number> =>
  (await rows<{ on_hand: number }>(`select on_hand from stock_levels where variant_id = $1`, [variant]))[0]!.on_hand;

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  A = (await rows<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [DEFAULT_SHOP]))[0]!.id;
  B = ((await saveOutlet({ name: 'Mall branch', code: 'MALL', address: '1 Mall Rd', phone: '03-1111' })) as { id: string }).id;
  // T1 works at A (the default), T2 at B.
  await moveDevice('T2', B);
  // The move happened "long ago" and the tablet has already learned of it (so the tests' clocks can sit in the past).
  await db.query(
    `update device_outlet_assignments set from_at = now() - interval '1 day', acked_at = now() where device_id = 'T2' and outlet_id = $1`,
    [B],
  );
});

describe('outlets', () => {
  it('gives every shop a default outlet named after it, and a new shop one too', async () => {
    expect(await rows(`select name, code, is_default, active from outlets where id = $1`, [A])).toEqual([
      { name: 'Test shop', code: 'MAIN', is_default: true, active: true },
    ]);
    const other = await addShop(db, 'Second shop');
    expect(await rows(`select name, is_default from outlets where shop_id = $1`, [other])).toEqual([{ name: 'Second shop', is_default: true }]);
    const u = await addUser(db, 'owner', undefined, other);
    // create_shop (a signed-in user) seeds its own too
    const made = await rpc<string>(u, `select create_shop('Bakery Three') as r`);
    expect(await rows(`select name, is_default from outlets where shop_id = $1`, [made])).toEqual([{ name: 'Bakery Three', is_default: true }]);
  });

  it('creates, edits and lists outlets for an owner with the settings permission, refusing duplicates and bad input', async () => {
    const edited = (await saveOutlet({ id: B, name: 'Mall', code: 'mall2', address: '', phone: '' })) as Json;
    expect(edited).toMatchObject({ name: 'Mall', code: 'MALL2', address: '', phone: '' });
    await expect(saveOutlet({ name: 'mall', code: 'X1' })).rejects.toThrow('rejected: that name is already used');
    await expect(saveOutlet({ name: 'Other', code: 'MAIN' })).rejects.toThrow('rejected: that code is already used');
    await expect(saveOutlet({ name: 'Other', code: 'no spaces' })).rejects.toThrow('rejected: bad code');
    await expect(saveOutlet({ name: '  ', code: 'ZZ' })).rejects.toThrow('rejected: bad name');
    await expect(saveOutlet({ id: randomUUID(), name: 'X', code: 'X' })).rejects.toThrow('rejected: unknown outlet');
    // a tablet and a manager without the settings permission cannot manage outlets
    await expect(saveOutlet({ name: 'Nope', code: 'NO' }, t1)).rejects.toThrow();
    const mgr = await addUser(db, 'manager');
    const limited = (await rows<{ id: string }>(`select id from shop_roles where shop_id = $1 and preset = 'cashier'`, [DEFAULT_SHOP]))[0]!.id;
    await db.query(`update shop_members set role_id = $1 where user_id = $2`, [limited, mgr]);
    await expect(saveOutlet({ name: 'Nope', code: 'NO' }, mgr)).rejects.toThrow('no permission');
  });

  it('keeps exactly one default, never switches it off, and moves it on request', async () => {
    await expect(rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [A])).rejects.toThrow('rejected: the default outlet cannot be switched off');
    await rpc(owner, `select bo_set_default_outlet($1::uuid) as r`, [B]);
    expect(await rows(`select id from outlets where shop_id = $1 and is_default`, [DEFAULT_SHOP])).toEqual([{ id: B }]);
    await expect(db.query(`update outlets set is_default = true where id = $1`, [A])).rejects.toThrow();
    await expect(db.query(`update outlets set is_default = false, active = false where id = $1`, [B])).rejects.toThrow();
    // a switched-off outlet cannot be the default
    await moveDevice('T2', A);
    await rpc(owner, `select bo_set_default_outlet($1::uuid) as r`, [A]);
    await rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [B]);
    await expect(rpc(owner, `select bo_set_default_outlet($1::uuid) as r`, [B])).rejects.toThrow('rejected: outlet is switched off');
  });

  it('never deletes an outlet, and refuses to switch one off while it is in use', async () => {
    await expect(db.query(`delete from outlets where id = $1`, [B])).rejects.toThrow('never deleted');
    // T2 is bound to B
    await expect(rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [B])).rejects.toThrow('move its devices');
    await moveDevice('T2', A);
    // an open pre-order at B
    await db.query(
      `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id, outlet_id)
       values ('poB', 'BO', 'X', '1', now(), 'open', '[]'::jsonb, 'sx', 1, now(), now(), 'stf1', $1)`,
      [B],
    );
    await expect(rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [B])).rejects.toThrow('open pre-orders');
    await db.query(`update preorders set status = 'cancelled' where id = 'poB'`);
    await rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [B]);
    expect(await rows(`select active from outlets where id = $1`, [B])).toEqual([{ active: false }]);
    // history stays, the outlet can come back
    await rpc(owner, `select bo_set_outlet_active($1::uuid, true) as r`, [B]);
  });

  it('refuses to switch one off while a purchase order is on its way there or a stock-take is open there', async () => {
    await moveDevice('T2', A);
    const off = () => rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [B]);
    const call = <T = Json>(fn: string, p: Json) => rpc<T>(owner, `select ${fn}($1::jsonb) as r`, [JSON.stringify(p)]);
    const sup = (await call<{ id: string }>('bo_supplier_save', { name: 'Sup' })).id;
    const po = (await call<{ id: string }>('bo_po_save', { request_id: 'po1', supplier_id: sup, outlet_id: B, lines: [{ variant_id: 'v1', qty: 4, unit_cost_sen: 100 }] })).id;
    await call('bo_po_transition', { id: po, action: 'send' });
    await expect(off()).rejects.toThrow('purchase order');
    const line = (await rows<{ id: string }>(`select id from purchase_order_lines where po_id = $1`, [po]))[0]!.id;
    await call('bo_po_receive', { po_id: po, request_id: 'r1', lines: [{ po_line_id: line, qty: 1 }] });
    await expect(off()).rejects.toThrow('purchase order'); // partly received
    await call('bo_po_transition', { id: po, action: 'close_short', reason: 'no more' });
    const take = (await call<{ id: string }>('bo_stocktake_save', { request_id: 'st1', outlet_id: B })).id;
    await expect(off()).rejects.toThrow('open stock-take');
    await call('bo_stocktake_cancel', { id: take, request_id: 'c1', reason: 'not now' });
    await off();
    expect(await rows(`select active from outlets where id = $1`, [B])).toEqual([{ active: false }]);
  });

  it('writes audit rows for outlet changes and device moves', async () => {
    await saveOutlet({ id: B, name: 'Mall', code: 'MALL' });
    await rpc(owner, `select bo_set_default_outlet($1::uuid) as r`, [B]);
    await moveDevice('T1', B);
    const actions = (await rows<{ action: string }>(`select action from audit_log where shop_id = $1 order by id`, [DEFAULT_SHOP])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['outlet.create', 'outlet.update', 'outlet.default', 'device.move']));
    const mv = await rows<{ entity_id: string; before: Json; after: Json }>(`select entity_id, before, after from audit_log where action = 'device.move' and entity_id = 'T1'`);
    expect(mv[0]).toMatchObject({ entity_id: 'T1', after: { outlet_id: B } });
  });
});

describe('a tablet and its outlet', () => {
  it('cannot claim another outlet through its payload', async () => {
    const t = ago(5000);
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { outlet_id: B, opened_at: t })));
    const sale = saleAction('s1', { outlet_id: B, created_at: t });
    (sale.lines as Json[]).forEach((l) => (l.outlet_id = B));
    (sale.movements as Json[]).forEach((m) => (m.outlet_id = B));
    await push(t1, 'sync_push_sale', sale);
    await push(t1, 'sync_push_cash', fx.cashAction('c1', { outlet_id: B, created_at: t }));
    await push(t1, 'sync_push_stock', stockAction([movement('m-in', { type: 'supplier_in', qty: 5, outlet_id: B, created_at: t })]));
    await push(t1, 'sync_push_preorder', preorderAction(preorder({ id: 'po9', sale_id: null, outlet_id: B, frozen_lines: [{ line_id: 'ln0', variant_id: 'v1', qty: 2, unit_price_sen: 450, promotion_id: null, promotion_discount_sen: 0 }], due_sen: 900 })));
    for (const t of ['shifts', 'sales', 'cash_movements', 'stock_movements', 'preorders']) {
      expect(await rows(`select distinct outlet_id from ${t}`), t).toEqual([{ outlet_id: A }]);
    }
    // the payload cannot name a row of another shop either
    const other = await addShop(db, 'Rival');
    const rival = (await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]))[0]!.id;
    await push(t1, 'sync_push_stock', stockAction([movement('m-in2', { type: 'supplier_in', qty: 1, outlet_id: rival })]));
    expect(await rows(`select outlet_id from stock_movements where id = 'm-in2'`)).toEqual([{ outlet_id: A }]);
  });

  it('opens one shift per drawer: a second tablet at an outlet gets its own, one sharing a drawer waits', async () => {
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(5000) })));
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(4000) })));
    expect(await rows(`select id, outlet_id from shifts order by id`)).toEqual([
      { id: 'sh1', outlet_id: A },
      { id: 'shB', outlet_id: B },
    ]);
    const t3 = await addUser(db, 'device', 'T3');
    const t4 = await addUser(db, 'device', 'T4');
    await push(t3, 'sync_push_shift', shiftAction(shift('sh3', { device_id: 'T3', opened_at: ago(3000) })));
    expect(await rows(`select count(distinct drawer_id)::int as n from shifts where closed_at is null`)).toEqual([{ n: 3 }]);
    await rpc(owner, `select bo_set_device_drawer('T4', 'T3') as r`);
    await expect(push(t4, 'sync_push_shift', shiftAction(shift('sh4', { device_id: 'T4', opened_at: ago(2000) })))).rejects.toThrow('rejected: shift already open');
  });

  it('puts sales and cash of a shift in the shift\'s outlet', async () => {
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(4000) })));
    await push(t2, 'sync_push_sale', forDevice(saleAction('sB', { shift_id: 'shB', device_id: 'T2' }), 'T2'));
    await push(t2, 'sync_push_cash', forDevice(fx.cashAction('cB', { shift_id: 'shB' }), 'T2'));
    expect(await rows(`select outlet_id from sales where id = 'sB'`)).toEqual([{ outlet_id: B }]);
    expect(await rows(`select outlet_id from cash_movements where id = 'cB'`)).toEqual([{ outlet_id: B }]);
    expect(await rows(`select distinct outlet_id from stock_movements`)).toEqual([{ outlet_id: B }]);
  });

  it('refuses to move a device while the server knows it has an open shift', async () => {
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(4000) })));
    await expect(moveDevice('T2', A)).rejects.toThrow('rejected: the device has an open shift');
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(4000), closed_at: ago(100), closed_by: 'stf1', counted_cash_sen: 10000, expected_cash_sen: 10000, version: 2 }), 1));
    await moveDevice('T2', A);
    expect(await rows(`select outlet_id from device_outlet_assignments where device_id = 'T2' order by from_at desc limit 1`)).toEqual([{ outlet_id: A }]);
  });

  it('lands queued actions of a moved device in the outlet they were made at', async () => {
    // T1 (at A) has a shift and a sale queued that the server has not seen, then the owner moves it to B.
    const made = ago(60_000);
    await moveDevice('T1', B);
    // It pushes before it has learned of the move, with a clock that runs far ahead: still outlet A.
    await push(t1, 'sync_push_shift', shiftAction(shift('shOld', { opened_at: ahead(3_600_000) })));
    await push(t1, 'sync_push_sale', saleAction('sOld', { shift_id: 'shOld', created_at: ahead(3_600_000) }));
    await push(t1, 'sync_push_stock', stockAction([movement('mOld', { type: 'baked_in', qty: 3, created_at: ahead(3_600_000) })]));
    expect(await rows(`select outlet_id from shifts where id = 'shOld'`)).toEqual([{ outlet_id: A }]);
    expect(await rows(`select outlet_id from sales where id = 'sOld'`)).toEqual([{ outlet_id: A }]);
    expect(await rows(`select outlet_id from stock_movements where id = 'mOld'`)).toEqual([{ outlet_id: A }]);
    // The tablet pulls and learns it is at B. A late action with a time before the move is still A's ...
    const first = await pull(t1);
    expect(first.outlet).toMatchObject({ id: B, name: 'Mall branch', address: '1 Mall Rd', phone: '03-1111' });
    await push(t1, 'sync_push_stock', stockAction([movement('mLate', { type: 'baked_in', qty: 2, created_at: made })]));
    expect(await rows(`select outlet_id from stock_movements where id = 'mLate'`)).toEqual([{ outlet_id: A }]);
    // ... and one made after it is B's, even though the old shift is still open on the tablet: a shift never splits.
    await push(t1, 'sync_push_stock', stockAction([movement('mNew', { type: 'baked_in', qty: 4, created_at: ahead(5000) })]));
    expect(await rows(`select outlet_id from stock_movements where id = 'mNew'`)).toEqual([{ outlet_id: B }]);
    await push(t1, 'sync_push_sale', saleAction('sInShift', { shift_id: 'shOld', created_at: ahead(5000) }));
    expect(await rows(`select outlet_id from sales where id = 'sInShift'`)).toEqual([{ outlet_id: A }]);
    expect(await rows(`select distinct outlet_id from stock_movements where ref_id = 'sInShift'`)).toEqual([{ outlet_id: A }]);
  });

  it('keeps the two outlets\' stock apart across sale, refund, adjustment, markdown and pre-order', async () => {
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(9000) })));
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(9000) })));
    await adjust('v1', 20, A);
    await adjust('v1', 30, B);
    expect([await onHand(A), await onHand(B), await totalOnHand()]).toEqual([20, 30, 50]);
    // sale of 2 at A (T1), refund of one unit back into A
    await push(t1, 'sync_push_sale', saleAction('sA', { created_at: ago(8000) }));
    expect([await onHand(A), await onHand(B)]).toEqual([18, 30]);
    await push(t1, 'sync_push_refund', refundAction('rfA', 'sA', [['sA-l0', 1]], { created_at: ago(7000) }));
    expect([await onHand(A), await onHand(B)]).toEqual([19, 30]);
    expect(await rows(`select outlet_id from refunds where id = 'rfA'`)).toEqual([{ outlet_id: A }]);
    // sale of 2 at B (T2)
    await push(t2, 'sync_push_sale', forDevice(saleAction('sB', { shift_id: 'shB', created_at: ago(6000) }), 'T2'));
    expect([await onHand(A), await onHand(B)]).toEqual([19, 28]);
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(9000), closed_at: ago(5500), closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, version: 2 }), 1));
    // adjustment at B with a count taken against B's own on-hand
    await adjust('v1', -3, B, { expected_on_hand: 28 });
    await expect(adjust('v1', -1, B, { expected_on_hand: 19 })).rejects.toThrow('rejected: stock changed');
    expect([await onHand(A), await onHand(B)]).toEqual([19, 25]);
    // markdown at B
    await push(t2, 'sync_push_stock', stockAction([
      movement('mdo', { device_id: 'T2', type: 'markdown_out', qty: -5, created_at: ago(5000) }),
      movement('mdi', { device_id: 'T2', type: 'markdown_in', qty: 5, variant_id: 'v1c', created_at: ago(5000) }),
    ]));
    expect([await onHand(A), await onHand(B), await onHand(B, 'v1c'), await onHand(A, 'v1c')]).toEqual([19, 20, 5, 0]);
    // a pre-order taken at A reserves at A only
    await push(t1, 'sync_push_preorder', preorderAction(preorder({
      id: 'po1', sale_id: null, pickup_at: ahead(86_400_000),
      frozen_lines: [{ line_id: 'ln0', variant_id: 'v1', qty: 2, unit_price_sen: 450, promotion_id: null, promotion_discount_sen: 0 }], due_sen: 900,
    })));
    const lv = await rows<{ outlet_id: string; reserved: number; available: number }>(`select outlet_id, reserved, available from stock_levels_by_outlet where variant_id = 'v1' order by outlet_name`);
    expect(lv.find((r) => r.outlet_id === A)).toMatchObject({ reserved: 2, available: 17 });
    expect(lv.find((r) => r.outlet_id === B)).toMatchObject({ reserved: 0, available: 20 });
    // The device is moved to B after the order: collecting it takes the stock from A, where it was taken.
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(9000), closed_at: ago(2000), closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, version: 2 }), 1));
    await moveDevice('T1', B);
    await pull(t1);
    await push(t1, 'sync_push_shift', shiftAction(shift('sh9', { opened_at: ahead(1000) })));
    const collect = saleAction('sCol', { shift_id: 'sh9', source: 'preorder', preorder_id: 'po1', created_at: ahead(2000) });
    collect.lines = [line('sCol', 0, { qty: 2, gross_sen: 900, net_sen: 900 })];
    collect.movements = [movement('sCol-pc', { type: 'preorder_collect', qty: -2, ref_id: 'po1' })];
    await push(t1, 'sync_push_sale', collect);
    expect(await rows(`select outlet_id from sales where id = 'sCol'`)).toEqual([{ outlet_id: B }]);
    expect(await rows(`select outlet_id from stock_movements where id = 'sCol-pc'`)).toEqual([{ outlet_id: A }]);
    expect([await onHand(A), await onHand(B), await totalOnHand()]).toEqual([17, 20, 37]);
  });

  it('returns a refund to the outlet of the device that makes it', async () => {
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(9000) })));
    await adjust('v1', 10, A);
    await push(t1, 'sync_push_sale', saleAction('sA', { created_at: ago(8000) }));
    // T1 is closed out and moved to B; it refunds its own old sale from there
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(9000), closed_at: ago(2000), closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, version: 2 }), 1));
    await moveDevice('T1', B);
    await pull(t1);
    await push(t1, 'sync_push_shift', shiftAction(shift('sh2', { opened_at: ahead(1000) })));
    await push(t1, 'sync_push_refund', refundAction('rf1', 'sA', [['sA-l0', 1]], { shift_id: 'sh2', created_at: ahead(2000) }));
    expect(await rows(`select outlet_id from refunds where id = 'rf1'`)).toEqual([{ outlet_id: B }]);
    expect([await onHand(A), await onHand(B)]).toEqual([8, 1]);
  });
});

describe('tablet pull', () => {
  it('gives stock adjustments and pre-orders of its own outlet only, with the outlet\'s details', async () => {
    await adjust('v1', 5, A);
    await adjust('v1', 7, B);
    const mk = (id: string, outlet: string) =>
      db.query(
        `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id, outlet_id)
         values ($1, 'BO', 'X', '1', now(), 'open', '[]'::jsonb, 's-' || $1, 1, now(), now(), 'stf1', $2)`,
        [id, outlet],
      );
    await mk('poA', A);
    await mk('poB', B);
    const mine = async (u: string) => {
      const p = await pull(u);
      return {
        moves: p.changes.filter((c) => c.table === 'stock_movements').map((c) => (c.row as Json).qty),
        orders: p.changes.filter((c) => c.table === 'preorders').map((c) => c.id),
        leaked: p.changes.some((c) => c.row && 'outlet_id' in (c.row as Json)),
        outlet: p.outlet.name,
      };
    };
    expect(await mine(t1)).toEqual({ moves: [5], orders: ['poA'], leaked: false, outlet: 'Test shop' });
    expect(await mine(t2)).toEqual({ moves: [7], orders: ['poB'], leaked: false, outlet: 'Mall branch' });
  });

  it('falls back to the shop\'s address and phone when the outlet has none', async () => {
    await db.query(`insert into settings (id, address, phone) values ('settings', 'Shop Rd 1', '03-0000') on conflict (shop_id) do update set address = excluded.address, phone = excluded.phone`);
    expect((await pull(t1)).outlet).toMatchObject({ address: 'Shop Rd 1', phone: '03-0000' });
    expect((await pull(t2)).outlet).toMatchObject({ address: '1 Mall Rd', phone: '03-1111' });
  });

  it('sends a moved device a new assignment and, from cursor 0, the new outlet\'s stock it will never get as rows', async () => {
    await adjust('v1', 5, A);
    await adjust('v1', 7, B);
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(9000) })));
    await push(t2, 'sync_push_sale', forDevice(saleAction('sB', { shift_id: 'shB', created_at: ago(8000) }), 'T2'));
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(9000), closed_at: ago(2000), closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, version: 2 }), 1));
    const before = (await pull(t1)).outlet.assignmentId;
    await moveDevice('T1', B);
    const after = await pull(t1, 0);
    expect(after.outlet).toMatchObject({ id: B });
    expect(after.outlet.assignmentId).not.toBe(before);
    expect(after.changes.filter((c) => c.table === 'stock_movements').map((c) => (c.row as Json).qty)).toEqual([7]);
    // the sale of 2 at B is not an adjustment: it comes as an opening balance
    expect(after.openingStock).toEqual([{ variant_id: 'v1', on_hand: -2 }]);
    // an ordinary incremental pull does not repeat it
    expect((await pull(t1, 999999)).openingStock).toBeUndefined();
  });
});

describe('cross-shop outlets', () => {
  it('refuses another shop\'s outlet everywhere an outlet is named', async () => {
    const other = await addShop(db, 'Rival');
    const rival = (await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]))[0]!.id;
    await expect(adjust('v1', 1, rival)).rejects.toThrow('rejected: unknown outlet');
    await expect(adjust('v1', 1, 'not-a-uuid')).rejects.toThrow('rejected: unknown outlet');
    await expect(moveDevice('T1', rival)).rejects.toThrow('rejected: unknown outlet');
    await expect(rpc(owner, `select bo_set_default_outlet($1::uuid) as r`, [rival])).rejects.toThrow('rejected: unknown outlet');
    await expect(rpc(owner, `select bo_sales_summary(current_date, current_date, $1::uuid) as r`, [rival])).rejects.toThrow('rejected: unknown outlet');
    await expect(
      db.query(
        `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id, outlet_id) values ('x', 'BO', 'v1', 'adjustment', 1, now(), 'own1', $1)`,
        [rival],
      ),
    ).rejects.toThrow(/foreign key|violates/);
    await expect(
      db.query(`insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at) values ($1, 'T1', $2, now())`, [DEFAULT_SHOP, rival]),
    ).rejects.toThrow(/foreign key|violates/);
  });

  it('requires an outlet for a stock write only when the shop has more than one active outlet, and refuses a switched-off one', async () => {
    await expect(adjust('v1', 1, null)).rejects.toThrow('rejected: outlet required');
    await moveDevice('T2', A);
    await rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [B]);
    await adjust('v1', 1, null); // one active outlet: the default is used
    expect(await onHand(A)).toBe(1);
    await expect(adjust('v1', 1, B)).rejects.toThrow('rejected: outlet is switched off');
  });
});

describe('reports per outlet', () => {
  async function twoOutletDay(): Promise<void> {
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(9000) })));
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(9000) })));
    await push(t1, 'sync_push_sale', saleAction('sA', { created_at: ago(8000) }));
    await push(t1, 'sync_push_sale', saleAction('sA2', { created_at: ago(7500) }));
    await push(t2, 'sync_push_sale', forDevice(saleAction('sB', { shift_id: 'shB', created_at: ago(6000) }), 'T2'));
    await push(t1, 'sync_push_refund', refundAction('rfA', 'sA', [['sA-l0', 1]], { created_at: ago(5000) }));
  }
  const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  it('makes the all-outlets totals the sum of each outlet', async () => {
    await twoOutletDay();
    const d = today();
    const all = await rpc<Json[]>(owner, `select bo_sales_summary($1::date, $1::date, null) as r`, [d]);
    const a = await rpc<Json[]>(owner, `select bo_sales_summary($1::date, $1::date, $2::uuid) as r`, [d, A]);
    const b = await rpc<Json[]>(owner, `select bo_sales_summary($1::date, $1::date, $2::uuid) as r`, [d, B]);
    const old = await rpc<Json[]>(owner, `select bo_sales_summary($1::date, $1::date) as r`, [d]);
    expect(all).toEqual(old);
    for (const k of ['salesSen', 'salesCount', 'refundsSen', 'refundsCount', 'netSen', 'revenueSen', 'costSen', 'profitSen']) {
      expect(all[0]![k], k).toBe((a[0]![k] as number) + (b[0]![k] as number));
    }
    expect(a[0]).toMatchObject({ salesCount: 2, refundsCount: 1 });
    expect(b[0]).toMatchObject({ salesCount: 1, refundsCount: 0 });
    // the dashboard and the sales list agree
    const dash = (o: string | null) => rpc<{ totals: Json }>(owner, `select bo_dashboard($1::date, $1::date, '00:00', '23:59', $2::uuid) as r`, [d, o]);
    expect((await dash(null)).totals.billNettSen).toBe(((await dash(A)).totals.billNettSen as number) + ((await dash(B)).totals.billNettSen as number));
    expect((await dash(B)).totals.billCount).toBe(1);
    const list = (o: string | null) =>
      rpc<{ rows: Json[] }>(owner, `select bo_search_sales($1::date, $1::date, null, false, 50, 0, null, null, $2::uuid) as r`, [d, o]);
    expect((await list(null)).rows).toHaveLength(3);
    expect((await list(B)).rows.map((r) => r.id)).toEqual(['sB']);
    const series = (o: string | null) => rpc<Json>(owner, `select bo_sales_series($1::date, $1::date, '00:00', '23:59', 'day', null, null, $2::uuid) as r`, [d, o]);
    expect(JSON.stringify(await series(null))).toContain('"bills"');
  });

  it('adds a per-outlet split to the daily report only when there is more than one outlet', async () => {
    await twoOutletDay();
    const snap = async () =>
      (await db.query<{ r: Json }>(`select report_snapshot($1, $2::date) as r`, [DEFAULT_SHOP, today()])).rows[0]!.r;
    const multi = await snap();
    expect((multi.outlets as Json[]).map((o) => o.name)).toEqual(['Test shop', 'Mall branch']);
    const sum = (multi.outlets as Array<{ summary: { salesSen: number } }>).reduce((n, o) => n + o.summary.salesSen, 0);
    expect(sum).toBe((multi.summary as { salesSen: number }).salesSen);
    // low stock is judged per outlet and names the outlet
    await db.query(`update variants set low_stock_threshold = 5 where id = 'v1'`);
    await adjust('v1', 50, A);
    const first = (await snap()).stock as { low: Array<{ item: string }>; negative: Array<{ item: string }> };
    expect(first.negative.map((l) => l.item)).toEqual(['Loaf - Whole @ Mall branch']);
    expect(first.low.map((l) => l.item).filter((i) => !i.includes('clearance'))).toEqual([]);
    await adjust('v1', 4, B); // B: -2 + 4 = 2, under the threshold of 5; A holds plenty
    const low = (await snap()).stock as { low: Array<{ item: string }>; negative: Array<{ item: string }> };
    expect(low.low.map((l) => l.item).filter((i) => !i.includes('clearance'))).toEqual(['Loaf - Whole @ Mall branch']);
    expect(low.negative).toEqual([]);
    // one outlet left in use: no split and plain names, as before (a switched-off outlet that sold nothing that day does not count)
    await push(t2, 'sync_push_shift', shiftAction(shift('shB', { device_id: 'T2', opened_at: ago(9000), closed_at: ago(100), closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, version: 2 }), 1));
    await moveDevice('T2', A);
    await rpc(owner, `select bo_set_outlet_active($1::uuid, false) as r`, [B]);
    const yesterday = new Date(Date.now() + 8 * 3600_000 - 86_400_000).toISOString().slice(0, 10);
    const single = (await db.query<{ r: Json }>(`select report_snapshot($1, $2::date) as r`, [DEFAULT_SHOP, yesterday])).rows[0]!.r;
    expect(single.outlets).toBeUndefined();
    expect(JSON.stringify(single)).not.toContain(' @ ');
  });
});

describe('daily report: an outlet with only a refund that day', () => {
  it('is still listed in the per-outlet split (even if switched off), and the split adds up', async () => {
    const d = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(9000) })));
    await push(t1, 'sync_push_sale', saleAction('sA', { created_at: ago(8000) }));
    await push(t1, 'sync_push_sale', saleAction('sA2', { created_at: ago(7500) }));
    await push(t1, 'sync_push_refund', refundAction('rfA', 'sA', [['sA-l0', 1]], { created_at: ago(5000) }));
    // B's only trace today is the refund (its sale was on an earlier day), and B is switched off.
    await db.exec(`alter table sales disable trigger user; alter table refunds disable trigger user; alter table outlets disable trigger user;`);
    await db.query(`update refunds set outlet_id = $1 where id = 'rfA'`, [B]);
    await db.query(`update sales set outlet_id = $1, business_date = business_date - 1 where id = 'sA'`, [B]);
    await db.query(`update outlets set active = false where id = $1`, [B]);
    await db.exec(`alter table sales enable trigger user; alter table refunds enable trigger user; alter table outlets enable trigger user;`);
    const snap = (await db.query<{ r: Json }>(`select report_snapshot($1, $2::date) as r`, [DEFAULT_SHOP, d])).rows[0]!.r;
    const outlets = snap.outlets as Array<{ id: string; summary: { refundsSen: number; salesSen: number } }> | undefined;
    expect(outlets?.map((o) => o.id).sort()).toEqual([A, B].sort());
    expect(outlets!.reduce((n, o) => n + o.summary.refundsSen, 0)).toBe((snap.summary as { refundsSen: number }).refundsSen);
    expect(outlets!.find((o) => o.id === B)!.summary.refundsSen).toBeGreaterThan(0);
  });
});

describe('upgrading a database that already has shops and data', () => {
  it('gives each existing shop its default outlet and fills every row, device and index', async () => {
    const dir = join(SUPABASE, 'migrations');
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const cut = files.indexOf('20261210000000_outlets.sql');
    const old = new PGlite();
    try {
      await old.exec(readFileSync(join(SUPABASE, 'tests', 'auth_shim.sql'), 'utf8'));
      for (const f of files.slice(0, cut)) await old.exec(readFileSync(join(dir, f), 'utf8'));
      const s1 = '11111111-1111-4111-8111-111111111111';
      const s2 = '22222222-2222-4222-8222-222222222222';
      await old.exec(`
        insert into shops (id, name, slug, trial_ends_at) values ('${s1}', 'Old Bakery', 'old', now() + interval '9 days'), ('${s2}', 'Second Bakery', 'second', now() + interval '9 days');
        insert into auth.users (id, email) values ('00000000-0000-4000-8000-0000000000b1', 'd1@x.test'), ('00000000-0000-4000-8000-0000000000b2', 'd2@x.test');
        insert into app_users (shop_id, user_id, role, device_id) values ('${s1}', '00000000-0000-4000-8000-0000000000b1', 'device', 'T1'), ('${s2}', '00000000-0000-4000-8000-0000000000b2', 'device', 'T1');
        insert into categories (shop_id, id, name) values ('${s1}', 'c1', 'Bread'), ('${s2}', 'c1b', 'Bread');
        insert into items (shop_id, id, name, category_id) values ('${s1}', 'i1', 'Loaf', 'c1'), ('${s2}', 'i1b', 'Loaf', 'c1b');
        insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen) values ('${s1}', 'v1', 'L', 'i1', 'c1', 'Whole', 450, 200), ('${s2}', 'v1b', 'L2', 'i1b', 'c1b', 'Whole', 450, 200);
        insert into staff (shop_id, id, name, role, pin) values ('${s1}', 'own1', 'O', 'owner', '{}'), ('${s2}', 'own2', 'O', 'owner', '{}');
        insert into shifts (shop_id, id, device_id, opened_at, opened_by, opening_float_sen) values ('${s1}', 'sh1', 'T1', now(), 'own1', 0), ('${s2}', 'sh2', 'T1', now(), 'own2', 0);
        insert into cash_movements (shop_id, id, device_id, request_id, shift_id, kind, sen, reason, staff_id, created_at)
          values ('${s1}', 'c1', 'T1', 'r1', 'sh1', 'cash_in', 100, 'x', 'own1', now());
        insert into sales (shop_id, id, device_id, request_id, receipt_no, shift_id, staff_id, created_at, source, payment_method, subtotal_sen, promotion_discount_sen,
          voucher_discount_sen, manual_discount_sen, sst_sen, total_before_rounding_sen, rounding_adjustment_sen, total_sen, voucher_status, status)
          values ('${s1}', 'sale1', 'T1', 'rq1', 'T1-000001', 'sh1', 'own1', now(), 'counter', 'cash', 0, 0, 0, 0, 0, 0, 0, 0, 'none', 'completed'),
                 ('${s2}', 'sale2', 'T1', 'rq2', 'T1-000001', 'sh2', 'own2', now(), 'counter', 'cash', 0, 0, 0, 0, 0, 0, 0, 0, 'none', 'completed');
        insert into refunds (shop_id, id, device_id, request_id, sale_id, staff_id, approved_by, reason, method, is_void, total_before_rounding_sen, rounding_adjustment_sen, total_sen, created_at)
          values ('${s1}', 'rf1', 'T1', 'rr1', 'sale1', 'own1', 'own1', 'x', 'cash', false, 0, 0, 0, now());
        insert into stock_movements (shop_id, id, device_id, variant_id, type, qty, created_at, staff_id)
          values ('${s1}', 'm1', 'T1', 'v1', 'supplier_in', 5, now(), 'own1'), ('${s2}', 'm2', 'T1', 'v1b', 'supplier_in', 9, now(), 'own2');
        insert into preorders (shop_id, id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
          values ('${s2}', 'po2', 'T1', 'A', '1', now(), 'open', '[]'::jsonb, 'sale2', 1, now(), now(), 'own2');
      `);
      const versionBefore = (await old.query<{ version: number }>(`select version from shifts where shop_id = '${s1}'`)).rows[0]!.version;
      for (const f of files.slice(cut)) await old.exec(readFileSync(join(dir, f), 'utf8'));
      const outlets = (await old.query<{ shop_id: string; name: string; is_default: boolean; id: string }>(`select shop_id, name, is_default, id from outlets order by name`)).rows;
      expect(outlets.map((o) => [o.name, o.is_default])).toEqual([['Old Bakery', true], ['Second Bakery', true]]);
      for (const t of ['shifts', 'cash_movements', 'sales', 'refunds', 'stock_movements', 'preorders']) {
        const bad = await old.query(`select 1 from ${t} x where not exists (select 1 from outlets o where o.shop_id = x.shop_id and o.id = x.outlet_id and o.is_default)`);
        expect(bad.rows, t).toHaveLength(0);
        const nullable = await old.query(`select is_nullable from information_schema.columns where table_name = $1 and column_name = 'outlet_id'`, [t]);
        expect(nullable.rows, t).toEqual([{ is_nullable: 'NO' }]);
      }
      // every existing shop's Manager keeps and gains its permissions through the later migrations
      const managers = (await old.query<{ permissions: string[] }>(`select permissions from shop_roles where preset = 'manager'`)).rows;
      expect(managers).toHaveLength(2);
      for (const m of managers) expect(m.permissions).toEqual(expect.arrayContaining(['einvoice', 'reservations', 'purchasing']));
      expect((await old.query(`select 1 from pg_trigger where tgname = 'ad_shop_roles_guard' and tgenabled = 'D'`)).rows).toHaveLength(0);
      // the back-fill is not a change: no new version, no change-log row
      expect((await old.query<{ version: number }>(`select version from shifts where shop_id = '${s1}'`)).rows[0]!.version).toBe(versionBefore);
      expect((await old.query(`select 1 from change_log where table_name = 'preorders' and op = 'upsert' and row_id = 'po1' and seq > 0`)).rows.length).toBeLessThanOrEqual(1);
      // every tablet has its first assignment, at the default outlet, from the beginning of time
      const asg = (await old.query<{ shop_id: string; outlet_id: string; from_at: Date }>(`select shop_id, outlet_id, from_at from device_outlet_assignments order by shop_id`)).rows;
      expect(asg).toHaveLength(2);
      for (const a of asg) expect(a.outlet_id).toBe(outlets.find((o) => o.shop_id === a.shop_id)!.id);
      expect(asg[0]!.from_at.getTime()).toBe(0);
      // one open shift per drawer: both shops' open shifts survived the new index
      expect((await old.query(`select 1 from pg_indexes where indexname = 'one_open_shift' and indexdef like '%drawer_id%'`)).rows).toHaveLength(1);
      // per-outlet stock equals the old per-variant stock
      const lv = (await old.query<{ shop_id: string; on_hand: number }>(`select shop_id, on_hand from stock_levels_by_outlet order by shop_id`)).rows;
      expect(lv.map((r) => r.on_hand)).toEqual([5, 9]);
    } finally {
      await old.close();
    }
  });
});

describe('a single-outlet shop', () => {
  it('reports exactly as before: no outlet key, plain names, same stock lists', async () => {
    // a database where the second outlet was never made
    const only = await addShop(db, 'Solo');
    const snap = (await db.query<{ r: Json }>(`select report_snapshot($1, current_date) as r`, [only])).rows[0]!.r;
    expect(snap.outlets).toBeUndefined();
    expect(await rows(`select count(*)::int as n from outlets where shop_id = $1`, [only])).toEqual([{ n: 1 }]);
  });
});
