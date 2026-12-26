// Attack: one shop reaching another through anything the database offers. Everything here held up.
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { as, bootServer } from '../harness';
import { boss, kit, type Kit } from './m1-kit';

let k: Kit;
let victim: { user: string; shop: string };
let thief: { user: string; shop: string };
/** The victim's real ids on the server, which the stranger is assumed to know. */
let mem: string;
let item: string;
const day = '2026-01-01T00:00:00Z';

beforeAll(async () => {
  k = kit(await bootServer({ emptyDatabase: true, supabaseDefaults: true }));
  victim = await k.newOwner('Victim');
  thief = await k.newOwner('Thief');
  const cat = randomUUID();
  const outlet = { id: randomUUID(), name: 'O', code: 'O', address: '', phone: '', active: true, is_default: true, sort_order: 0, created_at: day, updated_at: day };
  const r = await k.run(victim.user, victim.shop, {
    outlets: [outlet],
    staff: [boss({ name: 'VICTIMDATA' })],
    categories: [{ id: cat, name: 'VICTIMDATA', sort_order: 0, active: true, updated_at: day }],
    items: [{ id: randomUUID(), category_id: cat, name: 'VICTIMDATA', active: true, sort_order: 0, sst_applicable: false, updated_at: day }],
    members: [{ id: randomUUID(), phone: '+60123456789', name: 'VICTIMDATA', notes: '', points_balance: 5, credit_balance_sen: 5, lifetime_spend_sen: 0,
      joined_on: '2026-01-01', marketing_consent: false, active: true, created_at: day, updated_at: day }],
    events: [{ id: randomUUID(), name: 'VICTIMDATA', starts_on: '2026-01-01', ends_on: '2026-01-02', float_sen: 0, status: 'ended', device_id: 'T1', started_at: day, version: 1, updated_at: day }],
    audit_log: [{ id: randomUUID(), at: day, action: 'VICTIMDATA', entity: 'x', actor_claimed: false, approver_verified: false }],
  });
  if (!r.ok) throw new Error(JSON.stringify(r));
  mem = (await k.db.query<{ id: string }>('select id from members where shop_id = $1', [victim.shop])).rows[0]!.id;
  item = (await k.db.query<{ id: string }>('select id from items where shop_id = $1', [victim.shop])).rows[0]!.id;
});

describe('tables', () => {
  it('every table has row security, and nothing in schema app is open to API roles', async () => {
    const open = await k.db.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p') and n.nspname = 'public' and not c.relrowsecurity`);
    expect(open.rows).toEqual([]);
    const app = await k.db.query(`select c.relname, r.rolname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      cross join (values ('anon'), ('authenticated'), ('service_role')) r(rolname)
      where n.nspname = 'app' and c.relkind in ('r', 'v') and has_table_privilege(r.rolname, c.oid, 'select, insert, update')`);
    expect(app.rows).toEqual([]);
    const views = await k.db.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v'
      and coalesce(array_to_string(c.reloptions, ','), '') not like '%security_invoker=true%' and c.relname <> 'permission_catalogue'`);
    expect(views.rows).toEqual([]);
  });

  it('a stranger, and nobody at all, read no row of the victim and change none', async () => {
    const before = await k.picture(victim.shop);
    const tables = (await k.db.query<{ t: string; s: boolean }>(`select c.relname as t,
      exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'shop_id') as s
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'v')`)).rows;
    let read = 0;
    for (const who of [thief.user, null]) {
      for (const { t, s } of tables) {
        const got = await as(k.db, who, (tx) => tx.query<{ x: string }>(`select to_jsonb(q)::text as x from public.${t} q`)).then(
          (r) => {
            read++;
            return r.rows;
          },
          () => [],
        );
        expect(got.some((r) => r.x.includes('VICTIMDATA') || r.x.includes(victim.shop)), `${t} ${who}`).toBe(false);
        if (s) await as(k.db, who, (tx) => tx.query(`update public.${t} set shop_id = $1 where shop_id = $2`, [thief.shop, victim.shop])).catch(() => undefined);
      }
    }
    expect(read).toBeGreaterThan(20);
    expect(await k.picture(victim.shop)).toEqual(before);
  });
});

describe('functions', () => {
  it('all that run with the owner’s rights fix their search_path, and API roles can create nothing in those schemas', async () => {
    const bad = await k.db.query(`select p.oid::regprocedure::text as f, p.proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'app') and p.prosecdef and coalesce(array_to_string(p.proconfig, ' '), '') not like '%search_path=%'`);
    expect(bad.rows).toEqual([]);
    const create = await k.db.query(`select r from (values ('anon'), ('authenticated')) x(r)
      where has_schema_privilege(r, 'public', 'create') or has_schema_privilege(r, 'app', 'create')`);
    expect(create.rows).toEqual([]);
  });

  it('every function open to a signed-in user, called by a stranger with the victim’s ids, gives and changes nothing', async () => {
    const before = await k.picture(victim.shop);
    const fns = (await k.db.query<{ name: string; types: string[] }>(`select p.proname as name,
      array(select format_type(t, null) from unnest(p.proargtypes) t) as types from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'execute') order by 1`)).rows;
    const ids = { id: mem, member_id: mem, item_id: item, variant_id: item, shop: victim.shop, shop_id: victim.shop, op: 'save', source: randomUUID(),
      request_id: randomUUID(), points: 5, amount_sen: 5, name: 'x', job: randomUUID() };
    const value = (type: string, i: number): unknown => {
      if (type === 'uuid') return victim.shop;
      if (type === 'jsonb') return JSON.stringify(ids);
      if (type === 'date' || type.startsWith('timestamp')) return i % 2 ? '2030-01-01' : '2020-01-01';
      if (type === 'integer' || type === 'bigint') return 10;
      if (type === 'boolean') return true;
      return mem;
    };
    const leaks: string[] = [];
    let answered = 0;
    for (const f of fns) {
      const sql = `select to_jsonb(x)::text as r from public.${f.name}(${f.types.map((t, i) => `$${i + 1}::${t}`).join(', ')}) x`;
      try {
        const rows = await as(k.db, thief.user, (tx) => tx.query<{ r: string }>(sql, f.types.map(value)));
        answered++;
        if (JSON.stringify(rows.rows).includes('VICTIMDATA')) leaks.push(f.name);
      } catch (e) {
        if ((e as Error).message.includes('VICTIMDATA')) leaks.push(f.name);
      }
    }
    console.log(`M1: ${fns.length} functions tried, ${answered} answered`);
    expect(leaks).toEqual([]);
    expect(await k.picture(victim.shop)).toEqual(before);
  });

  it('a caller who is not signed in may call only the three QR functions', async () => {
    const r = await k.db.query<{ f: string }>(`select p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'app') and has_function_privilege('anon', p.oid, 'execute') order by 1`);
    expect(r.rows.map((x) => x.f)).toEqual(['qr_menu', 'qr_order_status', 'qr_place_order']);
  });
});
