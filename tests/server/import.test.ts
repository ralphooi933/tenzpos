// The import of a tablet's shop (20261225500000 onwards), treated as what it is: a file from a stranger written into a
// shared database.
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, as, bootServer } from './harness';

let db: PGlite;

type Rows = Record<string, unknown>[];
interface Result {
  ok: boolean;
  problem?: string;
  differences?: Array<{ key: string; tablet: unknown; server: unknown }>;
  summary?: Record<string, unknown>;
}

async function call(userId: string | null, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const names = Object.keys(args);
  const values = names.map((n) => (typeof args[n] === 'object' && args[n] !== null ? JSON.stringify(args[n]) : args[n]));
  const sql = `select public.${name}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
  const r = (await as(db, userId, async (tx) => (await tx.query<{ r: unknown }>(sql, values)).rows[0]!.r)) as any;
  // A refused piece is an answer (so the try stays counted); it is thrown here as the app's own client does.
  if (name === 'bo_import_chunk' && r?.ok === false) throw new Error(`rejected: ${r.problem}`);
  return r;
}

async function newOwner(): Promise<{ user: string; shop: string }> {
  const user = await addAuthUser(db);
  const shop = (await call(user, 'create_shop_accepting', { p_name: 'Target', p_terms_version: TERMS_VERSION })) as string;
  return { user, shop };
}

const PIN = { saltB64: 'c2FsdA==', hashB64: 'aGFzaA==', iterations: 1000 };
const ownerStaff = (more: Record<string, unknown> = {}) => ({ id: randomUUID(), name: 'Boss', role: 'owner', pin: PIN, active: true, ...more });

const hash = (s: string) => s.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a');

async function start(user: string, shop: string, source: string = randomUUID()): Promise<string> {
  return ((await call(user, 'bo_import_start', { p: { shop, source } })) as { jobId: string }).jobId;
}

const send = (user: string, job: string, table: string, rows: unknown, seq = 0) =>
  call(user, 'bo_import_chunk', { p: { job, table, seq, hash: hash(`${table}${seq}`), rows } });

/** Uploads the tables and commits, giving back the server's own totals as the tablet's, so only the rows decide. */
async function run(user: string, shop: string, tables: Record<string, Rows>): Promise<Result> {
  const job = await start(user, shop);
  const chunks: Array<{ table: string; seq: number; hash: string }> = [];
  for (const [table, rows] of Object.entries(tables)) {
    await send(user, job, table, rows);
    chunks.push({ table, seq: 0, hash: hash(`${table}0`) });
  }
  const commit = (expected: unknown) =>
    call(user, 'bo_import_commit', { p: { job, chunks, expected, fingerprint: hash('f') } }) as Promise<Result>;
  const first = await commit({});
  if (first.ok || !first.differences) return first;
  return commit(Object.fromEntries(first.differences.map((d) => [d.key, d.server])));
}

/** Every row outside the given shops, as one hash per table. */
async function others(not: string[]): Promise<Record<string, string>> {
  const tables = await db.query<{ t: string }>(
    `select format('%I.%I', table_schema, table_name) as t from information_schema.columns
      where table_schema in ('public', 'app') and column_name = 'shop_id' order by 1`,
  );
  const out: Record<string, string> = {};
  for (const { t } of tables.rows) {
    const r = await db.query<{ h: string }>(
      `select coalesce(md5(string_agg(to_jsonb(q)::text, ',' order by to_jsonb(q)::text)), '') as h from ${t} q
        where q.shop_id is null or not (q.shop_id = any ($1::uuid[]))`,
      [`{${not.join(',')}}`],
    );
    out[t] = r.rows[0]!.h;
  }
  return out;
}

const count = async (table: string, shop: string) =>
  Number((await db.query<{ n: number }>(`select count(*)::int as n from ${table} where shop_id = $1`, [shop])).rows[0]!.n);

/** A shop that trades already, whose ids a hostile file knows. */
let victim: { user: string; shop: string; category: string; staff: string };

beforeAll(async () => {
  db = await bootServer({ emptyDatabase: true });
  const v = await newOwner();
  victim = { ...v, category: randomUUID(), staff: randomUUID() };
  await call(v.user, 'claim_first_owner', { p_staff_id: victim.staff, p_name: 'Victim', p_pin: PIN });
  await db.query(`insert into categories (shop_id, id, name) values ($1, $2, 'Theirs'), ($1, 'plain-id', 'Legacy')`, [v.shop, victim.category]);
});

describe('who may import, and into what', () => {
  it('refuses anonymous callers, other owners, managers and tablets', async () => {
    const { user, shop } = await newOwner();
    const stranger = await newOwner();
    const manager = await addAuthUser(db);
    const tablet = await addAuthUser(db);
    await db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'manager')`, [shop, manager]);
    await expect(start(stranger.user, shop)).rejects.toThrow('rejected: not owner');
    await expect(start(manager, shop)).rejects.toThrow('rejected: not owner');
    await expect(call(null, 'bo_import_start', { p: { shop, source: randomUUID() } })).rejects.toThrow(/permission denied/);
    await expect(call(null, 'bo_import_status')).rejects.toThrow(/permission denied/);
    await db.query('delete from shop_members where user_id = $1', [manager]);
    await db.query(`insert into app_users (shop_id, user_id, role, device_id) values ($1, $2, 'device', 'T9')`, [shop, tablet]);
    await expect(start(tablet, shop)).rejects.toThrow('rejected: not owner');
    await expect(start(user, shop)).rejects.toThrow('that shop already has a tablet');
  });

  it('does not let another owner see, fill, finish or throw away an upload', async () => {
    const { user, shop } = await newOwner();
    const stranger = await newOwner();
    const job = await start(user, shop);
    await send(user, job, 'staff', [ownerStaff()]);
    await expect(send(stranger.user, job, 'staff', [ownerStaff()])).rejects.toThrow('rejected: not owner');
    await expect(call(stranger.user, 'bo_import_abort', { p: { job } })).rejects.toThrow('rejected: not owner');
    await expect(call(stranger.user, 'bo_import_commit', { p: { job, chunks: [], expected: {}, fingerprint: hash('f') } })).rejects.toThrow('rejected: not owner');
    expect(await call(stranger.user, 'bo_import_status')).toEqual([]);
    expect((await call(user, 'bo_import_status')) as unknown[]).toHaveLength(1);
  });

  it('wants the current terms accepted', async () => {
    const { user, shop } = await newOwner();
    await db.query(`update shops set terms_version = '2000-01-01' where id = $1`, [shop]);
    await expect(start(user, shop)).rejects.toThrow('rejected: terms not accepted');
  });

  it('refuses a shop with sales, and a shop with anything else in it', async () => {
    const a = await newOwner();
    await db.query(`insert into categories (shop_id, id, name) values ($1, $2, 'x')`, [a.shop, randomUUID()]);
    await expect(start(a.user, a.shop)).rejects.toThrow('that shop is not empty');
    const b = await newOwner();
    const shift = randomUUID();
    await db.query(`insert into shifts (shop_id, id, device_id, opened_by, opened_at, opening_float_sen) values ($1, $2, 'T1', 'x', now(), 0)`, [b.shop, shift]);
    await db.query(
      `insert into sales (shop_id, id, request_id, device_id, receipt_no, shift_id, staff_id, subtotal_sen, promotion_discount_sen,
         voucher_discount_sen, manual_discount_sen, sst_sen, total_before_rounding_sen, rounding_adjustment_sen, total_sen, payment_method,
         voucher_status, source, status, business_date, created_at)
       values ($1, $2, $3, 'T1', 'T1-000001', $4, 'x', 1, 0, 0, 0, 0, 1, 0, 1, 'cash', 'none', 'counter', 'completed', current_date, now())`,
      [b.shop, randomUUID(), randomUUID(), shift],
    );
    await expect(start(b.user, b.shop)).rejects.toThrow('that shop already has sales');
  });

  it('takes one import per shop, and only one', async () => {
    const { user, shop } = await newOwner();
    const source = randomUUID();
    const job = await start(user, shop, source);
    expect(await start(user, shop, source)).toBe(job);
    await expect(start(user, shop, randomUUID())).rejects.toThrow('a shop takes one import');
    await send(user, job, 'staff', [ownerStaff()]);
    const chunks = [{ table: 'staff', seq: 0, hash: hash('staff0') }];
    const commit = (expected: unknown) => call(user, 'bo_import_commit', { p: { job, chunks, expected, fingerprint: hash('f') } }) as Promise<Result>;
    const first = await commit({});
    const expected = Object.fromEntries(first.differences!.map((d) => [d.key, d.server]));
    expect(await commit(expected)).toMatchObject({ ok: true });
    // Saying it again changes nothing and answers the same.
    expect(await commit(expected)).toMatchObject({ ok: true, already: true });
    expect(await count('staff', shop)).toBe(1);
    await expect(start(user, shop, source)).rejects.toThrow('a shop takes one import');
    await expect(send(user, job, 'staff', [ownerStaff()])).rejects.toThrow('a shop takes one import');
    await expect(call(user, 'bo_import_abort', { p: { job } })).rejects.toThrow('already finished');
  });
});

