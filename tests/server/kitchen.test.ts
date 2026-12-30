import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, addShop, addUser, as, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, refundAction, resetReceipts, saleAction, shift, shiftAction, T0, type Json, markPaired } from './fixtures';

/* Stage 5c: kitchen stations, routing, tickets and the kitchen display. */
let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
let kds: string;
let outlet: string;
let tables: string[];
let hot: string;
let drinks: string;
const server = sharedServer({ supabaseDefaults: true });
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const push = (name: string, p: Json, user = t1) => fx.push(db, user, name, p);
const bo = (name: string, p: Json) => fx.push(db, owner, name, p);
const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const rpc = <T = Json>(user: string, sql: string, params: unknown[] = []) =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r);

async function kitchenLogin(device = 'K1'): Promise<string> {
  const email = `${device.toLowerCase()}@kitchen.local`;
  const id = await addAuthUser(db, email);
  await markPaired(db, id);
  await as(db, owner, (tx) => tx.query(`select bo_provision_kitchen($1, $2)`, [email, device]));
  return id;
}

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  await db.exec(`
    insert into categories (id, name) values ('c2', 'Drinks');
    insert into items (id, name, category_id) values ('i2', 'Coffee', 'c2'), ('i3', 'Retail bag', 'c1'), ('i4', 'Iced bun', 'c1');
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values
      ('v2', 'COF', 'i2', 'c2', 'Coffee', 450, 100), ('v3', 'BAG', 'i3', 'c1', 'Retail bag', 450, 100),
      ('v4', 'BUN', 'i4', 'c1', 'Iced bun', 450, 100);
  `);
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  outlet = (await one<{ id: string }>(`select id from outlets where is_default limit 1`)).id;
  const area = (await bo('bo_save_floor_area', { outlet_id: outlet, name: 'Inside' })).id as string;
  tables = [];
  for (const name of ['1', '2']) tables.push((await bo('bo_save_table', { area_id: area, name })).id as string);
  hot = (await bo('bo_save_kitchen_station', { outlet_id: outlet, name: 'Hot kitchen', printer_device_id: 'T1' })).id as string;
  drinks = (await bo('bo_save_kitchen_station', { outlet_id: outlet, name: 'Drinks', amber_min: 5, red_min: 8 })).id as string;
  await bo('bo_save_kitchen_route', { outlet_id: outlet, category_id: 'c1', station_id: hot });
  await bo('bo_save_kitchen_route', { outlet_id: outlet, category_id: 'c2', station_id: drinks });
  await bo('bo_save_kitchen_route', { outlet_id: outlet, item_id: 'i3', mode: 'none' });
  await bo('bo_save_kitchen_route', { outlet_id: outlet, item_id: 'i4', mode: 'station', station_id: drinks });
  kds = await kitchenLogin();
});

const orderLine = (id: string, variant = 'v1', qty = 1, over: Json = {}): Json => ({
  id, device_id: 'T1', variant_id: variant, item_name: variant === 'v2' ? 'Coffee' : 'Loaf', variant_name: variant === 'v2' ? 'Coffee' : 'Whole',
  qty, unit_price_sen: 450, addons: [], staff_id: 'stf1', added_at: new Date().toISOString(), ...over,
});
const voidRow = (id: string, lineId: string, qty = 1): Json => ({
  id, device_id: 'T1', line_id: lineId, qty, reason: 'spilt', staff_id: 'stf1', created_at: new Date().toISOString(),
});
const ticket = (station: string, over: Json = {}): Json => ({
  id: randomUUID(), device_id: 'T1', station_id: station, kind: 'new', number: 'T1-K1', line_ids: [], void_ids: [],
  created_at: new Date().toISOString(), handled: true, ...over,
});
const orderAction = (id: string, lines: Json[] = [], voids: Json[] = [], tickets?: Json[], table = tables[0]!): Json => ({
  action_id: randomUUID(), order: { id, device_id: 'T1', table_id: table, opened_by: 'stf1', created_at: T0 }, lines, voids,
  ...(tickets ? { tickets } : {}),
});

