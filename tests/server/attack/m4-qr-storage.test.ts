import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addUser, as, DEFAULT_SHOP, ensureDefaultShop } from '../harness';

/* Attack: the payment QR picture customers scan, reached through storage and through payment_types by a limited manager. */

const SUPABASE = join(import.meta.dirname, '..', '..', '..', 'supabase');
const FILE = `${DEFAULT_SHOP}/payment-qr.png`;
let db: PGlite;
let owner: string;
let limited: string;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(readFileSync(join(SUPABASE, 'tests', 'auth_shim.sql'), 'utf8'));
  await db.exec(`
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, metadata text);
    alter table storage.objects enable row level security;
    grant usage on schema storage to anon, authenticated;
    grant select, insert, update, delete on storage.objects to anon, authenticated;
    create function storage.foldername(name text) returns text[] language sql immutable
      as $f$ select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)] $f$;`);
  const dir = join(SUPABASE, 'migrations');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
  await ensureDefaultShop(db);
  await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
  owner = await addUser(db, 'owner');
  limited = await addUser(db, 'manager');
  await db.query(`insert into shop_roles (id, shop_id, name, permissions) values ('only-catalog', $1, 'Only catalog', '{catalog}')`, [DEFAULT_SHOP]);
  await db.query(`update shop_members set role_id = 'only-catalog' where user_id = $1`, [limited]);
  await as(db, owner, (tx) => tx.query(`insert into storage.objects (bucket_id, name, metadata) values ('product-photos', $1, 'shop QR')`, [FILE]));
}, 60_000);
afterAll(async () => {
  await db.close();
});

const PNG = 'data:image/png;base64,AAAA';

describe('who can change the payment QR', () => {
  it('HELD a role without Settings cannot change the picture on the payment type', async () => {
    await expect(as(db, limited, (tx) => tx.query(`update payment_types set qr_image_url = '${PNG}' where id = 'duitnow'`))).rejects.toThrow(/permission/);
  });

  it('EV-7 a role without Settings cannot overwrite the picture file either', async () => {
    await as(db, limited, (tx) => tx.query(`update storage.objects set metadata = 'my own QR' where name = $1`, [FILE])).catch(() => undefined);
    expect((await db.query<{ metadata: string }>(`select metadata from storage.objects where name = $1`, [FILE])).rows).toEqual([{ metadata: 'shop QR' }]);
  });

  it('HELD a changed payment QR is named in the audit log', async () => {
    await as(db, owner, (tx) => tx.query(`update payment_types set qr_image_url = '${PNG}' where id = 'duitnow'`));
    const log = (await db.query<{ t: string }>(`select row_to_json(a)::text as t from audit_log a where entity = 'payment_type' and action like '%update'`)).rows.map((r) => r.t).join('\n');
    expect(log).toContain('qr_image_url');
  });
});
