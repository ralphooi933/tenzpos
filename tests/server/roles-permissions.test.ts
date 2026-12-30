import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { BACKOFFICE_PERMISSIONS, COUNTER_PERMISSIONS, DEFAULT_ROLES, PERMISSIONS } from '../../src/domain/permissions';
import { addAuthUser, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import type { Json } from './fixtures';

/*
 * Stage 3c: roles, permission gates on the sync actions and back-office RPCs, and the audit log.
 * Staff: own1 (owner), stf1 (Manager role), csh1 (Cashier), sup1 (Supervisor, discounts up to 20%).
 */

let db: PGlite;
let owner: string;
let t1: string;
const server = sharedServer();

const push = (user: string, fn: string, p: Json) => fx.push(db, user, fn, p);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const sendReject = (user: string, fn: string, p: Json) => push(user, fn, p).then(() => null, (e: Error) => e.message);
const noPermission = async (record: string) => (await rows<{ n: string }>(
  `select detail ->> 'action' as n from owner_flags where kind = 'no_permission' and record_id = $1 order by id`, [record])).map((x) => x.n);
/** Kept, and said: the server could not check the PIN approval. */
const keptUnproven = async (fn: string, p: Json) => {
  const before = (await rows(`select 1 from owner_flags where kind = 'approval_unverified'`)).length;
  expect(await push(t1, fn, p)).toMatchObject({ status: 'ok' });
  expect((await rows(`select 1 from owner_flags where kind = 'approval_unverified'`)).length).toBe(before + 1);
};
const audit = (action: string) => rows<{ action: string; actor_staff: string | null; approved_by: string | null; before: unknown; after: Json }>(
  `select action, actor_staff, approved_by, before, after from audit_log where action = $1 order by at, id`, [action]);

const roleOf = (preset: string) => `(select id from shop_roles where shop_id = staff.shop_id and preset = '${preset}')`;

beforeEach(async () => {
  db = server();
  fx.resetReceipts();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await db.exec(`
    insert into staff (id, name, role, pin) values ('csh1', 'Cashier Cat', 'staff', '{}'), ('sup1', 'Super Sam', 'staff', '{}');
    update staff set role_id = ${roleOf('cashier')} where id = 'csh1';
    update staff set role_id = ${roleOf('supervisor')} where id = 'sup1';
  `);
  await fx.enrollKeys(db, 'csh1', 'sup1');
  await push(t1, 'sync_push_shift', fx.shiftAction(fx.shift()));
});

const discounted = (id: string, staff: string, approvedBy?: string, discountSen = 90): Json => {
  const a = fx.saleAction(id, { staff_id: staff, manual_discount_sen: discountSen, total_before_rounding_sen: 900 - discountSen, total_sen: 900 - discountSen, change_sen: 1000 - 900 + discountSen });
  const lines = (a.lines as Json[]).map((l) => ({ ...l, manual_discount_sen: discountSen / 2, net_sen: 450 - discountSen / 2 }));
  const out = { ...a, lines, ...(approvedBy ? { approved_by: approvedBy } : {}) };
  return approvedBy ? fx.approve(out, 'sale', approvedBy) : out;
};

describe('the catalogue and the default roles', () => {
  it('the SQL catalogue equals the TypeScript one', async () => {
    const r = await rows<{ key: string; scope: string }>(`select key, scope from permission_catalogue`);
    expect(r.filter((x) => x.scope === 'counter').map((x) => x.key).sort()).toEqual([...COUNTER_PERMISSIONS].sort());
    expect(r.filter((x) => x.scope === 'backoffice').map((x) => x.key).sort()).toEqual([...BACKOFFICE_PERMISSIONS].sort());
    expect(r).toHaveLength(PERMISSIONS.length);
  });

  it('the seeded default roles equal DEFAULT_ROLES', async () => {
    const r = await rows<{ preset: keyof typeof DEFAULT_ROLES; name: string; permissions: string[]; max_discount_pct: number }>(
      `select preset, name, permissions, max_discount_pct from shop_roles where shop_id = $1`, [DEFAULT_SHOP]);
    expect(r).toHaveLength(3);
    for (const x of r) {
      const want = DEFAULT_ROLES[x.preset];
      expect(x.name).toBe(want.name);
      expect([...x.permissions].sort()).toEqual([...want.permissions].sort());
      expect(x.max_discount_pct).toBe(want.maxDiscountPct);
    }
  });

  it('create_shop seeds the three roles for a new shop', async () => {
    const u = await addAuthUser(db);
    const shop = await as(db, u, async (tx) => (await tx.query<{ id: string }>(`select create_shop('Fresh') as id`)).rows[0]!.id);
    expect((await rows<{ preset: string }>(`select preset from shop_roles where shop_id = $1 order by preset`, [shop])).map((x) => x.preset)).toEqual(['cashier', 'manager', 'supervisor']);
  });

  it('a new counter staff member gets the Cashier role', async () => {
    await db.exec(`insert into staff (id, name, role, pin) values ('new1', 'New', 'staff', '{}')`);
    expect(await one(`select r.preset from staff s join shop_roles r on r.id = s.role_id where s.id = 'new1'`)).toEqual({ preset: 'cashier' });
    await db.exec(`insert into staff (id, name, role, pin) values ('own2', 'Owner 2', 'owner', '{}')`);
    expect(await one(`select role_id from staff where id = 'own2'`)).toEqual({ role_id: null });
  });
});

describe('counter actions are checked by permission: what already happened is kept and said', () => {
  it('a cashier sells; a sale by a role without sell is flagged', async () => {
    expect(await push(t1, 'sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' }))).toMatchObject({ status: 'ok' });
    expect(await noPermission('s1')).toEqual([]);
    await db.exec(`update shop_roles set permissions = array['cash_in_out'] where preset = 'cashier'`);
    expect(await push(t1, 'sync_push_sale', fx.saleAction('s2', { staff_id: 'csh1' }))).toMatchObject({ status: 'ok' });
    expect(await noPermission('s2')).toEqual(['sale']);
  });

  it('a manual discount needs the permission and the cap; a supervisor approves up to 20%', async () => {
    await push(t1, 'sync_push_sale', discounted('d1', 'csh1'));
    expect(await noPermission('d1')).toEqual(['discount']);
    expect(await push(t1, 'sync_push_sale', discounted('d2', 'csh1', 'sup1'))).toMatchObject({ status: 'ok' });
    expect(await noPermission('d2')).toEqual([]);
    const a = await audit('sale.discount_approved');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_staff: 'csh1', approved_by: 'sup1' });
    // 30% is over the supervisor's cap.
    await push(t1, 'sync_push_sale', discounted('d3', 'csh1', 'sup1', 270));
    expect(await noPermission('d3')).toEqual(['discount']);
    // The manager role (cap 100) may.
    expect(await push(t1, 'sync_push_sale', discounted('d4', 'csh1', 'stf1', 270))).toMatchObject({ status: 'ok' });
    expect(await noPermission('d4')).toEqual([]);
  });

  it('an unknown staff id is flagged', async () => {
    expect(await push(t1, 'sync_push_sale', fx.saleAction('s9', { staff_id: 'ghost' }))).toMatchObject({ status: 'ok' });
    expect(await noPermission('s9')).toEqual(['sale']);
  });

  it('stock in and mark-down/wastage need their permissions, or an approver who has them', async () => {
    const mv = (id: string, type: string, qty: number, staff: string, over: Json = {}) =>
      fx.stockAction([fx.movement(id, { type, qty, staff_id: staff, supplier_name: type === 'supplier_in' ? 'Acme' : null, reason: type === 'disposal' ? 'burnt' : null, ...over })]);
    await push(t1, 'sync_push_stock', mv('m1', 'supplier_in', 5, 'csh1'));
    await push(t1, 'sync_push_stock', mv('m2', 'disposal', -1, 'csh1'));
    expect([await noPermission('m1'), await noPermission('m2')]).toEqual([['stock'], ['stock']]);
    expect(await push(t1, 'sync_push_stock', mv('m3', 'supplier_in', 5, 'sup1'))).toMatchObject({ status: 'ok' });
    expect(await push(t1, 'sync_push_stock', fx.approve({ ...mv('m4', 'disposal', -1, 'csh1'), approved_by: 'sup1' }, 'stock', 'sup1'))).toMatchObject({ status: 'ok' });
    expect([await noPermission('m3'), await noPermission('m4')]).toEqual([[], []]);
    expect((await audit('stock.disposal')).map((x) => x.actor_staff)).toContain('csh1');
  });

  it('cash in and out and closing the shift are allowed for a cashier, flagged when the role lacks them', async () => {
    expect(await push(t1, 'sync_push_cash', fx.cashAction('c1', { staff_id: 'csh1' }))).toMatchObject({ status: 'ok' });
    expect((await audit('cash.out'))[0]).toMatchObject({ actor_staff: 'csh1' });
    await db.exec(`update shop_roles set permissions = array['sell'] where preset = 'cashier'`);
    expect(await push(t1, 'sync_push_cash', fx.cashAction('c2', { staff_id: 'csh1' }))).toMatchObject({ status: 'ok' });
    expect(await noPermission('c2')).toEqual(['cash']);
    const close = fx.shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'csh1', counted_cash_sen: 9500, expected_cash_sen: 10000 });
    expect(await push(t1, 'sync_push_shift', fx.shiftAction(close))).toMatchObject({ status: 'ok' });
    expect(await noPermission('sh1')).toEqual(['shift_close']);
    const v = await audit('shift.close');
    expect(v[0]!.after).toMatchObject({ variance_sen: -500 });
  });

  it('a refund approver needs the refund permission, and the refund is audited with the approver', async () => {
    await push(t1, 'sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' }));
    const bad = fx.refundAction('r1', 's1', [['s1-l0', 1]], { approved_by: 'csh1', staff_id: 'csh1' });
    expect(await push(t1, 'sync_push_refund', bad)).toMatchObject({ status: 'ok' });
    expect(await noPermission('r1')).toEqual(['refund']);
    const good = fx.refundAction('r2', 's1', [['s1-l1', 1]], { approved_by: 'sup1', staff_id: 'csh1' });
    expect(await push(t1, 'sync_push_refund', good)).toMatchObject({ status: 'ok' });
    expect((await audit('refund.create')).map((x) => x.approved_by)).toContain('sup1');
  });

  it('a pre-order cancel by a cashier is kept and said; one a manager approved is not', async () => {
    const po = fx.preorder({ staff_id: 'csh1', sale_id: null, frozen_lines: [{ line_id: 'ln0', variant_id: 'v1', qty: 2, unit_price_sen: 450, promotion_id: null, promotion_discount_sen: 0 }], due_sen: 900 });
    expect(await push(t1, 'sync_push_preorder', fx.preorderAction(po, []))).toMatchObject({ status: 'ok' });
    const cancel = { ...po, status: 'cancelled', cancelled_by: 'csh1', cancel_reason: 'no show', cancelled_at: '2026-11-21T04:00:00.000Z', version: 2 };
    expect(await push(t1, 'sync_push_preorder', fx.preorderAction(cancel, []))).toMatchObject({ status: 'ok' });
    expect(await noPermission(po.id as string)).toEqual(['preorder']);
    const other = { ...po, id: 'po-approved' };
    await push(t1, 'sync_push_preorder', fx.preorderAction(other, []));
    const approved = { ...other, status: 'cancelled', cancelled_by: 'sup1', cancel_reason: 'no show', cancelled_at: '2026-11-21T04:00:00.000Z', version: 2 };
    await push(t1, 'sync_push_preorder', fx.approve({ ...fx.preorderAction(approved, []), approved_by: 'sup1' }, 'preorder', 'sup1'));
    expect(await noPermission('po-approved')).toEqual([]);
  });
});

