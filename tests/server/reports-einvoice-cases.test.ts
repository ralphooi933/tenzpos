import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { DEFAULT_SHOP, addAuthUser, addUser, as, sharedServer } from './harness';
import { randomUUID } from 'node:crypto';
import * as fx from './fixtures';
import { line, resetReceipts, saleAction, shift, type Json } from './fixtures';
import { BACKOFFICE_PERMISSIONS, COUNTER_PERMISSIONS } from '../../src/domain/permissions';

/* Reports, e-invoices and reservations on the server: cases that once went wrong. */
let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
const server = sharedServer({ supabaseDefaults: true });
const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await db.exec(`insert into staff (id, name, role, pin) values ('cash1', 'Cashier', 'staff', '{}');
    update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'cashier') where id = 'cash1';`);
  await fx.enrollKeys(db, 'cash1');
});

/* ---- booking and deposit helpers (as tests/server/reservations.test.ts) ---- */
const push = (fn: string, p: Json, dev = 'T1') => fx.push(db, dev === 'T2' ? t2 : t1, fn, p);
const now = () => new Date().toISOString();
const soon = (days = 1) => new Date(Date.now() + days * 86_400_000).toISOString();
const booking = (id: string, dev = 'T1', over: Json = {}): Json => ({
  id, device_id: dev, table_id: null, name: 'Aisyah', phone: '+60123456789', party_size: 4, at: soon(), note: '',
  created_at: now(), ...over,
});
const action = (op: string, res: Json, dev = 'T1', over: Json = {}): Json => ({
  action_id: randomUUID(), op, staff_id: 'stf1', at: now(), reservation: res, ...over,
});
const act = (a: Json, dev = 'T1') => push('sync_push_reservation', a, dev);
const book = (id: string, dev = 'T1', over: Json = {}) => act(action('save', booking(id, dev, over), dev), dev);
const deposit = (id: string, dev = 'T1', sen = 5000, over: Json = {}): Json => ({
  id, device_id: dev, sen, method: 'cash', payment_ref: null, receipt_no: `${dev}-D-${id}`,
  shift_id: 'sh1', created_at: now(), ...over,
});
const take = (resId: string, depId: string, sen = 5000, dev = 'T1', over: Json = {}) =>
  act(action('take', { id: resId, device_id: dev, created_at: now() }, dev, { deposit: deposit(depId, dev, sen, over) }), dev);
/** A cash sale of RM9.00 using `dep` sen of a deposit. */
function paidWith(id: string, depId: string, dep: number, over: Json = {}): Json {
  const a = saleAction(id, {
    device_id: 'T1', shift_id: 'sh1', tendered_sen: 900 - dep, change_sen: 0, deposit_id: depId, deposit_sen: dep,
    created_at: now(), ...over,
  });
  a.lines = [line(id, 0, { device_id: 'T1' }), line(id, 1, { device_id: 'T1' })];
  a.movements = [];
  return a;
}
const sell = (a: Json) => push('sync_push_sale', a);

/** A back-office manager whose role override holds exactly these permissions. */
async function managerWith(permissions: string[]): Promise<string> {
  const id = await addUser(db, 'manager');
  const role = randomUUID();
  await db.query(`insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values ($1, $2, $3, $4, 0)`,
    [role, DEFAULT_SHOP, `R ${role.slice(0, 6)}`, permissions]);
  await db.query(`update shop_members set role_id = $1 where user_id = $2`, [role, id]);
  return id;
}

