import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { priceCart, type PricingContext } from '../../src/domain';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { resetReceipts, shift, type Json } from './fixtures';

/* Stage 5d: QR table ordering. The security tests come first. */
let db: PGlite;
let owner: string;
let t1: string;
let outlet: string;
let area: string;
let tables: string[];
let tokens: string[];
const server = sharedServer({ supabaseDefaults: true });
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const bo = (fn: string, p: Json) => fx.push(db, owner, fn, p);
const dev = (fn: string, p: Json) => fx.push(db, t1, fn, p);

interface Reply { ok: boolean; error?: string; [k: string]: any }
/** As a member of the public: no session at all. */
const anon = <T = Reply>(sql: string, params: unknown[] = []) =>
  as(db, null, async (tx) => (await tx.query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r);
const menu = (token = tokens[0]!) => anon('qr_menu($1)', [token]);
const status = (requestId: string, token = tokens[0]!) => anon('qr_order_status($1, $2)', [token, requestId]);
const rid = () => `req-${randomUUID()}`;
const body = (over: Json = {}, lines: Json[] = [{ variant_id: 'v1', qty: 2 }]): Json => ({ token: tokens[0]!, request_id: rid(), lines, ...over });
const place = (p: Json) => anon('qr_place_order($1::jsonb)', [JSON.stringify(p)]);
const save = (over: Json = {}) =>
  bo('bo_qr_save_settings', { enabled: true, auto_accept: false, max_lines: 5, max_qty: 10, max_pending: 3, ...over });
const overview = () => bo('bo_qr_overview', { outlet_id: outlet }) as Promise<any>;
const clearAttempts = () => db.query('delete from qr_attempts');

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await dev('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await db.query(`insert into settings (id, business_name, order_types) values ('settings', 'Kopi Corner', '{takeaway,dine_in}')`);
  await db.exec(`
    insert into items (id, name, category_id, description) values ('i2', 'Coffee', 'c1', 'Hot and strong');
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'COF', 'i2', 'c1', 'Cup', 800, 313);
    insert into item_addons (id, item_id, name, price_sen) values ('ad1', 'i2', 'Oat milk', 150);
    insert into item_addons (id, item_id, name, price_sen, active) values ('ad-off', 'i2', 'Gold leaf', 9999, false);`);
  outlet = (await one<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [DEFAULT_SHOP])).id;
  area = (await bo('bo_save_floor_area', { outlet_id: outlet, name: 'Inside' })).id as string;
  tables = [];
  for (const name of ['1', '2']) tables.push((await bo('bo_save_table', { area_id: area, name })).id as string);
  await save();
  const o = await overview();
  tokens = o.tables.map((t: Json) => t.token as string);
});

