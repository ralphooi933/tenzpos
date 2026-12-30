import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';

const server = sharedServer({ supabaseDefaults: true });

const lapse = (db: PGlite, shop = DEFAULT_SHOP) =>
  db.query(
    `update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`,
    [shop],
  );
const activate = (db: PGlite, shop = DEFAULT_SHOP) =>
  db.query(`update shops set plan = 'starter', plan_status = 'active', current_period_end = now() + interval '20 days' where id = $1`, [shop]);

const code = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: Error & { code?: string }) => ({ code: e.code, message: e.message }),
  );

describe('server-side write gate (shop_read_only, PT402)', () => {
  it('lets an owner write while the shop is active, and blocks table writes once it lapsed past grace', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    await activate(db);
    await as(db, owner, (tx) => tx.query(`insert into categories (id, name, sort_order) values ('c1', 'Bread', 0)`));
    await lapse(db);
    for (const sql of [
      `insert into categories (id, name, sort_order) values ('c2', 'Cake', 1)`,
      `update categories set name = 'X' where id = 'c1'`,
      `delete from categories where id = 'c1'`,
    ]) {
      const e = await code(as(db, owner, (tx) => tx.query(sql)));
      expect(e, sql).toMatchObject({ code: 'PT402', message: 'shop_read_only' });
    }
    expect((await db.query(`select name from categories`)).rows).toEqual([{ name: 'Bread' }]);
    // Reading is still fine.
    expect((await as(db, owner, (tx) => tx.query(`select id from categories`))).rows).toHaveLength(1);
    // Paying again re-opens writes.
    await activate(db);
    await as(db, owner, (tx) => tx.query(`update categories set name = 'Loaf' where id = 'c1'`));
  });

  it('keeps team invites working on a lapsed shop (the gate does not cover shop_members, shop_invites, user_prefs, device_status)', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    await lapse(db);
    await as(db, owner, (tx) => tx.query(`select invite_member($1, 'c@d.test', 'manager')`, [DEFAULT_SHOP]));
    expect((await db.query(`select 1 from shop_invites where shop_id = $1`, [DEFAULT_SHOP])).rows).toHaveLength(1);
    for (const t of ['shop_members', 'shop_invites', 'user_prefs', 'device_status']) {
      const r = await db.query(`select 1 from information_schema.triggers where trigger_name = 'ab_assert_writable' and event_object_table = $1`, [t]);
      expect(r.rows, t).toHaveLength(0);
    }
  });

  it('lets an owner of two shops switch into a lapsed one and read its billing state', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    const other = await addShop(db, 'Second');
    await db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [other, owner]);
    await as(db, owner, (tx) => tx.query(`select set_active_shop($1)`, [other]));
    await lapse(db, DEFAULT_SHOP);
    await as(db, owner, (tx) => tx.query(`select set_active_shop($1)`, [DEFAULT_SHOP]));
    const who = await as(db, owner, async (tx) => (await tx.query<{ r: Record<string, unknown> }>(`select bo_whoami() as r`)).rows[0]!.r);
    expect(who).toMatchObject({ shopId: DEFAULT_SHOP, plan: 'starter', planStatus: 'canceled', canSync: false });
  });

  it('lets an invited person accept an invite into a lapsed shop', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    await lapse(db);
    const hire = await addAuthUser(db, 'hire@lapsed.test');
    await db.query(`insert into shop_invites (shop_id, email, role, invited_by) values ($1, 'hire@lapsed.test', 'staff', $2)`, [DEFAULT_SHOP, owner]);
    await as(db, hire, (tx) => tx.query(`select accept_invite($1)`, [DEFAULT_SHOP]));
    expect((await db.query(`select role from shop_members where user_id = $1 and shop_id = $2`, [hire, DEFAULT_SHOP])).rows).toEqual([{ role: 'staff' }]);
  });

  it('lets a tablet report its status for a lapsed shop, while a business write is still refused', async () => {
    const db = server();
    const dev = await addUser(db, 'device', 'T1');
    const owner = await addUser(db, 'owner');
    await lapse(db);
    await as(db, dev, (tx) => tx.query(`select sync_report($1::jsonb)`, [JSON.stringify({ pending: 2, problems: 0, app_version: '1.0.0' })]));
    expect((await db.query(`select pending_actions from device_status where device_id = 'T1'`)).rows).toEqual([{ pending_actions: 2 }]);
    const e = await code(as(db, owner, (tx) => tx.query(`insert into categories (id, name, sort_order) values ('c9', 'Nope', 0)`)));
    expect(e).toMatchObject({ code: 'PT402', message: 'shop_read_only' });
  });

  it('gives a tablet push the 402', async () => {
    const db = server();
    const { t1 } = await fx.seedPushServer(db);
    await lapse(db);
    const e = await code(fx.push(db, t1, 'sync_push_shift', fx.shiftAction(fx.shift('shx'))));
    expect(e?.code).toBe('PT402');
  });

  it('only gates the lapsed shop, not another active one', async () => {
    const db = server();
    const other = await addShop(db, 'Other');
    const o2 = await addUser(db, 'owner', undefined, other);
    await lapse(db);
    await as(db, o2, (tx) => tx.query(`insert into categories (id, name, sort_order) values ('o1', 'Mine', 0)`));
  });

  it('lets the service role and superuser work on a lapsed shop (webhooks, migrations)', async () => {
    const db = server();
    await lapse(db);
    await db.query(`insert into categories (id, name, sort_order) values ('s1', 'Svc', 0)`);
    await db.query(`update categories set name = 'Svc2' where id = 's1'`);
    expect((await db.query(`select name from categories where id = 's1'`)).rows).toEqual([{ name: 'Svc2' }]);
    // The service role (no JWT) passes the check itself.
    await db.exec(`set role service_role`);
    await db.query(`select app.assert_shop_writable($1)`, [DEFAULT_SHOP]).finally(() => db.exec(`reset role`));
  });

  it('puts the trigger on every tenant table except shops, billing tables and the four ungated ones', async () => {
    const db = server();
    const tables = (
      await db.query<{ t: string }>(
        `select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid and a.attname = 'shop_id' and not a.attisdropped
         where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'shops' and c.relname not like 'billing\\_%'
           and c.relname not in ('shop_members', 'shop_invites', 'user_prefs', 'device_status')
           -- audit_log is append-only and written by the server's own triggers, including for the ungated tables above (an invite on a
           -- lapsed shop is audited): gating it would break those.
           -- einvoice_export*: the log of exports (like audit_log): a lapsed shop may still export, which records who and when.
           and c.relname not in ('audit_log', 'staff_approval_keys', 'audit_purge_runs', 'device_outlet_assignments',
                                 'einvoice_exports', 'einvoice_export_docs', 'einvoice_export_items')`,
      )
    ).rows.map((r) => r.t);
    expect(tables.length).toBeGreaterThan(25);
    const have = (await db.query<{ t: string }>(`select event_object_table as t from information_schema.triggers where trigger_name = 'ab_assert_writable'`)).rows.map((r) => r.t);
    expect([...new Set(have)].sort()).toEqual(tables.sort());
  });

  it('uses the hardened search_path on the new functions', async () => {
    const db = server();
    const r = await db.query<{ proname: string; cfg: string[] }>(
      `select p.proname, p.proconfig as cfg from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app' and p.proname in ('assert_shop_writable', 'writable_trigger', 'photo_path_writable')`,
    );
    expect(r.rows).toHaveLength(3);
    for (const x of r.rows) expect(x.cfg).toContain('search_path=pg_catalog, public, pg_temp');
  });
});