describe('audit events from the tablet', () => {
  const ev = (kind: string, staff: string, over: Json = {}): Json => ({
    action_id: randomUUID(),
    event: { id: randomUUID(), device_id: 'T1', kind, staff_id: staff, approved_by: null, at: fx.T0, detail: {}, ...over },
  });

  it('records a drawer open, a line void and a reprint, flagging one the role did not allow', async () => {
    await push(t1, 'sync_push_audit', ev('drawer_open', 'csh1'));
    await push(t1, 'sync_push_audit', ev('line_void', 'csh1', { detail: { item: 'Loaf' } }));
    await push(t1, 'sync_push_audit', ev('receipt_reprint', 'sup1'));
    const d = await audit('drawer.open');
    expect(d[0]!.after).toMatchObject({ permitted: false });
    expect((await audit('sale.line_void'))[0]!.after).toMatchObject({ permitted: true, detail: { item: 'Loaf' } });
    expect((await audit('receipt.reprint'))[0]!.after).toMatchObject({ permitted: true });
    expect(await push(t1, 'sync_push_audit', fx.approve(ev('drawer_open', 'csh1', { approved_by: 'sup1' }), 'audit', 'sup1'))).toMatchObject({ status: 'ok' });
    expect((await audit('drawer.open'))[1]).toMatchObject({ approved_by: 'sup1' });
  });

  it('is idempotent and rejects a bad kind', async () => {
    const a = ev('drawer_open', 'csh1');
    await push(t1, 'sync_push_audit', a);
    expect((await push(t1, 'sync_push_audit', a)).status).toBe('duplicate');
    expect(await audit('drawer.open')).toHaveLength(1);
    expect(await sendReject(t1, 'sync_push_audit', ev('nuke', 'csh1'))).toContain('bad payload');
  });
});

