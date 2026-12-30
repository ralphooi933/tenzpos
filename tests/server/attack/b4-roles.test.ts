/* Attack: what a limited manager can do by calling the server directly, and what reaches the audit log. */
import { describe, expect, it } from 'vitest';
import { addUser, as, bo, DEFAULT_SHOP, errorOf, fx, randomUUID, rows, rpc, world } from './s6-kit';

const w = world();

async function manager(perms: string[]) {
  const u = await addUser(w.db, 'manager');
  const id = `r-${randomUUID().slice(0, 8)}`;
  await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
  await w.db.query(`update shop_members set role_id = $1 where user_id = $2 and shop_id = $3`, [id, u, DEFAULT_SHOP]);
  return u;
}
const sql = (user: string, q: string, p: unknown[] = []) => errorOf(as(w.db, user, async (tx) => (await tx.query(q, p)).rows));
const audits = async (since: number) => (await rows<{ action: string }>(w, `select action from audit_log where id::text <> '' order by at offset $1`, [since])).map((r) => r.action);
const auditCount = async () => (await rows<{ n: number }>(w, `select count(*)::int n from audit_log`))[0]!.n;

describe('stock movements', () => {
  it('a manager without the stock permission cannot delete stock movements', async () => {
    await fx.push(w.db, w.t1, 'sync_push_sale', fx.saleAction('s1'));
    const before = (await rows(w, `select id from stock_movements`)).length;
    expect(before).toBeGreaterThan(0);
    const m = await manager(['reports']);
    console.log('b4-01', await sql(m, `delete from stock_movements where ref_id = 's1' returning id`));
    expect((await rows(w, `select id from stock_movements`)).length).toBe(before);
  });
  it('changing or deleting a stock movement is refused or written to the audit log', async () => {
    await fx.push(w.db, w.t1, 'sync_push_sale', fx.saleAction('s1'));
    const m = await manager(['stock']);
    const n = await auditCount();
    console.log('b4-02 upd', await sql(m, `update stock_movements set qty = -50 where id = 's1-m0' returning id, qty`));
    console.log('b4-02 del', await sql(m, `delete from stock_movements where id = 's1-m1' returning id`));
    const left = await rows(w, `select id, qty from stock_movements where ref_id = 's1' order by id`);
    const untouched = left.length === 2 && left[0]!.qty === -1;
    expect(untouched || (await auditCount()) > n).toBe(true);
  });
});

