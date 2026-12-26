import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';

/**
 * bo_whoami is the one bo_* function a non-owner may call: the back office uses it to find out
 * what a signed-in user is. It reveals only the caller's own role and whether an owner exists.
 */
const OPEN_TO_ANY_USER = ['bo_whoami'];

interface BoFn { name: string; args: string[]; anonCanRun: boolean }

async function boFunctions(db: PGlite): Promise<BoFn[]> {
  const r = await db.query<{ name: string; args: string[]; anon: boolean }>(
    `select p.proname as name,
            array(select format_type(t, null) from unnest(p.proargtypes::oid[]) as t) as args,
            has_function_privilege('anon', p.oid, 'execute') as anon
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'bo\\_%'
      order by p.proname`,
  );
  return r.rows.map((x) => ({ name: x.name, args: x.args, anonCanRun: x.anon }));
}

/** The bo_* functions that a device user can run past the owner guard (there should be none). */
async function unguarded(db: PGlite, deviceUser: string): Promise<string[]> {
  const bad: string[] = [];
  for (const fn of await boFunctions(db)) {
    if (OPEN_TO_ANY_USER.includes(fn.name)) continue;
    const call = `select "${fn.name}"(${fn.args.map((t) => `NULL::${t}`).join(', ')})`;
    try {
      await as(db, deviceUser, (tx) => tx.query(call));
      bad.push(`${fn.name}: ran`);
    } catch (e) {
      if (!String((e as Error).message).includes('rejected: not owner')) {
        bad.push(`${fn.name}: ${(e as Error).message}`);
      }
    }
  }
  return bad;
}

describe('bo_* owner authority', () => {
  let db: PGlite;
  let device: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    device = await addUser(db, 'device', 'T1');
  });

  it('finds the bo_* functions at all', async () => {
    const names = (await boFunctions(db)).map((f) => f.name);
    for (const open of OPEN_TO_ANY_USER) expect(names).toContain(open);
  });

  it('rejects a device on every bo_* function with "rejected: not owner"', async () => {
    expect(await unguarded(db, device)).toEqual([]);
  });

  it('keeps every bo_* function away from anon', async () => {
    const open = (await boFunctions(db)).filter((f) => f.anonCanRun).map((f) => f.name);
    expect(open).toEqual([]);
  });

  it('would notice a bo_* function that forgot require_owner', async () => {
    await db.exec(`create function bo_forgot_guard() returns void language sql as 'select 1';
                   grant execute on function bo_forgot_guard() to authenticated;`);
    expect(await unguarded(db, device)).toEqual(['bo_forgot_guard: ran']);
    await db.exec('drop function bo_forgot_guard()');
  });
});

/**
 * Tables and views made after core get the platform's default grants (all on everything to anon and
 * authenticated), so each migration must take them back. Expected grants for the owner (authenticated):
 * the tables only a security definer function writes are read-only.
 */
const NEW_RELATIONS: Record<string, { writable: boolean; seed?: string }> = {
  device_status: { writable: false, seed: `insert into device_status values ('T1', now(), 1, 0, null)` },
  report_settings: { writable: true, seed: `insert into report_settings (id) values ('report')` },
  shift_edits: { writable: false },
  history_purges: { writable: false, seed: `insert into history_purges (id, before_date) values ('h1', '2026-01-01')` },
  purged_sales: { writable: false, seed: `insert into purged_sales (sale_id, purge_id) values ('s1', 'h1')` },
  stock_levels: { writable: false },
  campaigns: { writable: true, seed: `insert into campaigns (id, name, starts_at, ends_at) values ('c1', 'C', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')` },
};
const PRIVS = ['select', 'insert', 'update', 'delete'] as const;

describe('grants on the Stage 4 tables and views', () => {
  let db: PGlite;
  let device: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    device = await addUser(db, 'device', 'T1');
    await addUser(db, 'owner');
  });
  const has = async (role: string, rel: string, priv: string) =>
    (await db.query<{ ok: boolean }>(`select has_table_privilege($1, $2, $3) as ok`, [role, `public.${rel}`, priv])).rows[0]!.ok;

  for (const [rel, { writable }] of Object.entries(NEW_RELATIONS)) {
    describe(rel, () => {
      it('gives anon nothing, and so does public (anon would inherit it)', async () => {
        for (const priv of PRIVS) expect(await has('anon', rel, priv), `anon ${priv}`).toBe(false);
      });

      it(`gives authenticated ${writable ? 'full access (RLS limits it to the owner)' : 'select only'}`, async () => {
        for (const priv of PRIVS) expect(await has('authenticated', rel, priv), `authenticated ${priv}`).toBe(priv === 'select' || writable);
      });

      it('refuses an anonymous read', async () => {
        await expect(as(db, null, (tx) => tx.query(`select * from ${rel}`))).rejects.toThrow(/permission denied/);
      });
    });
  }

  it('shows a tablet no row of any of them', async () => {
    for (const { seed } of Object.values(NEW_RELATIONS)) if (seed) await db.exec(seed);
    for (const rel of Object.keys(NEW_RELATIONS)) {
      expect((await as(db, device, (tx) => tx.query(`select 1 from ${rel}`))).rows, rel).toHaveLength(0);
    }
  });

  it('gives the owner the seeded rows', async () => {
    const owner = (await db.query<{ user_id: string }>(`select user_id from shop_members where role = 'owner'`)).rows[0]!.user_id;
    for (const { seed } of Object.values(NEW_RELATIONS)) if (seed) await db.exec(seed);
    for (const [rel, { seed }] of Object.entries(NEW_RELATIONS)) {
      if (seed) expect((await as(db, owner, (tx) => tx.query(`select 1 from ${rel}`))).rows.length, rel).toBeGreaterThan(0);
    }
  });

  it('keeps every trigger function away from anon, authenticated and public', async () => {
    const r = await db.query<{ name: string }>(
      `select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prorettype = 'pg_catalog.trigger'::regtype
          and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
        order by 1`,
    );
    expect(r.rows.map((x) => x.name)).toEqual([]);
  });

  it('keeps every function in public away from anon', async () => {
    const r = await db.query<{ name: string }>(
      `select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute') order by 1`,
    );
    // The public's three QR ordering calls are the only exception (stage 5d).
    expect(r.rows.map((x) => x.name)).toEqual(['qr_menu', 'qr_order_status', 'qr_place_order']);
  });
});