describe('an event stall', () => {
  it('stays an event stall on the server', async () => {
    const { user, shop } = await newOwner();
    const cols = (await db.query<{ cols: string[] }>(`select cols from app.import_tables where tbl = 'settings'`)).rows[0]!.cols;
    const own = (await db.query<{ r: Record<string, unknown> }>('select to_jsonb(s) as r from settings s where shop_id = $1', [shop])).rows[0]!.r;
    const settings = Object.fromEntries(cols.map((c) => [c, own[c]]));
    const result = await run(user, shop, { settings: [{ ...settings, business_name: 'Gerai Aina', edition: 'event' }], staff: [ownerStaff()] });
    expect(result).toMatchObject({ ok: true });
    const now = (await db.query('select business_name, edition from settings where shop_id = $1', [shop])).rows;
    expect(now).toEqual([{ business_name: 'Gerai Aina', edition: 'event' }]);
  });
});

describe('hostile files', () => {
  it('takes no other table and no other column', async () => {
    const { user, shop } = await newOwner();
    const job = await start(user, shop);
    for (const table of ['billing_subscriptions', 'billing_checkout_ops', 'shops', 'shop_members', 'shop_invites', 'app_users', 'user_prefs',
      'device_status', 'device_outlet_assignments', 'sync_actions', 'qr_tables', 'report_settings', 'change_log', 'staff_approval_keys',
      'app.deployment_config', 'auth.users', 'staff; drop table sales']) {
      await expect(send(user, job, table, [{}]), table).rejects.toThrow('not part of a move');
    }
    await expect(send(user, job, 'staff', [ownerStaff({ shop_id: victim.shop })])).rejects.toThrow('unknown column');
    await expect(send(user, job, 'settings', [{ id: 'settings', paid_until: '2999-01-01' }])).rejects.toThrow('unknown column');
    await expect(send(user, job, 'members', [{ id: randomUUID(), phone_hash: 'x' }])).rejects.toThrow('unknown column');
    await expect(send(user, job, 'staff', [ownerStaff({ 'name) values (1); --': 1 })])).rejects.toThrow('unknown column');
  });

  it('refuses huge and malformed pieces', async () => {
    const { user, shop } = await newOwner();
    const job = await start(user, shop);
    await expect(send(user, job, 'categories', Array.from({ length: 1001 }, () => ({ id: randomUUID() })))).rejects.toThrow('piece too large');
    await expect(send(user, job, 'categories', [{ id: randomUUID(), name: 'x'.repeat(300_000) }])).rejects.toThrow('a row is too large');
    await expect(send(user, job, 'categories', Array.from({ length: 40 }, () => ({ id: randomUUID(), name: 'x'.repeat(150_000) })))).rejects.toThrow('piece too large');
    await expect(send(user, job, 'categories', [1, 2])).rejects.toThrow('bad row');
    await expect(send(user, job, 'categories', [])).rejects.toThrow('piece too large');
    await expect(send(user, job, 'categories', 'rows')).rejects.toThrow('bad payload');
    await expect(call(user, 'bo_import_chunk', { p: { job, table: 'categories', seq: -1, hash: 'no', rows: [{}] } })).rejects.toThrow('bad payload');
    await expect(start(user, 'not-a-shop')).rejects.toThrow('rejected: not owner');
    await expect(send(user, "1' or '1'='1", 'categories', [{}])).rejects.toThrow('rejected: not owner');
  });

  it('writes nothing at all when one row is wrong', async () => {
    const cases: Array<[string, Record<string, Rows>, string]> = [
      ['wrong type', { staff: [ownerStaff({ active: 'maybe' })] }, 'could not be read'],
      ['no owner', { staff: [] as Rows, categories: [{ id: randomUUID(), name: 'c', sort_order: 0, active: true }] }, 'no owner PIN'],
      ['plain id', { staff: [ownerStaff({ id: 'plain' })] }, 'not a proper id'],
      ['missing parent', { staff: [ownerStaff()], items: [{ id: randomUUID(), category_id: randomUUID(), name: 'i', active: true }] }, 'could not be read'],
      ['unknown permission', { staff: [ownerStaff()], shop_roles: [{ id: randomUUID(), name: 'r', permissions: ['billing'] }] }, ''],
      ['silly PIN', { staff: [ownerStaff({ pin: { saltB64: 'a', hashB64: 'b', iterations: 2_000_000_000 } })] }, 'bad staff PIN'],
    ];
    for (const [name, tables, why] of cases) {
      const { user, shop } = await newOwner();
      const before = await others([shop]);
      const { staff, ...rest } = tables;
      const result = await run(user, shop, staff!.length ? tables : rest);
      expect(result.ok, name).toBe(false);
      expect(result.problem, name).toContain(why);
      expect(await count('staff', shop), name).toBe(0);
      expect(await count('payment_types', shop), name).toBeGreaterThan(0);
      expect(await others([shop]), name).toEqual(before);
    }
    expect((await db.query('select * from app.import_writing')).rows).toEqual([]);
  });

  it('never meets another shop through its ids: they all become new ones', async () => {
    const before = await others([]);
    const { user, shop } = await newOwner();
    const result = await run(user, shop, {
      staff: [ownerStaff({ id: victim.staff })],
      categories: [{ id: victim.category, name: 'Mine now?', sort_order: 0, active: true }],
    });
    expect(result).toMatchObject({ ok: true });
    expect(await others([shop])).toEqual(before);
    const mine = (await db.query<{ id: string }>('select id from categories where shop_id = $1', [shop])).rows;
    expect(mine).toHaveLength(1);
    expect(mine[0]!.id).not.toBe(victim.category);
    // The same file into a second shop gives different ids again.
    const second = await newOwner();
    expect(await run(second.user, second.shop, { staff: [ownerStaff({ id: victim.staff })], categories: [{ id: victim.category, name: 'x', sort_order: 0, active: true }] })).toMatchObject({ ok: true });
  });

  it('answers the same about another shop’s plain ids as about ids nobody has', async () => {
    const { user, shop } = await newOwner();
    const item = (category: string) => ({ staff: [ownerStaff()], items: [{ id: randomUUID(), category_id: category, name: 'i', active: true }] });
    const theirs = await run(user, shop, item('plain-id'));
    const other = await newOwner();
    const nobodys = await run(other.user, other.shop, item('no-such-id'));
    expect(theirs.ok).toBe(false);
    expect(theirs.problem).toBe(nobodys.problem);
    const shiftRow = (staff: string) => ({
      staff: [ownerStaff()],
      shifts: [{ id: randomUUID(), device_id: 'T1', opened_by: staff, opened_at: '2026-01-01T00:00:00Z', opening_float_sen: 0 }],
    });
    const a = await newOwner();
    expect((await run(a.user, a.shop, shiftRow('plain-id'))).problem).toContain('not a proper id');
  });

  it('refuses a picture that points somewhere else, and takes the shop’s own', async () => {
    const category = randomUUID();
    const tables = (photo: string) => ({
      staff: [ownerStaff()],
      categories: [{ id: category, name: 'c', sort_order: 0, active: true }],
      items: [{ id: randomUUID(), category_id: category, name: 'i', active: true, photo_url: photo }],
    });
    for (const bad of ['https://evil.example/x.png', `https://server.test/storage/v1/object/public/product-photos/${victim.shop}/a.png`, 'javascript:alert(1)']) {
      const { user, shop } = await newOwner();
      expect((await run(user, shop, tables(bad))).problem, bad).toContain('picture');
    }
    const { user, shop } = await newOwner();
    expect(await run(user, shop, tables(`https://server.test/storage/v1/object/public/product-photos/${shop}/a.png`))).toMatchObject({ ok: true });
  });

  it('marks the audit history as imported, with no sign-in account on it', async () => {
    const { user, shop } = await newOwner();
    const result = await run(user, shop, {
      staff: [ownerStaff()],
      audit_log: [{ id: randomUUID(), at: '2026-01-01T00:00:00Z', actor_user: victim.user, actor_label: 'Owner', action: 'shift.closed', entity: 'shift', entity_id: randomUUID() }],
    });
    expect(result).toMatchObject({ ok: true });
    const rows = (await db.query<{ imported: boolean; actor_user: string | null; action: string }>('select imported, actor_user, action from audit_log where shop_id = $1 order by imported desc', [shop])).rows;
    expect(rows.filter((r) => r.imported)).toEqual([{ imported: true, actor_user: null, action: 'shift.closed' }]);
    expect(rows.filter((r) => !r.imported).map((r) => r.action)).toContain('shop.imported');
    const listed = (await call(user, 'bo_audit_list', { p_from: null, p_to: null, p_actor: null, p_action: null, p_limit: 50, p_offset: 0 })) as unknown;
    expect(JSON.stringify(listed)).toContain('"imported":true');
  });

  it('refuses to finish when the totals differ, and says where', async () => {
    const { user, shop } = await newOwner();
    const job = await start(user, shop);
    await send(user, job, 'staff', [ownerStaff()]);
    const r = (await call(user, 'bo_import_commit', { p: { job, chunks: [{ table: 'staff', seq: 0, hash: hash('staff0') }], expected: { 'sales.total_sen': 100 }, fingerprint: hash('f') } })) as Result;
    expect(r.ok).toBe(false);
    expect(r.differences).toContainEqual({ key: 'sales.total_sen', tablet: 100, server: 0 });
    expect(await count('staff', shop)).toBe(0);
  });
});