describe('who can order, and what they can see', () => {
  it('gives every table its own random 128-bit code and shows no id of the shop or table', async () => {
    expect(tokens).toHaveLength(2);
    for (const t of tokens) expect(t).toMatch(/^[0-9a-f]{32}$/);
    expect(tokens[0]).not.toBe(tokens[1]);
    const m = await menu();
    expect(m).toMatchObject({ ok: true, shopName: 'Kopi Corner', tableName: '1' });
    const text = JSON.stringify(m);
    for (const secret of [DEFAULT_SHOP, outlet, tables[0]!, area, 'cost', 'LOAF-1', '313', 'sku', 'clearance', 'Gold leaf']) {
      expect(text).not.toContain(secret);
    }
    expect(m.categories[0].items.map((i: Json) => i.name)).toEqual(['Coffee', 'Loaf']);
    expect(m.categories[0].items[0]).toMatchObject({ description: 'Hot and strong', addons: [{ id: 'ad1', name: 'Oat milk', priceSen: 150 }] });
  });

  it('answers the same "unavailable" to a guessed, short, replaced or switched-off code', async () => {
    const gone = { ok: false, error: 'unavailable' };
    for (const t of ['', 'abc', tokens[0]!.slice(0, 31), 'f'.repeat(32), `${tokens[0]!}0`, tokens[0]!.toUpperCase(), "' or 1=1 --"]) {
      expect(await menu(t)).toEqual(gone);
      expect(await place(body({ token: t }))).toEqual(gone);
      expect(await status(rid(), t)).toEqual(gone);
    }
    const old = tokens[0]!;
    await bo('bo_qr_table', { table_id: tables[0]!, action: 'replace' });
    expect(await menu(old)).toEqual(gone);
    expect(await place(body({ token: old }))).toEqual(gone);
    const now = (await overview()).tables[0].token;
    expect((await menu(now)).ok).toBe(true);
    await bo('bo_qr_table', { table_id: tables[0]!, action: 'disable' });
    expect(await menu(now)).toEqual(gone);
    expect((await menu(tokens[1]!)).ok).toBe(true);
    await save({ enabled: false });
    expect(await menu(tokens[1]!)).toEqual(gone);
  });

  it('starts the hourly count afresh when a table gets a new code', async () => {
    const tries = async (token: string) => (await place(body({ token }, [{ variant_id: 'nope', qty: 1 }]))).error;
    await db.query(`insert into qr_attempts (shop_id, table_id, token_hash) select shop_id, table_id, 'x' from qr_tables, generate_series(1, 30)
      where table_id = $1`, [tables[0]!]);
    expect(await tries(tokens[0]!)).toBe('too_many');
    await bo('bo_qr_table', { table_id: tables[0]!, action: 'replace' });
    expect(await tries((await overview()).tables[0].token)).toBe('item_unavailable');
  });

  it('is off until switched on, and needs dine in', async () => {
    await db.query('delete from qr_settings');
    expect(await menu()).toEqual({ ok: false, error: 'unavailable' });
    await db.query(`update settings set order_types = '{takeaway}'`);
    await expect(save()).rejects.toThrow('dine in is off');
    await save({ enabled: false });
  });

  it('keeps one shop out of another: its code shows and takes only its own things', async () => {
    const other = await addShop(db, 'Rival');
    const rivalOwner = await addUser(db, 'owner', undefined, other);
    await db.query(`insert into settings (id, shop_id, business_name, order_types) values ('settings', $1, 'Rival', '{dine_in}')`, [other]);
    await db.query(`insert into categories (id, shop_id, name) values ('rc', $1, 'Rival food')`, [other]);
    await db.query(`insert into items (id, shop_id, name, category_id) values ('ri', $1, 'Secret', 'rc')`, [other]);
    await db.query(`insert into variants (id, shop_id, sku, item_id, category_id, name, price_sen, cost_sen) values ('rv', $1, 'R', 'ri', 'rc', 'One', 100, 1)`, [other]);
    const o2 = (await one<{ id: string }>(`select id from outlets where shop_id = $1`, [other])).id;
    const a2 = (await fx.push(db, rivalOwner, 'bo_save_floor_area', { outlet_id: o2, name: 'R' })).id;
    await fx.push(db, rivalOwner, 'bo_save_table', { area_id: a2, name: '9' });
    await fx.push(db, rivalOwner, 'bo_qr_save_settings', { enabled: true, auto_accept: false, max_lines: 5, max_qty: 5, max_pending: 3 });
    const rival = ((await fx.push(db, rivalOwner, 'bo_qr_overview', { outlet_id: o2 })) as any).tables[0].token as string;

    expect(JSON.stringify(await menu(rival))).not.toContain('Loaf');
    expect(JSON.stringify(await menu())).not.toContain('Secret');
    expect(await place(body({}, [{ variant_id: 'rv', qty: 1 }]))).toEqual({ ok: false, error: 'item_unavailable' });
    expect(await place(body({ token: rival }, [{ variant_id: 'v1', qty: 1 }]))).toEqual({ ok: false, error: 'item_unavailable' });
    const req = rid();
    expect((await place(body({ request_id: req }))).ok).toBe(true);
    expect(await status(req, rival)).toEqual({ ok: false, error: 'not_found' });
    expect(await status(req, tokens[1]!)).toEqual({ ok: false, error: 'not_found' });
    // The other shop's owner can neither replace this table's code nor see its orders.
    await expect(fx.push(db, rivalOwner, 'bo_qr_table', { table_id: tables[0]!, action: 'replace' })).rejects.toThrow('unknown table');
    await expect(fx.push(db, rivalOwner, 'bo_qr_overview', { outlet_id: outlet })).rejects.toThrow('unknown outlet');
  });

  it('refuses hidden, clearance, open-price, weighed and sold-out things, and add-ons that are not the item\'s', async () => {
    const bad = (lines: Json[]) => place(body({}, lines));
    await db.exec(`
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, open_price) values ('vo', 'O', 'i1', 'c1', 'Open', 0, 0, true);
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values ('vw', 'W', 'i1', 'c1', 'Kg', 100, 0, 'kg');`);
    for (const v of ['v1c', 'vo', 'vw', 'nope']) expect(await bad([{ variant_id: v, qty: 1 }])).toEqual({ ok: false, error: 'item_unavailable' });
    await clearAttempts();
    expect(await bad([{ variant_id: 'v1', qty: 1, addons: ['ad1'] }])).toEqual({ ok: false, error: 'item_unavailable' });
    expect(await bad([{ variant_id: 'v2', qty: 1, addons: ['ad-off'] }])).toEqual({ ok: false, error: 'item_unavailable' });
    expect(await bad([{ variant_id: 'v2', qty: 1, addons: ['ad1', 'ad1'] }])).toEqual({ ok: false, error: 'bad_request' });
    await db.query(`update items set active = false where id = 'i2'`);
    expect(await bad([{ variant_id: 'v2', qty: 1 }])).toEqual({ ok: false, error: 'item_unavailable' });
    await clearAttempts();
    await bo('bo_qr_sold_out', { outlet_id: outlet, variant_id: 'v1', sold_out: true });
    expect((await menu()).categories[0].items[0].variants[0].soldOut).toBe(true);
    expect(await bad([{ variant_id: 'v1', qty: 1 }])).toEqual({ ok: false, error: 'sold_out' });
    await bo('bo_qr_sold_out', { outlet_id: outlet, variant_id: 'v1', sold_out: false });
    expect((await bad([{ variant_id: 'v1', qty: 1 }])).ok).toBe(true);
  });

  it('sets every price itself: a price sent by the customer is refused', async () => {
    for (const over of [{ price_sen: 1 }, { total_sen: 1 }, { shop_id: DEFAULT_SHOP }]) {
      expect(await place(body(over))).toEqual({ ok: false, error: 'bad_request' });
    }
    expect(await place(body({}, [{ variant_id: 'v1', qty: 1, unit_price_sen: 1 }]))).toEqual({ ok: false, error: 'bad_request' });
    expect(await place(body({ expected_total_sen: 1 }))).toEqual({ ok: false, error: 'prices_changed' });
    await clearAttempts();
    const r = await place(body({ expected_total_sen: 900 }));
    expect(r.order).toMatchObject({ status: 'pending', totalSen: 900 });
  });

  it('refuses oversize and malformed input without erroring', async () => {
    const line = { variant_id: 'v1', qty: 1 };
    const cases: Array<[Json | unknown, string]> = [
      [body({}, Array(6).fill(line)), 'too_many_lines'],
      [body({}, []), 'too_many_lines'],
      [body({}, [{ ...line, qty: 11 }]), 'bad_quantity'],
      [body({}, [{ ...line, qty: 0 }]), 'bad_quantity'],
      [body({}, [{ ...line, qty: -3 }]), 'bad_quantity'],
      [body({}, [{ ...line, qty: 1.5 }]), 'bad_quantity'],
      [body({}, [{ ...line, qty: 1e30 }]), 'bad_quantity'],
      [body({}, [{ ...line, qty: '2' }]), 'bad_quantity'],
      [body({}, [{ ...line, remark: 'x'.repeat(101) }]), 'bad_request'],
      [body({ customer_name: 'x'.repeat(31) }), 'bad_request'],
      [body({ customer_name: { a: 1 } }), 'bad_request'],
      [body({}, [7 as unknown as Json]), 'bad_request'],
      [body({}, [{ ...line, addons: 'ad1' }]), 'bad_request'],
      [body({}, [{ ...line, addons: Array(21).fill('a') }]), 'bad_request'],
      [body({ lines: { a: 1 } }), 'bad_request'],
      [body({ request_id: 'short' }), 'bad_request'],
      [body({ junk: 'y'.repeat(40_000) }), 'bad_request'],
    ];
    for (const [p, error] of cases) {
      await clearAttempts();
      expect(await place(p as Json), JSON.stringify(p).slice(0, 100)).toEqual({ ok: false, error });
    }
    expect((await one<{ n: number }>('select count(*)::int as n from qr_orders')).n).toBe(0);
  });

  it('keeps remarks and names plain text: no control bytes reach a printer', async () => {
    const r = await place(body({ customer_name: 'Al\u001b@i\n' }, [{ variant_id: 'v1', qty: 1, remark: 'no\u001dV\u0007 sugar‮' }]));
    expect(r.ok).toBe(true);
    const row = await one<{ customer_name: string; note: string }>(`select customer_name, lines -> 0 ->> 'note' as note from qr_orders`);
    expect(row).toEqual({ customer_name: 'Al @i', note: 'no V sugar' });
  });

  it('limits waiting orders per table and the rate of attempts per code and per table', async () => {
    for (let i = 0; i < 3; i++) expect((await place(body())).ok).toBe(true);
    expect(await place(body())).toEqual({ ok: false, error: 'too_many_waiting' });
    // Refused attempts count too: the sixth is the last one looked at.
    for (let i = 0; i < 2; i++) expect((await place(body())).error).toBe('too_many_waiting');
    expect(await place(body())).toEqual({ ok: false, error: 'too_many' });
    expect((await one<{ n: number }>('select count(*)::int as n from qr_attempts')).n).toBe(6);
    // The other table is not affected.
    expect((await place(body({ token: tokens[1]! }))).ok).toBe(true);
    // The table's hourly limit counts attempts whatever code made them.
    await db.query(`insert into qr_attempts (shop_id, table_id, token_hash, at) select $1, $2, 'x', now() - interval '10 minutes' from generate_series(1, 24)`, [DEFAULT_SHOP, tables[0]!]);
    expect((await one<{ n: number }>('select count(*)::int as n from qr_attempts where table_id = $1', [tables[0]!])).n).toBe(30);
  });

  it('says only "unavailable" for a lapsed shop, and writes nothing', async () => {
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`, [DEFAULT_SHOP]);
    expect(await menu()).toEqual({ ok: false, error: 'unavailable' });
    expect(await place(body())).toEqual({ ok: false, error: 'unavailable' });
    expect(await status(rid())).toEqual({ ok: false, error: 'unavailable' });
    expect((await one<{ n: number }>('select count(*)::int as n from qr_attempts')).n).toBe(0);
    // The back office can still read its codes, but changes nothing.
    expect((await overview()).tables).toHaveLength(2);
    await expect(bo('bo_qr_table', { table_id: tables[0]!, action: 'replace' })).rejects.toThrow('shop_read_only');
  });

  it('returns the same order for a repeated submit, and refuses the request id with other contents', async () => {
    const p = body();
    const first = await place(p);
    expect(await place(p)).toEqual(first);
    for (let i = 0; i < 10; i++) await place(p);
    expect((await one<{ n: number }>('select count(*)::int as n from qr_orders')).n).toBe(1);
    expect((await one<{ n: number }>('select count(*)::int as n from qr_attempts')).n).toBe(1);
    expect(await place({ ...p, lines: [{ variant_id: 'v1', qty: 3 }] })).toEqual({ ok: false, error: 'request_reused' });
  });

  it('lets anon run nothing else and read no table', async () => {
    for (const sql of ['sync_floor()', 'sync_qr_orders()', `qr_decide('{}'::jsonb)`, `bo_qr_overview('{}'::jsonb)`, 'bo_whoami()']) {
      await expect(anon(sql)).rejects.toThrow(/permission denied/);
    }
    const names = (await db.query<{ t: string }>(`select tablename as t from pg_tables where schemaname = 'public'`)).rows.map((r) => r.t);
    expect(names).toContain('qr_tables');
    for (const t of names) {
      const rows = await as(db, null, (tx) => tx.query(`select * from public.${t} limit 1`)).then((r) => r.rows.length, () => 0);
      expect(rows, t).toBe(0);
    }
    for (const t of ['qr_tables', 'qr_orders', 'qr_settings', 'qr_sold_out', 'qr_attempts']) {
      await expect(as(db, owner, (tx) => tx.query(`select * from ${t}`))).rejects.toThrow(/permission denied/);
    }
  });
});

describe('totals', () => {
  it('are the tablet\'s totals for the same lines, to the sen', async () => {
    await db.query(`update settings set sst_enabled = true, sst_rate_bp = 600, service_charge_bp = 1000, service_charge_order_types = '{dine_in}', sst_on_service_charge = true`);
    await db.query(`update variants set price_sen = 333 where id = 'v1'`);
    await db.query(`update items set sst_applicable = false where id = 'i1'`);
    const lines = [{ variant_id: 'v1', qty: 7 }, { variant_id: 'v2', qty: 3, addons: ['ad1'] }, { variant_id: 'v2', qty: 1 }];
    const r = await place(body({}, lines));
    const ctx: PricingContext = {
      variants: {
        v1: { id: 'v1', itemId: 'i1', categoryId: 'c1', name: 'Whole', sku: 'a', priceSen: 333, costSen: 0, active: true, isClearance: false, lowStockThreshold: 0 },
        v2: { id: 'v2', itemId: 'i2', categoryId: 'c1', name: 'Cup', sku: 'b', priceSen: 800, costSen: 0, active: true, isClearance: false, lowStockThreshold: 0 },
      },
      promotions: [], campaigns: [], vouchers: [], now: new Date(), sst: { enabled: true, rateBp: 600 }, nonSstItemIds: ['i1'],
      serviceCharge: { rateBp: 1000, orderTypes: ['dine_in'], sstOnCharge: true },
    } as unknown as PricingContext;
    const priced = priceCart({
      lines: [
        { lineId: '1', variantId: 'v1', qty: 7, manualDiscount: null },
        { lineId: '2', variantId: 'v2', qty: 3, manualDiscount: null, addons: [{ addonId: 'ad1', name: 'Oat milk', priceSen: 150 }] },
        { lineId: '3', variantId: 'v2', qty: 1, manualDiscount: null },
      ],
      cartManualDiscount: null, voucherCode: null, paymentMethod: 'card', orderType: 'dine_in',
    }, ctx);
    expect(priced.errors).toEqual([]);
    expect(r.order).toMatchObject({
      subtotalSen: priced.subtotalSen, serviceChargeSen: priced.serviceChargeSen, sstSen: priced.sstSen, totalSen: priced.totalSen,
    });
  });
});

describe('staff', () => {
  const pending = () => as(db, t1, async (tx) => (await tx.query<{ r: any }>('select sync_qr_orders() as r')).rows[0]!.r);
  const decide = (id: string, accept: boolean, over: Json = {}) => dev('qr_decide', { id, accept, staff_id: 'stf1', ...over });

  it('get pending orders through the pull, and accepting puts the round on the table', async () => {
    const req = rid();
    await place(body({ request_id: req, customer_name: 'Ali' }, [{ variant_id: 'v2', qty: 2, addons: ['ad1'], remark: 'hot' }]));
    const pulled = await as(db, t1, async (tx) => (await tx.query<{ r: any }>('select sync_pull(0, 500) as r')).rows[0]!.r);
    expect(pulled.qr).toMatchObject({ enabled: true, autoAccept: false, orders: [{ tableName: '1', customerName: 'Ali', totalSen: 1900 }] });
    const id = (await pending()).orders[0].id as string;
    // The price was fixed when the customer sent it.
    await db.query(`update variants set price_sen = 999 where id = 'v2'`);
    expect(await decide(id, true)).toEqual({ status: 'accepted' });
    expect(await decide(id, true)).toEqual({ status: 'accepted' });
    expect(await decide(id, false, { reason: 'late' })).toEqual({ status: 'accepted' });
    const lines = (await db.query(`select variant_id, qty, unit_price_sen, note, staff_id, device_id from open_order_lines`)).rows;
    expect(lines).toEqual([{ variant_id: 'v2', qty: 2, unit_price_sen: 950, note: 'hot', staff_id: 'stf1', device_id: 'T1' }]);
    expect((await one<{ table_id: string; status: string }>('select table_id, status from open_orders'))).toEqual({ table_id: tables[0], status: 'open' });
    expect((await status(req)).order.status).toBe('accepted');
    expect((await pending()).orders).toEqual([]);
    expect((await one<{ n: number }>(`select count(*)::int as n from audit_log where action = 'qr.accept'`)).n).toBe(1);
  });

  it('cannot be decided with a made-up or empty staff id', async () => {
    await place(body());
    const id = (await pending()).orders[0].id as string;
    for (const staff_id of ['ghost', '']) {
      await expect(decide(id, true, { staff_id })).rejects.toThrow('no permission (sell)');
      await expect(decide(id, false, { staff_id, reason: 'no' })).rejects.toThrow('no permission (sell)');
    }
    expect((await one<{ n: number }>('select count(*)::int as n from open_orders')).n).toBe(0);
  });

  it('lets a tablet with nobody signed in accept when the shop accepts by itself, and nothing else', async () => {
    await save({ auto_accept: true });
    await place(body());
    await place(body());
    const [a, b] = (await pending()).orders as Array<{ id: string }>;
    await expect(decide(a!.id, false, { staff_id: '', reason: 'no' })).rejects.toThrow('no permission (sell)');
    await expect(decide(a!.id, true, { staff_id: 'ghost' })).rejects.toThrow('no permission (sell)');
    expect(await decide(a!.id, true, { staff_id: '' })).toEqual({ status: 'accepted' });
    expect(await decide(b!.id, true, { staff_id: '' })).toEqual({ status: 'accepted' });
    // The allowance ends with the accept: the same tablet's own round still needs a staff member.
    await expect(dev('sync_push_order', {
      action_id: randomUUID(), order: { id: 'o9', device_id: 'T1', table_id: tables[1], opened_by: '', created_at: fx.T0 },
      lines: [{ id: 'l9', device_id: 'T1', variant_id: 'v1', item_name: 'Loaf', variant_name: 'Whole', qty: 1, unit_price_sen: 450,
        addons: [], staff_id: '', added_at: fx.T0 }], voids: [],
    })).rejects.toThrow('no permission (sell)');
  });

  it('treats a retry with its keys in another order as the same order, and tells nobody else the request id', async () => {
    const req = rid();
    await place(body({ request_id: req, customer_name: 'Ali' }));
    const again = await anon('qr_place_order($1::jsonb)', [
      `{"lines":[{"qty":2,"variant_id":"v1"}],"customer_name":"Ali","request_id":"${req}","token":"${tokens[0]}"}`,
    ]);
    expect(again.ok).toBe(true);
    expect((await one<{ n: number }>('select count(*)::int as n from qr_orders')).n).toBe(1);
    // A status is read with the code and that order's own request id; the id is in no reply that another holder of the code gets.
    for (const reply of [await menu(), await status(req), await pending(), await overview(), again]) {
      expect(JSON.stringify(reply)).not.toContain(req);
    }
    expect(await status(rid())).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('saves the QR settings for the whole shop, whichever outlet is picked', async () => {
    const o2 = (await bo('bo_save_outlet', { name: 'Mall', code: 'M' })).id as string;
    await save({ max_lines: 7 });
    for (const outlet_id of [outlet, o2]) {
      expect(((await bo('bo_qr_overview', { outlet_id })) as any).settings).toMatchObject({ max_lines: 7 });
    }
    expect((await one<{ n: number }>('select count(*)::int as n from qr_settings')).n).toBe(1);
  });

  it('keeps no more than an hour of attempts for a table, however hard it is tried', async () => {
    for (let i = 0; i < 40; i++) {
      await place(body({}, [{ variant_id: 'nope', qty: 1 }]));
      await db.query(`update qr_attempts set at = at - interval '1 minute'`);
    }
    expect((await one<{ n: number }>('select count(*)::int as n from qr_attempts')).n).toBeLessThanOrEqual(30);
  });

  it('adds a second order to the same open order', async () => {
    await place(body());
    await place(body());
    for (const o of (await pending()).orders) await decide(o.id, true);
    expect((await one<{ n: number }>('select count(*)::int as n from open_orders')).n).toBe(1);
    expect((await one<{ n: number }>('select count(*)::int as n from open_order_lines')).n).toBe(2);
  });

  it('rejects with a reason the customer can read', async () => {
    const req = rid();
    await place(body({ request_id: req }));
    const id = (await pending()).orders[0].id as string;
    await expect(decide(id, false)).rejects.toThrow('a reason is needed');
    expect(await decide(id, false, { reason: 'Kitchen closed' })).toEqual({ status: 'rejected' });
    expect((await status(req)).order).toMatchObject({ status: 'rejected', reason: 'Kitchen closed' });
    expect((await one<{ n: number }>('select count(*)::int as n from open_orders')).n).toBe(0);
  });

  it('lets an order nobody picked up expire', async () => {
    const req = rid();
    await place(body({ request_id: req }));
    const id = (await pending()).orders[0].id as string;
    await db.query(`update qr_orders set created_at = now() - interval '3 hours'`);
    expect((await pending()).orders).toEqual([]);
    expect((await status(req)).order.status).toBe('expired');
    expect(await decide(id, true)).toEqual({ status: 'expired' });
    expect((await one<{ n: number }>('select count(*)::int as n from open_orders')).n).toBe(0);
  });

  it('keeps a tablet of another outlet out', async () => {
    const o2 = (await bo('bo_save_outlet', { name: 'Mall', code: 'M' })).id as string;
    const a2 = (await bo('bo_save_floor_area', { outlet_id: o2, name: 'Mall' })).id;
    await bo('bo_save_table', { area_id: a2, name: '7' });
    const token = ((await bo('bo_qr_overview', { outlet_id: o2 })) as any).tables[0].token as string;
    await place(body({ token }));
    const { id } = await one<{ id: string }>('select id from qr_orders');
    await expect(decide(id, true)).rejects.toThrow('unknown order');
    expect((await pending()).orders).toEqual([]);
  });
});