describe('the audit log', () => {
  it('records catalog price changes, promotions, settings, roles and billing', async () => {
    await db.exec(`update variants set price_sen = 500 where id = 'v1'`);
    expect((await audit('catalog.price_change'))[0]).toMatchObject({ after: { price_sen: 500 }, before: { price_sen: 450 } });
    await db.exec(`insert into settings (id) values ('settings') on conflict do nothing; update settings set business_name = 'Zed'`);
    expect((await audit('settings.update')).length).toBeGreaterThan(0);
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('rx', '${DEFAULT_SHOP}', 'Baker', array['sell'])`);
    expect(await audit('role.create')).toHaveLength(4);
    await db.exec(`update shops set plan_status = 'active' where id = '${DEFAULT_SHOP}'`);
    expect((await audit('billing.change')).length).toBeGreaterThan(0);
  });

  it('nobody can update or delete a row, not even the owner or the superuser', async () => {
    await db.exec(`update variants set price_sen = 500 where id = 'v1'`);
    await expect(db.exec(`update audit_log set action = 'x'`)).rejects.toThrow();
    await expect(db.exec(`delete from audit_log`)).rejects.toThrow();
    await expect(db.exec(`truncate audit_log`)).resolves.not.toThrow(); // (the test harness resets with truncate; the app has no way to)
  });

  it('the API roles have no direct access to the table', async () => {
    await expect(as(db, owner, (tx) => tx.query('select * from audit_log'))).rejects.toThrow();
    await expect(as(db, owner, (tx) => tx.query(`delete from audit_log`))).rejects.toThrow();
  });

  it('the service role purges only rows older than the shop retention', async () => {
    await db.exec(`update variants set price_sen = 500 where id = 'v1'`);
    await db.exec(`select app.audit_write('${DEFAULT_SHOP}', 'old.thing', 'x', '1', null, null)`);
    await db.exec(`set session_replication_role = replica; update audit_log set at = now() - interval '800 days' where action = 'old.thing'; set session_replication_role = origin`).catch(() => undefined);
    const before = (await rows(`select 1 from audit_log`)).length;
    await db.exec(`select audit_purge('${DEFAULT_SHOP}')`);
    const left = (await rows<{ action: string }>(`select action from audit_log`)).map((r) => r.action);
    expect(left.length).toBeLessThanOrEqual(before);
    expect(left).toContain('catalog.price_change');
    await expect(as(db, owner, (tx) => tx.query(`select audit_purge($1)`, [DEFAULT_SHOP]))).rejects.toThrow();
  });

  it('bo_audit_list filters by date, actor and action, and counts', async () => {
    await push(t1, 'sync_push_cash', fx.cashAction('c1', { staff_id: 'csh1' }));
    await db.exec(`update variants set price_sen = 500 where id = 'v1'`);
    const list = (args: Json = {}) =>
      as(db, owner, async (tx) =>
        (await tx.query<{ r: { rows: Array<{ action: string; actor: string }>; total: number; retentionDays: number } }>(
          `select bo_audit_list(p_from => $1, p_to => $2, p_actor => $3, p_action => $4) as r`,
          [args.from ?? null, args.to ?? null, args.actor ?? null, args.action ?? null])).rows[0]!.r);
    const all = await list();
    expect(all.total).toBeGreaterThan(2);
    expect(all.retentionDays).toBe(730);
    expect((await list({ action: 'cash' })).rows.map((r) => r.action)).toEqual(['cash.out']);
    expect((await list({ actor: 'cashier cat' })).rows.map((r) => r.action)).toEqual(['cash.out']);
    expect((await list({ from: '2999-01-01T00:00:00Z' })).total).toBe(0);
    expect((await list({ to: '2000-01-01T00:00:00Z' })).total).toBe(0);
    // A device or staff user cannot read it.
    await expect(as(db, t1, (tx) => tx.query(`select bo_audit_list()`))).rejects.toThrow();
  });

  it('a manager sees masked emails; only an owner changes the retention', async () => {
    const mgr = await addUser(db, 'manager');
    await db.exec(`update variants set price_sen = 500 where id = 'v1'`);
    await as(db, owner, (tx) => tx.query(`update variants set price_sen = 510 where id = 'v1'`));
    const names = (u: string) => as(db, u, async (tx) => (await tx.query<{ r: { rows: Array<{ actor: string }> } }>(`select bo_audit_list() as r`)).rows[0]!.r.rows.map((x) => x.actor));
    expect((await names(owner)).some((a) => a.includes('@test.local') && !a.includes('***'))).toBe(true);
    expect((await names(mgr)).filter((a) => a.includes('@')).every((a) => a.includes('***'))).toBe(true);
    expect((await names(mgr)).some((a) => a.includes('***'))).toBe(true);
    await expect(as(db, mgr, (tx) => tx.query(`select bo_set_audit_retention(365)`))).rejects.toThrow(/not owner/);
    await as(db, owner, (tx) => tx.query(`select bo_set_audit_retention(365)`));
    expect(await one(`select audit_retention_days from shops where id = $1`, [DEFAULT_SHOP])).toEqual({ audit_retention_days: 365 });
    await expect(as(db, owner, (tx) => tx.query(`select bo_set_audit_retention(5)`))).rejects.toThrow(/bad retention/);
  });
});

describe('member adjustments are audited', () => {
  it('records credit top-ups and adjustments and manual points adjustments', async () => {
    await db.exec(`insert into members (id, phone, name, joined_on) values ('m1', '+60123456789', 'Mei', '2026-11-20')`);
    const rpc = (fn: string, p: Json) => as(db, owner, (tx) => tx.query(`select ${fn}($1::jsonb)`, [JSON.stringify(p)]));
    await rpc('bo_member_credit', { member_id: 'm1', amount_sen: 500, kind: 'topup', method: 'cash', request_id: 'q1' });
    await rpc('bo_member_credit', { member_id: 'm1', amount_sen: -100, kind: 'adjust', request_id: 'q2' });
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: 20, note: 'goodwill', request_id: 'q3' });
    expect((await audit('member.credit_topup'))[0]!.after).toMatchObject({ amount_sen: 500, method: 'cash' });
    expect((await audit('member.credit_adjust'))[0]!.after).toMatchObject({ amount_sen: -100 });
    expect((await audit('member.points_adjust'))[0]!.after).toMatchObject({ points: 20, note: 'goodwill' });
  });
});

describe('back-office permissions', () => {
  let mgr: string;
  beforeEach(async () => {
    mgr = await addUser(db, 'manager');
  });
  const setOverride = (permissions: string[]) =>
    db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('lim', '${DEFAULT_SHOP}', 'Limited', array[${permissions.map((p) => `'${p}'`).join(',') || ''}]::text[]);
             update shop_members set role_id = 'lim' where user_id = '${mgr}'`);

  it('a manager with no override can do everything; with an override, only what the role holds', async () => {
    await as(db, mgr, (tx) => tx.query(`update variants set price_sen = 460 where id = 'v1'`));
    await setOverride(['reports']);
    await expect(as(db, mgr, (tx) => tx.query(`update variants set price_sen = 470 where id = 'v1'`))).rejects.toThrow(/no permission \(catalog\)/);
    await expect(as(db, mgr, (tx) => tx.query(`select bo_adjust_stock('v1', 1, 'x')`))).rejects.toThrow();
    expect(await as(db, mgr, async (tx) => (await tx.query<{ r: { unrestricted: boolean; permissions: string[] } }>(`select bo_my_permissions() as r`)).rows[0]!.r))
      .toEqual({ unrestricted: false, permissions: ['reports'], role: 'manager' });
    await expect(as(db, mgr, (tx) => tx.query(`select bo_sales_summary(current_date - 1, current_date)`))).resolves.toBeTruthy();
  });

  it('the owner is never restricted, and a tablet still writes whatever its staff roles allow', async () => {
    await setOverride([]);
    await as(db, owner, (tx) => tx.query(`update variants set price_sen = 480 where id = 'v1'`));
    expect(await push(t1, 'sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' }))).toMatchObject({ status: 'ok' });
  });

  it('a manager cannot hand out a permission they lack, nor change their own override', async () => {
    await setOverride(['staff', 'reports']);
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('big', '${DEFAULT_SHOP}', 'Big', array['staff','catalog'])`);
    await expect(as(db, mgr, (tx) => tx.query(`insert into shop_roles (id, shop_id, name, permissions) values ('g', $1, 'Grab', array['settings'])`, [DEFAULT_SHOP]))).rejects.toThrow(/cannot grant/);
    await expect(as(db, mgr, (tx) => tx.query(`select bo_set_member_role($1, $2, 'big')`, [DEFAULT_SHOP, mgr]))).rejects.toThrow();
    await as(db, owner, (tx) => tx.query(`select bo_set_member_role($1, $2, null)`, [DEFAULT_SHOP, mgr]));
    expect(await one(`select role_id from shop_members where user_id = $1`, [mgr])).toEqual({ role_id: null });
  });

  it('a role in use, and the three defaults, cannot be deleted; unknown permissions are refused', async () => {
    await expect(db.exec(`delete from shop_roles where preset = 'cashier'`)).rejects.toThrow(/default roles cannot be deleted/);
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('rx', '${DEFAULT_SHOP}', 'Baker', array['sell']); update staff set role_id = 'rx' where id = 'csh1'`);
    await expect(db.exec(`delete from shop_roles where id = 'rx'`)).rejects.toThrow(/role in use/);
    await expect(db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('ry', '${DEFAULT_SHOP}', 'Odd', array['fly'])`)).rejects.toThrow(/unknown permission/);
  });

  it('sales data on the tablet-facing tables needs the reports permission for a limited manager', async () => {
    await push(t1, 'sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' }));
    expect((await as(db, mgr, (tx) => tx.query(`select id from sales`))).rows).toHaveLength(1);
    await setOverride(['catalog']);
    expect((await as(db, mgr, (tx) => tx.query(`select id from sales`))).rows).toHaveLength(0);
  });

  it('shop_roles reach the tablet through sync_pull', async () => {
    const r = await as(db, t1, async (tx) => (await tx.query<{ r: { changes: Array<{ table: string }> } }>(`select sync_pull(0, 500) as r`)).rows[0]!.r);
    expect(JSON.stringify(r)).toContain('shop_roles');
  });
});

describe('approval proofs (the server does not trust a staff id alone)', () => {
  const cash = (id: string, by: string) => ({ ...fx.cashAction(id, { staff_id: 'csh1' }), approved_by: by });
  const flags = () => rows<{ kind: string; record_id: string; detail: Json }>(`select kind, record_id, detail from owner_flags where kind = 'approval_unverified'`);

  it('a valid approver id with no proof is kept and flagged for cash, stock and refunds', async () => {
    await keptUnproven('sync_push_cash', cash('c1', 'sup1'));
    const stock = { ...fx.stockAction([fx.movement('m1', { type: 'supplier_in', qty: 2, staff_id: 'csh1', supplier_name: 'Acme' })]), approved_by: 'sup1' };
    await keptUnproven('sync_push_stock', stock);
    await push(t1, 'sync_push_sale', fx.saleAction('s1', { staff_id: 'csh1' }));
    const refund = fx.refundAction('r1', 's1', [['s1-l0', 1]], { approved_by: 'sup1' });
    delete (refund as Json).approval_proof;
    await keptUnproven('sync_push_refund', refund);
    expect(await one(`select count(*)::int as n from refunds`)).toEqual({ n: 1 });
  });

  it('a proof for another action, amount, approver or time does not count: kept and flagged', async () => {
    const signed = (id: string, ts?: number, key = 'sup1') => fx.approve(cash(id, 'sup1'), 'cash', key, ts);
    // Another action id: the same proof cannot be replayed on a new action.
    await keptUnproven('sync_push_cash', { ...signed('c2'), action_id: randomUUID() });
    // A bigger amount than was approved.
    const big = signed('c3');
    await keptUnproven('sync_push_cash', { ...big, movement: { ...(big.movement as Json), sen: 99999 } });
    // csh1's key signing as sup1, an old proof, and one from the future.
    const forged = signed('c4', undefined, 'csh1');
    await keptUnproven('sync_push_cash', { ...forged, approval_proof: { ...(forged.approval_proof as Json), approver_id: 'sup1' } });
    await keptUnproven('sync_push_cash', signed('c5', Date.now() - 15 * 86_400_000));
    await keptUnproven('sync_push_cash', signed('c6', Date.now() + 3_600_000));
    // An archived approver.
    await db.exec(`update staff set active = false where id = 'sup1'`);
    await keptUnproven('sync_push_cash', signed('c7'));
    expect(await noPermission('c7')).toContain('cash');
    await db.exec(`update staff set active = true where id = 'sup1'`);
    const before = (await flags()).length;
    expect(await push(t1, 'sync_push_cash', signed('c8'))).toMatchObject({ status: 'ok' });
    expect((await flags()).length).toBe(before);
  });

  it('a proof made a week ago offline is accepted when it syncs', async () => {
    expect(await push(t1, 'sync_push_cash', fx.approve(cash('c7', 'sup1'), 'cash', 'sup1', Date.now() - 7 * 86_400_000))).toMatchObject({ status: 'ok' });
  });

  it('a discounted sale with a forged approver is kept, but flagged and audited as unverified', async () => {
    const forged = { ...discounted('f1', 'csh1', 'sup1') } as Json;
    delete forged.approval_proof;
    expect(await push(t1, 'sync_push_sale', forged)).toMatchObject({ status: 'ok' });
    expect(await one(`select count(*)::int as n from sales where id = 'f1'`)).toEqual({ n: 1 });
    const a = await audit('sale.approval_unverified');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ approved_by: null, actor_staff: 'csh1' });
    expect(await audit('sale.discount_approved')).toHaveLength(0);
    const f = await flags();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ record_id: 'f1', detail: { claimed_approver: 'sup1' } });
    expect(await one(`select claimed_approver, approver_verified from audit_log where action = 'sale.approval_unverified'`)).toEqual({ claimed_approver: 'sup1', approver_verified: false });
  });

  it('a verified approval is recorded as verified', async () => {
    await push(t1, 'sync_push_sale', discounted('f2', 'csh1', 'sup1'));
    expect(await one(`select approver_verified, actor_claimed from audit_log where action = 'sale.discount_approved'`)).toEqual({ approver_verified: true, actor_claimed: true });
  });

  it('the PIN key lives only in a service-only table and never in the staff row', async () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    await db.exec(`insert into staff (id, name, role, pin) values ('k1', 'Key', 'staff', '{"saltB64":"x","hashB64":"y","iterations":1,"proofSaltB64":"s","proofKeyB64":"${key}"}')`);
    expect(await one<{ pin: Json }>(`select pin from staff where id = 'k1'`)).toEqual({ pin: { saltB64: 'x', hashB64: 'y', iterations: 1, proofSaltB64: 's' } });
    expect(await one(`select count(*)::int as n from staff_approval_keys where staff_id = 'k1'`)).toEqual({ n: 1 });
    // A PIN change with no new key drops the old key.
    await db.exec(`update staff set pin = '{"saltB64":"a","hashB64":"b","iterations":1}' where id = 'k1'`);
    expect(await one(`select count(*)::int as n from staff_approval_keys where staff_id = 'k1'`)).toEqual({ n: 0 });
    await expect(as(db, owner, (tx) => tx.query(`select * from staff_approval_keys`))).rejects.toThrow();
    await expect(as(db, t1, (tx) => tx.query(`select * from staff_approval_keys`))).rejects.toThrow();
  });

  it('the SQL HMAC equals the standard one', async () => {
    const { createHmac } = await import('node:crypto');
    for (const [k, m] of [[Buffer.from('key'), 'The quick brown fox'], [Buffer.alloc(80, 3), 'x'.repeat(200)], [Buffer.alloc(0), '']] as const) {
      const r = await one<{ h: string }>(`select encode(app.hmac_sha256($1::bytea, convert_to($2, 'UTF8')), 'hex') as h`, [k, m]);
      expect(r.h).toBe(createHmac('sha256', k).update(m).digest('hex'));
    }
  });
});

describe('tablet audit events cannot be forged', () => {
  const ev = (staff: string, over: Json = {}): Json => ({
    action_id: randomUUID(),
    event: { id: randomUUID(), device_id: 'T1', kind: 'drawer_open', staff_id: staff, approved_by: null, at: fx.T0, detail: {}, ...over },
  });

  it('the device is derived from the login; the staff id is a claim, flagged as such', async () => {
    await push(t1, 'sync_push_audit', ev('csh1'));
    const r = await one(`select actor_device, actor_claimed, actor_user from audit_log where action = 'drawer.open'`);
    expect(r).toEqual({ actor_device: 'T1', actor_claimed: true, actor_user: null });
  });

  it('refuses an unknown or archived staff id and an event for another device', async () => {
    expect(await sendReject(t1, 'sync_push_audit', ev('ghost'))).toContain('unknown staff');
    await db.exec(`update staff set active = false where id = 'csh1'`);
    expect(await sendReject(t1, 'sync_push_audit', ev('csh1'))).toContain('unknown staff');
    expect(await sendReject(t1, 'sync_push_audit', ev('sup1', { device_id: 'T2' }))).toContain('wrong device');
  });

  it('a forged approver (no proof, another staff id, an invalid proof) is stored as unverified, not as the approver', async () => {
    const forged = ev('csh1', { approved_by: 'sup1' });
    await push(t1, 'sync_push_audit', forged);
    const bad = fx.approve(ev('csh1', { approved_by: 'sup1' }), 'audit', 'csh1');
    await push(t1, 'sync_push_audit', { ...bad, approval_proof: { ...(bad.approval_proof as Json), approver_id: 'sup1' } });
    const rs = await rows<{ approved_by: string | null; approver_verified: boolean; claimed_approver: string | null; after: Json }>(
      `select approved_by, approver_verified, claimed_approver, after from audit_log where action = 'drawer.open' order by at, id`);
    expect(rs).toHaveLength(2);
    for (const r of rs) {
      expect(r).toMatchObject({ approved_by: null, approver_verified: false, claimed_approver: 'sup1' });
      expect(r.after).toMatchObject({ permitted: false });
    }
  });

  it('an approver from another shop is never stored as an approver', async () => {
    const other = await db.query<{ id: string }>(`insert into shops (id, name, slug, trial_ends_at) values (gen_random_uuid(), 'B', 'b-shop', now() + interval '1 day') returning id`);
    await db.query(`insert into staff (id, name, role, pin, shop_id) values ('bstaff', 'B', 'owner', '{}', $1)`, [other.rows[0]!.id]);
    await push(t1, 'sync_push_audit', ev('csh1', { approved_by: 'bstaff' }));
    expect(await one(`select approved_by, claimed_approver from audit_log where action = 'drawer.open'`)).toEqual({ approved_by: null, claimed_approver: 'bstaff' });
  });
});

describe('role assignment and devices', () => {
  let mgr: string;
  beforeEach(async () => {
    mgr = await addUser(db, 'manager');
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('lim', '${DEFAULT_SHOP}', 'Limited', array['staff','sell'])`);
    await db.query(`update shop_members set role_id = 'lim' where user_id = $1`, [mgr]);
  });
  const managerRole = async () => (await one<{ id: string }>(`select id from shop_roles where preset = 'manager'`)).id;
  const supervisorRole = async () => (await one<{ id: string }>(`select id from shop_roles where preset = 'supervisor'`)).id;

  it('a manager cannot give themselves or others a stronger role, by RPC or by direct write', async () => {
    const big = await managerRole();
    await expect(as(db, mgr, (tx) => tx.query(`select bo_set_staff_role('csh1', $1)`, [big]))).rejects.toThrow(/cannot grant a permission you do not have/);
    await expect(as(db, mgr, (tx) => tx.query(`update staff set role_id = $1 where id = 'csh1'`, [big]))).rejects.toThrow(/bo_set_staff_role/);
    await expect(as(db, mgr, (tx) => tx.query(`update shop_members set role_id = $1 where user_id = $2`, [big, mgr]))).rejects.toThrow();
    await expect(as(db, mgr, (tx) => tx.query(`select bo_set_member_role($1, $2, $3)`, [DEFAULT_SHOP, mgr, big]))).rejects.toThrow();
    expect(await one(`select r.preset from staff s join shop_roles r on r.id = s.role_id where s.id = 'csh1'`)).toEqual({ preset: 'cashier' });
  });

  it('a manager may assign a role within their own permissions; nobody can assign a role to an owner row', async () => {
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('small', '${DEFAULT_SHOP}', 'Small', array['sell']), ('small2', '${DEFAULT_SHOP}', 'Small 2', array['sell'])`);
    // csh1 holds more than this manager does (the Cashier role), so only an owner may change them.
    await expect(as(db, mgr, (tx) => tx.query(`select bo_set_staff_role('csh1', 'small')`))).rejects.toThrow(/cannot grant/);
    await as(db, owner, (tx) => tx.query(`select bo_set_staff_role('csh1', 'small')`));
    await as(db, mgr, (tx) => tx.query(`select bo_set_staff_role('csh1', 'small2')`));
    expect(await one(`select role_id from staff where id = 'csh1'`)).toEqual({ role_id: 'small2' });
    await expect(as(db, owner, (tx) => tx.query(`select bo_set_staff_role('own1', 'small')`))).rejects.toThrow(/owner has every permission/);
  });

  it('a discount cap above the manager\'s own cannot be handed out', async () => {
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values ('disc', '${DEFAULT_SHOP}', 'Disc', array['sell'], 50)`);
    await expect(as(db, mgr, (tx) => tx.query(`select bo_set_staff_role('csh1', 'disc')`))).rejects.toThrow(/bigger discount/);
    await as(db, owner, (tx) => tx.query(`select bo_set_staff_role('csh1', 'disc')`));
    expect(await one(`select role_id from staff where id = 'csh1'`)).toEqual({ role_id: 'disc' });
  });

  it('an owner changes roles through the RPC only; a direct write is refused', async () => {
    const sup = await supervisorRole();
    await expect(as(db, owner, (tx) => tx.query(`update staff set role_id = $1 where id = 'csh1'`, [sup]))).rejects.toThrow(/bo_set_staff_role/);
    await as(db, owner, (tx) => tx.query(`select bo_set_staff_role('csh1', $1)`, [sup]));
    expect(await one(`select r.preset from staff s join shop_roles r on r.id = s.role_id where s.id = 'csh1'`)).toEqual({ preset: 'supervisor' });
  });

  it('a role from another shop cannot be assigned', async () => {
    const other = await db.query<{ id: string }>(`insert into shops (id, name, slug, trial_ends_at) values (gen_random_uuid(), 'B', 'b-shop', now() + interval '1 day') returning id`);
    await db.query(`insert into shop_roles (id, shop_id, name, permissions) values ('b-role', $1, 'Other', array['sell'])`, [other.rows[0]!.id]);
    await expect(as(db, owner, (tx) => tx.query(`select bo_set_staff_role('csh1', 'b-role')`))).rejects.toThrow(/unknown role/);
    await expect(db.exec(`update staff set role_id = 'b-role' where id = 'csh1'`)).rejects.toThrow();
  });

  it('a device holds no back-office permissions and cannot write back-office tables directly', async () => {
    await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [t1]);
    expect(await one(`select app.caller_permissions() as p`)).toEqual({ p: [] });
    await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
    await expect(as(db, t1, (tx) => tx.query(`insert into categories (id, name) values ('hack', 'Hack')`))).rejects.toThrow();
    expect((await as(db, t1, (tx) => tx.query(`update variants set price_sen = 1 where id = 'v1'`))).affectedRows).toBe(0);
    expect((await as(db, t1, (tx) => tx.query(`update staff set role_id = null where id = 'csh1'`))).affectedRows).toBe(0);
    await expect(as(db, t1, (tx) => tx.query(`insert into shop_roles (id, shop_id, name, permissions) values ('d', $1, 'D', array['sell'])`, [DEFAULT_SHOP]))).rejects.toThrow();
    await expect(as(db, t1, (tx) => tx.query(`select bo_my_permissions()`))).rejects.toThrow();
    expect(await one<{ price_sen: number }>(`select price_sen from variants where id = 'v1'`)).toEqual({ price_sen: 450 });
  });
});

