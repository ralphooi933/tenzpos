import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import type { Json } from './fixtures';

/*
 * Suppliers and purchase orders (Stage 4a): the RPCs, the rules, the permission and the tenant walls.
 * Fixtures: variants v1 (loaf, RM2.00 cost), vflour (weighed, per kg, RM12.50/kg cost), vtea (per 100 g, RM4.50/100 g cost).
 */

let db: PGlite;
let owner: string;
let t1: string;
let sup: string;
const server = sharedServer({ supabaseDefaults: true });
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

const call = <T = Json>(user: string, fn: string, p: unknown): Promise<T> =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
const fail = (user: string, fn: string, p: unknown): Promise<string> =>
  call(user, fn, p).then(() => 'did not fail', (e: Error) => e.message);

const supplierBody = (over: Json = {}): Json => ({ name: 'Sweet Supplies', contact_person: 'Ah Kow', phone: '012-3456789', email: 'sales@sweet.test', address: '1 Jalan Gula', notes: '', ...over });
const poBody = (over: Json = {}): Json => ({
  request_id: randomUUID(), supplier_id: sup, reference: 'INV-1', remark: '', expected_date: '2026-12-20',
  lines: [{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }], ...over,
});
const newSupplier = async (user = owner, over: Json = {}) => (await call<{ id: string }>(user, 'bo_supplier_save', supplierBody(over))).id;
const newPo = (over: Json = {}, user = owner) =>
  call<{ id: string; poNo: number; label: string; status: string; totalSen: number; version: number; duplicate?: boolean }>(user, 'bo_po_save', poBody(over));
const sendPo = (id: string, user = owner) => call(user, 'bo_po_transition', { id, action: 'send' });
const sentPo = async (over: Json = {}) => {
  const po = await newPo(over);
  await sendPo(po.id);
  return po;
};
const lineIds = async (po: string) => rows<{ id: string; variant_id: string }>(`select id, variant_id from purchase_order_lines where po_id = $1 order by line_no`, [po]);
const receive = (user: string, po: string, lines: Json[], over: Json = {}) =>
  call<{ status: string; receiptId: string; receiptNo: number; poStatus: string; totalSen: number }>(user, 'bo_po_receive', { po_id: po, request_id: randomUUID(), lines, ...over });
const onHand = async (v: string) => (await one<{ n: number }>(`select coalesce(sum(qty), 0)::int as n from stock_movements where variant_id = $1`, [v])).n;

beforeEach(async () => {
  db = server();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await db.exec(`
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values
      ('vflour', 'FLOUR-KG', 'i1', 'c1', 'Flour (kg)', 1800, 1250, 'kg'),
      ('vtea', 'TEA-100', 'i1', 'c1', 'Tea (100 g)', 900, 450, '100g');
  `);
  sup = await newSupplier();
});

describe('suppliers', () => {
  it('saves, edits, switches off, and records the changes in the audit log', async () => {
    const id = await newSupplier(owner, { name: 'Second Co' });
    await call(owner, 'bo_supplier_save', supplierBody({ id, name: 'Second Co Sdn Bhd', phone: '' }));
    await call(owner, 'bo_supplier_save', { id, name: 'Second Co Sdn Bhd', active: false });
    expect(await one(`select name, active, phone from suppliers where id = $1`, [id])).toEqual({ name: 'Second Co Sdn Bhd', active: false, phone: '' });
    const a = await rows<{ action: string }>(`select action from audit_log where entity = 'supplier' and entity_id = $1 order by at, id`, [id]);
    expect(a.map((x) => x.action)).toEqual(['supplier.create', 'supplier.update', 'supplier.update']);
  });

  it('refuses a blank or duplicate name, a bad email and a malformed payload', async () => {
    expect(await fail(owner, 'bo_supplier_save', supplierBody({ name: '  ' }))).toContain('name required');
    expect(await fail(owner, 'bo_supplier_save', supplierBody({ name: ' sweet supplies ' }))).toContain('already exists');
    expect(await fail(owner, 'bo_supplier_save', supplierBody({ name: 'X', email: 'nope' }))).toContain('email');
    expect(await fail(owner, 'bo_supplier_save', supplierBody({ name: 'X', phone: 12 }))).toContain('bad payload');
    expect(await fail(owner, 'bo_supplier_save', [1])).toContain('bad payload');
  });

  it('deletes one nobody ordered from, refuses one with orders (switch it off instead)', async () => {
    const spare = await newSupplier(owner, { name: 'Spare' });
    await as(db, owner, (tx) => tx.query(`select bo_supplier_delete($1)`, [spare]));
    expect(await rows(`select 1 from suppliers where id = $1`, [spare])).toHaveLength(0);
    await newPo();
    await expect(as(db, owner, (tx) => tx.query(`select bo_supplier_delete($1)`, [sup]))).rejects.toThrow(/switch it off/);
  });

  it('is never sent to a tablet: no change-log row, nothing readable by a device, nothing in a pull', async () => {
    await newPo();
    expect(await rows(`select 1 from change_log where table_name in ('suppliers', 'purchase_orders', 'purchase_order_lines', 'purchase_receipts')`)).toHaveLength(0);
    expect((await as(db, t1, (tx) => tx.query(`select * from suppliers`))).rows).toHaveLength(0);
    const pull = await as(db, t1, async (tx) => JSON.stringify((await tx.query<{ r: unknown }>(`select sync_pull(0, 500) as r`)).rows[0]!.r));
    expect(pull).not.toMatch(/Sweet Supplies|sales@sweet|012-3456789|supplier_id/);
  });

  it('cannot be written directly by a signed-in user', async () => {
    await expect(as(db, owner, (tx) => tx.query(`insert into suppliers (name) values ('Direct')`))).rejects.toThrow(/permission denied/);
    await expect(as(db, owner, (tx) => tx.query(`update suppliers set name = 'x'`))).rejects.toThrow(/permission denied/);
    await expect(as(db, owner, (tx) => tx.query(`delete from suppliers`))).rejects.toThrow(/permission denied/);
  });
});

