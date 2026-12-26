import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';

/*
 * The multi-shop migrations run over a database that already holds data (a single-shop install being
 * upgraded): migrations before 20261208000100 first, then the data, then the rest.
 */
const SUPABASE = join(import.meta.dirname, '..', '..', 'supabase');
const dir = join(SUPABASE, 'migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

async function bootBefore(between: (db: PGlite) => Promise<void>): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(readFileSync(join(SUPABASE, 'tests', 'auth_shim.sql'), 'utf8'));
  const cut = files.indexOf('20261208000100_multi_shop.sql');
  for (const f of files.slice(0, cut)) await db.exec(readFileSync(join(dir, f), 'utf8'));
  await between(db);
  for (const f of files.slice(cut, cut + 2)) await db.exec(readFileSync(join(dir, f), 'utf8'));
  return db;
}

let db: PGlite | undefined;
afterEach(async () => {
  await db?.close();
  db = undefined;
});

describe('upgrading a single-shop database', () => {
  it('makes the legacy shop when data sits only in a late business table', async () => {
    db = await bootBefore(async (d) => {
      // Nothing in app_users, settings, staff, items or sales: only a purge record.
      await d.exec(`insert into history_purges (id, before_date) values ('h1', '2026-01-01')`);
    });
    const shops = await db.query<{ plan: string; plan_status: string }>('select plan, plan_status from shops');
    expect(shops.rows).toEqual([{ plan: 'selfhost', plan_status: 'active' }]);
    expect((await db.query(`select 1 from history_purges where shop_id = (select id from shops)`)).rows).toHaveLength(1);
  });

  it('turns old owners into members, keeps tablets, carries the invite, and fills every row', async () => {
    db = await bootBefore(async (d) => {
      await d.exec(`
        insert into auth.users (id, email) values
          ('00000000-0000-4000-8000-0000000000a1', 'boss@example.com'),
          ('00000000-0000-4000-8000-0000000000a2', 'tab@example.com');
        insert into app_users (user_id, role) values ('00000000-0000-4000-8000-0000000000a1', 'owner');
        insert into app_users (user_id, role, device_id) values ('00000000-0000-4000-8000-0000000000a2', 'device', 'T1');
        insert into owner_invite (email) values ('Boss@Example.com');
        insert into categories (id, name) values ('c1', 'Bread');
        insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');`);
    });
    const shop = (await db.query<{ id: string }>('select id from shops')).rows;
    expect(shop).toHaveLength(1);
    const id = shop[0]!.id;
    expect((await db.query(`select user_id, role from shop_members where shop_id = $1`, [id])).rows).toEqual([
      { user_id: '00000000-0000-4000-8000-0000000000a1', role: 'owner' },
    ]);
    expect((await db.query(`select device_id, shop_id from app_users`)).rows).toEqual([{ device_id: 'T1', shop_id: id }]);
    expect((await db.query(`select email, role from shop_invites where shop_id = $1`, [id])).rows).toEqual([
      { email: 'boss@example.com', role: 'owner' },
    ]);
    expect((await db.query(`select 1 from items where shop_id = $1`, [id])).rows).toHaveLength(1);
  });

  it('makes no shop on an empty database', async () => {
    db = await bootBefore(async () => undefined);
    expect((await db.query('select 1 from shops')).rows).toHaveLength(0);
  });

  it('replaces every product-photo storage policy, whatever it was named', async () => {
    db = new PGlite();
    await db.exec(readFileSync(join(SUPABASE, 'tests', 'auth_shim.sql'), 'utf8'));
    await db.exec(`
      create schema storage;
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
      alter table storage.objects enable row level security;
      create function storage.foldername(name text) returns text[] language sql immutable
        as $f$ select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)] $f$;`);
    const cut = files.indexOf('20261208000100_multi_shop.sql');
    for (const f of files.slice(0, cut)) await db.exec(readFileSync(join(dir, f), 'utf8'));
    await db.exec(`create policy "anyone can write photos" on storage.objects for all to authenticated
                   using (bucket_id = 'product-photos') with check (bucket_id = 'product-photos')`);
    for (const f of files.slice(cut, cut + 2)) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const names = (await db.query<{ policyname: string }>(
      `select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects' order by 1`,
    )).rows.map((r) => r.policyname);
    expect(names).toEqual([
      'product_photos_owner_delete', 'product_photos_owner_insert', 'product_photos_owner_update', 'product_photos_public_read',
    ]);
  });
});
