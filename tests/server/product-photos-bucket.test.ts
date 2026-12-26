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

  it('lets anyone read the bucket', async () => {
    await as(db, owner, (tx) => put(tx));
    expect((await as(db, null, (tx) => tx.query(`select 1 from storage.objects`))).rows).toHaveLength(1);
    await db.query(`delete from storage.objects`);
  });

  it('is skipped on a server with no storage schema', async () => {
    const plain = new PGlite();
    await plain.exec(migration);
    await plain.close();
  });
});
