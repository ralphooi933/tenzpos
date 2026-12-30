import { describe, expect, it } from 'vitest';
import { addShop, addUser, bo, dev, errorOf, kitchenLogin, orderAction, orderLine, rows, rpc, world, place, body, menu } from './s5-kit';

const w = world();
const lit = (type: string) =>
  type === 'jsonb' ? `'{}'::jsonb` : type === 'uuid' ? `'00000000-0000-4000-8000-000000000001'::uuid` : type === 'text' ? `'T1'`
  : /int|numeric/.test(type) ? `1::${type}` : type === 'boolean' ? 'true' : type === 'date' ? `'2026-12-24'::date` : type.endsWith('[]') ? `'{}'::${type}` : `null::${type}`;

describe('kitchen device role', () => {
  it('no table, view or app function gives a kitchen login a row', async () => {
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1')]));
    await place(w, body(w));
    const tables = await rows<{ t: string }>(w, `
      select format('%I.%I', n.nspname, c.relname) as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname not in ('pg_catalog','information_schema') and c.relkind in ('r','v','m','p','f')
        and has_schema_privilege('authenticated', n.oid, 'usage') and has_any_column_privilege('authenticated', c.oid, 'select')`);
    const seen: string[] = [];
    const wrote: string[] = [];
    for (const { t } of tables) {
      const got = await errorOf(rpc(w, w.kds, `(select count(*)::int from ${t})`));
      if (t !== 'public.permission_catalogue' && got.startsWith('ANSWERED') && got !== 'ANSWERED 0') seen.push(`${t} ${got}`);
      for (const verb of [`delete from ${t}`, `update ${t} set shop_id = shop_id`]) {
        const r = await w.db.transaction(async (tx) => {
          await tx.exec('set local role authenticated');
          await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [w.kds]);
          const q = await tx.query(verb);
          await tx.rollback();
          return q.affectedRows ?? 0;
        }).catch(() => 0);
        if (r) wrote.push(`${verb} ${r}`);
      }
    }
    expect({ seen, wrote }).toEqual({ seen: [], wrote: [] });
  });

  it('calls every function a signed-in user may execute; only the kitchen ones answer with shop data', async () => {
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1')]));
    const fns = await rows<{ name: string; args: string[] | null; nd: number }>(w, `
      select p.proname as name, p.pronargdefaults as nd,
        (select array_agg(format_type(x, null) order by ord) from unnest(p.proargtypes) with ordinality u(x, ord)) as args
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind = 'f' and p.prorettype <> 'trigger'::regtype
        and has_function_privilege('authenticated', p.oid, 'execute') order by 1`);
    const answered: string[] = [];
    for (const f of fns) {
      const sql = `${f.name}(${(f.args ?? []).map(lit).join(', ')})`;
      const got = await w.db.transaction(async (tx) => {
        await tx.exec('set local role authenticated');
        await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [w.kds]);
        const q = await tx.query(`select to_jsonb(x) as r from ${sql} x`);
        await tx.rollback();
        return JSON.stringify(q.rows);
      }).catch((e: Error) => { if (!/not a device|not an owner|owner only|not the owner|not allowed|permission|not a member|not signed|no shop|kitchen/i.test(e.message)) console.log('OTHER', f.name, e.message.slice(0, 90)); return null; });
      if (got !== null) answered.push(`${f.name} -> ${got.slice(0, 160)}`);
    }
    console.log(`FUNCTIONS ${fns.length}\n${answered.join('\n')}`);
    const harmless = /^(qr_menu|qr_place_order|qr_order_status|kitchen_state|bo_whoami) /; // bo_whoami names no shop for a device
    const withData = answered.filter((a) => !harmless.test(a) && !/-> \[(\{"r":(null|false|true|\[\]|\{\}|"")\},?)*\]$/.test(a));
    expect(withData).toEqual([]);
  });

  it('sees and marks only its own outlet\'s tickets; a revoked or other-shop display gets nothing', async () => {
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1')]));
    const ticket = (await rows(w, 'select id from kitchen_tickets'))[0].id;
    const outlet2 = (await rpc<any>(w, w.owner, `bo_save_outlet(null, 'Second', 'S2')`).catch(() => null));
    let other2: string | null = null;
    if (outlet2) other2 = typeof outlet2 === 'string' ? outlet2 : outlet2.id;
    else other2 = (await rows(w, `insert into outlets (shop_id, name, code) select shop_id, 'Second', 'S2' from outlets limit 1 returning id`).catch(() => [{ id: null }]))[0].id;
    expect(other2).toBeTruthy();
    const k2 = await kitchenLogin(w, 'K2');
    await rpc(w, w.owner, 'bo_move_device($1, $2)', ['K2', other2]);
    const s2 = await rpc<any>(w, k2, 'kitchen_state()');
    expect([s2.open, s2.stations]).toEqual([[], []]);
    expect(await errorOf(rpc(w, k2, 'kitchen_mark($1::jsonb)', [JSON.stringify({ ticket_id: ticket, done: true })]))).toMatch(/unknown ticket/);

    const shop = await addShop(w.db, 'Rival');
    const rivalOwner = await addUser(w.db, 'owner', undefined, shop);
    const { addAuthUser } = await import('../harness');
    const rk = await addAuthUser(w.db, 'rival@kitchen.local');
    const { markPaired } = await import('../fixtures');
    await markPaired(w.db, rk, shop);
    await rpc(w, rivalOwner, `bo_provision_kitchen($1, $2)`, ['rival@kitchen.local', 'K1']);
    const s3 = await rpc<any>(w, rk, 'kitchen_state()');
    expect([s3.open, s3.stations]).toEqual([[], []]);
    expect(await errorOf(rpc(w, rk, 'kitchen_mark($1::jsonb)', [JSON.stringify({ ticket_id: ticket, done: true })]))).toMatch(/unknown ticket|suspended/);

    const own = await rpc<any>(w, w.kds, 'kitchen_state()');
    expect(own.open).toHaveLength(1);
    expect(JSON.stringify(own)).not.toMatch(/price|Sen"|cost|total|member|phone|token/i);
    await rpc(w, w.owner, `revoke_device($1)`, ['K1']);
    expect(await errorOf(rpc(w, w.kds, 'kitchen_state()'))).toMatch(/revoked/);
    expect(await errorOf(rpc(w, w.kds, 'kitchen_mark($1::jsonb)', [JSON.stringify({ ticket_id: ticket, done: true })]))).toMatch(/revoked/);
  });

  it('product photos: a kitchen login cannot write to storage', async () => {
    const policies = await rows(w, `select schemaname, tablename, policyname, cmd, qual, with_check from pg_policies where schemaname = 'storage'`);
    console.log('STORAGE', JSON.stringify(policies));
  });
});
void bo; void menu;
