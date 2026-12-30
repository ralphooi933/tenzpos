import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import * as fx from '../fixtures';
import { addAuthUser, addShop, addUser, as, DEFAULT_SHOP, sharedServer } from '../harness';

/* Attack on the basic POS, server area: people, roles and direct REST access. Every test states the correct behaviour. */
const server = sharedServer({ supabaseDefaults: true });
let owner: string, t1: string;
beforeEach(async () => {
  ({ owner, t1 } = await fx.seedPushServer(server()));
});

const sql = <T>(user: string | null, q: string, args: unknown[] = []) =>
  as(server(), user, async (tx) => (await tx.query<T>(q, args)).rows);
const errorOf = async (p: Promise<unknown>): Promise<string> => p.then(() => 'ACCEPTED', (e: Error) => e.message);
const val = async <T>(q: string, args: unknown[] = []) => (await server().query<T>(q, args)).rows[0]!;

/** A back-office manager whose role holds only these permissions. */
async function manager(perms: string[], shop = DEFAULT_SHOP): Promise<string> {
  const u = await addUser(server(), 'manager', undefined, shop);
  const role = `r-${randomUUID().slice(0, 8)}`;
  await server().query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [role, shop, perms]);
  await server().query(`update shop_members set role_id = $1 where user_id = $2 and shop_id = $3`, [role, u, shop]);
  return u;
}