describe('purchase order numbers', () => {
  it('count up from PO-0001 per shop', async () => {
    const a = await newPo();
    const b = await newPo();
    expect([a.label, b.label, b.poNo]).toEqual(['PO-0001', 'PO-0002', 2]);
    const other = await addShop(db, 'Other');
    const o2 = await addUser(db, 'owner', undefined, other);
    const s2 = await newSupplier(o2);
    await db.exec(`insert into categories (shop_id, id, name) values ('${other}', 'oc', 'C'); insert into items (shop_id, id, name, category_id) values ('${other}', 'oi', 'I', 'oc');
                   insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen) values ('${other}', 'ov', 'OV', 'oi', 'oc', 'V', 100, 50)`);
    const first = await newPo({ supplier_id: s2, lines: [{ variant_id: 'ov', qty: 1, unit_cost_sen: 50 }] }, o2);
    expect(first.label).toBe('PO-0001');
  });

  it('are unique when many orders are created at once', async () => {
    const made = await Promise.all(Array.from({ length: 8 }, () => newPo()));
    expect(made.map((m) => m.poNo).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(new Set(made.map((m) => m.id)).size).toBe(8);
  });

  it('a retried create gives back the same order, and a failed create does not use up a number', async () => {
    const req = randomUUID();
    const a = await newPo({ request_id: req });
    const again = await newPo({ request_id: req });
    expect(again).toMatchObject({ id: a.id, poNo: 1, duplicate: true });
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'nope', qty: 1, unit_cost_sen: 1 }] }))).toContain('unknown item');
    expect((await newPo()).poNo).toBe(2);
    expect(await one(`select count(*)::int n from purchase_orders`)).toEqual({ n: 2 });
  });
});

describe('a request id that is used again', () => {
  it('gives the order back for the same contents, even after it changed, and refuses other contents', async () => {
    const body = poBody();
    const a = await call(owner, 'bo_po_save', body);
    await call(owner, 'bo_po_save', poBody({ id: a.id, lines: [{ variant_id: 'v1', qty: 99, unit_cost_sen: 200 }] }));
    expect(await call(owner, 'bo_po_save', body)).toMatchObject({ id: a.id, duplicate: true });
    expect(await fail(owner, 'bo_po_save', { ...body, reference: 'other' })).toContain('request id reused');
    expect(await fail(owner, 'bo_po_save', { ...body, lines: [{ variant_id: 'v1', qty: 11, unit_cost_sen: 200 }] })).toContain('request id reused');
    // an order made before the hash was stored has nothing to compare with
    await db.query(`update purchase_orders set request_hash = null where id = $1`, [a.id]);
    expect(await call(owner, 'bo_po_save', { ...body, reference: 'other' })).toMatchObject({ id: a.id, duplicate: true });
  });

  it('a line cannot name both an item and an ingredient', async () => {
    const ing = await call<{ id: string }>(owner, 'bo_ingredient_save', { name: 'Flour', base_unit: 'g', purchase_unit_name: 'bag', purchase_unit_size: 1000, cost_per_purchase_unit_sen: 500 });
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'v1', ingredient_id: ing.id, qty: 1, unit_cost_sen: 1 }] }))).toContain('either an item or an ingredient');
    expect(await rows(`select 1 from purchase_orders`)).toHaveLength(0);
  });
});

