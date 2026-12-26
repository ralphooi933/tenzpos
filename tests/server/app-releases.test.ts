import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { addUser, as, sharedServer } from './harness';

const SHA = 'a'.repeat(64);
const rel = (v: string, extra = '') =>
  `insert into app_releases (version, bundle_url, sha256${extra ? ', ' + extra.split('=')[0] : ''})
   values ('${v}', 'https://x.test/${v}.zip', '${SHA}'${extra ? ', ' + extra.split('=')[1] : ''})`;

describe('app_releases and latest_app_release', () => {
  let db: PGlite;
  let device: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    device = await addUser(db, 'device', 'T1');
  });

  const latest = (uid: string | null = device) =>
    as(db, uid, (tx) => tx.query<{ r: unknown }>('select latest_app_release() as r')).then((x) => x.rows[0]!.r);

  it('latest_app_release returns null with no releases', async () => {
    expect(await latest()).toBeNull();
  });

  it('returns the highest version by number, with all five keys', async () => {
    await db.exec(rel('1.0.9'));
    await db.exec(rel('1.0.10'));
    const r = (await latest()) as Record<string, unknown>;
    expect(r).toEqual({
      version: '1.0.10',
      bundle_url: 'https://x.test/1.0.10.zip',
      sha256: SHA,
      min_native_build: 1,
      apk_url: null,
    });
  });

  it('skips withdrawn releases', async () => {
    await db.exec(rel('1.0.9'));
    await db.exec(rel('1.0.10'));
    await db.exec(`update app_releases set withdrawn = true where version = '1.0.10'`);
    expect(((await latest()) as { version: string }).version).toBe('1.0.9');
    await db.exec(`update app_releases set withdrawn = true`);
    expect(await latest()).toBeNull();
  });

  it('authenticated can select but not insert, update or delete app_releases', async () => {
    await db.exec(rel('1.0.0'));
    const rows = await as(db, device, (tx) => tx.query('select version from app_releases'));
    expect(rows.rows).toHaveLength(1);
    await expect(as(db, device, (tx) => tx.exec(rel('1.0.1')))).rejects.toThrow(/permission denied|row-level security/);
    await expect(
      as(db, device, (tx) => tx.exec(`update app_releases set withdrawn = true`)),
    ).rejects.toThrow(/permission denied|row-level security/);
    await expect(as(db, device, (tx) => tx.exec(`delete from app_releases`))).rejects.toThrow(
      /permission denied|row-level security/,
    );
  });

  it('anon cannot select or call the RPC', async () => {
    await expect(as(db, null, (tx) => tx.query('select 1 from app_releases'))).rejects.toThrow(/permission denied/);
    await expect(as(db, null, (tx) => tx.query('select latest_app_release()'))).rejects.toThrow(/permission denied/);
  });

  it('rejects a bad version or sha256', async () => {
    for (const v of ['1.0', 'v1.0.0', '1.0.0-beta', '1.a.0', '1.0.01', '01.0.0', '']) {
      await expect(db.exec(rel(v)), v).rejects.toThrow(/check constraint/);
    }
    await expect(
      db.exec(`insert into app_releases (version, bundle_url, sha256) values ('1.0.0', 'u', 'ABC')`),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.exec(`insert into app_releases (version, bundle_url, sha256) values ('1.0.0', 'u', '${'A'.repeat(64)}')`),
    ).rejects.toThrow(/check constraint/);
  });

  it('is skipped (migration runs) on a server with no storage schema', async () => {
    const sql = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261205000100_app_releases.sql'), 'utf8');
    const plain = new PGlite();
    await plain.exec(readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'tests', 'auth_shim.sql'), 'utf8'));
    await plain.exec(sql);
    await plain.close();
  });
});

describe('app-updates bucket migration', () => {
  it('creates a public zip-only 50 MB bucket when storage exists', async () => {
    const SUPABASE = join(import.meta.dirname, '..', '..', 'supabase');
    const db = new PGlite();
    await db.exec(readFileSync(join(SUPABASE, 'tests', 'auth_shim.sql'), 'utf8'));
    await db.exec(`
      create schema storage;
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
      create function storage.foldername(name text) returns text[] language sql immutable
        as $f$ select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)] $f$;`);
    const { readdirSync } = await import('node:fs');
    const dir = join(SUPABASE, 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    expect((await db.query(`select public, file_size_limit::int as n, allowed_mime_types from storage.buckets where id = 'app-updates'`)).rows[0]).toEqual({
      public: true,
      n: 52428800,
      allowed_mime_types: ['application/zip'],
    });
    expect((await db.query(`select 1 from pg_policies where tablename = 'objects' and policyname like 'app_updates%'`)).rows).toHaveLength(0);
    await db.close();
  }, 60_000);
});