describe('interrupted and abandoned uploads', () => {
  it('can be resumed, repeated, thrown away by the owner, and cleared by the system, touching no shop', async () => {
    const { user, shop } = await newOwner();
    const source = randomUUID();
    const job = await start(user, shop, source);
    await send(user, job, 'staff', [ownerStaff()]);
    await send(user, job, 'staff', [ownerStaff()]);
    const again = (await call(user, 'bo_import_start', { p: { shop, source } })) as { chunks: unknown[] };
    expect(again.chunks).toEqual([{ table: 'staff', seq: 0, hash: hash('staff0') }]);
    const missing = (await call(user, 'bo_import_commit', { p: { job, chunks: [{ table: 'staff', seq: 1, hash: hash('x') }], expected: {}, fingerprint: hash('f') } })) as Result;
    expect(missing).toMatchObject({ ok: false, problem: 'some pieces did not arrive' });

    const before = await others([shop]);
    await call(user, 'bo_import_abort', { p: { job } });
    expect(await others([shop])).toEqual(before);

    const old = await start(user, shop, source);
    await send(user, old, 'staff', [ownerStaff()]);
    await db.query(`update app.import_jobs set updated_at = now() - interval '8 days' where id = $1`, [old]);
    await expect(call(user, 'import_cleanup')).rejects.toThrow(/permission denied/);
    await db.query('select public.import_cleanup()');
    expect((await db.query('select 1 from app.import_chunks where job_id = $1', [old])).rows).toEqual([]);
    expect((await db.query('select 1 from app.import_jobs where id = $1', [old])).rows).toEqual([]);
    expect((await db.query('select 1 from shops where id = $1', [shop])).rows).toHaveLength(1);
  });
});