/** Every (line, station) a 'new' ticket holds, sorted. */
const sent = async (src = 'order') =>
  (await rows<{ x: string }>(
    `select l.line_id || ':' || s.name as x from kitchen_ticket_lines l join kitchen_tickets k on k.id = l.ticket_id
       join kitchen_stations s on s.id = k.station_id where l.kind = 'new' and l.src = $1 order by 1`, [src])).map((r) => r.x);
const ticketCount = async (kind = 'new') => (await one<{ n: number }>(`select count(*)::int as n from kitchen_tickets where kind = $1`, [kind])).n;

interface State {
  stations: Json[];
  open: Array<Json & { id: string; kind: string; stationId: string; lines: Array<Json & { id: string; name: string }> }>;
  recall: Array<Json & { id: string }>;
}
const state = (user = kds) => rpc<State>(user, 'kitchen_state()');
const mark = (p: Json, user = kds) => rpc(user, 'kitchen_mark($1::jsonb)', [JSON.stringify(p)]);

describe('rounds to tickets', () => {
  it('sends each line to exactly one station once, by item first then category, and leaves unrouted items out', async () => {
    const lines = [orderLine('l1'), orderLine('l2', 'v2', 2), orderLine('l3', 'v3'), orderLine('l4', 'v4')];
    const a = orderAction('o1', lines);
    await push('sync_push_order', a);
    expect(await sent()).toEqual(['l1:Hot kitchen', 'l2:Drinks', 'l4:Drinks']);
    expect(await ticketCount()).toBe(2);
    expect((await push('sync_push_order', a)).status).toBe('duplicate');
    // The same lines again under a new action id (a retry after a lost answer).
    await push('sync_push_order', orderAction('o1', lines, [], [ticket(hot, { line_ids: ['l1'] })]));
    expect(await sent()).toEqual(['l1:Hot kitchen', 'l2:Drinks', 'l4:Drinks']);
    expect(await ticketCount()).toBe(2);
    // The next round makes tickets of its new lines only.
    await push('sync_push_order', orderAction('o1', [orderLine('l5')]));
    expect(await ticketCount()).toBe(3);
    const s = await state();
    expect(s.open.map((t) => t.lines.length).sort()).toEqual([1, 1, 2]);
    expect(s.open.find((t) => t.stationId === drinks)).toMatchObject({ tableName: '1', orderType: 'dine_in', staffName: 'Staff' });
    expect(JSON.stringify(s)).not.toMatch(/price|Sen"|cost|total/i);
  });

  it('keeps the tablet own tickets (number, station) from a late offline sync, and ignores a second copy', async () => {
    const at = new Date(Date.now() - 30 * 60_000).toISOString();
    const mine = ticket(hot, { number: 'T1-K7', line_ids: ['l1'], created_at: at });
    await push('sync_push_order', orderAction('o1', [orderLine('l1')], [], [mine]));
    await push('sync_push_order', orderAction('o1', [orderLine('l1')], [], [{ ...mine, id: randomUUID(), number: 'T1-K8' }]));
    expect(await rows(`select number, sent_at = $1::timestamptz as t, by_server from kitchen_tickets`, [at]))
      .toEqual([{ number: 'T1-K7', t: true, by_server: false }]);
  });

  it('ticketed or not, an order line inserted by any other route reaches its station', async () => {
    await push('sync_push_order', orderAction('o1', [orderLine('l3', 'v3')]));
    await db.query(
      `insert into open_order_lines (shop_id, id, order_id, variant_id, item_name, variant_name, qty, unit_price_sen, note, staff_id, device_id, added_at)
       select shop_id, 'qr1', 'o1', 'v2', 'Coffee', 'Coffee', 1, 450, 'less sugar', '', 'QR', now() from open_orders where id = 'o1'`);
    expect(await sent()).toEqual(['qr1:Drinks']);
    expect(await rows(`select number, note from kitchen_tickets k join kitchen_ticket_lines l on l.ticket_id = k.id`))
      .toEqual([{ number: 'S-1', note: 'less sugar' }]);
  });

  it('makes one VOID ticket per void, and one MOVED ticket per station for a move and a merge', async () => {
    await push('sync_push_order', orderAction('o1', [orderLine('l1', 'v1', 3), orderLine('l2', 'v2'), orderLine('l3', 'v3')]));
    const v = [voidRow('x1', 'l1', 2), voidRow('x2', 'l3')];
    await push('sync_push_order', orderAction('o1', [], v, [ticket(hot, { kind: 'void', number: 'T1-K2', void_ids: ['x1'] })]));
    await push('sync_push_order', orderAction('o1', [], v));
    expect(await ticketCount('void')).toBe(1);
    expect(await rows(`select qty, void_id from kitchen_ticket_lines where kind = 'void'`)).toEqual([{ qty: 2, void_id: 'x1' }]);

    // A void from a tablet that made no ticket.
    await push('sync_push_order', orderAction('o1', [], [voidRow('x3', 'l2')]));
    expect(await ticketCount('void')).toBe(2);

    const version = (await one<{ version: number }>(`select version from open_orders where id = 'o1'`)).version;
    await push('order_move', { order_id: 'o1', table_id: tables[1]!, base_version: version, staff_id: 'stf1' });
    expect(await rows(`select station_id, from_table_name, table_name, printed_at is null as waiting from kitchen_tickets where kind = 'moved'`))
      .toEqual([{ station_id: hot, from_table_name: '1', table_name: '2', waiting: true }]);
    expect((await rows<{ qty: number }>(`select qty from kitchen_ticket_lines where kind = 'moved'`)).map((r) => r.qty)).toEqual([1]);

    await push('sync_push_order', orderAction('o2', [orderLine('l9', 'v2')]));
    const o1 = await one<{ version: number }>(`select version from open_orders where id = 'o1'`);
    const o2 = await one<{ version: number }>(`select version from open_orders where id = 'o2'`);
    await push('order_merge', { source_id: 'o2', target_id: 'o1', source_version: o2.version, target_version: o1.version, staff_id: 'stf1' });
    expect(await rows(`select station_id, from_table_name, table_name from kitchen_tickets where kind = 'moved' and station_id = $1`, [drinks]))
      .toEqual([{ station_id: drinks, from_table_name: '1', table_name: '2' }]);
    // A later move takes the merged lines along.
    const after = await one<{ version: number }>(`select version from open_orders where id = 'o1'`);
    await push('order_move', { order_id: 'o1', table_id: tables[0]!, base_version: after.version, staff_id: 'stf1' });
    expect((await rows<{ line_id: string }>(
      `select l.line_id from kitchen_ticket_lines l join kitchen_tickets k on k.id = l.ticket_id
        where k.kind = 'moved' and k.table_name = '1' order by 1`)).map((r) => r.line_id)).toEqual(['l1', 'l9']);
  });

  it('keeps a round that names a station of another outlet or shop, and routes its lines itself', async () => {
    const second = (await bo('bo_save_outlet', { code: 'B2', name: 'Branch' })).id as string;
    const elsewhere = (await bo('bo_save_kitchen_station', { outlet_id: second, name: 'Branch kitchen' })).id as string;
    const other = await addShop(db, 'Other');
    await db.query(`insert into kitchen_stations (shop_id, id, outlet_id, name)
      select $1, 'theirs', id, 'Theirs' from outlets where shop_id = $1 and is_default`, [other]);
    for (const [i, station] of [elsewhere, 'theirs', 'nothing'].entries()) {
      await push('sync_push_order', orderAction('o1', [orderLine(`l${i}`)], [], [ticket(station, { line_ids: [`l${i}`] })]));
    }
    expect(await rows(`select l.line_id, k.station_id from kitchen_ticket_lines l
      join kitchen_tickets k on k.shop_id = l.shop_id and k.id = l.ticket_id order by 1`))
      .toEqual(['l0', 'l1', 'l2'].map((line_id) => ({ line_id, station_id: hot })));
    await expect(bo('bo_save_kitchen_route', { outlet_id: outlet, category_id: 'c1', station_id: elsewhere })).rejects.toThrow(/unknown station/);
    await expect(bo('bo_save_kitchen_route', { outlet_id: outlet, category_id: 'c1', station_id: 'theirs' })).rejects.toThrow(/unknown station/);
  });
});

describe('counter sales', () => {
  const sale = (id: string, tickets?: Json[]) => {
    const a = saleAction(id, { order_type: 'takeaway', queue_no: 'T1-001' });
    return { ...a, ...(tickets ? { tickets } : {}) };
  };

  it('tickets a paid sale once, with its queue number, and tells the station when it is voided', async () => {
    const a = sale('s1', [ticket(hot, { number: 'T1-K3', line_ids: ['s1-l0', 's1-l1'] })]);
    await push('sync_push_sale', a);
    await push('sync_push_sale', a);
    expect(await sent('sale')).toEqual(['s1-l0:Hot kitchen', 's1-l1:Hot kitchen']);
    expect(await rows(`select number, queue_no, order_type, table_name from kitchen_tickets`))
      .toEqual([{ number: 'T1-K3', queue_no: 'T1-001', order_type: 'takeaway', table_name: null }]);
    await push('sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1], ['s1-l1', 1]], { is_void: true }));
    expect(await ticketCount('void')).toBe(1);
    expect((await rows(`select 1 from kitchen_ticket_lines where kind = 'void'`)).length).toBe(2);
  });

  it('voids in the kitchen only what the void itself takes back', async () => {
    const a = saleAction('s1', { subtotal_sen: 1350, total_before_rounding_sen: 1350, total_sen: 1350, tendered_sen: 1350, change_sen: 0 });
    a.lines = [line('s1', 0, { qty: 2, gross_sen: 900, net_sen: 900 }), line('s1', 1)];
    a.movements = [];
    await push('sync_push_sale', a);
    // One loaf of the first line was refunded already; the void takes the other one and the second line.
    await push('sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1]]));
    expect(await ticketCount('void')).toBe(0);
    await push('sync_push_refund', refundAction('r2', 's1', [['s1-l0', 1], ['s1-l1', 1]], { is_void: true }));
    expect(await rows(`select line_id, qty from kitchen_ticket_lines where kind = 'void' order by line_id`)).toEqual([{ line_id: 's1-l0', qty: 1 }, { line_id: 's1-l1', qty: 1 }]);
  });

  it('tickets a sale whose tablet sent none, never refuses a sale over a bad ticket, and skips a table payment', async () => {
    await push('sync_push_sale', sale('s1'));
    expect(await sent('sale')).toEqual(['s1-l0:Hot kitchen', 's1-l1:Hot kitchen']);
    expect((await push('sync_push_sale', sale('s2', [ticket('nothing', { line_ids: ['s2-l0'] }), { junk: 1, device_id: 'T1' } as Json]))).status).toBe('ok');
    expect(await ticketCount()).toBe(2);
    await push('sync_push_order', orderAction('o1', [orderLine('l1')]));
    const paid = saleAction('s3', { open_order_id: 'o1', open_order_items: [{ line_id: 'l1', qty: 1 }] });
    paid.lines = [line('s3', 0, { qty: 2, gross_sen: 900, net_sen: 900 })];
    await push('sync_push_sale', paid);
    expect(await ticketCount()).toBe(3);
  });
});

describe('the kitchen display', () => {
  beforeEach(async () => {
    await push('sync_push_order', orderAction('o1', [orderLine('l1'), orderLine('l2', 'v2'), orderLine('l5')]));
  });

  it('marks lines and whole tickets done, undoes for two minutes, and recalls done tickets', async () => {
    const t = (await state()).open.find((x) => x.stationId === hot)!;
    await mark({ ticket_id: t.id, line_id: t.lines[0]!.id, done: true });
    expect((await state()).open).toHaveLength(2);
    await mark({ ticket_id: t.id, done: true });
    let s = await state();
    expect(s.open.map((x) => x.stationId)).toEqual([drinks]);
    expect(s.recall.map((x) => x.id)).toEqual([t.id]);
    await mark({ ticket_id: t.id, done: false });
    expect((await state()).open).toHaveLength(2);
    await mark({ ticket_id: t.id, done: true });
    await db.query(`update kitchen_tickets set done_at = done_at - interval '3 minutes' where id = $1`, [t.id]);
    await db.query(`update kitchen_ticket_lines set done_at = done_at - interval '3 minutes' where ticket_id = $1`, [t.id]);
    await expect(mark({ ticket_id: t.id, done: false })).rejects.toThrow(/too late to undo/);
    s = await state();
    expect(s.recall).toHaveLength(1);
  });

  it('sees only its own outlet and shop, and a revoked display is shut out', async () => {
    const mine = (await state()).open[0]!;
    const second = (await bo('bo_save_outlet', { code: 'B2', name: 'Branch' })).id as string;
    const far = await kitchenLogin('K2');
    await as(db, owner, (tx) => tx.query(`select bo_move_device('K2', $1)`, [second]));
    expect((await state(far)).open).toEqual([]);
    await expect(mark({ ticket_id: mine.id, done: true }, far)).rejects.toThrow(/unknown ticket/);

    const other = await addShop(db, 'Other');
    const theirs = await addAuthUser(db);
    await db.query(`insert into app_users (shop_id, user_id, role, device_id) values ($1, $2, 'kitchen', 'K1')`, [other, theirs]);
    expect((await state(theirs)).open).toEqual([]);
    await expect(mark({ ticket_id: mine.id, done: true }, theirs)).rejects.toThrow(/unknown ticket/);
    await expect(state(t1)).rejects.toThrow(/not a kitchen display/);

    await as(db, owner, (tx) => tx.query(`select revoke_device('K1')`));
    await expect(state()).rejects.toThrow(/device revoked/);
  });

  it('hands a ticket nobody printed to the station printer tablet, once', async () => {
    await push('sync_push_order', orderAction('o1', [orderLine('l7')], [], [ticket(hot, { number: 'T1-K9', line_ids: ['l7'], handled: false })]));
    interface Sync { jobs: Array<{ id: string; number: string }>; unprinted: unknown[]; stations: Json[]; itemRoutes: Json; categoryRoutes: Json }
    const forT1 = await rpc<Sync>(t1, 'sync_kitchen()');
    // The first round was made by the server (the tablet sent no tickets), so it waits for this printer too.
    expect(forT1.jobs.map((j) => j.number).sort()).toEqual(['S-1', 'T1-K9']);
    expect(forT1.itemRoutes).toEqual({ i3: null, i4: drinks });
    expect(forT1.categoryRoutes).toEqual({ c1: hot, c2: drinks });
    expect((await rpc<Sync>(t2, 'sync_kitchen()')).jobs).toEqual([]);
    const job = forT1.jobs.find((j) => j.number === 'T1-K9')!;
    await push('kitchen_ack_print', { ticket_id: job.id }, t2);
    expect((await rpc<Sync>(t1, 'sync_kitchen()')).jobs).toHaveLength(2);
    await push('kitchen_ack_print', { ticket_id: job.id });
    expect((await rpc<Sync>(t1, 'sync_kitchen()')).jobs).toHaveLength(1);
  });
});

describe('a tablet moved to another outlet', () => {
  it('can no longer say a ticket of its old outlet was printed', async () => {
    await push('sync_push_order', orderAction('o1', [orderLine('l1')]));
    const id = (await one<{ id: string }>(`select id from kitchen_tickets where station_id = $1`, [hot])).id;
    const second = (await bo('bo_save_outlet', { code: 'B2', name: 'Branch' })).id as string;
    await db.query(`update shifts set closed_at = now(), closed_by = 'stf1'`);
    await as(db, owner, (tx) => tx.query(`select bo_move_device('T1', $1)`, [second]));
    await push('kitchen_ack_print', { ticket_id: id });
    expect((await one<{ p: boolean }>(`select printed_at is not null as p from kitchen_tickets where id = $1`, [id])).p).toBe(false);
  });
});

describe('back office', () => {
  it('needs the settings permission, audits changes and keeps the device roles apart', async () => {
    const manager = await addUser(db, 'manager');
    await db.query(`insert into shop_roles (shop_id, id, name, permissions) select id, 'r-none', 'None', array['reports'] from shops where slug = 'test-shop'`);
    await db.query(`update shop_members set role_id = 'r-none' where user_id = $1`, [manager]);
    for (const [fn, p] of [['bo_save_kitchen_station', { outlet_id: outlet, name: 'X' }], ['bo_save_kitchen_route', { outlet_id: outlet, category_id: 'c1' }]] as const) {
      await expect(fx.push(db, manager, fn, p)).rejects.toThrow(/permission/);
    }
    await expect(bo('bo_save_kitchen_station', { outlet_id: outlet, name: 'drinks' })).rejects.toThrow(/already used/);
    await expect(bo('bo_save_kitchen_station', { outlet_id: outlet, name: 'Cold', printer_device_id: 'K1' })).rejects.toThrow(/unknown printer tablet/);
    await expect(bo('bo_save_kitchen_station', { outlet_id: outlet, name: 'Cold', amber_min: 20, red_min: 5 })).rejects.toThrow(/bad times/);
    expect((await rows(`select distinct action from audit_log where action like 'kitchen%' or action like 'device.provision_kitchen' order by 1`)).map((r) => (r as Json).action))
      .toEqual(['device.provision_kitchen', 'kitchen_route.save', 'kitchen_station.save']);

    const list = await rpc<Array<{ deviceId: string; role: string }>>(owner, 'bo_list_devices()');
    expect(list.map((d) => `${d.deviceId}:${d.role}`)).toEqual(['K1:kitchen', 'T1:device', 'T2:device']);
    await expect(as(db, owner, (tx) => tx.query(`select bo_provision_device('k1@kitchen.local', 'T9')`))).rejects.toThrow(/kitchen display/);
    const spare = await addAuthUser(db, 't3@test.local');
    await markPaired(db, spare);
    await as(db, owner, (tx) => tx.query(`select bo_provision_device('t3@test.local', 'T3')`));
    await expect(as(db, owner, (tx) => tx.query(`select bo_provision_kitchen('t3@test.local', 'K3')`))).rejects.toThrow(/counter tablet/);
    expect(spare).toBeTruthy();
    await expect(rpc(kds, 'require_device()')).rejects.toThrow(/not a device/);
  });
});

describe('QR orders', () => {
  it('make a kitchen ticket when accepted, with the customer remark stripped of control bytes', async () => {
    await db.query(`insert into settings (id, business_name, order_types) values ('settings', 'Kopi', '{takeaway,dine_in}')`);
    await bo('bo_qr_save_settings', { enabled: true, auto_accept: false, max_lines: 5, max_qty: 10, max_pending: 3 });
    const token = ((await bo('bo_qr_overview', { outlet_id: outlet })) as unknown as { tables: Array<{ token: string }> }).tables[0]!.token;
    const placed = await as(db, null, async (tx) => (await tx.query<{ r: { ok: boolean } }>('select qr_place_order($1::jsonb) as r', [JSON.stringify({
      token, request_id: `req-${randomUUID()}`,
      lines: [{ variant_id: 'v2', qty: 2, remark: 'no\u001bp\u001dV ice\nplease\u007f\u009d' }],
    })])).rows[0]!.r);
    expect(placed.ok).toBe(true);
    expect(await ticketCount()).toBe(0); // nothing is cooked before the counter accepts
    const id = (await one<{ id: string }>(`select id from qr_orders`)).id;
    await push('qr_decide', { id, accept: true, staff_id: 'stf1' });
    await push('qr_decide', { id, accept: true, staff_id: 'stf1' });
    expect(await sent()).toEqual([`qr-${id}-1:Drinks`]);
    const t = (await state()).open[0]!;
    expect(t).toMatchObject({ tableName: '1', lines: [{ name: 'Coffee', qty: 2 }] });
    const note = t.lines[0]!.note as string;
    expect(note).toContain('ice please');
    expect(note).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });
});