describe('staff and invitations', () => {
  it('a manager with only the staff permission cannot turn a cashier into an owner', async () => {
    const m = await manager(['staff']);
    await w.db.query(`insert into staff (id, name, role, pin) values ('cash1', 'Cashier', 'staff', '{"hash":"x"}')`);
    console.log('b4-03', await sql(m, `update staff set role = 'owner' where id = 'cash1' returning id, role`));
    expect((await rows(w, `select role from staff where id = 'cash1'`))[0]!.role).toBe('staff');
  });
  it('the whole way: such a manager cannot end with an owner PIN of his own', async () => {
    // What a cashier may do, plus staff: the least a manager needs to add a cashier with a PIN.
    const [c] = await rows<{ permissions: string[] }>(w, `select permissions from shop_roles where shop_id = $1 and preset = 'cashier'`, [DEFAULT_SHOP]);
    const m = await manager([...c!.permissions, 'staff']);
    console.log('b4-03b add', await sql(m, `insert into staff (id, name, role, pin) values ('mine', 'Mine', 'staff', '{}') returning id`));
    console.log('b4-03b pin', await sql(m, `update staff set pin = '{"salt":"aa","hash":"bb","iterations":1000}' where id = 'mine' returning id`));
    console.log('b4-03b owner', await sql(m, `update staff set role = 'owner' where id = 'mine' returning id`));
    const [r] = await rows(w, `select role, pin <> '{}'::jsonb as has_pin, active from staff where id = 'mine'`);
    console.log('b4-03b end', JSON.stringify(r));
    expect(r!.role === 'owner' && r!.has_pin && r!.active).toBe(false);
  });
  it('a manager with only the staff permission cannot add an owner', async () => {
    const m = await manager(['staff']);
    console.log('b4-04', await sql(m, `insert into staff (id, name, role, pin) values ('ghost', 'Ghost', 'owner', '{}') returning id, role`));
    expect(await rows(w, `select id from staff where id = 'ghost' and role = 'owner'`)).toEqual([]);
  });
  it('someone invited by a limited manager does not get more rights than the manager has', async () => {
    const m = await manager(['staff']);
    const u = randomUUID();
    await w.db.query(`insert into auth.users (id, email) values ($1, 'friend@test.local')`, [u]);
    console.log('b4-05 inv', await sql(m, `select invite_member($1, 'friend@test.local', 'manager')`, [DEFAULT_SHOP]));
    console.log('b4-05 defs', (await rows(w, `select pg_get_functiondef('app.invitee_email'::regproc) d`))[0]!.d);
    await w.db.exec(`create or replace function pg_temp.noop() returns int language sql as 'select 1'`);
    const res = await errorOf(w.db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: u, email: 'friend@test.local', role: 'authenticated' })]);
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [u]);
      await tx.exec(`set local role authenticated`);
      await tx.query(`select accept_invite($1)`, [DEFAULT_SHOP]);
    }));
    console.log('b4-05 acc', res);
    const [mem] = await rows(w, `select role, role_id from shop_members where user_id = $1`, [u]);
    console.log('b4-05 member', JSON.stringify(mem));
    const unrestricted = mem !== undefined && mem.role === 'manager' && mem.role_id === null;
    expect(unrestricted).toBe(false);
  });
  it('a limited manager cannot give himself or another a stronger role, set the owner PIN or invite an owner', async () => {
    const m = await manager(['staff']);
    const m2 = await manager(['reports']);
    const refused = [
      await sql(m, `select invite_member($1, 'x@test.local', 'owner')`, [DEFAULT_SHOP]),
      await sql(m, `update staff set pin = '{"hash":"evil"}' where id = 'own1' returning id`),
      await sql(m, `select bo_set_member_role($1, $2, null)`, [DEFAULT_SHOP, m2]),
      await sql(m, `select bo_set_member_role($1, $2, null)`, [DEFAULT_SHOP, m]),
      await sql(m, `update shop_members set role_id = null where user_id = $1 returning user_id`, [m]),
      await sql(m, `update shop_members set role = 'owner' where user_id = $1 returning user_id`, [m]),
    ];
    expect(refused.filter((r) => r.startsWith('ANSWERED') && r !== 'ANSWERED []')).toEqual([]);
  });
});

describe('deleting history', () => {
  const purge = (user: string, id = 'purge-1') => {
    const d = new Date(Date.now() + 8 * 3600_000 - 86_400_000).toISOString().slice(0, 10);
    return errorOf(bo(w, 'bo_delete_history', fx.purgeProof({ staff_id: 'own1', request_id: id, before_date: d, confirm: `DELETE HISTORY BEFORE ${d}` }), user));
  };
  const synced = () => w.db.query(`insert into device_status (device_id, shop_id, reported_at, pending_actions, problems)
     select device_id, shop_id, now(), 0, 0 from app_users where role = 'device'
     on conflict (shop_id, device_id) do update set reported_at = now(), pending_actions = 0, problems = 0`);
  it('a manager who holds only the settings permission cannot delete the sales history', async () => {
    await fx.push(w.db, w.t1, 'sync_push_sale', fx.saleAction('s1'));
    await synced();
    const m = await manager(['settings']);
    const r = await purge(m);
    console.log('b4-07', r);
    expect(await rows(w, `select id from sales`)).toHaveLength(1);
  });
  it('deleting history is in the audit log', async () => {
    await fx.push(w.db, w.t1, 'sync_push_sale', fx.saleAction('s1'));
    await synced();
    const n = await auditCount();
    const r = await purge(w.owner);
    console.log('b4-08', r, JSON.stringify(await rows(w, `select * from history_purges`)));
    expect(r).toMatch(/ANSWERED/);
    const said = (await audits(n)).filter((a) => /histor|purge/i.test(a));
    console.log('b4-08 audit entries', JSON.stringify(await audits(n)));
    expect(said.length).toBeGreaterThan(0);
  });
  it('the number of deleted shifts it answers is right', async () => {
    await w.db.query(`update shifts set closed_at = '2026-11-21T10:00:00Z', closed_by = 'stf1', counted_cash_sen = 10000, expected_cash_sen = 10000`);
    await synced();
    const was = (await rows(w, `select id from shifts`)).length;
    const r = await purge(w.owner);
    const left = (await rows(w, `select id from shifts`)).length;
    console.log('b4-09', r, was, left);
    expect(JSON.parse(r.replace('ANSWERED ', '')).counts.shifts).toBe(was - left);
  });
});