describe('totals are the server\'s, in whole sen, rounded once per line', () => {
  it('whole units, kg and 100 g items; totals sent by the caller are ignored', async () => {
    const po = await newPo({
      lines: [
        { variant_id: 'v1', qty: 3, unit_cost_sen: 250, line_total_sen: 1 },
        { variant_id: 'vflour', qty: 2500, unit_cost_sen: 1250 },
        { variant_id: 'vtea', qty: 250, unit_cost_sen: 450 },
      ],
      total_sen: 5,
    });
    const l = await rows<{ variant_id: string; line_total_sen: string; sold_by: string }>(`select variant_id, line_total_sen, sold_by from purchase_order_lines where po_id = $1 order by line_no`, [po.id]);
    expect(l.map((x) => [x.variant_id, Number(x.line_total_sen), x.sold_by])).toEqual([['v1', 750, 'unit'], ['vflour', 3125, 'kg'], ['vtea', 1125, '100g']]);
    expect(po.totalSen).toBe(750 + 3125 + 1125);
  });

  it('rounds half up once per line, not per gram', async () => {
    const po = await newPo({ lines: [{ variant_id: 'vflour', qty: 1250, unit_cost_sen: 1250 }, { variant_id: 'vtea', qty: 1, unit_cost_sen: 450 }] });
    // 1250 g x 1250 / 1000 = 1562.5 -> 1563; 1 g x 450 / 100 = 4.5 -> 5.
    const l = await rows<{ line_total_sen: string }>(`select line_total_sen from purchase_order_lines where po_id = $1 order by line_no`, [po.id]);
    expect(l.map((x) => Number(x.line_total_sen))).toEqual([1563, 5]);
    expect(po.totalSen).toBe(1568);
  });
});

describe('creating and editing', () => {
  it('only a draft can be edited: by RPC, and by the table rules underneath', async () => {
    const po = await newPo();
    const edited = await call<{ version: number; totalSen: number }>(owner, 'bo_po_save', poBody({ id: po.id, remark: 'Rush', lines: [{ variant_id: 'v1', qty: 20, unit_cost_sen: 210 }] }));
    expect(edited).toMatchObject({ version: 2, totalSen: 4200 });
    expect(await rows(`select 1 from purchase_order_lines where po_id = $1`, [po.id])).toHaveLength(1);
    await sendPo(po.id);
    expect(await fail(owner, 'bo_po_save', poBody({ id: po.id }))).toContain('only a draft can be edited');
    await expect(db.query(`update purchase_order_lines set qty_ordered = 99 where po_id = $1`, [po.id])).rejects.toThrow(/only a draft/);
    await expect(db.query(`delete from purchase_order_lines where po_id = $1`, [po.id])).rejects.toThrow(/only a draft/);
    await expect(db.query(`update purchase_orders set remark = 'x' where id = $1`, [po.id])).rejects.toThrow(/only a draft/);
    await expect(db.query(`delete from purchase_orders where id = $1`, [po.id])).rejects.toThrow(/never deleted/);
    await expect(db.query(`update purchase_orders set po_no = 9 where id = $1`, [po.id])).rejects.toThrow(/cannot change/);
  });

  it('refuses an edit made from an old copy', async () => {
    const po = await newPo();
    await call(owner, 'bo_po_save', poBody({ id: po.id, base_version: 1, remark: 'A' }));
    expect(await fail(owner, 'bo_po_save', poBody({ id: po.id, base_version: 1, remark: 'B' }))).toContain('changed by someone else');
  });

  it('validates suppliers, items, quantities, costs and dates', async () => {
    const off = await newSupplier(owner, { name: 'Off', active: false });
    expect(await fail(owner, 'bo_po_save', poBody({ supplier_id: off }))).toContain('switched off');
    expect(await fail(owner, 'bo_po_save', poBody({ supplier_id: randomUUID() }))).toContain('unknown supplier');
    expect(await fail(owner, 'bo_po_save', poBody({ supplier_id: null }))).toContain('supplier required');
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [] }))).toContain('at least one item');
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'v1', qty: 0, unit_cost_sen: 1 }] }))).toContain('bad payload');
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'v1', qty: 1.5, unit_cost_sen: 1 }] }))).toContain('bad payload');
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'v1', qty: 1, unit_cost_sen: -1 }] }))).toContain('bad payload');
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'v1', qty: 1, unit_cost_sen: '5' }] }))).toContain('bad payload');
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'v1', qty: 1, unit_cost_sen: 1 }, { variant_id: 'v1', qty: 2, unit_cost_sen: 1 }] }))).toContain('twice');
    expect(await fail(owner, 'bo_po_save', poBody({ expected_date: '2026-13-45' }))).toContain('expected date');
    expect(await fail(owner, 'bo_po_save', poBody({ request_id: '' }))).toContain('request id required');
    await db.exec(`update variants set active = false where id = 'vtea'`);
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'vtea', qty: 1, unit_cost_sen: 1 }] }))).toContain('switched off');
    expect(await rows(`select 1 from purchase_orders`)).toHaveLength(0);
  });

  it('sends only a draft with items, and audits create, update and status changes', async () => {
    const po = await newPo();
    await call(owner, 'bo_po_save', poBody({ id: po.id }));
    await sendPo(po.id);
    expect(await fail(owner, 'bo_po_transition', { id: po.id, action: 'send' })).toContain('only a draft can be sent');
    expect(await fail(owner, 'bo_po_transition', { id: po.id, action: 'fly' })).toContain('bad payload');
    const a = await rows<{ action: string }>(`select action from audit_log where entity = 'purchase_order' order by at, id`);
    expect(a.map((x) => x.action)).toEqual(['purchase_order.create', 'purchase_order.update', 'purchase_order.send']);
    expect(await one(`select status, sent_at is not null as sent from purchase_orders where id = $1`, [po.id])).toEqual({ status: 'sent', sent: true });
  });
});