describe('product photo storage writes', () => {
  async function withStorage(db: PGlite) {
    await db.exec(`
      create schema if not exists storage;
      create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
      alter table storage.objects enable row level security;
      grant usage on schema storage to anon, authenticated;
      grant select, insert, update, delete on storage.objects to anon, authenticated;`);
    // Re-run the policy part of the migration now that storage.objects exists, plus a permissive stand-in.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    await db.exec(readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261208011000_shop_writable.sql'), 'utf8'));
    await db.exec(`drop policy if exists p_all on storage.objects; create policy p_all on storage.objects for all to authenticated using (true) with check (true)`);
  }

  it('requires a writable shop and a folder of a shop the caller manages', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    const other = await addShop(db, 'Other');
    await withStorage(db);
    const put = (tx: { query: PGlite['query'] }, shop: string) =>
      tx.query(`insert into storage.objects (bucket_id, name) values ('product-photos', $1)`, [`${shop}/${randomUUID()}.png`]);
    await as(db, owner, (tx) => put(tx, DEFAULT_SHOP));
    await expect(as(db, owner, (tx) => put(tx, other))).rejects.toThrow(/row-level security/);
    await lapse(db);
    await expect(as(db, owner, (tx) => put(tx, DEFAULT_SHOP))).rejects.toThrow(/row-level security/);
    await expect(as(db, owner, (tx) => tx.query(`delete from storage.objects`))).resolves.toBeDefined();
    expect((await db.query(`select 1 from storage.objects`)).rows).toHaveLength(1);
  });
});
