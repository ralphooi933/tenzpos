// Every way a caller's JSON gets into the database refuses numbers that unfold (20261225629000).
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { addAuthUser, addUser, as, bootServer, DEFAULT_SHOP } from './harness';

let db: PGlite;
beforeAll(async () => {
  db = await bootServer({ supabaseDefaults: true });
}, 120_000);

interface Fn { sig: string; name: string; args: string[]; types: string[]; anon: boolean }
const functions = async (): Promise<Fn[]> =>
  (await db.query<Fn>(`select p.oid::regprocedure::text as sig, p.proname as name, p.proargnames as args,
       (select array_agg(format_type(t, null) order by o) from unnest(p.proargtypes::oid[]) with ordinality u(t, o)) as types,
       has_function_privilege('anon', p.oid, 'execute') as anon
     from pg_proc p where p.pronamespace in ('public'::regnamespace, 'app'::regnamespace)
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
      and exists (select 1 from unnest(p.proargtypes::oid[]) t where t in ('jsonb'::regtype, 'json'::regtype))
     order by 1`)).rows;

describe('JSON from a caller', () => {
  it('is checked by every function that takes it, before anything else in the function', async () => {
    const all = await functions();
    expect(all.length).toBeGreaterThan(70);
    const owner = await addUser(db, 'owner');
    const stranger = await addAuthUser(db);
    for (const f of all) {
      for (const bad of ['{"x":[1e131071]}', '{"a":{"b":0e-16000}}', '{"a":-1e40}', `{"pad":"${'x'.repeat(17_000_000)}"}`]) {
        // The huge one only where it matters least to the clock: once per kind of caller.
        if (bad.length > 1000 && !['sync_push_sale', 'bo_import_chunk', 'qr_place_order'].includes(f.name)) continue;
        const call = `select public.${f.name}(${f.types.map((t, i) => (t === 'jsonb' ? `${f.args[i]} => $1::jsonb` : `${f.args[i]} => null::${t}`)).join(', ')}) as r`;
        for (const user of f.anon ? [null] : [owner, stranger]) {
          const said = await as(db, user, (tx) => tx.query<{ r: unknown }>(call, [bad])).then(
            (r) => JSON.stringify(r.rows[0]!.r), (e: Error) => e.message);
          expect(said, `${f.sig} ${bad.slice(0, 40)}`).toContain(f.name === 'qr_place_order' ? 'bad_request' : 'bad payload (too large');
        }
      }
    }
  }, 120_000);

  it('lets ordinary numbers through', async () => {
    const r = await db.query<{ ok: boolean }>(
      `select app.json_ok('{"a":[0,1,-5,0.25,0.30000000000000004,1.2e-7,2147483647,9007199254740991,1700000000000000,"1e131071"]}') as ok`);
    expect(r.rows[0]!.ok).toBe(true);
  });

  it('is checked in every JSON column of every table', async () => {
    const cols = (await db.query<{ t: string; c: string; has: boolean }>(
      `select c.relname as t, a.attname as c, exists (select 1 from pg_trigger g where g.tgrelid = c.oid and g.tgname = 'aa_bounded_json'
           and position(a.attname::text in encode(g.tgargs, 'escape')) > 0) as has
         from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.atttypid in ('jsonb'::regtype, 'json'::regtype)`)).rows;
    expect(cols.length).toBeGreaterThan(10);
    expect(cols.filter((x) => !x.has)).toEqual([]);
    await expect(db.query(`insert into owner_flags (shop_id, kind, record_id, detail) values ($1, 'k', 'r', '{"n":1e131071}')`, [DEFAULT_SHOP]))
      .rejects.toThrow('bad payload');
  });
});
