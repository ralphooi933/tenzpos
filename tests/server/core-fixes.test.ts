import { beforeEach, describe, expect, it } from 'vitest';
import { markPaired } from './fixtures';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, addUser, as, sharedServer } from './harness';

const seed = `
  insert into categories (id, name, sort_order, active) values ('c1', 'Bread', 0, true);
  insert into items (id, name, category_id, photo_url, sort_order, active) values ('i1', 'Loaf', 'c1', null, 0, true);`;

const campaign = (over: { days?: string; start?: string; end?: string; ends?: string } = {}) =>
  `insert into campaigns (id, name, starts_at, ends_at, days_of_week, start_time, end_time, time_limitation_type)
   values ('k1', 'K', '2026-11-01T00:00:00Z', ${over.ends ?? `'2026-12-01T00:00:00Z'`}, ${over.days ?? 'null'},
     ${over.start ?? 'null'}, ${over.end ?? 'null'}, '${over.days || over.start || over.end ? 'custom' : 'all_time'}')`;

describe('privileges under Supabase-like default grants', () => {
  let db: PGlite;
  const server1 = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server1();
  });

  it('leaves anon and authenticated no sequence privileges', async () => {
    for (const role of ['anon', 'authenticated']) {
      for (const seq of ['change_log_seq_seq', 'owner_flags_id_seq']) {
        for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
          const r = await db.query<{ ok: boolean }>(`select has_sequence_privilege($1, $2, $3) as ok`, [
            role,
            seq,
            priv,
          ]);
          expect(r.rows[0]!.ok, `${role} ${seq} ${priv}`).toBe(false);
        }
      }
    }
  });

  it('grants exactly the intended table privileges', async () => {
    const r = await db.query<{ grantee: string; table_name: string; privilege_type: string }>(
      `select grantee, table_name, privilege_type from information_schema.role_table_grants
       where table_schema = 'public' and grantee in ('anon', 'authenticated')`,
    );
    const got = r.rows.map((x) => `${x.grantee}:${x.table_name}:${x.privilege_type}`).sort();
    const dml = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
    const catalog = ['campaigns', 'categories', 'items', 'item_addons', 'promotions', 'settings', 'staff', 'variants', 'vouchers'];
    // Money and its records: read here, written only by the server's own functions.
    const readOnly = ['shifts', 'cash_movements', 'sales', 'sale_lines', 'refunds', 'refund_lines', 'preorders', 'sync_actions', 'device_receipt_seq'];
    const expected = [
      'authenticated:app_users:SELECT',
      'authenticated:app_releases:SELECT',
      'authenticated:change_log:SELECT',
      'authenticated:device_status:SELECT',
      'authenticated:stock_levels:SELECT',
      'authenticated:stock_levels_by_outlet:SELECT',
      'authenticated:outlets:SELECT',
      ...['floor_areas', 'dining_tables', 'open_orders', 'open_order_lines', 'open_order_voids'].map((t) => `authenticated:${t}:SELECT`),
      ...['kitchen_stations', 'kitchen_category_routes', 'kitchen_item_routes'].map((t) => `authenticated:${t}:SELECT`),
      'authenticated:device_outlet_assignments:SELECT',
      // Cash drawers and which tablet uses which: read only; written by the server's own functions.
      ...['cash_drawers', 'device_drawers'].map((t) => `authenticated:${t}:SELECT`),
      'authenticated:shift_edits:SELECT',
      'authenticated:history_purges:SELECT',
      'authenticated:purged_sales:SELECT',
      'authenticated:report_runs:SELECT',
      ...['INSERT', 'SELECT', 'UPDATE'].map((p) => `authenticated:payment_types:${p}`),
      // members and loyalty_settings are granted by column (the server-only phone_hash and phone_salt are left out); only DELETE is table-wide.
      'authenticated:points_ledger:SELECT',
      'authenticated:credit_ledger:SELECT',
      'authenticated:loyalty_settings:DELETE',
      ...dml.map((p) => `authenticated:member_tiers:${p}`),
      ...dml.map((p) => `authenticated:report_settings:${p}`),
      'authenticated:shop_members:SELECT',
      'authenticated:user_prefs:SELECT',
      'authenticated:shop_invites:SELECT',
      'authenticated:permission_catalogue:SELECT',
      // Event edition (20261225200000): read only; writes go through sync_push_event and bo_event.
      ...['events', 'event_items'].map((t) => `authenticated:${t}:SELECT`),
      // Suppliers and purchase orders: read through row-level security; all writes go through the bo_* RPCs.
      ...['suppliers', 'purchase_orders', 'purchase_order_lines', 'purchase_receipts', 'purchase_receipt_lines'].map((t) => `authenticated:${t}:SELECT`),
      // Ingredients and recipes: read through row-level security and a permission; all writes go through the bo_* RPCs.
      ...['ingredients', 'ingredient_movements', 'recipes', 'recipe_lines'].map((t) => `authenticated:${t}:SELECT`),
      'authenticated:ingredient_levels_by_outlet:SELECT',
      // Transfers and stock-takes: the headers and the transfer lines are read through row-level security (the `stock` permission); stock-take
      // lines are never read directly (bo_stocktake_get hides a blind count's expected quantities); every write is an RPC.
      ...['stock_transfers', 'stock_transfer_lines', 'stock_in_transit', 'stock_takes'].map((t) => `authenticated:${t}:SELECT`),
      ...dml.map((p) => `authenticated:shop_roles:${p}`),
      // Items and variants are archived, never deleted; stock history is written by the server only.
      ...catalog.flatMap((t) => dml.filter((p) => p !== 'DELETE' || (t !== 'items' && t !== 'variants')).map((p) => `authenticated:${t}:${p}`)),
      'authenticated:stock_movements:SELECT',
      ...readOnly.map((t) => `authenticated:${t}:SELECT`),
      ...['SELECT', 'UPDATE'].map((p) => `authenticated:owner_flags:${p}`),
    ].sort();
    expect(got).toEqual(expected);
  });

  it('lets authenticated execute the push RPCs but not their helpers', async () => {
    const rpcs = [
      ...['sale', 'refund', 'stock', 'shift', 'cash', 'preorder'].map((k) => `sync_push_${k}(jsonb)`),
      'sync_pull(bigint, integer)',
      'sync_bootstrap()',
      'latest_app_release()',
    ];
    const helpers = [
      'begin_action(jsonb, text)',
      'finish_action(jsonb, text, jsonb)',
      'insert_movements(jsonb, text[], text)',
      'is_active_owner_staff(text)',
      'preorder_moves_forward(text, text)',
      'sales_set_business_date()',
      'is_int(jsonb)',
      'check_sale_totals(jsonb, jsonb)',
      'shifts_bump_version()',
    ];
    for (const [fn, want] of [...rpcs.map((f) => [f, true] as const), ...helpers.map((f) => [f, false] as const)]) {
      const r = await db.query<{ a: boolean; b: boolean }>(
        `select has_function_privilege('authenticated', $1, 'execute') as a,
                has_function_privilege('anon', $1, 'execute') as b`,
        [fn],
      );
      expect(r.rows[0], fn).toEqual({ a: want, b: false });
    }
  });

  it('gives anon no function execute, and objects created later no grants', async () => {
    const f = await db.query<{ ok: boolean }>(`select has_function_privilege('anon', 'is_owner()', 'execute') as ok`);
    expect(f.rows[0]!.ok).toBe(false);
    await db.exec(`create table later_t (id int);
      create function later_f() returns int language sql as 'select 1';`);
    try {
      const t = await db.query<{ a: boolean; b: boolean; c: boolean }>(
        `select has_table_privilege('authenticated', 'later_t', 'select') as a,
                has_function_privilege('authenticated', 'later_f()', 'execute') as b,
                has_function_privilege('anon', 'later_f()', 'execute') as c`,
      );
      expect(t.rows[0]).toEqual({ a: false, b: false, c: false });
    } finally {
      // resetServer empties tables but keeps objects: leave the shared server as the migrations made it.
      await db.exec('drop table later_t; drop function later_f();');
    }
    expect(await db.query(`select 1 from pg_tables where tablename = 'later_t'`).then((r) => r.rows)).toEqual([]);
  });
});