describe('a manager with a limited role cannot get more rights', () => {
  it('cannot turn a staff member (PIN kept) into an owner at the counter', async () => {
    const m = await manager(['staff', 'sell']);
    await server().exec(`insert into staff (id, name, role, pin) values ('me', 'Me', 'staff', '{"saltB64":"a","hashB64":"b","iterations":1000}')`);
    const e = await errorOf(sql(m, `update staff set role = 'owner' where id = 'me'`));
    expect({ e, role: (await val<{ role: string }>(`select role from staff where id = 'me'`)).role }).toMatchObject({ role: 'staff' });
  });

  it('cannot add a staff row that is an owner', async () => {
    const m = await manager(['staff', 'sell']);
    await errorOf(sql(m, `insert into staff (id, name, role, pin) values ('x1', 'Extra', 'owner', '{}')`));
    expect(await fx.count(server(), `select 1 from staff where id = 'x1' and role = 'owner'`)).toBe(0);
  });

  it('cannot invite a second login that has every permission', async () => {
    const m = await manager(['staff']);
    const second = await addAuthUser(server(), 'second@login.test');
    await server().query(`update auth.users set email_confirmed_at = now() where id = $1`, [second]).catch(() => {});
    const invited = await errorOf(sql(m, `select invite_member($1, 'second@login.test', 'manager')`, [DEFAULT_SHOP]));
    const accepted = await errorOf(sql(second, `select accept_invite($1)`, [DEFAULT_SHOP]));
    const got = await sql<{ r: { unrestricted: boolean } }>(second, `select bo_my_permissions() as r`).catch(() => []);
    expect({ invited, accepted, unrestricted: got[0]?.r.unrestricted ?? false }).toMatchObject({ unrestricted: false });
  });

  it('the staff permission is checked in the shop that is named, not in the shop the caller has open', async () => {
    const m = await manager(['reports']);
    const own = await addShop(server(), 'Managers own shop');
    await server().query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [own, m]);
    await sql(m, `select set_active_shop($1)`, [DEFAULT_SHOP]);
    expect(await errorOf(sql(m, `select list_members($1)`, [DEFAULT_SHOP]))).toMatch(/no permission/);
    await sql(m, `select set_active_shop($1)`, [own]);
    expect(await errorOf(sql(m, `select list_members($1)`, [DEFAULT_SHOP]))).toMatch(/no permission/);
    expect(await errorOf(sql(m, `select invite_member($1, 'friend@login.test', 'manager')`, [DEFAULT_SHOP]))).toMatch(/no permission/);
  });

  it('cannot delete stock history without the stock permission, and no one deletes it without a trace', async () => {
    await server().query(`insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('m1','BO','v1','adjustment',50,now(),'own1'), ('m2','BO','v1','adjustment',5,now(),'own1')`);
    const m = await manager(['reports']);
    const e = await errorOf(sql(m, `delete from stock_movements where id = 'm1'`));
    expect({ e, left: await fx.count(server(), `select 1 from stock_movements where id = 'm1'`) }).toMatchObject({ left: 1 });
  });

  it('a stock manager cannot rewrite or delete a movement with nothing in the audit log', async () => {
    await server().query(`insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('m1','BO','v1','adjustment',-50,now(),'own1')`);
    const m = await manager(['stock']);
    const before = await fx.count(server(), `select 1 from audit_log`);
    const e = [await errorOf(sql(m, `update stock_movements set qty = -1 where id = 'm1'`)), await errorOf(sql(m, `delete from stock_movements where id = 'm1'`))];
    const changed = (await fx.count(server(), `select 1 from stock_movements where id = 'm1' and qty = -50`)) === 0;
    const traced = (await fx.count(server(), `select 1 from audit_log`)) > before;
    expect({ e, silent: changed && !traced }).toMatchObject({ silent: false });
  });

  it('shift corrections and owner alerts need the reports permission, like the shifts themselves', async () => {
    await server().exec(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, counted_cash_sen, expected_cash_sen) values ('sh1','T1',now(),'stf1',10000,now(),9000,10000);
      update shifts set counted_cash_sen = 9900 where id = 'sh1';
      insert into owner_flags (kind, device_id, record_id, detail) values ('shift_conflict','T1','sh1','{"server":{"counted_cash_sen":9900}}');`);
    const m = await manager(['catalog']);
    expect(await sql(m, `select * from shifts`)).toHaveLength(0);
    expect({ edits: (await sql(m, `select * from shift_edits`)).length, flags: (await sql(m, `select * from owner_flags`)).length }).toEqual({ edits: 0, flags: 0 });
  });
});

describe('personal data', () => {
  it('invited people\'s emails are not readable by a manager without the staff permission', async () => {
    await sql(owner, `select invite_member($1, 'private.person@mail.test', 'staff')`, [DEFAULT_SHOP]);
    const m = await manager(['catalog']);
    expect(await sql(m, `select email from shop_invites`)).toEqual([]);
  });
  it('a tablet login does not read the shop\'s billing account numbers', async () => {
    await server().query(`update shops set stripe_customer_id = 'cus_secret' where id = $1`, [DEFAULT_SHOP]);
    const r = await sql<{ stripe_customer_id: string | null }>(t1, `select stripe_customer_id from shops`).catch(() => []);
    expect(r.filter((x) => x.stripe_customer_id !== null)).toEqual([]);
  });
});

describe('devices', () => {
  it('a shop owner cannot turn a stranger who has no shop yet into a tablet of theirs', async () => {
    const stranger = await addAuthUser(server(), 'new.customer@mail.test');
    const e = await errorOf(sql(owner, `select bo_provision_device('new.customer@mail.test', 'T7')`));
    const create = await errorOf(sql(stranger, `select create_shop('My own bakery')`));
    expect({ e, create }).toMatchObject({ create: 'ACCEPTED' });
  });

  it('a stolen tablet can be unpaired, and a fired cashier switched off, while the subscription is lapsed', async () => {
    await server().query(`update shops set trial_ends_at = now() - interval '40 days' where id = $1`, [DEFAULT_SHOP]);
    const pull = await errorOf(sql(t1, `select sync_pull(0)`));
    const revoke = await errorOf(sql(owner, `select revoke_device('T1')`));
    // Held if the owner can cut the tablet off, or if the tablet reads nothing any more.
    expect({ pull, revoke, open: pull === 'ACCEPTED' && revoke !== 'ACCEPTED' }).toMatchObject({ open: false });
  });

  it('a paired tablet reads no table directly, only its own shop row', async () => {
    const tabs = (await server().query<{ t: string }>(`select c.relname as t from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v')`)).rows;
    const open: string[] = [];
    for (const { t } of tabs) {
      const n = await sql(t1, `select 1 from public."${t}" limit 1`).then((r) => r.length, () => 0);
      if (n > 0) open.push(t);
    }
    expect(open.filter((t) => !['shops', 'permission_catalogue', 'app_releases'].includes(t))).toEqual([]);
  });

  it('another shop owner reads, changes and deletes nothing of this shop, and a revoked tablet gets nothing', async () => {
    const other = await addShop(server());
    const ob = await addUser(server(), 'owner', undefined, other);
    const tabs = (await server().query<{ t: string }>(`select table_name as t from information_schema.columns where table_schema = 'public' and column_name = 'shop_id'`)).rows;
    const bad: string[] = [];
    for (const { t } of tabs) {
      if ((await sql(ob, `select 1 from public."${t}" where shop_id = $1 limit 1`, [DEFAULT_SHOP]).catch(() => [])).length) bad.push(`read ${t}`);
    }
    for (const t of ['items', 'variants', 'staff', 'settings', 'payment_types', 'shop_roles', 'stock_movements', 'categories']) {
      const n = await server().query<{ n: number }>(`select count(*)::int n from ${t} where shop_id = $1`, [DEFAULT_SHOP]);
      await errorOf(sql(ob, `delete from ${t} where shop_id = $1`, [DEFAULT_SHOP]));
      await errorOf(sql(ob, `delete from ${t}`));
      const after = await server().query<{ n: number }>(`select count(*)::int n from ${t} where shop_id = $1`, [DEFAULT_SHOP]);
      if (after.rows[0]!.n !== n.rows[0]!.n) bad.push(`deleted ${t}`);
    }
    expect(bad).toEqual([]);
    // A row naming another shop is stamped with the caller's own shop; a foreign category id is refused.
    expect(await errorOf(sql(ob, `insert into items (id, name, category_id, shop_id) values ('zz', 'X', 'c1', $1)`, [DEFAULT_SHOP]))).not.toBe('ACCEPTED');
    await sql(owner, `select revoke_device('T1')`);
    expect(await errorOf(sql(t1, `select sync_pull(0)`))).toMatch(/revoked/);
    expect(await errorOf(fx.push(server(), t1, 'sync_push_cash', fx.cashAction('c1')))).toMatch(/revoked/);
  });
});