describe('audit log', () => {
  it('every change to the catalogue that changes what a customer pays, or removes an item, is in the audit log', async () => {
    const steps: [string, string][] = [
      ['new item', `insert into items (id, name, category_id) values ('ix', 'Cake', 'c1')`],
      ['new variant', `insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('vx', 'CK', 'ix', 'c1', 'Slice', 900, 100)`],
      ['price', `update variants set price_sen = 100 where id = 'vx'`],
      ['variant archived', `update variants set active = false where id = 'vx'`],
      ['add-on price', `insert into item_addons (id, item_id, name, price_sen) values ('ad', 'ix', 'Cream', 200)`],
      ['add-on price changed', `update item_addons set price_sen = 0 where id = 'ad'`],
      ['add-on deleted', `delete from item_addons where id = 'ad'`],
      ['category renamed', `update categories set name = 'Buns' where id = 'c1'`],
      ['variant deleted', `delete from variants where id = 'vx'`],
      ['item deleted', `delete from items where id = 'ix'`],
    ];
    const missing: string[] = [];
    for (const [what, q] of steps) {
      const n = await auditCount();
      const r = await sql(w.owner, q);
      if (!r.startsWith('ANSWERED')) { console.log('b4-10', what, r); continue; }
      if ((await auditCount()) === n) missing.push(what);
    }
    expect(missing).toEqual([]);
  });
  it('pre-orders made and cancelled in the back office, and a revoked tablet, are in the audit log', async () => {
    const missing: string[] = [];
    let n = await auditCount();
    const c = await errorOf(bo(w, 'bo_create_preorder', boPreorder('po1')));
    console.log('b4-11 create', c);
    if ((await auditCount()) === n) missing.push('pre-order made');
    n = await auditCount();
    console.log('b4-11 cancel', await errorOf(bo(w, 'bo_cancel_preorder', { id: 'po1', base_version: 1, request_id: 'c1', staff_id: 'own1', reason: 'x', method: 'cash' })));
    console.log('b4-11', await audits(n));
    if ((await auditCount()) === n) missing.push('paid pre-order cancelled');
    n = await auditCount();
    console.log('b4-11 revoke', await errorOf(rpc(w, w.owner, `revoke_device('T1')`)));
    if ((await auditCount()) === n) missing.push('tablet revoked');
    expect(missing).toEqual([]);
  });
});

function boPreorder(id: string, sale: Record<string, unknown> = {}, line: Record<string, unknown> = {}) {
  return {
    request_id: `rq-${id}`, staff_id: 'own1', outlet_id: w.A,
    preorder: { id, customer_name: 'Aisyah', phone: '0123', pickup_at: '2026-12-30T02:00:00.000Z', notes: '',
      lines: [{ variant_id: 'v1', qty: 1, item_name: 'Loaf', variant_name: 'Whole', unit_cost_sen: 200 }] },
    sale: { id: `sale-${id}`, created_at: new Date().toISOString(), payment_method: 'cash', tendered_sen: 450, change_sen: 0, subtotal_sen: 450,
      promotion_discount_sen: 0, voucher_discount_sen: 0, manual_discount_sen: 0, sst_sen: 0, total_before_rounding_sen: 450, rounding_adjustment_sen: 0,
      total_sen: 450, applied_promotion_ids: [], cart_promotion_id: null, manual_discount_reasons: [], ...sale },
    sale_lines: [{ id: `sl-${id}`, line_id: 'L1', variant_id: 'v1', qty: 1, item_name: 'Loaf', variant_name: 'Whole', manual_discount_reason: null, unit_price_sen: 450,
      unit_cost_sen: 200, gross_sen: 450, promotion_id: null, promotion_discount_sen: 0, manual_discount_sen: 0, cart_discount_sen: 0, net_sen: 450, sst_rate_bp: 0, sst_sen: 0, ...line }],
  };
}