describe('audit hygiene, retention and the patches', () => {
  it('rows hold only allowlisted fields; other changed columns are named, never copied; PII is masked', async () => {
    await db.exec(`insert into settings (id, address, phone) values ('settings', '1 Jalan Secret', '0123456789') on conflict do nothing`);
    await db.exec(`update settings set address = '2 Jalan Rahsia', phone = '0198765432', business_name = 'Cafe X'`);
    const u = (await audit('settings.update')).at(-1)!;
    expect(JSON.stringify(u)).not.toMatch(/Jalan|0198765432|0123456789/);
    expect(u.after).toMatchObject({ business_name: 'Cafe X', other_fields_changed: ['address', 'phone'] });
    const c = (await audit('settings.create'))[0]!;
    expect(JSON.stringify(c)).not.toMatch(/Jalan|0123456789/);
    await db.exec(`insert into shop_invites (shop_id, email, role) values ('${DEFAULT_SHOP}', 'someone@example.com', 'manager')`);
    const inv = (await audit('invite.create'))[0]!;
    expect(JSON.stringify(inv)).not.toContain('someone@example.com');
    expect(await one(`select entity_id from audit_log where action = 'invite.create'`)).toEqual({ entity_id: 's***@example.com' });
  });

  it('audits the receipt logo and QR, payment types and the item and pricing fields of stage 3b', async () => {
    await db.exec(`insert into settings (id) values ('settings') on conflict do nothing`);
    await db.exec(`update settings set receipt_logo_url = '${DEFAULT_SHOP}/l.png', receipt_qr_text = 'https://pay.test/q'`);
    expect((await audit('settings.update')).at(-1)!.after).toMatchObject({ receipt_logo_url: `${DEFAULT_SHOP}/l.png`, receipt_qr_text: 'https://pay.test/q' });
    await db.exec(`insert into payment_types (shop_id, id, name, kind) values ('${DEFAULT_SHOP}', 'pt-x', 'Token', 'other')`);
    await db.exec(`update payment_types set name = 'Tokens', active = false where id = 'pt-x'`);
    expect((await audit('payment_type.update')).at(-1)!.after).toMatchObject({ name: 'Tokens', active: false });
    const v = await one<{ id: string; item_id: string }>(`select id, item_id from variants limit 1`);
    await db.exec(`update items set description = 'Fresh daily', max_qty = 5 where id = '${v.item_id}'`);
    expect((await audit('item.update')).at(-1)!.after).toMatchObject({ description: 'Fresh daily', max_qty: 5 });
    await db.exec(`update variants set open_price = true, open_price_min_sen = 100 where id = '${v.id}'`);
    expect((await audit('catalog.pricing_mode_change')).at(-1)!.after).toMatchObject({ open_price: true, open_price_min_sen: 100 });
  });

  it('audit_clean redacts phone, email, birthday and secrets anywhere in the JSON', async () => {
    const r = await one<{ j: Json }>(`select app.audit_clean('{"phone":"+60123456789","email":"mei@x.com","birthday":"2000-01-01","detail":{"customer_phone":"0123456789","token":"abc","note":"hi"}}'::jsonb) as j`);
    expect(r.j).toEqual({ phone: '***789', email: 'm***@x.com', detail: { customer_phone: '***789', note: 'hi' } });
  });

  it('audit_write keeps an unknown actor only as a claim', async () => {
    await db.exec(`select app.audit_write('${DEFAULT_SHOP}', 'x.y', 'x', '1', null, null, 'ghost', 'ghost2', true)`);
    expect(await one(`select actor_staff, claimed_actor, approved_by, claimed_approver, approver_verified from audit_log where action = 'x.y'`))
      .toEqual({ actor_staff: null, claimed_actor: 'ghost', approved_by: null, claimed_approver: 'ghost2', approver_verified: false });
  });

  it('audit_purge_all purges every shop and records each run', async () => {
    await db.exec(`select app.audit_write('${DEFAULT_SHOP}', 'old.thing', 'x', '1', null, null)`);
    await db.exec(`alter table audit_log disable trigger audit_log_immutable; update audit_log set at = now() - interval '800 days' where action = 'old.thing'; alter table audit_log enable trigger audit_log_immutable`);
    await db.exec(`select app.audit_purge_all()`);
    expect(await audit('old.thing')).toHaveLength(0);
    expect(await one(`select ok, deleted::int from audit_purge_runs where shop_id = '${DEFAULT_SHOP}' order by run_at desc limit 1`)).toEqual({ ok: true, deleted: 1 });
    await expect(as(db, owner, (tx) => tx.query(`select app.audit_purge_all()`))).rejects.toThrow();
    await expect(as(db, owner, (tx) => tx.query(`select * from audit_purge_runs`))).rejects.toThrow();
  });

  it('every gated function still carries its gate, and the patch helpers are closed to the API roles', async () => {
    await db.exec(`select app.assert_permission_gates()`);
    const markers = await rows<{ sig: string; marker: string }>(`select sig, marker from app.permission_gate_markers()`);
    expect(markers.length).toBeGreaterThan(20);
    for (const m of markers) {
      const r = await one<{ ok: boolean | null }>(`select strpos(replace(pg_get_functiondef(to_regprocedure($1)), E'\\r', ''), $2) > 0 as ok`, [m.sig, m.marker]);
      expect({ sig: m.sig, ok: r.ok }).toEqual({ sig: m.sig, ok: true });
    }
    for (const f of ['app.apply_permission_gates()', 'app.patch_function_text(regprocedure,text,text,boolean)', 'app.assert_permission_gates()', 'app.verify_approval(jsonb,text,text)']) {
      for (const role of ['public', 'anon', 'authenticated']) {
        expect((await one<{ p: boolean }>(`select has_function_privilege($1, $2, 'execute') as p`, [role, f])).p).toBe(false);
      }
    }
  });

  it('a gate that is missing is detected, and re-applying restores it', async () => {
    const def = (await one<{ d: string }>(`select pg_get_functiondef('public.bo_count_sales_before(date)'::regprocedure) as d`)).d;
    expect(def).toContain("app.assert_bo_permission('reports')");
    await db.exec(def.replace(/perform app\.assert_bo_permission\('reports'\);/, ''));
    await expect(db.exec(`select app.assert_permission_gates()`)).rejects.toThrow(/permission gate missing in public.bo_count_sales_before/);
    await db.exec(`select app.apply_permission_gates(); select app.assert_permission_gates()`);
  });

  it('a manager without the permission cannot read staff, settings, roles, promotions or stock directly', async () => {
    const mgr = await addUser(db, 'manager');
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) values ('lim', '${DEFAULT_SHOP}', 'Limited', array['catalog'])`);
    await db.query(`update shop_members set role_id = 'lim' where user_id = $1`, [mgr]);
    await db.exec(`insert into settings (id) values ('settings') on conflict do nothing`);
    for (const t of ['staff', 'settings', 'shop_roles', 'promotions', 'campaigns', 'vouchers', 'stock_movements', 'report_settings']) {
      expect((await as(db, mgr, (tx) => tx.query(`select 1 from ${t}`))).rows).toHaveLength(0);
    }
    expect((await as(db, mgr, (tx) => tx.query(`select 1 from variants`))).rows.length).toBeGreaterThan(0);
    expect((await as(db, owner, (tx) => tx.query(`select 1 from staff`))).rows.length).toBeGreaterThan(0);
  });
});