describe('cancelling and closing short', () => {
  it('cancels a draft or a sent order that nothing has arrived for', async () => {
    const d = await newPo();
    expect(await call(owner, 'bo_po_transition', { id: d.id, action: 'cancel', reason: 'changed my mind' })).toMatchObject({ status: 'cancelled' });
    const s = await sentPo();
    expect(await call(owner, 'bo_po_transition', { id: s.id, action: 'cancel' })).toMatchObject({ status: 'cancelled' });
    expect(await fail(owner, 'bo_po_transition', { id: s.id, action: 'cancel' })).toContain('cannot be cancelled');
    expect(await fail(owner, 'bo_po_save', poBody({ id: s.id }))).toContain('only a draft can be edited');
    expect(await fail(owner, 'bo_po_receive', { po_id: s.id, request_id: randomUUID(), lines: [{ po_line_id: randomUUID(), qty: 1 }] })).toContain('cannot be received');
  });

  it('refuses to cancel once something was received; a partly received order is closed short', async () => {
    const po = await sentPo({ lines: [{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }, { variant_id: 'vtea', qty: 500, unit_cost_sen: 450 }] });
    const [l1] = await lineIds(po.id);
    expect(await fail(owner, 'bo_po_transition', { id: po.id, action: 'close_short' })).toContain('only a partly received order');
    await receive(owner, po.id, [{ po_line_id: l1!.id, qty: 4 }]);
    expect(await fail(owner, 'bo_po_transition', { id: po.id, action: 'cancel' })).toContain('close it short');
    const closed = await call<{ status: string }>(owner, 'bo_po_transition', { id: po.id, action: 'close_short', reason: 'supplier ran out' });
    expect(closed.status).toBe('received');
    expect(await one(`select closed_short, close_reason, closed_at is not null as at from purchase_orders where id = $1`, [po.id])).toEqual({ closed_short: true, close_reason: 'supplier ran out', at: true });
    expect(await fail(owner, 'bo_po_transition', { id: po.id, action: 'close_short' })).toContain('only a partly received order');
    expect((await rows<{ action: string }>(`select action from audit_log where action like 'purchase_order.%' order by at, id`)).map((x) => x.action)).toContain('purchase_order.close_short');
  });
});