describe('the lists stay complete as the database grows', () => {
  /** Tables with a shop_id that never travel. A new one must be put here or in app.import_tables. */
  const LEFT = ['ap_photo_data', /* sent after the move, one at a time */ 'app_users', 'audit_purge_runs', 'billing_checkout_ops', 'billing_invoices', 'billing_orders', 'billing_reversals', 'books_errors', 'billing_subscriptions', 'change_log', 'device_outlet_assignments',
    'device_status', 'qr_attempts', 'qr_orders', 'qr_settings', 'qr_sold_out', 'qr_tables', 'report_device_runs', 'report_runs',
    'report_settings', 'shop_invites', 'shop_members', 'staff_approval_keys', 'sync_actions', 'user_prefs'];
  /** Columns of travelling tables that do not. */
  const DROPPED = ['audit_log.imported', 'kitchen_tickets.txn', 'loyalty_settings.phone_salt', 'members.phone_hash', 'members.phone_mask',
    'owner_flags.id', 'shift_edits.id',
    'journal_entries.txn',
    'ap_photos.sha256', 'ap_photos.pending']; // worked out by the server, never taken from a file
  /** Trigger functions that still run during an import: they only stamp, check or derive. */
  const RUN = ['stamp_shop', 'writable_trigger', 'check_tenant_refs', 'check_payment_method', 'check_qr_image', 'settings_logo_check',
    'check_sale_line_weight', 'catalog_defaults', 'variants_set_category', 'variants_check_clearance', 'sales_set_business_date',
    'members_derive_phone', 'staff_proof_key', 'outlets_check_default', 'payment_type_name_clean', 'sales_order_defaults',
    'sales_deposit_defaults', 'refunds_order_defaults', 'sale_lines_default_addons', 'deposits_outlet_guard', 'shift_drawer',
    // Lets only the owner choose the edition; the caller of an import is the owner.
    'settings_edition_guard',
    // These only act on a change or a removal, and an import only adds.
    'audit_log_immutable', 'ledger_immutable', 'ingredient_ledger_immutable', 'receipt_immutable', 'ingredient_guard', 'po_guard',
    'stocktake_guard', 'transfer_guard', 'items_cascade_category', 'shifts_bump_version', 'staff_keep_owner',
    // Refuses numbers that unfold in a JSON column: the file's rows are checked too.
    'bounded_json',
    // The books: the import writes in one transaction, so each entry's lines go in with it and must balance.
    'books_line_guard', 'books_balanced', 'books_immutable', 'books_account_guard',
    'ar_guard',
    'b5_record_guard',
    'books_free_matches',
    'b4_guard', 'b4_unlink',
    // The plan limits: they let an import through themselves (moving in never drops or deletes anything).
    'limit_outlets', 'limit_edition'];

  it('names every table and column of a shop', async () => {
    const columns = await db.query<{ t: string; c: string }>(
      `select table_name as t, column_name as c from information_schema.columns where table_schema = 'public' and table_name in
         (select table_name from information_schema.columns where table_schema = 'public' and column_name = 'shop_id'
          intersect select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE')`,
    );
    const spec = (await db.query<{ tbl: string; cols: string[] }>('select tbl, cols from app.import_tables')).rows;
    const missing = columns.rows.filter(({ t, c }) => {
      if (LEFT.includes(t) || c === 'shop_id') return false;
      return !spec.find((s) => s.tbl === t)?.cols.includes(c) && !DROPPED.includes(`${t}.${c}`);
    });
    expect(missing).toEqual([]);
  });

  it('gives new ids to every column that references another row', async () => {
    const refs = await db.query<{ t: string; c: string }>(
      `select c.relname as t, a.attname as c from pg_constraint k
         join pg_class c on c.oid = k.conrelid join pg_attribute a on a.attrelid = c.oid and a.attnum = any (k.conkey)
         join app.import_tables i on i.tbl = c.relname
        where k.contype = 'f' and a.attname <> 'shop_id' and not (a.attname = any (i.mapped) or a.attname = any (i.users))`,
    );
    expect(refs.rows).toEqual([]);
  });

  it('has decided for every trigger whether an import runs it', async () => {
    const fns = await db.query<{ name: string; guarded: boolean }>(
      `select distinct p.proname as name, p.prosrc like '%app.import_shop() is not null then%if tg_level%' as guarded
         from pg_trigger g join pg_class c on c.oid = g.tgrelid join app.import_tables i on i.tbl = c.relname
         join pg_proc p on p.oid = g.tgfoid
        where not g.tgisinternal and c.relnamespace = 'public'::regnamespace`,
    );
    expect(fns.rows.filter((f) => !f.guarded && !RUN.includes(f.name)).map((f) => f.name)).toEqual([]);
  });

  it('cannot be switched on by a caller', async () => {
    const { user, shop } = await newOwner();
    await expect(as(db, user, (tx) => tx.query('insert into app.import_writing values (txid_current(), $1)', [shop]))).rejects.toThrow(/permission denied/);
    await expect(as(db, user, (tx) => tx.query('select * from app.import_chunks'))).rejects.toThrow(/permission denied/);
  });
});