describe('pre-orders called directly', () => {
  it('a back-office pre-order at a price that is not the shop price is refused or flagged', async () => {
    const m = await manager(['edit_preorders']);
    const p = boPreorder('cheap', { tendered_sen: 5, subtotal_sen: 5, total_before_rounding_sen: 5, total_sen: 5 }, { unit_price_sen: 5, gross_sen: 5, net_sen: 5 });
    const r = await errorOf(bo(w, 'bo_create_preorder', p, m));
    const flags = await rows(w, `select kind from owner_flags`);
    const review = await rows(w, `select * from sales where id = 'sale-cheap'`);
    console.log('b4-12', r, JSON.stringify(flags), JSON.stringify(Object.fromEntries(Object.entries(review[0] ?? {}).filter(([k]) => /flag|review/.test(k)))));
    const flagged = flags.length > 0 || Object.entries(review[0] ?? {}).some(([k, v]) => /flag|review/.test(k) && v !== null && JSON.stringify(v) !== '[]' && JSON.stringify(v) !== '{}' && v !== false);
    expect(!r.startsWith('ANSWERED') || flagged).toBe(true);
  });
  it('a back-office pre-order dated last month is refused or flagged', async () => {
    const m = await manager(['edit_preorders']);
    const r = await errorOf(bo(w, 'bo_create_preorder', boPreorder('old', { created_at: '2026-10-01T03:00:00.000Z' }), m));
    const [s] = await rows(w, `select business_date::text d from sales where id = 'sale-old'`);
    const flags = await rows(w, `select kind from owner_flags`);
    console.log('b4-13', r, JSON.stringify(s), JSON.stringify(flags));
    expect(s === undefined || s.d !== '2026-10-01' || flags.length > 0).toBe(true);
  });
});

describe('what a limited manager can read', () => {
  it('a manager who may only edit the catalogue cannot read customers, orders or flags', async () => {
    await fx.push(w.db, w.t1, 'sync_push_sale', fx.saleAction('ps1', { source: 'preorder', preorder_id: 'po1' }));
    await bo(w, 'bo_create_preorder', boPreorder('p9'));
    await w.db.query(`insert into owner_flags (device_id, kind, record_id, detail) select 'T1', 'unpaid_cancel', 'y', '{"customer":"Aisyah"}'`).catch((e) => console.log('flag', e.message));
    const m = await manager(['catalog']);
    const seen: string[] = [];
    for (const t of ['preorders', 'owner_flags', 'sales', 'sale_lines', 'refunds', 'shifts', 'shift_edits', 'cash_movements', 'stock_movements', 'staff', 'history_purges', 'report_settings', 'report_runs', 'change_log', 'sync_actions', 'deposits', 'reservations', 'members', 'audit_log']) {
      const r = await sql(m, `select count(*)::int n from ${t}`);
      if (/"n":[1-9]/.test(r)) seen.push(t);
    }
    console.log('b4-14 readable with rows:', seen.join(', '), '| audit list:', (await errorOf(rpc(w, m, `bo_audit_list()`))).slice(0, 500));
    console.log('b4-14 phone', await sql(m, `select customer_name, phone from preorders`), (await sql(m, `select * from change_log order by 1 desc limit 2`)).slice(0, 400), (await sql(m, `select * from sync_actions limit 1`)).slice(0, 400));
    expect(seen.filter((t) => ['preorders', 'owner_flags', 'sales', 'shifts', 'refunds', 'members'].includes(t))).toEqual([]);
  });
});