describe('receiving', () => {
  it('in parts then in full: stock, cost, receipts, status', async () => {
    const po = await sentPo({ lines: [{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }, { variant_id: 'vflour', qty: 2500, unit_cost_sen: 1250 }] });
    const [loaf, flour] = await lineIds(po.id);
    const r1 = await receive(owner, po.id, [{ po_line_id: loaf!.id, qty: 4 }, { po_line_id: flour!.id, qty: 1000 }]);
    expect(r1).toMatchObject({ status: 'ok', receiptNo: 1, poStatus: 'partly_received', totalSen: 800 + 1250 });
    expect(await onHand('v1')).toBe(4);
    expect(await onHand('vflour')).toBe(1000);
    const r2 = await receive(owner, po.id, [{ po_line_id: loaf!.id, qty: 6 }, { po_line_id: flour!.id, qty: 1500 }]);
    expect(r2).toMatchObject({ receiptNo: 2, poStatus: 'received' });
    expect(await onHand('v1')).toBe(10);
    expect(await onHand('vflour')).toBe(2500);
    expect(await one(`select status, closed_at is not null as c, closed_short from purchase_orders where id = $1`, [po.id])).toEqual({ status: 'received', c: true, closed_short: false });
    expect(await rows<{ qty_received: number }>(`select qty_received from purchase_order_lines where po_id = $1 order by line_no`, [po.id])).toEqual([{ qty_received: 10 }, { qty_received: 2500 }]);
    // Each receipt is its own document, with who and when.
    const rc = await rows<{ receipt_no: number; received_by: string; received_by_label: string; received_at: Date; total_sen: string }>(
      `select receipt_no, received_by, received_by_label, received_at, total_sen from purchase_receipts where po_id = $1 order by receipt_no`, [po.id]);
    expect(rc.map((r) => r.receipt_no)).toEqual([1, 2]);
    expect(rc[0]!.received_by).toBe(owner);
    expect(rc[0]!.received_by_label).toContain('@');
    expect(rc[0]!.received_at).toBeInstanceOf(Date);
    expect(rc.map((r) => Number(r.total_sen))).toEqual([2050, 1200 + 1875]);
  });

  it('writes supplier_in movements at the receipt\'s unit cost, naming the supplier, and leaves the item cost alone by default', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    await receive(owner, po.id, [{ po_line_id: l!.id, qty: 10, unit_cost_sen: 230 }]);
    const m = await one<{ type: string; qty: number; unit_cost_sen: number; supplier_name: string; reason: string; device_id: string }>(
      `select type, qty, unit_cost_sen, supplier_name, reason, device_id from stock_movements where variant_id = 'v1'`);
    expect(m).toEqual({ type: 'supplier_in', qty: 10, unit_cost_sen: 230, supplier_name: 'Sweet Supplies', reason: 'PO-0001 receipt 1', device_id: 'BO' });
    expect(await one(`select cost_sen from variants where id = 'v1'`)).toEqual({ cost_sen: 200 });
    expect(await one(`select unit_cost_sen, line_total_sen::int as t, cost_updated from purchase_receipt_lines`)).toEqual({ unit_cost_sen: 230, t: 2300, cost_updated: false });
  });

  it('"update item cost to this price" is per line, and changes the item cost (audited)', async () => {
    const po = await sentPo({ lines: [{ variant_id: 'v1', qty: 5, unit_cost_sen: 200 }, { variant_id: 'vflour', qty: 1000, unit_cost_sen: 1250 }] });
    const [loaf, flour] = await lineIds(po.id);
    await receive(owner, po.id, [{ po_line_id: loaf!.id, qty: 5, unit_cost_sen: 260, update_cost: true }, { po_line_id: flour!.id, qty: 1000, unit_cost_sen: 1400 }]);
    expect(await one(`select cost_sen from variants where id = 'v1'`)).toEqual({ cost_sen: 260 });
    expect(await one(`select cost_sen from variants where id = 'vflour'`)).toEqual({ cost_sen: 1250 });
    expect(await rows(`select 1 from audit_log where action = 'catalog.price_change' and entity_id = 'v1'`)).toHaveLength(1);
  });

  it('is atomic: a bad second line leaves no receipt, no stock and no change to the order', async () => {
    const po = await sentPo({ lines: [{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }, { variant_id: 'vtea', qty: 100, unit_cost_sen: 450 }] });
    const [a, b] = await lineIds(po.id);
    expect(await fail(owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: a!.id, qty: 3 }, { po_line_id: b!.id, qty: 0 }] })).toContain('bad payload');
    expect(await fail(owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: a!.id, qty: 3 }, { po_line_id: randomUUID(), qty: 1 }] })).toContain('not on this order');
    expect(await fail(owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: a!.id, qty: 3 }, { po_line_id: a!.id, qty: 1 }] })).toContain('listed twice');
    expect(await rows(`select 1 from purchase_receipts`)).toHaveLength(0);
    expect(await onHand('v1')).toBe(0);
    expect(await one(`select status from purchase_orders where id = $1`, [po.id])).toEqual({ status: 'sent' });
  });

  it('is safe to retry with the same request id, and refuses that id for another request', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    const req = randomUUID();
    const first = await receive(owner, po.id, [{ po_line_id: l!.id, qty: 4 }], { request_id: req });
    const again = await receive(owner, po.id, [{ po_line_id: l!.id, qty: 4 }], { request_id: req });
    expect(again).toMatchObject({ status: 'duplicate', receiptId: first.receiptId, receiptNo: 1 });
    expect(await onHand('v1')).toBe(4);
    expect(await rows(`select 1 from purchase_receipts`)).toHaveLength(1);
    expect(await fail(owner, 'bo_po_receive', { po_id: po.id, request_id: req, lines: [{ po_line_id: l!.id, qty: 5 }] })).toContain('request id reused');
    // A retry after the order is complete still answers with the same receipt.
    await receive(owner, po.id, [{ po_line_id: l!.id, qty: 6 }]);
    expect(await receive(owner, po.id, [{ po_line_id: l!.id, qty: 4 }], { request_id: req })).toMatchObject({ status: 'duplicate', receiptId: first.receiptId });
  });

  it('refuses more than ordered unless the extra is confirmed, and records the extra', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    await receive(owner, po.id, [{ po_line_id: l!.id, qty: 8 }]);
    expect(await fail(owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty: 3 }] })).toContain('more than ordered');
    expect(await onHand('v1')).toBe(8);
    const r = await receive(owner, po.id, [{ po_line_id: l!.id, qty: 3 }], { confirm_over: true });
    expect(r).toMatchObject({ poStatus: 'received' });
    expect(await onHand('v1')).toBe(11);
    expect(await one(`select over_qty from purchase_receipt_lines where receipt_id = $1`, [r.receiptId])).toEqual({ over_qty: 1 });
    expect(await one(`select over_confirmed from purchase_receipts where id = $1`, [r.receiptId])).toEqual({ over_confirmed: true });
  });

  it('two people receiving the same order at once: the second sees what the first received', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    const results = await Promise.all([
      call(owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty: 10 }] }).then(() => 'ok', (e: Error) => e.message),
      call(owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty: 10 }] }).then(() => 'ok', (e: Error) => e.message),
    ]);
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.find((r) => r !== 'ok')).toMatch(/more than ordered|cannot be received/);
    expect(await onHand('v1')).toBe(10);
  });

  it('receives weighed items in grams at the cost per kg or per 100 g, totals rounded once', async () => {
    const po = await sentPo({ lines: [{ variant_id: 'vflour', qty: 2500, unit_cost_sen: 1250 }, { variant_id: 'vtea', qty: 250, unit_cost_sen: 450 }] });
    const [flour, tea] = await lineIds(po.id);
    const r = await receive(owner, po.id, [{ po_line_id: flour!.id, qty: 1250 }, { po_line_id: tea!.id, qty: 250, unit_cost_sen: 460 }]);
    // 1250 g at 1250/kg = 1562.5 -> 1563; 250 g at 460/100 g = 1150.
    expect(r.totalSen).toBe(1563 + 1150);
    expect(await onHand('vflour')).toBe(1250);
    expect(await one(`select qty, unit_cost_sen from stock_movements where variant_id = 'vflour'`)).toEqual({ qty: 1250, unit_cost_sen: 1250 });
    expect(await one(`select qty, unit_cost_sen from stock_movements where variant_id = 'vtea'`)).toEqual({ qty: 250, unit_cost_sen: 460 });
    expect(r.poStatus).toBe('partly_received');
  });

  it('only receives a sent or partly received order, and receipts cannot be changed', async () => {
    const po = await newPo();
    const [l] = await lineIds(po.id);
    expect(await fail(owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty: 1 }] })).toContain('send the order');
    await sendPo(po.id);
    await receive(owner, po.id, [{ po_line_id: l!.id, qty: 1 }]);
    await expect(db.query(`update purchase_receipts set note = 'x'`)).rejects.toThrow(/never changed/);
    await expect(db.query(`delete from purchase_receipt_lines`)).rejects.toThrow(/never changed/);
  });

  it('audits the receipt, the status change and the stock-in', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    await receive(owner, po.id, [{ po_line_id: l!.id, qty: 10 }]);
    const a = await rows<{ action: string; actor_user: string }>(`select action, actor_user from audit_log where action like 'purchase_order.%' or action = 'stock.supplier_in' order by at, id`);
    expect(a.map((x) => x.action)).toEqual(expect.arrayContaining(['purchase_order.receive', 'purchase_order.status', 'stock.supplier_in']));
    expect(a.find((x) => x.action === 'purchase_order.receive')!.actor_user).toBe(owner);
  });
});

