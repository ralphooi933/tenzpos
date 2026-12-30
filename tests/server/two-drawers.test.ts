// Two selling tablets in one outlet: one cash drawer per tablet.
import { beforeEach, describe, expect, it } from 'vitest';
import { at, dayOf, DEFAULT_SHOP, enable, push, q, randomUUID, setup, shiftAction, write, type Json } from './books-drawer-kit';
import { purgeProof, refundAction, resetReceipts, saleAction } from './fixtures';
import { addShop, addUser, as } from './harness';

const k = setup();
beforeEach(async () => {
  resetReceipts();
  await k.begin();
});

const rows = <T = any>(sql: string, params: unknown[] = []) => q<T>(k.s, sql, params);
const open = (cash: number) => write(k.s, { op: 'opening', amounts: { cash } });
const rpc = <T = any>(user: string, sql: string, params: unknown[] = []): Promise<T> =>
  as(k.s.db, user, async (tx) => (await tx.query<{ r: T }>(sql, params)).rows[0]!.r);
const setDrawer = (dev: string, share: string | null, user = k.s.owner) => rpc(user, `select bo_set_device_drawer($1, $2) as r`, [dev, share]);
const pull = (user: string) => rpc<{ outlet: Json }>(user, `select sync_pull(0, 500) as r`);
const drawers = async () => Object.fromEntries((await rows(`select id, drawer_id from shifts order by id`)).map((r) => [r.id, r.drawer_id]));
const flags = () => rows(`select kind, record_id from owner_flags order by kind, record_id`);

/** A shift pushed by any tablet's login; closed when `close` is given. */
const shiftOf = (user: string, dev: string, id: string, opened: string, float: number, close: string | null = null, sen: number | null = null, over: Json = {}) =>
  push(k.s.db, user, 'sync_push_shift', shiftAction({ id, device_id: dev, opened_at: opened, opened_by: 'stf1', opening_float_sen: float, closed_at: close,
    closed_by: close ? 'stf1' : null, counted_cash_sen: sen, expected_cash_sen: sen, edited_by: null, ...over }));

const onDevice = (a: Json, dev: string): Json => {
  const out = JSON.parse(JSON.stringify(a), (key, v) => (key === 'device_id' ? dev : v)) as Json;
  const s = out.sale as Json | undefined;
  if (s) s.receipt_no = String(s.receipt_no).replace(/^T1/, dev);
  return out;
};
const sale = (dev: 'T1' | 'T2', id: string, shift: string, when: string) =>
  push(k.s.db, dev === 'T1' ? k.s.t1 : k.s.t2, 'sync_push_sale', onDevice(saleAction(id, { shift_id: shift, created_at: when }), dev));