describe('device provisioning guards', () => {
  let db: PGlite;
  let owner: string;
  let device: string;
  const server2 = sharedServer();
  beforeEach(async () => {
    db = server2();
    owner = await addUser(db, 'owner');
    device = await addUser(db, 'device', 'T1');
  });

  it('refuses to turn the owner into a device', async () => {
    await expect(
      as(db, owner, (tx) => tx.query('select provision_device($1, $2)', [owner, 'T5'])),
    ).rejects.toThrow('rejected: not a device user');
    const r = await db.query<{ role: string }>('select role from shop_members where user_id = $1', [owner]);
    expect(r.rows[0]!.role).toBe('owner');
  });

  it('re-provisions an existing device and clears revocation', async () => {
    await as(db, owner, (tx) => tx.query(`select revoke_device('T1')`));
    await as(db, owner, (tx) => tx.query('select provision_device($1, $2)', [device, 'T1']));
    const r = await as(db, device, (tx) => tx.query<{ d: string }>('select require_device() as d'));
    expect(r.rows[0]!.d).toBe('T1');
  });

  it('refuses a device id held by another user', async () => {
    const other = await addAuthUser(db);
    await markPaired(db, other);
    await expect(
      as(db, owner, (tx) => tx.query('select provision_device($1, $2)', [other, 'T1'])),
    ).rejects.toThrow('rejected: device id in use');
  });

  it('refuses to revoke an unknown device', async () => {
    await expect(as(db, owner, (tx) => tx.query(`select revoke_device('ZZ')`))).rejects.toThrow(
      'rejected: unknown device',
    );
  });
});

