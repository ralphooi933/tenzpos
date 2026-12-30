import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addShop, addUser, as, DEFAULT_SHOP, ensureDefaultShop } from './harness';

const SUPABASE = join(import.meta.dirname, '..', '..', 'supabase');
const migration = readFileSync(join(SUPABASE, 'migrations', '20261203000500_product_photos_bucket.sql'), 'utf8');

describe('product-photos bucket migration', () => {
  let db: PGlite;
  let owner: string;
  let device: string;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(readFileSync(join(SUPABASE, 'tests', 'auth_shim.sql'), 'utf8'));
    // A stand-in for Supabase's storage schema (plain Postgres has none).
    await db.exec(`
      create schema storage;
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
      alter table storage.objects enable row level security;
      grant usage on schema storage to anon, authenticated;
      grant select, insert, update, delete on storage.objects to anon, authenticated;
      create function storage.foldername(name text) returns text[] language sql immutable
        as $f$ select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)] $f$;`);
    const dir = join(SUPABASE, 'migrations');
    const { readdirSync } = await import('node:fs');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    await ensureDefaultShop(db);
    owner = await addUser(db, 'owner');
    device = await addUser(db, 'device', 'T1');
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });

  // Files live under a folder named for the shop's id.
  const put = (tx: { query: PGlite['query'] }, bucket = 'product-photos', shop = DEFAULT_SHOP) =>
    tx.query(`insert into storage.objects (bucket_id, name) values ($1, $2)`, [bucket, `${shop}/a.png`]);

  it('creates a public bucket limited to 2 MB images', async () => {
    expect((await db.query(`select public, file_size_limit::int as n, allowed_mime_types from storage.buckets where id = 'product-photos'`)).rows[0]).toEqual({
      public: true,
      n: 2097152,
      allowed_mime_types: ['image/png', 'image/jpeg', 'image/webp'],
    });
  });

  it('lets only the owner insert, update and delete', async () => {
    await as(db, owner, (tx) => put(tx));
    await as(db, owner, (tx) => tx.query(`update storage.objects set name = '${DEFAULT_SHOP}/b.png'`));
    expect((await db.query(`select name from storage.objects`)).rows).toEqual([{ name: `${DEFAULT_SHOP}/b.png` }]);
    await expect(as(db, device, (tx) => put(tx))).rejects.toThrow(/row-level security/);
    await expect(as(db, null, (tx) => put(tx))).rejects.toThrow(/row-level security/);
    await expect(as(db, owner, (tx) => put(tx, 'other'))).rejects.toThrow(/row-level security/);
    await as(db, device, (tx) => tx.query(`delete from storage.objects`));
    expect((await db.query(`select 1 from storage.objects`)).rows).toHaveLength(1);
    await as(db, owner, (tx) => tx.query(`delete from storage.objects`));
    expect((await db.query(`select 1 from storage.objects`)).rows).toHaveLength(0);
  });

  it('keeps each shop to its own folder', async () => {
    const other = await addShop(db, 'Other');
    const otherOwner = await addUser(db, 'owner', undefined, other);
    await expect(as(db, owner, (tx) => put(tx, 'product-photos', other))).rejects.toThrow(/row-level security/);
    await expect(as(db, otherOwner, (tx) => put(tx))).rejects.toThrow(/row-level security/);
    await as(db, otherOwner, (tx) => put(tx, 'product-photos', other));
    // The first shop's owner can neither rename nor delete the other shop's file.
    await as(db, owner, (tx) => tx.query(`update storage.objects set name = 'x/b.png'`));
    await as(db, owner, (tx) => tx.query(`delete from storage.objects`));
    expect((await db.query(`select name from storage.objects`)).rows).toEqual([{ name: `${other}/a.png` }]);
    await db.query(`delete from storage.objects`);
  });

  // A public bucket serves a picture by its address without any policy; this policy is only for listing.
  it('lists only your own shop\'s folder', async () => {
    const other = await addShop(db, 'Third');
    const otherOwner = await addUser(db, 'owner', undefined, other);
    await as(db, owner, (tx) => put(tx));
    const list = (u: string | null) => as(db, u, async (tx) => (await tx.query(`select 1 from storage.objects`)).rows.length);
    expect([await list(owner), await list(otherOwner), await list(device), await list(null)]).toEqual([1, 0, 0, 0]);
    await db.query(`delete from storage.objects`);
  });

  it('asks a limited manager for "catalog" on item pictures and "settings" on logos and payment pictures', async () => {
    const manager = async (perm: string) => {
      const u = await addUser(db, 'manager');
      await db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [`r-${perm}`, DEFAULT_SHOP, [perm]]);
      await db.query(`update shop_members set role_id = $1 where user_id = $2`, [`r-${perm}`, u]);
      return u;
    };
    const [catalog, settings, reports] = [await manager('catalog'), await manager('settings'), await manager('reports')];
    const can = (u: string, name: string) =>
      as(db, u, (tx) => tx.query(`insert into storage.objects (bucket_id, name) values ('product-photos', $1)`, [`${DEFAULT_SHOP}/${name}`])).then(() => true, () => false);
    expect([await can(catalog, 'a1.png'), await can(catalog, 'logo-1.png'), await can(catalog, 'payment-qr-1.png')]).toEqual([true, false, false]);
    expect([await can(settings, 'a2.png'), await can(settings, 'logo-2.png'), await can(settings, 'payment-qr-2.png')]).toEqual([false, true, true]);
    expect(await can(reports, 'a3.png')).toBe(false);
    await as(db, reports, (tx) => tx.query(`delete from storage.objects`));
    expect((await db.query(`select 1 from storage.objects`)).rows).toHaveLength(3);
    await db.query(`delete from storage.objects`);
  });

  it('is skipped on a server with no storage schema', async () => {
    const plain = new PGlite();
    await plain.exec(migration);
    await plain.close();
  });
});