describe('P0', () => {
  it('preserves the einvoice permission after reservations migration', async () => {
    const keys = (await rows<{ key: string }>(`select key from permission_catalogue`)).map((r) => r.key).sort();
    expect(keys).toEqual([...COUNTER_PERMISSIONS, ...BACKOFFICE_PERMISSIONS].sort());
    const u = await addAuthUser(db);
    const shop = await as(db, u, async (tx) => (await tx.query<{ id: string }>(`select create_shop('Fresh') as id`)).rows[0]!.id);
    for (const id of [shop, DEFAULT_SHOP]) {
      const [manager] = await rows<{ permissions: string[] }>(`select permissions from shop_roles where shop_id = $1 and preset = 'manager'`, [id]);
      expect(manager!.permissions).toContain('einvoice');
      expect(manager!.permissions).toContain('reservations');
    }
  });

  it('direct deposit table reads are denied without the reservations permission', async () => {
    await book('r1');
    await take('r1', 'd1');
    for (const user of [await managerWith(['reports']), owner, t1]) {
      for (const table of ['deposits', 'deposit_events']) {
        await expect(as(db, user, (tx) => tx.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
      }
    }
  });

  it('only reservations staff can reveal a booking phone', async () => {
    await book('r1');
    const look = (staff: string) => push('reservation_phone', { staff_id: staff, reservation_id: 'r1' });
    await expect(look('cash1')).rejects.toThrow(/no permission \(reservations\)/);
    expect((await look('stf1')).phone).toBe('+60123456789');
  });

  it('the shift review still gets its deposit cash, through a gated function', async () => {
    await book('r1');
    await take('r1', 'd1');
    await sell(paidWith('s1', 'd1', 900));
    const get = (user: string) => as(db, user, async (tx) =>
      (await tx.query<{ r: Json[] }>(`select bo_shift_deposits('sh1') as r`)).rows[0]!.r);
    const got = await get(await managerWith(['reports']));
    expect(got.map((e) => `${e.kind} ${e.sen} ${e.method}`).sort()).toEqual(['applied 900 cash', 'refunded 4100 cash', 'taken 5000 cash']);
    await expect(get(await managerWith(['catalog']))).rejects.toThrow(/permission/);
    await expect(get(t1)).rejects.toThrow(/rejected/);
  });
});

describe('P1', () => {
  // Accepted, not refused: two tablets may each take money for one booking. The second stays held on purpose, so it can
  // still be given back; the owner is told.
  it('a second deposit for one reservation is kept, flagged and can still be given back', async () => {
    await book('r1');
    await take('r1', 'd1');
    await take('r1', 'd2', 2000);
    expect(await rows(`select id, status from deposits order by id`)).toEqual([{ id: 'd1', status: 'held' }, { id: 'd2', status: 'held' }]);
    expect(await rows(`select detail ->> 'action' as action from owner_flags where kind = 'reservation_conflict'`)).toEqual([{ action: 'take' }]);
    await fx.push(db, owner, 'bo_reservation_action', { id: 'r1', action: 'seat' });
    await sell(paidWith('s1', 'd1', 900));
    await fx.push(db, owner, 'bo_reservation_action', { id: 'r1', action: 'cancel', settle: 'forfeit', deposit_id: 'd2' });
    expect(await rows(`select id, status from deposits order by id`)).toEqual([{ id: 'd1', status: 'applied' }, { id: 'd2', status: 'forfeited' }]);
  });

  it('flags a deposit used on a bill that is not its reservation\'s', async () => {
    await db.query(`insert into floor_areas (shop_id, id, outlet_id, name) select shop_id, 'a', id, 'Inside' from outlets where is_default`);
    await db.query(`insert into dining_tables (shop_id, id, outlet_id, area_id, name) select shop_id, 't1', id, 'a', '7' from outlets where is_default`);
    const flags = async (id: string) => (await rows<{ review_flags: string[] }>(`select review_flags from sales where id = $1`, [id]))[0]!.review_flags;
    const seat = (id: string) => act(action('seat', { id, device_id: 'T1', created_at: now() }));
    await book('r-booked');
    await take('r-booked', 'd1');
    await sell(paidWith('s1', 'd1', 900));
    expect(await flags('s1')).toEqual(['deposit_mismatch']);
    await book('r-table', 'T1', { table_id: 't1' });
    await take('r-table', 'd2');
    await seat('r-table');
    await sell(paidWith('s2', 'd2', 900)); // a walk-in sale, not the table's order
    expect(await flags('s2')).toEqual(['deposit_mismatch']);
    const other = (await fx.push(db, owner, 'bo_save_outlet', { name: 'Second', code: 'SEC' })).id as string;
    await book('r-other');
    await take('r-other', 'd3');
    await seat('r-other');
    await db.query(`update reservations set outlet_id = $1 where id = 'r-other'`, [other]);
    await db.query(`update deposits set outlet_id = $1 where id = 'd3'`, [other]);
    await sell(paidWith('s3', 'd3', 900));
    expect(await flags('s3')).toEqual(['deposit_mismatch']);
    await book('r-ok');
    await take('r-ok', 'd4');
    await seat('r-ok');
    await sell(paidWith('s4', 'd4', 900));
    expect(await flags('s4')).toEqual([]);
    // The money is taken as recorded all the same.
    expect(await rows(`select status from deposits order by id`)).toEqual(Array(4).fill({ status: 'applied' }));
  });

  it('stage 6 patches fail loudly when their target text is absent', async () => {
    await expect(db.query(`select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure, 'no such text', 'no such replacement')`))
      .rejects.toThrow(/patch_function_text: "no such text" not found/);
  });
});

describe('P1 performance', () => {
  it('summary queries scan only the requested date range', async () => {
    await sell(saleAction('s1', { created_at: now(), shift_id: 'sh1' }));
    // Three thousand sales of 2024, two lines each, copied from the one just pushed.
    await db.exec(`
      insert into sales select (jsonb_populate_record(s, jsonb_build_object('id', 'old' || g, 'request_id', 'old' || g,
          'receipt_no', 'T1-' || (500000 + g), 'created_at', timestamptz '2024-03-01T04:00:00Z' + (g % 200) * interval '1 day'))).*
        from sales s, generate_series(1, 3000) g where s.id = 's1';
      insert into sale_lines select (jsonb_populate_record(l, jsonb_build_object('id', 'old' || g || '-' || l.line_index, 'sale_id', 'old' || g))).*
        from sale_lines l, generate_series(1, 3000) g where l.sale_id = 's1';
      analyze sales; analyze sale_lines;`);
    const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    const got = await db.transaction(async (tx) => {
      const read = async () => Number((await tx.query<{ n: string }>(
        `select seq_tup_read + coalesce(idx_tup_fetch, 0) as n from pg_stat_xact_user_tables where relname = 'sale_lines'`)).rows[0]!.n);
      const before = await read();
      const r = (await tx.query<{ r: Array<{ salesSen: number; revenueSen: number; costSen: number }> }>(
        `select sales_summary_core($1, $2::date, $2::date, null) as r`, [DEFAULT_SHOP, today])).rows[0]!.r;
      return { r, read: (await read()) - before };
    });
    expect(got.r).toMatchObject([{ salesSen: 900, revenueSen: 900 }]);
    expect(got.read).toBeLessThan(50);
  });

  it('deposit reports remain bounded on multi-year history', async () => {
    await book('r1');
    await take('r1', 'd1');
    await db.exec(`
      insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, staff_id, device_id, created_at)
      select e.shop_id, k || g, e.deposit_id, e.outlet_id, k, 500, e.method, e.shift_id, e.staff_id, e.device_id,
             timestamptz '2016-01-01T04:00:00Z' + g * interval '1 day'
      from deposit_events e, generate_series(1, 3000) g, (values ('taken'), ('applied')) v (k)`);
    const t = Date.now();
    const snap = (await rows<{ r: { deposits: { heldSen: number } } }>(
      `select app.snapshot_deposits($1, (now() at time zone 'Asia/Kuala_Lumpur')::date) as r`, [DEFAULT_SHOP]))[0]!.r;
    const ms = Date.now() - t;
    expect(snap.deposits.heldSen).toBe(5000);
    const report = (await rows<{ r: { rows: Array<{ date: string; heldSen: number }> } }>(
      `select app.report_deposits($1, '2016-01-10', '2016-01-11', null) as r`, [DEFAULT_SHOP]))[0]!.r.rows;
    expect(report.map((x) => [x.date, x.heldSen])).toEqual([['2016-01-10', 0], ['2016-01-11', 0]]);
    console.log('deposit snapshot ms', ms);
    expect(ms).toBeLessThan(1500);
  });
});

describe('P2', () => {
  const codes = (to: number) => Array.from({ length: to }, (_, i) => String(i + 1).padStart(2, '0'));

  // 17 means a foreign address: a buyer may have one, the shop and its outlets are in Malaysia.
  it('accepts every state code for a buyer, and every Malaysian one for the shop', async () => {
    const outlet = (await rows<{ id: string }>(`select id from outlets where is_default limit 1`))[0]!.id;
    const save = (state_code: string) => fx.push(db, owner, 'bo_einvoice_outlet_save', {
      outlet_id: outlet, address1: 'a', address2: '', city: 'c', postcode: '30000', state_code, phone: '' });
    for (const c of codes(16)) await save(c);
    await expect(save('17')).rejects.toThrow(/state/);
    for (const c of codes(17)) {
      expect(await rows(`select app.ei_format_problem('', '', '', '', '', $1, 'MYS') as p`, [c])).toEqual([{ p: null }]);
    }
  });

  it('a deposit cannot sit at another outlet than its reservation', async () => {
    const other = (await fx.push(db, owner, 'bo_save_outlet', { name: 'Second', code: 'SEC' })).id as string;
    await book('r1');
    await take('r1', 'd1');
    await expect(db.query(`update deposits set outlet_id = $1 where id = 'd1'`, [other])).rejects.toThrow(/reservation's outlet/);
  });

  it('a deposit id sent again keeps the first, and says so when the values differ', async () => {
    await book('r1');
    await take('r1', 'd1');
    await take('r1', 'd1');
    expect(await rows(`select 1 from owner_flags where kind in ('deposit_conflict', 'reservation_conflict')`)).toHaveLength(0);
    await take('r1', 'd1', 7000);
    expect(await rows(`select sen from deposits`)).toEqual([{ sen: 5000 }]);
    expect(await rows(`select 1 from deposit_events`)).toHaveLength(1);
    expect(await rows(`select detail ->> 'action' as action, (detail ->> 'sen')::int as sen from owner_flags where kind = 'deposit_conflict'`))
      .toEqual([{ action: 'taken', sen: 7000 }]);
  });
});

describe('attack findings', () => {
  it('the back office refuses a booking time that is no real date', async () => {
    const outlet = (await rows<{ id: string }>(`select id from outlets where is_default limit 1`))[0]!.id;
    for (const at of ['infinity', '-infinity', '2019-12-31T00:00:00Z', '2099-01-01T00:00:00Z']) {
      await expect(fx.push(db, owner, 'bo_save_reservation', { outlet_id: outlet, name: 'x', party_size: 2, at })).rejects.toThrow(/date/);
    }
  });
});

describe('where e-invoice and reservations meet', () => {
  it('one sale can carry buyer details and use a deposit', async () => {
    await book('r1');
    await take('r1', 'd1', 500);
    await act(action('seat', { id: 'r1', device_id: 'T1', created_at: now() }));
    await sell({ ...paidWith('s1', 'd1', 500), buyer: { device_id: 'T1', name: 'Encik Ali' } });
    expect(await rows(`select review_flags from sales`)).toEqual([{ review_flags: [] }]);
    expect(await rows(`select name from sale_buyers`)).toEqual([{ name: 'Encik Ali' }]);
    expect(await rows(`select status from deposits`)).toEqual([{ status: 'applied' }]);
  });
});
