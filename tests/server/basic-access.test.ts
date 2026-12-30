import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fx from './fixtures';
import { addAuthUser, addUser, as, bootServer, DEFAULT_SHOP, sharedServer } from './harness';

/* The access rules of 20261227000000_basic_access.sql, beyond what the attack tests cover. */

const sqlOn = (db: PGlite) => (user: string | null, q: string, args: unknown[] = []) =>
  as(db, user, async (tx) => (await tx.query(q, args)).rows);
const errorOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ACCEPTED', (e: Error) => e.message);

async function manager(db: PGlite, perms: string[] | null) {
  const u = await addUser(db, 'manager');
  if (perms) {
    const id = `r-${randomUUID().slice(0, 8)}`;
    await db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
    await db.query(`update shop_members set role_id = $1 where user_id = $2`, [id, u]);
  }
  return u;
}

async function login(db: PGlite, email: string) {
  const u = await addAuthUser(db, email);
  await db.query(`update auth.users set email_confirmed_at = now() where id = $1`, [u]);
  return u;
}

describe('permission triggers on a connection that has set nothing yet', () => {
  let db: PGlite;
  beforeAll(async () => {
    db = await bootServer({ supabaseDefaults: true });
    await fx.seedPushServer(db);
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });

  it('refuses an insert into every table that has one', async () => {
    expect((await db.query<{ v: string | null }>(`select current_setting('app.po_receiving', true) as v`)).rows[0]!.v).toBeNull();
    const none = await manager(db, []);
    const tables = (await db.query<{ t: string }>(
      `select distinct c.relname as t from pg_trigger g join pg_class c on c.oid = g.tgrelid
        where g.tgfoid = 'app.bo_permission_trigger()'::regprocedure order by 1`,
    )).rows.map((r) => r.t);
    expect(tables).toContain('stock_movements');
    for (const t of tables) {
      expect([t, await errorOf(sqlOn(db)(none, `insert into public."${t}" default values`))]).toEqual([t, expect.stringMatching(/no permission|permission denied/)]);
    }
  });

  it('refuses update and delete too, for the trigger itself on every permission it is used with', async () => {
    const none = await manager(db, []);
    const perms = (await db.query<{ p: string }>(
      `select distinct split_part(encode(g.tgargs, 'escape'), '\\000', 1) as p from pg_trigger g where g.tgfoid = 'app.bo_permission_trigger()'::regprocedure`,
    )).rows.map((r) => r.p);
    for (const p of perms) {
      await db.exec(`create table probe (n int); insert into probe values (1); grant all on probe to authenticated;
        create trigger g before insert or update or delete on probe for each row execute function app.bo_permission_trigger('${p}')`);
      for (const q of ['insert into probe values (2)', 'update probe set n = 3', 'delete from probe']) {
        expect([p, q, await errorOf(sqlOn(db)(none, q))]).toEqual([p, q, expect.stringMatching(/no permission/)]);
      }
      await db.exec(`drop table probe`);
    }
  });
});

