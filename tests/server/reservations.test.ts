import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, refundAction, resetReceipts, saleAction, shift, type Json } from './fixtures';

/* Stage 6c: reservations and deposits. */
let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
let outlet: string;
const server = sharedServer({ supabaseDefaults: true });
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const user = (dev: string) => (dev === 'T2' ? t2 : t1);
const push = (fn: string, p: Json, dev = 'T1') => fx.push(db, user(dev), fn, p);
const bo = (fn: string, p: Json) => fx.push(db, owner, fn, p);

/** Now, so the pull window (today to +7) holds the booking. */
const now = () => new Date().toISOString();
const DAY = 86_400_000;
const soon = (days = 1) => new Date(Date.now() + days * DAY).toISOString();
const today = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await db.exec(`insert into staff (id, name, role, pin) values ('cash1', 'Cashier', 'staff', '{}');
    update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'cashier') where id = 'cash1';`);
  await fx.enrollKeys(db, 'cash1');
  outlet = (await one<{ id: string }>(`select id from outlets where is_default limit 1`)).id;
});

const booking = (id: string, dev = 'T1', over: Json = {}): Json => ({
  id, device_id: dev, table_id: null, name: 'Aisyah', phone: '+60123456789', party_size: 4, at: soon(), note: 'window seat',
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

const settle = (op: string, resId: string, depId: string, kind: 'refund' | 'forfeit', dev = 'T1', sen = 5000, by = 'own1'): Json => {
  const a = action(op, { id: resId, device_id: dev, created_at: now() }, dev, {
    approved_by: by,
    settle: { id: depId, device_id: dev, kind, sen, shift_id: dev === 'T1' ? 'sh1' : null, created_at: now() },
  });
  const p = fx.approve(a, 'reservation', by, Date.now(), { shopId: '00000000-0000-4000-8000-000000000001', deviceId: dev });
  (p.approval_proof as Json).device_id = dev;
  return p;
};

/** A cash sale of RM9.00 (or `units` loaves) using `dep` sen of a deposit. */
function paidWith(id: string, depId: string, dep: number, dev = 'T1', over: Json = {}): Json {
  const due = 900 - dep;
  const a = saleAction(id, {
    device_id: dev, shift_id: dev === 'T1' ? 'sh1' : null, tendered_sen: due, change_sen: 0, deposit_id: depId, deposit_sen: dep,
    created_at: now(), ...over,
  });
  const sale = a.sale as Json;
  sale.receipt_no = (sale.receipt_no as string).replace('T1-', `${dev}-`);
  a.lines = [line(id, 0, { device_id: dev }), line(id, 1, { device_id: dev })];
  a.movements = [];
  return a;
}
const sell = (a: Json, dev = 'T1') => push('sync_push_sale', a, dev);

const dep = (id: string) => one<{ status: string; sale_id: string | null }>(`select status, sale_id from deposits where id = $1`, [id]);
const res = (id: string) => one<{ status: string; seated_by: string | null; phone: string | null; phone_mask: string | null; table_id: string | null }>(
  `select * from reservations where id = $1`, [id]);
const events = async (id: string) =>
  (await db.query<{ kind: string; sen: number; method: string; shift_id: string | null; conflict: boolean }>(
    `select kind, sen, method, shift_id, conflict from deposit_events where deposit_id = $1 order by created_at, id`, [id])).rows;
const flagCount = (kind: string) => fx.count(db, `select 1 from owner_flags where kind = $1`, [kind]);
const saleFlags = async (id: string) => (await one<{ review_flags: string[] }>(`select review_flags from sales where id = $1`, [id])).review_flags;

interface Pulled { reservations?: { settings: Json; rows: Array<Json & { id: string; deposits: Json[] }> } }
const pull = (dev = 'T1') =>
  as(db, user(dev), async (tx) => (await tx.query<{ r: Pulled }>('select sync_pull(0, 500) as r')).rows[0]!.r);

describe('reservations', () => {
  it('records who did each step, once, and flags a move that is no longer allowed', async () => {
    await book('r1');
    expect(await res('r1')).toMatchObject({ status: 'booked', phone: '+60123456789' });
    await act(action('seat', { id: 'r1', device_id: 'T1', created_at: now() }, 'T1', { staff_id: 'cash1' }));
    expect(await res('r1')).toMatchObject({ status: 'seated', seated_by: 'cash1' });
    // The other tablet, still showing it booked, marks a no-show: kept as seated, the owner told.
    await act(action('no_show', { id: 'r1', device_id: 'T2', created_at: now() }, 'T2'), 'T2');
    expect((await res('r1')).status).toBe('seated');
    expect(await flagCount('reservation_conflict')).toBe(1);
    expect(await fx.count(db, `select 1 from audit_log where action like 'reservation.%'`)).toBeGreaterThanOrEqual(2);
  });

  // A cancel that happened at the counter is kept whatever the person's role is by the time it syncs, and said.
  it('a cashier views and seats but cannot create; a cancel by one is kept and flagged', async () => {
    await expect(act(action('save', booking('r1'), 'T1', { staff_id: 'cash1' }))).rejects.toThrow(/no permission \(reservations\)/);
    await book('r1');
    await act(action('seat', { id: 'r1', device_id: 'T1', created_at: now() }, 'T1', { staff_id: 'cash1' }));
    await act(action('cancel', { id: 'r1', device_id: 'T1', created_at: now() }, 'T1', { staff_id: 'cash1' }));
    expect((await res('r1')).status).toBe('cancelled');
    expect(await flagCount('no_permission')).toBe(1);
  });

  it('never gives a tablet the full phone number', async () => {
    await book('r1');
    await take('r1', 'd1');
    const p = await pull('T2');
    expect(p.reservations!.rows).toHaveLength(1);
    expect(p.reservations!.rows[0]).toMatchObject({ id: 'r1', phone_mask: expect.stringMatching(/6789$/) });
    expect(p.reservations!.rows[0]!.deposits).toHaveLength(1);
    expect(JSON.stringify(p)).not.toContain('123456789');
    for (const table of ['reservations', 'reservation_settings']) {
      await expect(as(db, t1, (tx) => tx.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
    }
    // An edit with no phone keeps the stored one.
    await act(action('save', booking('r1', 'T1', { phone: undefined, name: 'Aisyah B' })));
    expect((await res('r1')).phone).toBe('+60123456789');
    // The online lookup gives one number to reservations staff at the outlet and writes an audit row.
    const got = await push('reservation_phone', { staff_id: 'stf1', reservation_id: 'r1' });
    expect(got.phone).toBe('+60123456789');
    expect(await fx.count(db, `select 1 from audit_log where action = 'reservation.phone_lookup'`)).toBe(1);
  });

  it('pulls today to seven days on, plus older ones still holding a deposit', async () => {
    await book('r-far', 'T1', { at: soon(12) });
    await book('r-old', 'T1', { at: soon(-3) });
    await book('r-held', 'T1', { at: soon(-3) });
    await take('r-held', 'd1');
    await book('r-week', 'T1', { at: soon(6) });
    expect((await pull()).reservations!.rows.map((r) => r.id)).toEqual(['r-held', 'r-week']);
  });

  it('keeps each shop to itself', async () => {
    await book('r1');
    const other = await addShop(db);
    const stranger = await addUser(db, 'owner', undefined, other);
    const list = await fx.push(db, stranger, 'bo_reservations', { from: today(), to: soon(3).slice(0, 10) });
    expect(list.rows).toEqual([]);
    await expect(fx.push(db, stranger, 'bo_reservation_action', { id: 'r1', action: 'cancel' })).rejects.toThrow(/unknown reservation/);
    const device = await addUser(db, 'device', 'T9', other);
    await expect(fx.push(db, device, 'reservation_phone', { staff_id: 'stf1', reservation_id: 'r1' })).rejects.toThrow(/rejected/);
  });
});

describe('deposits', () => {
  beforeEach(async () => {
    await book('r1');
    await take('r1', 'd1');
  });

  it('is money held: not a sale, and the figures do not move', async () => {
    expect(await dep('d1')).toMatchObject({ status: 'held' });
    expect(await fx.count(db, `select 1 from sales`)).toBe(0);
    expect(await events('d1')).toEqual([{ kind: 'taken', sen: 5000, method: 'cash', shift_id: 'sh1', conflict: false }]);
  });

  it('pays part of the bill when it is used, returns what the bill did not need, and only once', async () => {
    await act(action('seat', { id: 'r1', device_id: 'T1', created_at: now() }));
    const a = paidWith('s1', 'd1', 900);
    await sell(a);
    await sell(a);
    expect(await dep('d1')).toEqual({ status: 'applied', sale_id: 's1' });
    expect((await events('d1')).map((e) => [e.kind, e.sen])).toEqual([['taken', 5000], ['applied', 900], ['refunded', 4100]]);
    expect(await saleFlags('s1')).toEqual([]);
  });

  it('two offline tablets using one deposit: both sales are kept, the second flagged', async () => {
    await sell(paidWith('s1', 'd1', 900));
    await sell(paidWith('s2', 'd1', 900, 'T2'), 'T2');
    expect(await dep('d1')).toEqual({ status: 'applied', sale_id: 's1' });
    expect(await saleFlags('s2')).toContain('deposit_used_twice');
    expect((await events('d1')).filter((e) => e.conflict).map((e) => e.kind)).toEqual(['applied', 'refunded']);
    expect(await flagCount('deposit_conflict')).toBe(1);
  });

  it('refund on one tablet and use on the other: the first wins and the other is flagged', async () => {
    await act(settle('cancel', 'r1', 'd1', 'refund'));
    await sell(paidWith('s1', 'd1', 900, 'T2'), 'T2');
    expect((await dep('d1')).status).toBe('refunded');
    expect(await saleFlags('s1')).toContain('deposit_used_twice');
  });

  it('refunding twice records the second money movement and flags it; forfeiting twice moves nothing', async () => {
    const a = settle('cancel', 'r1', 'd1', 'refund');
    await act(a);
    await act(a);
    await act(settle('settle', 'r1', 'd1', 'refund', 'T2'), 'T2');
    await act(settle('settle', 'r1', 'd1', 'forfeit', 'T2'), 'T2');
    expect((await events('d1')).map((e) => [e.kind, e.conflict])).toEqual([['taken', false], ['refunded', false], ['refunded', true]]);
    expect(await flagCount('deposit_conflict')).toBe(2);
  });

  it('a no-show forfeits it, but not from a tablet when the party was seated meanwhile', async () => {
    await act(action('seat', { id: 'r1', device_id: 'T2', created_at: now() }, 'T2'), 'T2');
    await act(settle('no_show', 'r1', 'd1', 'forfeit'));
    expect((await dep('d1')).status).toBe('held');
    await act(action('cancel', { id: 'r1', device_id: 'T1', created_at: now() }, 'T1'));
    await act(settle('settle', 'r1', 'd1', 'forfeit'));
    expect((await dep('d1')).status).toBe('forfeited');
  });

  // Money given back at the counter is kept and flagged if the approval cannot be proven by the time it syncs; an amount
  // that is not the deposit's own is still refused.
  it('refunds and forfeits without a provable manager approval are flagged; a changed amount is refused', async () => {
    const tampered = settle('cancel', 'r1', 'd1', 'refund');
    (tampered.settle as Json).sen = 100;
    await expect(act(tampered)).rejects.toThrow(/proof/);
    expect((await dep('d1')).status).toBe('held');
    const bare = settle('cancel', 'r1', 'd1', 'refund');
    delete bare.approval_proof;
    await act(bare);
    expect((await dep('d1')).status).toBe('refunded');
    expect(await flagCount('approval_unverified')).toBe(1);
  });

  it('refuses a sale whose totals do not add up with the deposit', async () => {
    const short = paidWith('s1', 'd1', 500);
    (short.sale as Json).tendered_sen = 300;
    await expect(sell(short)).rejects.toThrow(/bad totals/);
    const noId = paidWith('s2', 'd1', 500);
    delete (noId.sale as Json).deposit_id;
    await expect(sell(noId)).rejects.toThrow(/bad totals/);
    const tooMuch = paidWith('s3', 'd1', 905);
    await expect(sell(tooMuch)).rejects.toThrow(/bad totals/);
  });

  it('keeps an outlet with a held deposit open', async () => {
    const second = (await bo('bo_save_outlet', { name: 'Second', code: 'SEC' })).id as string;
    expect(second).toBeTruthy();
    await expect(as(db, owner, (tx) => tx.query('select bo_set_outlet_active($1, false)', [outlet]))).rejects.toThrow(/rejected/);
  });

  it('a lapsed shop reads but writes nothing', async () => {
    await db.exec(`update shops set trial_ends_at = now() - interval '60 days'`);
    await expect(take('r1', 'd2')).rejects.toThrow();
    await expect(bo('bo_save_reservation', { outlet_id: outlet, name: 'X', party_size: 2, at: soon() })).rejects.toThrow();
    const list = await bo('bo_reservations', { from: today(), to: soon(3).slice(0, 10) });
    expect(list.rows).toHaveLength(1);
  });
});

describe('back office', () => {
  it('books, edits, settles a non-cash deposit and leaves cash to the counter', async () => {
    const id = (await bo('bo_save_reservation', { outlet_id: outlet, name: 'Ben', phone: '+60111222333', party_size: 6, at: soon() })).id as string;
    await bo('bo_save_reservation', { id, name: 'Ben Tan', party_size: 7, at: soon(2) });
    await take(id, 'd-cash');
    await expect(bo('bo_reservation_action', { id, action: 'cancel' })).rejects.toThrow(/refund or forfeit/);
    await expect(bo('bo_reservation_action', { id, action: 'cancel', settle: 'refund', deposit_id: 'd-cash' })).rejects.toThrow(/at the counter/);
    await bo('bo_reservation_action', { id, action: 'no_show', settle: 'forfeit', deposit_id: 'd-cash' });
    expect((await dep('d-cash')).status).toBe('forfeited');
    await expect(bo('bo_reservation_action', { id, action: 'settle', settle: 'forfeit', deposit_id: 'd-cash' })).rejects.toThrow(/already settled/);
    const list = await bo('bo_reservations', { from: today(), to: soon(3).slice(0, 10), status: 'no_show' });
    expect(list.rows).toMatchObject([{ id, phone: '+60111222333', deposits: [{ status: 'forfeited' }] }]);
    await bo('bo_save_reservation_settings', { sitting_minutes: 60, deposit_party_size: 8, default_deposit_sen: 2000 });
    expect((await pull()).reservations!.settings).toMatchObject({ sitting_minutes: 60, deposit_party_size: 8 });
  });
});

describe('deposits and the figures', () => {
  const summary = async () =>
    (await as(db, owner, (tx) => tx.query<{ r: Array<Record<string, number | Record<string, { salesSen: number }>>> }>(
      'select bo_sales_summary($1, $1) as r', [today()]))).rows[0]!.r;
  const report = async (name: string) =>
    (await as(db, owner, (tx) => tx.query<{ r: { rows: Json[] } }>('select bo_report($1, $2, $2, null) as r', [name, today()]))).rows[0]!.r.rows;

  it('adds no sales, tax or profit until the bill, and then only the bill', async () => {
    const empty = await summary();
    await book('r1');
    await take('r1', 'd1');
    await act(action('take', { id: 'r1', device_id: 'T1', created_at: now() }, 'T1', { deposit: deposit('d2', 'T1', 1000, { method: 'card' }) }));
    expect(await summary()).toEqual(empty);
    await sell(paidWith('s1', 'd1', 500));
    const day = (await summary())[0]!;
    expect(day).toMatchObject({ salesSen: 900, salesCount: 1, revenueSen: 900, sstSen: 0, profitSen: 500, netSen: 900 });
    expect((day.byMethod as Record<string, { salesSen: number }>).cash!.salesSen).toBe(400);
    expect((day.byMethod as Record<string, { salesSen: number }>).deposit!.salesSen).toBe(500);

    const byPay = await report('sales_by_payment');
    expect(byPay).toContainEqual(expect.objectContaining({ key: 'cash', sales: 1, netSen: 400 }));
    expect(byPay).toContainEqual(expect.objectContaining({ key: 'deposit', method: 'Deposit', netSen: 500 }));

    expect(await report('deposits')).toEqual([expect.objectContaining({
      takenSen: 6000, appliedSen: 500, refundedSen: 4500, forfeitedSen: 0, heldSen: 1000, conflicts: 0,
    })]);

    const snap = (await one<{ r: Json }>(`select report_snapshot($1, $2::date) as r`, ['00000000-0000-4000-8000-000000000001', today()])).r;
    expect(snap.deposits).toEqual({ takenSen: 6000, appliedSen: 500, refundedSen: 4500, forfeitedSen: 0, heldSen: 1000 });

    const dash = (await as(db, owner, (tx) => tx.query<{ r: { byMethod: Array<{ method: string; billNettSen: number }> } }>(
      `select bo_dashboard($1, $1, '00:00', '23:59', null) as r`, [today()]))).rows[0]!.r;
    expect(Object.fromEntries(dash.byMethod.map((m) => [m.method, m.billNettSen]))).toEqual({ cash: 400, deposit: 500 });
  });

  it('a bill fully paid by the deposit, then voided, nets to nothing', async () => {
    await book('r1');
    await take('r1', 'd1', 900);
    await sell(paidWith('s1', 'd1', 900));
    await push('sync_push_refund', refundAction('f1', 's1', [['s1-l0', 1], ['s1-l1', 1]], { created_at: now(), is_void: true }));
    expect((await summary())[0]).toMatchObject({ netSen: 0 });
    expect((await dep('d1')).status).toBe('applied');
  });
});