describe('two tablets, two drawers, one outlet, one day', () => {
  it('sell, cash in and out, refund and close: nothing refused or flagged, and the books hold both drawers', async () => {
    await enable(k.s, 20);
    await open(80000);
    await k.shift('a', 'T1', at(5, 8), 50000, null, null, null);
    await k.shift('b', 'T2', at(5, 8.5), 30000, null, null, null);
    const d = await drawers();
    expect(d.a).not.toBe(d.b);
    await sale('T1', 's1', 'a', at(5, 10));
    await sale('T2', 's2', 'b', at(5, 10));
    await k.cash('in', 'a', 'T1', 'cash_in', 1000, at(5, 11));
    await k.cash('out', 'b', 'T2', 'cash_out', 500, at(5, 11));
    await push(k.s.db, k.s.t1, 'sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1]], { shift_id: 'a', created_at: at(5, 12) }));
    await k.shift('b', 'T2', at(5, 8.5), 30000, at(5, 21), 30400, 30400);
    await k.shift('a', 'T1', at(5, 8), 50000, at(5, 22), 51450, 51450);

    expect(await flags()).toEqual([]);
    expect(await rows(`select id, expected_cash_sen as e from shifts order by id`)).toEqual([{ id: 'a', e: 51450 }, { id: 'b', e: 30400 }]);
    for (const x of await rows(`select id, device_id, opening_float_sen, expected_cash_sen from shifts`)) {
      expect((await rows(`select app.shift_expected_cash($1, $2, $3, $4)::int as n`, [DEFAULT_SHOP, x.id, x.device_id, x.opening_float_sen]))[0].n).toBe(x.expected_cash_sen);
    }
    // Books cash is the sum of what the two drawers were counted at.
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 81850, drawer_open: -500, opening_difference: -80000 });
    const report = (await rows<{ r: any }>(`select report_snapshot($1, $2::date) as r`, [DEFAULT_SHOP, dayOf(5)]))[0]!.r;
    expect(report.shifts.map((s: any) => [s.id, s.deviceId, s.openingFloatSen, s.expectedCashSen, s.countedCashSen])).toEqual([
      ['a', 'T1', 50000, 51450, 51450], ['b', 'T2', 30000, 30400, 30400],
    ]);
    expect(report.summary.salesSen).toBe(1800);

    // The next day each carries on from its own closing: nothing to explain.
    await k.shift('a2', 'T1', at(4, 8), 51450, at(4, 22), 51450, 51450);
    await k.shift('b2', 'T2', at(4, 8), 30400, at(4, 22), 30400, 30400);
    expect(await drawers()).toMatchObject({ a2: d.a, b2: d.b });
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 81850, drawer_open: -500 });
  });

  it('suggests the opening cash of both drawers', async () => {
    await enable(k.s, 20);
    await k.shift('a', 'T1', at(18, 8), 50000, at(18, 21), 50000, 50000);
    await k.shift('b', 'T2', at(18, 9), 30000, at(18, 21), 30000, 30000);
    expect((await rows(`select app.books_suggest_cash($1)::int as n`, [DEFAULT_SHOP]))[0].n).toBe(80000);
    await open(80000);
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 80000, drawer_open: 0, opening_difference: -80000 });
  });

  it('books started in the middle, both tills already in use', async () => {
    await k.shift('a0', 'T1', at(22, 9), 50000, at(22, 21), 50000, 50000);
    await k.shift('b0', 'T2', at(22, 9), 30000, at(22, 21), 30000, 30000);
    await enable(k.s, 20);
    await open(80000);
    await k.shift('b', 'T2', at(19, 9), 30000, at(19, 21), 30000, 30000);
    await k.shift('a', 'T1', at(18, 9), 50000, at(18, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 80000, drawer_open: 0, opening_difference: -80000 });
  });

  it('books started while one drawer\'s shift runs over midnight', async () => {
    await k.shift('b', 'T2', at(21, 18), 30000, at(20, 1), 30000, 30000);
    await enable(k.s, 20);
    await open(80000);
    await k.shift('a', 'T1', at(20, 9), 50000, at(20, 21), 50000, 50000);
    await k.shift('b2', 'T2', at(20, 18), 30000, at(20, 23), 30000, 30000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 80000, drawer_open: 0 });
  });

  it('a second tablet that was offline syncs days later', async () => {
    await enable(k.s, 20);
    await open(80000);
    await k.shift('a1', 'T1', at(6, 8), 50000, at(6, 21), 50000, 50000);
    await k.shift('a2', 'T1', at(5, 8), 50000, at(5, 21), 50000, 50000);
    // Meanwhile the books take the difference for another till that has not sent anything.
    expect(await k.books('cash')).toEqual({ cash: 50000 });
    await k.shift('b1', 'T2', at(6, 9), 30000, at(6, 20), 30000, 30000);
    await k.shift('b2', 'T2', at(5, 9), 30000, at(5, 20), 30000, 30000);
    expect(await flags()).toEqual([]);
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 80000, drawer_open: 0, opening_difference: -80000 });
  });

  it('history clean-up keeps what each drawer had', async () => {
    await enable(k.s, 60);
    await open(80000);
    for (const day of [50, 45]) {
      await k.shift(`a${day}`, 'T1', at(day, 8), 50000, at(day, 21), 50000, 50000);
      await k.shift(`b${day}`, 'T2', at(day, 9), 30000, at(day, 20), 30000, 30000);
    }
    const before = await k.books('cash', 'drawer_open', 'opening_difference');
    expect(before).toEqual({ cash: 80000, drawer_open: 0, opening_difference: -80000 });
    await k.s.db.exec(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0)`);
    await rpc(k.s.owner, `select bo_delete_history($1::jsonb) as r`, [JSON.stringify(purgeProof({
      request_id: 'req-1', before_date: dayOf(30), confirm: `DELETE HISTORY BEFORE ${dayOf(30)}`, staff_id: 'own1' }))]);
    expect(await rows(`select count(*)::int as n from shifts`)).toEqual([{ n: 0 }]);
    expect((await rows(`select count(distinct drawer_id)::int as n from books_skipped where source_type = 'drawer_left'`))[0].n).toBe(2);
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual(before);
    await k.shift('a', 'T1', at(5, 8), 50000, at(5, 21), 50000, 50000);
    await k.shift('b', 'T2', at(5, 9), 31000, at(5, 20), 31000, 31000);
    expect(await k.books('cash', 'drawer_open', 'opening_difference')).toEqual({ cash: 81000, drawer_open: -1000, opening_difference: -80000 });
  });

  it('a tablet cannot name its drawer', async () => {
    const other = await addShop(k.s.db);
    await k.replica(`insert into outlets (shop_id, id, name, code) select '${other}', '00000000-0000-4000-8000-0000000000aa', 'X', 'XX'
        where not exists (select 1 from outlets where shop_id = '${other}');
      insert into cash_drawers (shop_id, id, outlet_id, name) select '${other}', '00000000-0000-4000-8000-0000000000bb', id, 'Drawer 1' from outlets where shop_id = '${other}' limit 1`);
    await k.shift('a', 'T1', at(5, 8), 50000, null, null, null);
    const mine = (await drawers()).a;
    await shiftOf(k.s.t2, 'T2', 'b', at(5, 9), 30000, null, null, { drawer_id: mine });
    await k.shift('b', 'T2', at(5, 9), 30000, at(5, 20), 30000, 30000);
    await shiftOf(k.s.t2, 'T2', 'c', at(4, 9), 30000, at(4, 20), 30000, { drawer_id: '00000000-0000-4000-8000-0000000000bb' });
    await shiftOf(k.s.t2, 'T2', 'd', at(3, 9), 30000, null, null, { drawer_id: 'junk' });
    const d = await drawers();
    expect([d.b, d.c, d.d].every((x) => x !== mine && x !== '00000000-0000-4000-8000-0000000000bb')).toBe(true);
    expect(new Set([d.b, d.c, d.d]).size).toBe(1);
    expect(await flags()).toEqual([]);
  });
});

describe('two tablets sharing one drawer', () => {
  beforeEach(async () => {
    await k.shift('a0', 'T1', at(10, 8), 50000, at(10, 12), 50000, 50000);
    await setDrawer('T2', 'T1');
  });

  it('takes turns, is refused while the other is open, and tells the tablet why', async () => {
    await enable(k.s, 20);
    await open(50000);
    await k.shift('a', 'T1', at(5, 8), 50000, null, null, null);
    expect((await pull(k.s.t2)).outlet).toMatchObject({ drawerSharedWith: ['T1'], drawerOpenOn: 'T1' });
    expect((await pull(k.s.t1)).outlet).toMatchObject({ drawerSharedWith: ['T2'] });
    expect((await pull(k.s.t1)).outlet.drawerOpenOn).toBeUndefined();
    await expect(k.shift('b', 'T2', at(5, 9), 50000, null, null, null)).rejects.toThrow('rejected: shift already open');
    await k.shift('a', 'T1', at(5, 8), 50000, at(5, 14), 50000, 50000);
    await k.shift('b', 'T2', at(5, 15), 50000, at(5, 22), 50000, 50000);
    await k.shift('a2', 'T1', at(4, 8), 50000, at(4, 22), 50000, 50000);
    expect(new Set(Object.values(await drawers())).size).toBe(1);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
  });

  it('its own drawer and back again: the books follow the money', async () => {
    await enable(k.s, 20);
    await open(50000);
    await k.shift('b', 'T2', at(9, 13), 50000, at(9, 20), 50000, 50000);
    expect(await setDrawer('T2', null)).toEqual({ status: 'ok' });
    expect((await pull(k.s.t2)).outlet.drawerSharedWith).toBeUndefined();
    // RM200 of the one drawer goes into the new one.
    await k.shift('a1', 'T1', at(8, 8), 30000, at(8, 21), 30000, 30000);
    await k.shift('b1', 'T2', at(8, 8), 20000, at(8, 21), 20000, 20000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
    await setDrawer('T2', 'T1');
    await k.shift('a2', 'T1', at(7, 8), 50000, at(7, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 70000, drawer_open: -20000 });
    // The owner says where it came from.
    const item = (await k.drawer()).items.find((i: any) => i.kind === 'gap' && i.id === 'a2');
    expect((await k.drawer()).manyOutlets).toBe(true);
    await k.move({ from: 'cash', to: 'cash', amount_sen: 20000, after_shift_id: 'b1', date: dayOf(7), link: { kind: 'gap', id: item.id } });
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
    // Going back to its own drawer, it gets the one it had.
    await setDrawer('T2', null);
    await k.shift('b2', 'T2', at(6, 8), 0, at(6, 9), 0, 0);
    expect((await drawers()).b2).toBe((await drawers()).b1);
  });

  it('a replaced tablet: the new one takes a drawer and can be told to share', async () => {
    await enable(k.s, 20);
    await open(50000);
    await k.shift('a', 'T1', at(5, 8), 50000, null, null, null);
    await rpc(k.s.owner, `select revoke_device('T1') as r`);
    expect((await rows(`select closed_at is not null as c from shifts where id = 'a'`))[0].c).toBe(true);
    const t3 = await addUser(k.s.db, 'device', 'T3');
    await setDrawer('T3', 'T2');
    await shiftOf(t3, 'T3', 'c', at(4, 8), 50000, at(4, 14), 50000);
    await k.shift('b', 'T2', at(4, 15), 50000, at(4, 22), 50000, 50000);
    await shiftOf(t3, 'T3', 'c2', at(3, 8), 50000);
    await expect(k.shift('b2', 'T2', at(3, 9), 50000, null, null, null)).rejects.toThrow('shift already open');
    expect(new Set(Object.values(await drawers())).size).toBe(1);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 50000, drawer_open: 0 });
  });

  it('a shared drawer closes the old shift of a tablet that is gone when the other opens', async () => {
    await k.shift('a', 'T1', at(5, 8), 50000, null, null, null);
    // Unpaired without the trigger that closes its shift.
    await k.replica(`update app_users set revoked_at = now() where device_id = 'T1'`);
    await k.shift('b', 'T2', at(4, 8), 50000, null, null, null);
    expect(await flags()).toEqual([{ kind: 'auto_closed_shift', record_id: 'a' }]);
  });
});

describe('a drawer of its own', () => {
  it('a replaced tablet carries on with the old one\'s drawer', async () => {
    await enable(k.s, 20);
    await open(80000);
    await k.shift('a', 'T1', at(6, 8), 50000, at(6, 21), 50000, 50000);
    await k.shift('b', 'T2', at(6, 8), 30000, null, null, null);
    await rpc(k.s.owner, `select revoke_device('T2') as r`);
    await k.replica(`update shifts set expected_cash_sen = 30000 where id = 'b'`);
    const t3 = await addUser(k.s.db, 'device', 'T3');
    await shiftOf(t3, 'T3', 'c', at(5, 8), 30000, at(5, 21), 30000);
    const d = await drawers();
    expect(d.c).toBe(d.b);
    expect(d.c).not.toBe(d.a);
    await k.shift('a2', 'T1', at(5, 8), 50000, at(5, 21), 50000, 50000);
    expect(await k.books('cash', 'drawer_open')).toEqual({ cash: 80000, drawer_open: 0 });
  });

  it('a tablet moved to another outlet gets a drawer there, and finds its old one when it comes back', async () => {
    await k.shift('a', 'T1', at(9, 8), 50000, at(9, 21), 50000, 50000);
    await k.shift('b', 'T2', at(9, 8), 30000, at(9, 21), 30000, 30000);
    await k.s.db.query(`insert into outlets (shop_id, name, code) values ($1, 'Two', 'TWO')`, [DEFAULT_SHOP]);
    const [two] = await rows(`select id from outlets where code = 'TWO'`);
    const [main] = await rows(`select id from outlets where is_default and shop_id = $1`, [DEFAULT_SHOP]);
    await rpc(k.s.owner, `select bo_move_device('T1', $1) as r`, [two.id]);
    await pull(k.s.t1);
    await k.shift('a1', 'T1', new Date().toISOString(), 0, new Date().toISOString(), 0, 0);
    const d = await drawers();
    expect([d.a, d.b]).not.toContain(d.a1);
    // A new tablet in the first outlet: T1 is still paired, so its drawer there is not free.
    const t3 = await addUser(k.s.db, 'device', 'T3');
    await shiftOf(t3, 'T3', 'c', at(8, 8), 50000, at(8, 21), 50000);
    expect([d.a, d.b, d.a1]).not.toContain((await drawers()).c);
    expect((await rows(`select outlet_id from shifts where id = 'c'`))[0].outlet_id).toBe(main.id);
    await rpc(k.s.owner, `select bo_move_device('T1', $1) as r`, [main.id]);
    await pull(k.s.t1);
    await k.shift('a2', 'T1', new Date().toISOString(), 0, new Date().toISOString(), 0, 0);
    expect((await drawers()).a2).toBe(d.a);
    expect((await pull(k.s.t1)).outlet.drawerSharedWith).toBeUndefined();
  });

  it('unpaid tables are still reported when one drawer closes without a manager while another is open', async () => {
    await k.shift('a', 'T1', at(5, 8), 50000, null, null, null);
    await k.shift('b', 'T2', at(5, 8), 30000, null, null, null);
    await k.replica(`insert into open_orders (shop_id, id, outlet_id, table_id, device_id, opened_by, created_at)
      select shop_id, 'o1', id, 'tbl1', 'T1', 'stf1', '${at(5, 9)}' from outlets where shop_id = '${DEFAULT_SHOP}' and is_default`);
    await k.shift('b', 'T2', at(5, 8), 30000, at(5, 20), 30000, 30000);
    expect(await flags()).toEqual([{ kind: 'shift_open_orders', record_id: 'b' }]);
  });
});

describe('the Devices setting', () => {
  it('stays inside the shop: no drawer, tablet or row of another shop', async () => {
    await k.shift('a', 'T1', at(5, 8), 50000, at(5, 21), 50000, 50000);
    const other = await addShop(k.s.db);
    const owner = await addUser(k.s.db, 'owner', undefined, other);
    await addUser(k.s.db, 'device', 'T7', other);
    await expect(setDrawer('T1', 'T7')).rejects.toThrow('rejected: unknown device');
    await expect(setDrawer('T1', null, owner)).rejects.toThrow('rejected: unknown device');
    for (const t of ['cash_drawers', 'device_drawers']) {
      expect(await rpc(owner, `select count(*)::int as r from ${t}`)).toBe(0);
      expect(await rpc(k.s.t1, `select count(*)::int as r from ${t}`)).toBe(0);
      expect(await rpc(k.s.owner, `select count(*)::int as r from ${t}`)).toBe(1);
    }
  });

  it('is logged, listed, and refused while that tablet has a shift open', async () => {
    await k.shift('a', 'T1', at(5, 8), 50000, null, null, null);
    await k.shift('b', 'T2', at(5, 8), 30000, null, null, null);
    await expect(setDrawer('T2', 'T1')).rejects.toThrow('rejected: the device has an open shift');
    await k.shift('b', 'T2', at(5, 8), 30000, at(5, 20), 30000, 30000);
    await expect(setDrawer('T2', 'T2')).rejects.toThrow('rejected: unknown device');
    await expect(setDrawer('T2', 'ZZ')).rejects.toThrow('rejected: unknown device');
    await expect(setDrawer('ZZ', null)).rejects.toThrow('rejected: unknown device');
    await expect(setDrawer('T2', 'T1', k.s.t2)).rejects.toThrow(/rejected/);
    expect(await setDrawer('T2', 'T1')).toEqual({ status: 'ok' });
    expect(await setDrawer('T2', 'T1')).toEqual({ status: 'unchanged' });
    const list = await rpc<any[]>(k.s.owner, `select bo_list_devices() as r`);
    expect(list.map((x) => [x.deviceId, x.sharesDrawerWith])).toEqual([['T1', ['T2']], ['T2', ['T1']]]);
    expect(await rows(`select entity_id from audit_log where action = 'device.drawer'`)).toEqual([{ entity_id: 'T2' }]);
    await expect(rpc(k.s.owner, `update shifts set drawer_id = drawer_id returning 1 as r`)).rejects.toThrow(/permission denied/);
    await expect(rpc(k.s.owner, `insert into device_drawers (device_id, outlet_id, drawer_id) select 'T9', outlet_id, id from cash_drawers limit 1 returning 1 as r`)).rejects.toThrow(/permission denied/);
    await expect(k.s.db.query(`update shifts set drawer_id = (select id from cash_drawers where id <> shifts.drawer_id limit 1) where id = 'a'`)).rejects.toThrow('never changes drawer');
  });
});