describe('basic access rules', () => {
  const server = sharedServer({ supabaseDefaults: true });
  let db: PGlite;
  let owner: string;
  let sql: ReturnType<typeof sqlOn>;
  beforeEach(async () => {
    db = server();
    ({ owner } = await fx.seedPushServer(db));
    sql = sqlOn(db);
    await db.query(`insert into staff (id, name, role, pin) values ('own2', 'Second owner', 'owner', '{}')`);
  });

  it('keeps owner rows to the owner, and leaves other staff to a staff manager', async () => {
    const m = await manager(db, ['staff']);
    for (const q of [`update staff set active = false where id = 'own2'`, `delete from staff where id = 'own2'`]) {
      expect(await errorOf(sql(m, q))).toMatch(/only the shop owner/);
    }
    expect(await errorOf(sql(await manager(db, null), `delete from staff where id = 'own2'`))).toMatch(/only the shop owner/);
    await sql(m, `update staff set name = 'Renamed' where id = 'own2'`);
    await sql(m, `update staff set active = false where id = 'stf1'`);
    await sql(owner, `update staff set active = false where id = 'own2'`);
    expect(await errorOf(sql(m, `update staff set active = true where id = 'own2'`))).toMatch(/only the shop owner/);
    await sql(owner, `delete from staff where id = 'own2'`);
  });

  it('lets a limited manager invite tablet staff only, and an unrestricted one a manager', async () => {
    const m = await manager(db, ['staff']);
    const invite = (who: string, role: string, email: string) => errorOf(sql(who, `select invite_member($1, $2, $3)`, [DEFAULT_SHOP, email, role]));
    expect(await invite(m, 'manager', 'a@x.test')).toMatch(/only invite someone as staff/);
    expect(await invite(m, 'owner', 'a@x.test')).toMatch(/not owner/);
    expect(await invite(m, 'staff', 'a@x.test')).toBe('ACCEPTED');
    expect(await invite(await manager(db, null), 'manager', 'b@x.test')).toBe('ACCEPTED');
  });

  it('refuses an invitation whose sender has since lost the right or left', async () => {
    for (const lose of ['restrict', 'leave'] as const) {
      const m = await manager(db, null);
      const email = `${lose}@x.test`;
      await sql(m, `select invite_member($1, $2, 'manager')`, [DEFAULT_SHOP, email]);
      const invitee = await login(db, email);
      if (lose === 'restrict') await sql(owner, `select bo_set_member_role($1, $2, (select id from shop_roles where preset = 'cashier'))`, [DEFAULT_SHOP, m]);
      else await db.query(`delete from shop_members where user_id = $1`, [m]);
      expect(await errorOf(sql(invitee, `select accept_invite($1)`, [DEFAULT_SHOP]))).toMatch(/no longer valid|no invitation/);
      expect(await fx.count(db, `select 1 from shop_members where user_id = $1`, [invitee])).toBe(0);
    }
  });

  it('on a hosted server makes a tablet only of a login pairing made, and answers the same for any other email', async () => {
    const stranger = await login(db, 'someone@x.test');
    const provision = (fn: string, email: string, id: string) => errorOf(sql(owner, `select ${fn}($1, $2)`, [email, id]));
    for (const fn of ['bo_provision_device', 'bo_provision_kitchen']) {
      const known = await provision(fn, 'someone@x.test', 'T7');
      expect(known).toMatch(/unknown login/);
      expect(await provision(fn, 'nobody@x.test', 'T7')).toBe(known);
      expect(await provision(fn, `${owner}@test.local`, 'T7')).toBe(known);
    }
    expect(await errorOf(sql(owner, `select provision_device($1, 'T7')`, [stranger]))).toMatch(/unknown login/);
    await db.query(`insert into app.device_pairings (shop_id, device_id, kind, created_by, user_id) values ($1, 'T7', 'device', $2, $3)`, [DEFAULT_SHOP, owner, stranger]);
    expect(await provision('bo_provision_device', 'someone@x.test', 'T7')).toBe('ACCEPTED');
  });

  it('on a self-hosted server takes a login made by hand', async () => {
    await login(db, 'tab@x.test');
    await db.exec(`update app.deployment_config set billing_mode = 'selfhost'`);
    try {
      expect(await errorOf(sql(owner, `select bo_provision_device('tab@x.test', 'T7')`))).toBe('ACCEPTED');
    } finally {
      await db.exec(`update app.deployment_config set billing_mode = 'hosted'`);
    }
  });

  it('while lapsed still cuts off tablets, staff and members, and nothing else', async () => {
    const m = await manager(db, null);
    await db.query(`update shops set trial_ends_at = now() - interval '40 days' where id = $1`, [DEFAULT_SHOP]);
    expect(await errorOf(sql(owner, `select revoke_device('T1')`))).toBe('ACCEPTED');
    expect(await errorOf(sql(owner, `select revoke_device('T1')`))).toBe('ACCEPTED');
    expect(await errorOf(sql(owner, `update staff set active = false, updated_at = now() where id = 'stf1'`))).toBe('ACCEPTED');
    expect(await errorOf(sql(owner, `delete from staff where id = 'own2'`))).toBe('ACCEPTED');
    expect(await errorOf(sql(owner, `select remove_member($1, $2)`, [DEFAULT_SHOP, m]))).toBe('ACCEPTED');
    expect(await errorOf(sql(owner, `update staff set active = true where id = 'stf1'`))).toMatch(/shop_read_only/);
    expect(await errorOf(sql(owner, `update staff set active = false, name = 'x' where id = 'stf1'`))).toMatch(/shop_read_only/);
  });

  it('shows pre-orders and their conflicts to the roles whose screens use them', async () => {
    await db.exec(`insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, frozen_lines, due_sen, version, created_at, updated_at, staff_id)
        values ('po1', 'T1', 'Aisyah', '0123', now(), 'open', '[]', '[]', 100, 1, now(), now(), 'own1');
      insert into owner_flags (kind, device_id, record_id, detail) values ('preorder_conflict', 'T1', 'po1', '{}'), ('shift_conflict', 'T1', 's', '{}')`);
    const seen = async (perms: string[]) => {
      const u = await manager(db, perms);
      return [(await sql(u, `select 1 from preorders`)).length, (await sql(u, `select 1 from owner_flags`)).length];
    };
    expect(await seen(['edit_preorders'])).toEqual([1, 1]);
    expect(await seen(['reports'])).toEqual([1, 2]);
    expect(await seen(['catalog'])).toEqual([0, 0]);
  });

  it('keeps payment account ids from every login and the invitations to staff managers', async () => {
    expect(await errorOf(sql(owner, `select stripe_customer_id from shops`))).toMatch(/permission denied/);
    expect(await sql(owner, `select plan from shops`)).toHaveLength(1);
    await sql(owner, `select invite_member($1, 'z@x.test', 'staff')`, [DEFAULT_SHOP]);
    expect(await sql(await manager(db, ['staff']), `select 1 from shop_invites`)).toHaveLength(1);
    expect(await sql(owner, `select 1 from shop_invites`)).toHaveLength(1);
  });

  it('writes no stock history and deletes no item directly', async () => {
    for (const q of [`delete from items`, `delete from variants`, `delete from stock_movements`, `update stock_movements set qty = 1`]) {
      expect(await errorOf(sql(owner, q))).toMatch(/permission denied/);
    }
  });

  it('deletes history for the owner with the PIN only, and says so in the audit log', async () => {
    await db.query(`insert into device_status (device_id, shop_id, reported_at, pending_actions, problems)
      select device_id, shop_id, now(), 0, 0 from app_users where role = 'device'
      on conflict (shop_id, device_id) do update set reported_at = now(), pending_actions = 0, problems = 0`);
    const p = { request_id: 'pg1', staff_id: 'own1', before_date: '2026-11-01', confirm: 'DELETE HISTORY BEFORE 2026-11-01' };
    const purge = (who: string, body: object) => errorOf(sql(who, `select bo_delete_history($1::jsonb)`, [JSON.stringify(body)]));
    expect(await purge(await manager(db, null), fx.purgeProof(p))).toMatch(/only the owner/);
    expect(await purge(owner, p)).toMatch(/wrong owner PIN/);
    expect(await purge(owner, fx.purgeProof({ ...p, staff_id: 'own2' }))).toMatch(/set the owner PIN again/);
    expect(await purge(owner, { ...fx.purgeProof(p), before_date: '2026-10-01', confirm: 'DELETE HISTORY BEFORE 2026-10-01' })).toMatch(/wrong owner PIN/);
    expect(await purge(owner, fx.purgeProof(p))).toBe('ACCEPTED');
    const a = (await db.query<{ actor_user: string; actor_staff: string; after: { before_date: string } }>(`select actor_user, actor_staff, after from audit_log where action = 'history.purge'`)).rows;
    expect(a).toMatchObject([{ actor_user: owner, actor_staff: 'own1', after: { before_date: '2026-11-01' } }]);
  });
});