describe('change log and catalog checks', () => {
  let db: PGlite;
  let owner: string;
  let device: string;
  const server3 = sharedServer();
  beforeEach(async () => {
    db = server3();
    owner = await addUser(db, 'owner');
    device = await addUser(db, 'device', 'T1');
  });

  it('logs a delete for the old id when an update changes the primary key', async () => {
    await as(db, owner, (tx) => tx.query(`insert into categories (id, name) values ('k1', 'K')`));
    await as(db, owner, (tx) => tx.query(`update categories set id = 'k2' where id = 'k1'`));
    const r = await db.query<{ row_id: string; op: string }>(
      `select row_id, op from change_log where table_name = 'categories' order by seq`,
    );
    expect(r.rows).toEqual([
      { row_id: 'k1', op: 'upsert' },
      { row_id: 'k1', op: 'delete' },
      { row_id: 'k2', op: 'upsert' },
    ]);
  });

  it('rejects campaign days outside 0..6', async () => {
    await expect(as(db, owner, (tx) => tx.query(campaign({ days: 'array[1,7]' })))).rejects.toThrow(
      /campaigns_days_of_week_check/,
    );
  });

  it('rejects a malformed start time', async () => {
    await expect(as(db, owner, (tx) => tx.query(campaign({ start: `'24:00'`, end: `'23:00'` })))).rejects.toThrow(
      /campaigns_start_time_check/,
    );
  });

  it('rejects a campaign that ends before it starts, and accepts a valid one', async () => {
    await expect(
      as(db, owner, (tx) => tx.query(campaign({ ends: `'2026-10-01T00:00:00Z'` }))),
    ).rejects.toThrow(/campaigns_window_check/);
    await as(db, owner, (tx) => tx.query(campaign({ days: 'array[0,6]', start: `'08:30'`, end: `'17:00'` })));
  });

  it('isolates a device from variants, app_users and change_log', async () => {
    await as(db, owner, (tx) => tx.exec(seed));
    await expect(
      as(db, device, (tx) =>
        tx.query(
          `insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
           values ('v1', 'S', 'i1', 'c1', 'W', 100, 50)`,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    const counts = await as(db, device, async (tx) => ({
      users: (await tx.query('select * from app_users')).rows.length,
      log: (await tx.query('select * from change_log')).rows.length,
    }));
    expect(counts).toEqual({ users: 0, log: 0 });
    const real = await db.query<{ n: number }>('select count(*)::int as n from change_log');
    expect(real.rows[0]!.n).toBeGreaterThan(0);
  });
});