describe('permission', () => {
  let limited: string;
  let buyer: string;
  beforeEach(async () => {
    await db.exec(`
      insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values
        ('nobuy', '${DEFAULT_SHOP}', 'No buying', array['catalog', 'stock'], 0),
        ('buyonly', '${DEFAULT_SHOP}', 'Buyer', array['purchasing'], 0),
        ('buycat', '${DEFAULT_SHOP}', 'Buyer+catalog', array['purchasing', 'catalog'], 0);`);
    limited = await addUser(db, 'manager');
    buyer = await addUser(db, 'manager');
    await db.query(`update shop_members set role_id = 'nobuy' where user_id = $1`, [limited]);
    await db.query(`update shop_members set role_id = 'buyonly' where user_id = $1`, [buyer]);
  });

  it('the purchasing permission exists, the Manager default has it, Cashier and Supervisor do not', async () => {
    expect(await rows(`select 1 from permission_catalogue where key = 'purchasing' and scope = 'backoffice'`)).toHaveLength(1);
    const r = await rows<{ preset: string; has: boolean }>(`select preset, 'purchasing' = any (permissions) as has from shop_roles where preset is not null order by preset`);
    expect(r).toEqual([{ preset: 'cashier', has: false }, { preset: 'manager', has: true }, { preset: 'supervisor', has: false }]);
  });

  it('every RPC refuses a manager without it, a tablet and an anonymous caller', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    const attempts: Array<[string, unknown]> = [
      ['bo_supplier_save', supplierBody({ name: 'Nope' })],
      ['bo_po_save', poBody()],
      ['bo_po_transition', { id: po.id, action: 'cancel' }],
      ['bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty: 1 }] }],
    ];
    for (const [fn, body] of attempts) {
      expect(await fail(limited, fn, body), fn).toContain('no permission (purchasing)');
      expect(await fail(t1, fn, body), fn).toContain('rejected: not owner');
    }
    await expect(as(db, limited, (tx) => tx.query(`select bo_supplier_delete($1)`, [sup]))).rejects.toThrow(/no permission \(purchasing\)/);
    await expect(as(db, null, (tx) => tx.query(`select bo_po_save('{}'::jsonb)`))).rejects.toThrow(/permission denied/);
    expect(await onHand('v1')).toBe(0);
    expect(await one(`select status from purchase_orders where id = $1`, [po.id])).toEqual({ status: 'sent' });
  });

  it('a manager without it cannot read suppliers, orders, lines or receipts either', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    await receive(owner, po.id, [{ po_line_id: l!.id, qty: 1 }]);
    for (const t of ['suppliers', 'purchase_orders', 'purchase_order_lines', 'purchase_receipts', 'purchase_receipt_lines']) {
      expect((await as(db, limited, (tx) => tx.query(`select * from ${t}`))).rows, t).toHaveLength(0);
      expect((await as(db, owner, (tx) => tx.query(`select * from ${t}`))).rows.length, t).toBeGreaterThan(0);
      expect((await as(db, buyer, (tx) => tx.query(`select * from ${t}`))).rows.length, t).toBeGreaterThan(0);
    }
    expect(await as(db, limited, (tx) => tx.query(`select * from po_counters`)).catch(() => null)).toBeNull();
  });

  it('a buyer without the stock permission can still receive, but needs catalog to change an item cost', async () => {
    const po = await sentPo({ lines: [{ variant_id: 'v1', qty: 4, unit_cost_sen: 200 }, { variant_id: 'vtea', qty: 100, unit_cost_sen: 450 }] });
    const [a, b] = await lineIds(po.id);
    await receive(buyer, po.id, [{ po_line_id: a!.id, qty: 4 }]);
    expect(await onHand('v1')).toBe(4);
    expect(await fail(buyer, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: b!.id, qty: 100, unit_cost_sen: 470, update_cost: true }] })).toContain('no permission (catalog)');
    expect(await onHand('vtea')).toBe(0);
    // The stock permission still guards every other direct write to stock_movements.
    await expect(as(db, buyer, (tx) => tx.query(`insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('x', 'BO', 'v1', 'adjustment', 1, now(), 'BO')`))).rejects.toThrow(/permission denied for table stock_movements/);
    const buyCat = await addUser(db, 'manager');
    await db.query(`update shop_members set role_id = 'buycat' where user_id = $1`, [buyCat]);
    await receive(buyCat, po.id, [{ po_line_id: b!.id, qty: 100, unit_cost_sen: 470, update_cost: true }]);
    expect(await one(`select cost_sen from variants where id = 'vtea'`)).toEqual({ cost_sen: 470 });
  });
});

