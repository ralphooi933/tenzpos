import { describe, expect, it } from 'vitest';
import { addShop, addUser, anon, body, bo, dev, DEFAULT_SHOP, errorOf, fx, menu, place, randomUUID, rid, rows, rpc, status, world, type Json } from './s5-kit';

const w = world();
const clear = () => w.db.query('delete from qr_attempts');
const gone = { ok: false, error: 'unavailable' };

describe('g1 anonymous caller', () => {
  it('g1-01 anon can execute only the three QR functions, and touch no table, view or sequence', async () => {
    const fns = await rows<{ f: string }>(w, `
      select n.nspname || '.' || p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname not in ('pg_catalog', 'information_schema') and has_schema_privilege('anon', n.oid, 'usage')
        and has_function_privilege('anon', p.oid, 'execute')
        and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
      order by 1`);
    const tables = await rows<{ t: string }>(w, `
      select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname not in ('pg_catalog', 'information_schema') and c.relkind in ('r','v','m','p','f')
        and has_schema_privilege('anon', n.oid, 'usage')
        and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('anon', c.oid, 'insert')
          or has_table_privilege('anon', c.oid, 'update') or has_table_privilege('anon', c.oid, 'delete')
          or has_any_column_privilege('anon', c.oid, 'select'))
      order by 1`);
    console.log('ANON FUNCTIONS', fns.map((r) => r.f).join(' '));
    console.log('ANON TABLES', tables.map((r) => r.t).join(' '));
    // Whatever is granted, RLS must still give anon nothing: read every granted table.
    const leaked: string[] = [];
    for (const { t } of tables) {
      const got = await errorOf(rpc(w, null, `(select count(*)::int from ${t})`));
      if (got.startsWith('ANSWERED') && got !== 'ANSWERED 0') leaked.push(`${t} ${got}`);
    }
    expect(leaked).toEqual([]);
    expect(fns.map((r) => r.f).sort()).toEqual(['auth.jwt', 'auth.uid', 'public.qr_menu', 'public.qr_order_status', 'public.qr_place_order']);
  });

  it('g1-02 wrong, short, long, odd-typed, other-outlet-state tokens all answer unavailable', async () => {
    const t = w.tokens[0]!;
    for (const bad of [null, '', 'a', t.slice(1), `${t} `, `${t}\n`, ` ${t}`, t.toUpperCase(), '%', `${t.slice(0, 31)}_`, 'x'.repeat(20000)]) {
      expect(await anon(w, 'qr_menu($1)', [bad])).toEqual(gone);
      expect(await anon(w, 'qr_order_status($1, $2)', [bad, rid()])).toEqual(gone);
      expect(await place(w, { token: bad, request_id: rid(), lines: [] })).toEqual(gone);
    }
    for (const bad of [null, 1, [t], { t }, true]) expect(await place(w, { token: bad, request_id: rid(), lines: [] })).toEqual(gone);
    // Table, area and outlet switched off each close the code.
    for (const [sql, undo] of [
      [`update dining_tables set active = false where id = '${w.tables[0]}'`, `update dining_tables set active = true where id = '${w.tables[0]}'`],
      [`update floor_areas set active = false`, `update floor_areas set active = true`],
      [`update settings set order_types = '{takeaway}'`, `update settings set order_types = '{takeaway,dine_in}'`],
    ]) {
      await w.db.query(sql!);
      expect(await menu(w)).toEqual(gone);
      expect(await place(w, body(w))).toEqual(gone);
      await w.db.query(undo!);
    }
    expect((await menu(w)).ok).toBe(true);
  });

  it('g1-03 every kind of lapsed shop is closed to the public, and another shop\'s code still works', async () => {
    const lapsed = [
      `plan_status = 'trialing', trial_ends_at = now() - interval '8 days'`,
      `plan_status = 'trialing', trial_ends_at = null`,
      `plan_status = 'past_due', current_period_end = now() - interval '8 days'`,
      `plan_status = 'canceled', current_period_end = now() - interval '8 days'`,
      `plan_status = 'active', current_period_end = null, trial_ends_at = null`,
    ];
    const req = rid();
    expect((await place(w, body(w, { request_id: req }))).ok).toBe(true);
    for (const set of lapsed) {
      await w.db.query(`update shops set ${set} where id = $1`, [DEFAULT_SHOP]);
      expect([set, await menu(w)]).toEqual([set, gone]);
      expect([set, await place(w, body(w))]).toEqual([set, gone]);
      expect([set, await status(w, req)]).toEqual([set, gone]);
    }
  });

  it('g1-04 price, add-on, quantity and variant tampering is refused; nothing is stored', async () => {
    await w.db.exec(`
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, open_price) values ('vo','O','i1','c1','Open',0,0,true);
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values ('vw','W','i1','c1','Kg',100,0,'kg');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, active) values ('vx','X','i1','c1','Gone',100,0,false);
      insert into categories (id, name, active) values ('ch','Hidden',false);
      insert into items (id, name, category_id) values ('ih','Secret','ch');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('vh','H','ih','ch','H',100,0);`);
    const other = await addShop(w.db, 'Rival');
    await w.db.query(`insert into categories (id, shop_id, name) values ('rc', $1, 'R')`, [other]);
    await w.db.query(`insert into items (id, shop_id, name, category_id) values ('ri', $1, 'RS', 'rc')`, [other]);
    await w.db.query(`insert into variants (id, shop_id, sku, item_id, category_id, name, price_sen, cost_sen) values ('rv', $1,'R','ri','rc','O',100,1)`, [other]);
    await w.db.query(`insert into item_addons (id, shop_id, item_id, name, price_sen) values ('rad', $1,'ri','r', 1)`, [other]);
    const cases: unknown[] = [
      ...['v1c', 'vo', 'vw', 'vx', 'vh', 'rv', "v1' or '1'='1", 'V1', 'v1 '].map((v) => [{ variant_id: v, qty: 1 }]),
      ...[0, -1, 1.5, '1', 1e20, 11, null, true, [1], { a: 1 }].map((q) => [{ variant_id: 'v1', qty: q }]),
      [{ variant_id: 'v1' }],
      [{ variant_id: 'v2', qty: 1, addons: ['rad'] }],
      [{ variant_id: 'v2', qty: 1, addons: [{ id: 'ad1', priceSen: -800 }] }],
      [{ variant_id: 'v2', qty: 1, addons: 'ad1' }],
      [{ variant_id: 'v1', qty: 1, addons: ['ad1'] }],
      [{ variant_id: ['v1'], qty: 1 }],
      [{ variant_id: 'v1', qty: 1, price_sen: 1 }],
      [{ variant_id: 'v1', qty: 1, weight_g: 1 }],
      [{ variant_id: 'v1', qty: 1, open_price_sen: 1 }],
    ];
    for (const lines of cases) {
      await clear();
      const r = await place(w, body(w, {}, lines));
      expect([JSON.stringify(lines), r.ok]).toEqual([JSON.stringify(lines), false]);
    }
    for (const over of [{ total_sen: 1 }, { shop_id: other }, { table_id: w.tables[1] }, { outlet_id: 'x' }, { status: 'accepted' }, { sst_sen: 0 }]) {
      await clear();
      expect((await place(w, body(w, over))).ok).toBe(false);
    }
    for (const exp of [0, 1, -450, 449, '450', null, 450.5]) {
      await clear();
      expect([exp, (await place(w, body(w, { expected_total_sen: exp as number }))).error]).toEqual([exp, 'prices_changed']);
    }
    expect((await rows(w, 'select 1 from qr_orders')).length).toBe(0);
  });

  it('g1-05 oversize and odd input never raises and never stores control characters', async () => {
    const odd = 'A\u0007\u001b@\u009b\u2028\u202e\u2066B\ud83d\ude00';
    const r = await place(w, body(w, { customer_name: odd }, [{ variant_id: 'v1', qty: 1, remark: odd + '\r\nCUT' }]));
    expect(r.ok).toBe(true);
    const o = (await rows(w, 'select customer_name, lines from qr_orders'))[0];
    const text = o.customer_name + o.lines[0].note;
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/);
    await clear();
    expect((await place(w, body(w, { customer_name: 'x'.repeat(31) }))).ok).toBe(false);
    expect((await place(w, body(w, {}, [{ variant_id: 'v1', qty: 1, remark: 'x'.repeat(101) }]))).ok).toBe(false);
    expect((await place(w, body(w, { junk: 'x'.repeat(40000) }))).ok).toBe(false);
    let deep: unknown = 'x';
    for (let i = 0; i < 3000; i++) deep = [deep];
    const answers: string[] = [];
    for (const p of [body(w, {}, deep), body(w, { customer_name: deep as string }), body(w, {}, [{ variant_id: 'v1', qty: 1, addons: [deep] }]),
      body(w, {}, Array(20000).fill(0)), [], 'x', 1, null, {}, body(w, {}, [null]), body(w, {}, [[]]), body(w, {}, {}),
      body(w, { request_id: 'x'.repeat(65) }), body(w, { request_id: 'short' }), body(w, { request_id: `${'a'.repeat(20)}\n` })]) {
      await clear();
      const got = await errorOf(place(w, p));
      if (!got.includes('"ok":false')) answers.push(got.slice(0, 150));
    }
    expect(answers).toEqual([]);
  });

  it('g1-06 invisible and direction characters outside the stripped ranges', async () => {
    const chars = ['\u061c', '\u180e', '\u2060', '\u2063', '\u{e0041}'];
    const r = await place(w, body(w, { customer_name: `a${chars.join('')}b` }));
    expect(r.ok).toBe(true);
    const o = (await rows(w, 'select customer_name from qr_orders'))[0];
    expect([...o.customer_name].map((c: string) => c.codePointAt(0)!.toString(16))).toEqual(['61', '20', '62']);
  });

  it('g1-07 a NUL byte or a lone surrogate is refused by the database without telling a real token from a wrong one', async () => {
    for (const bad of ['{"token":"TOKEN","request_id":"aaaaaaaaaaaaaaaaaa","lines":[],"customer_name":"\\u0000"}',
      '{"token":"TOKEN","request_id":"aaaaaaaaaaaaaaaaaa","lines":[],"customer_name":"\\ud800"}']) {
      const real = await errorOf(anon(w, 'qr_place_order($1::jsonb)', [bad.replace('TOKEN', w.tokens[0]!)]));
      const fake = await errorOf(anon(w, 'qr_place_order($1::jsonb)', [bad.replace('TOKEN', 'f'.repeat(32))]));
      expect(real).toBe(fake);
    }
    const a = await errorOf(anon(w, 'qr_menu($1)', ['a\u0000']));
    const b = await errorOf(anon(w, 'qr_order_status($1, $2)', [w.tokens[0]!, 'a\u0000']));
    console.log('NUL', a, '|', b);
  });

  it('g1-08 the rate limit holds at 6 per code and 30 per table, also for refused attempts', async () => {
    const out: string[] = [];
    for (let i = 0; i < 10; i++) out.push((await place(w, body(w, {}, [{ variant_id: 'nope', qty: 1 }]))).error);
    expect(out.filter((e) => e === 'item_unavailable')).toHaveLength(6);
    expect(out.slice(6)).toEqual(['too_many', 'too_many', 'too_many', 'too_many']);
    // The table stops at 30 an hour; replacing its code, which is how staff clear abuse, starts afresh.
    await rows(w, `insert into qr_attempts (shop_id, table_id, token_hash, at)
      select shop_id, table_id, 'x', now() - interval '10 minutes' from qr_tables, generate_series(1, 24) where table_id = $1`, [w.tables[0]]);
    expect((await place(w, body(w))).error).toBe('too_many');
    await bo(w, 'bo_qr_table', { table_id: w.tables[0], action: 'replace' });
    const tok = (await rows(w, 'select token from qr_tables where table_id = $1', [w.tables[0]]))[0].token;
    expect((await place(w, body(w, { token: tok }, [{ variant_id: 'nope', qty: 1 }]))).error).toBe('item_unavailable');
    expect((await place(w, body(w, { token: w.tokens[1]! }))).ok).toBe(true);
  });

  it('g1-09 no more than max_pending wait at a table; a retry is free; a reused request id with other contents is refused', async () => {
    const req = rid();
    const first = await place(w, body(w, { request_id: req }));
    expect(first.ok).toBe(true);
    for (const p of [body(w, { request_id: req }, [{ variant_id: 'v1', qty: 2 }]), body(w, { request_id: req, customer_name: 'z' }),
      body(w, { request_id: req }, [{ variant_id: 'v1', qty: 1, remark: 'z' }]), body(w, { request_id: req, extra: 1 })]) {
      expect(await place(w, p)).toEqual({ ok: false, error: 'request_reused' });
    }
    for (let i = 0; i < 20; i++) expect((await place(w, body(w, { request_id: req, expected_total_sen: i }))).order).toEqual(first.order);
    expect((await place(w, body(w))).ok).toBe(true);
    expect((await place(w, body(w))).ok).toBe(true);
    expect((await place(w, body(w))).error).toBe('too_many_waiting');
    expect((await rows(w, 'select 1 from qr_orders')).length).toBe(3);
    // The same request id at another table is that table's own order.
    expect((await place(w, body(w, { token: w.tokens[1]!, request_id: req }))).ok).toBe(true);
    expect((await status(w, req, w.tokens[2]!)).error).toBe('not_found');
    for (const r of [null, '', '%', `${req.slice(0, -1)}_`, "' or true --"]) expect((await status(w, r)).error).toBe('not_found');
    expect(JSON.stringify(await status(w, req))).not.toContain(DEFAULT_SHOP);
  });

  it('g1-10 an accepted order keeps the price it was quoted and only a counter tablet of that shop and outlet can decide it', async () => {
    const r = await place(w, body(w, {}, [{ variant_id: 'v2', qty: 2, addons: ['ad1'] }]));
    expect(r.order.totalSen).toBe(1900);
    const id = (await rows(w, 'select id from qr_orders'))[0].id;
    for (const u of [w.kds, w.owner]) expect(await errorOf(dev(w, 'qr_decide', { id, accept: true }, u))).toMatch(/not a device/);
    const other = await addShop(w.db, 'Rival');
    const rival = await addUser(w.db, 'device', 'T1', other);
    expect(await errorOf(dev(w, 'qr_decide', { id, accept: true }, rival))).toMatch(/unknown order|sync_suspended|rejected/);
    await w.db.query('update variants set price_sen = 9999');
    await dev(w, 'qr_decide', { id, accept: true, staff_id: 'stf1' });
    await dev(w, 'qr_decide', { id, accept: true, staff_id: 'stf1' }, w.t2);
    await dev(w, 'qr_decide', { id, accept: false, reason: 'no', staff_id: 'stf1' }, w.t2);
    const lines = await rows(w, 'select qty, unit_price_sen from open_order_lines');
    expect(lines).toEqual([{ qty: 2, unit_price_sen: 950 }]);
    expect((await rows(w, 'select status from qr_orders'))[0].status).toBe('accepted');
  });
});
void fx; void randomUUID; void (0 as unknown as Json);