describe('tenant isolation', () => {
  let other: string;
  let o2: string;
  beforeEach(async () => {
    other = await addShop(db, 'Other');
    o2 = await addUser(db, 'owner', undefined, other);
  });

  it('another shop\'s owner sees none of it and cannot act on it', async () => {
    const po = await sentPo();
    const [l] = await lineIds(po.id);
    for (const t of ['suppliers', 'purchase_orders', 'purchase_order_lines', 'purchase_receipts', 'purchase_receipt_lines']) {
      expect((await as(db, o2, (tx) => tx.query(`select * from ${t}`))).rows, t).toHaveLength(0);
    }
    const s2 = await newSupplier(o2);
    expect(await fail(o2, 'bo_po_transition', { id: po.id, action: 'cancel' })).toContain('unknown purchase order');
    expect(await fail(o2, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: l!.id, qty: 1 }] })).toContain('unknown purchase order');
    expect(await fail(o2, 'bo_po_save', poBody({ id: po.id, supplier_id: s2 }))).toContain('unknown purchase order');
    expect(await fail(o2, 'bo_po_save', poBody({ supplier_id: sup }))).toContain('unknown supplier');
    await expect(as(db, o2, (tx) => tx.query(`select bo_supplier_delete($1)`, [sup]))).rejects.toThrow(/unknown supplier/);
    // Saving with another shop's supplier id is refused and never touches the other row.
    expect(await fail(o2, 'bo_supplier_save', supplierBody({ id: sup, name: 'Hijack' }))).toContain('unknown supplier');
    expect(await one(`select name from suppliers where id = $1`, [sup])).toEqual({ name: 'Sweet Supplies' });
  });

  it('an order cannot point at another shop\'s supplier or item, even by direct insert', async () => {
    const s2 = await newSupplier(o2);
    await expect(db.query(`insert into purchase_orders (shop_id, po_no, supplier_id) values ('${DEFAULT_SHOP}', 99, '${s2}')`)).rejects.toThrow(/foreign key|violates/);
    const po = await newPo();
    await db.exec(`insert into categories (shop_id, id, name) values ('${other}', 'oc', 'C'); insert into items (shop_id, id, name, category_id) values ('${other}', 'oi', 'I', 'oc');
                   insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen) values ('${other}', 'ov', 'OV', 'oi', 'oc', 'V', 100, 50)`);
    await expect(db.query(`insert into purchase_order_lines (shop_id, po_id, line_no, variant_id, qty_ordered, unit_cost_sen) values ('${DEFAULT_SHOP}', '${po.id}', 9, 'ov', 1, 1)`)).rejects.toThrow(/foreign key|violates|only a draft/);
    expect(await fail(owner, 'bo_po_save', poBody({ lines: [{ variant_id: 'ov', qty: 1, unit_cost_sen: 1 }] }))).toContain('unknown item');
  });

  it('stamps new rows with the caller\'s shop, and numbers each shop on its own', async () => {
    await newPo();
    expect(await one(`select shop_id from purchase_orders limit 1`)).toEqual({ shop_id: DEFAULT_SHOP });
    expect(await one(`select shop_id, last_no from po_counters`)).toEqual({ shop_id: DEFAULT_SHOP, last_no: 1 });
  });
});

describe('a shop that lapsed is read-only', () => {
  it('refuses the RPCs', async () => {
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`, [DEFAULT_SHOP]);
    const code = await call(owner, 'bo_po_save', poBody()).then(() => null, (e: Error & { code?: string }) => e.code);
    expect(code).toBe('PT402');
  });
});
