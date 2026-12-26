// Bill and receipt photos as files (a Supabase server): the private bucket's policies, the database functions, and the
// bill-files function driven against them. Storage itself is a map here; a real project is in the go-live checks.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBillFileHandler, type BillFileDeps } from '../../supabase/functions/_shared/billfiles/handler.ts';
import { apw, draft, limit, manager, supplier } from './books-ap-kit';
import { booksShop, dayOf, DEFAULT_SHOP, enable, push, q, randomUUID, type BooksShop, type Json } from './books-kit';
import { addShop, addUser, as, ensureDefaultShop } from './harness';

const SUPABASE = join(import.meta.dirname, '..', '..', 'supabase');
let db: PGlite;
let s: BooksShop;
let sup: string;
let files: Map<string, Uint8Array>;
let failPut = false;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(readFileSync(join(SUPABASE, 'tests', 'auth_shim.sql'), 'utf8'));
  await db.exec(`
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, created_at timestamptz not null default now());
    alter table storage.objects enable row level security;
    grant usage on schema storage to anon, authenticated;
    grant select, insert, update, delete on storage.objects to anon, authenticated;
    create function storage.foldername(name text) returns text[] language sql immutable
      as $f$ select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)] $f$;`);
  const dir = join(SUPABASE, 'migrations');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
  await ensureDefaultShop(db);
  s = await booksShop(db);
  await enable(s);
  sup = await supplier(s);
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  files = new Map();
  failPut = false;
});

const rpc = (run: <T>(f: (tx: Pick<PGlite, 'query'>) => Promise<T>) => Promise<T>, name: string, args: Record<string, unknown>) =>
  run(async (tx) => {
    const names = Object.keys(args);
    const values = names.map((n) => (n === 'p' ? JSON.stringify(args[n]) : args[n]));
    const sql = `select public.${name}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
    return (await tx.query<{ r: unknown }>(sql, values)).rows[0]!.r;
  });

const deps = (): BillFileDeps => ({
  cronSecret: 'cron-1',
  authenticate: async (token) => (token.startsWith('u:') ? { id: token.slice(2) } : null),
  asUser: (token, name, args) => rpc((f) => as(db, token.slice(2), f), name, args),
  service: (name, args) => rpc((f) => db.transaction(async (tx) => {
    await tx.exec('set local role service_role');
    const r = await f(tx);
    await tx.exec('reset role');
    return r;
  }), name, args),
  async put(path, bytes) {
    if (failPut) throw new Error('storage is down');
    files.set(path, bytes);
  },
  get: async (path) => files.get(path) ?? null,
  async remove(paths) {
    for (const p of paths) files.delete(p);
  },
});

async function send(body: Json, user: string | null = s.owner, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await createBillFileHandler(deps())(new Request('https://x/functions/v1/bill-files', {
    method: 'POST', headers: { ...(user ? { authorization: `Bearer u:${user}` } : {}), ...headers }, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}
const call = async (fn: string, p: Json, user = s.owner): Promise<any> => (await send({ fn, p }, user)).body;

const jpeg = (size = 2000, fill = 7) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(size - 3, fill)]).toString('base64');
const page = (billId: string, over: Json = {}): Json => ({ op: 'add', bill_id: billId, request_id: randomUUID(), mime: 'image/jpeg', data: jpeg(), quality: 'good', ...over });
const add = (billId: string, over: Json = {}, user = s.owner) => call('bo_ap_photo', page(billId, over), user);
const row = async (id: string) => (await q(s, 'select shop_id, mime, size_bytes, sha256, pending from ap_photos where id = $1', [id]))[0];
const data = async (id: string) => (await q(s, 'select data from ap_photo_data where ap_photo_id = $1', [id]))[0]?.data;
const approve = (id: string) => apw(s, { op: 'approve', id, confirm_own: true, confirm_duplicate: true });

describe('the bucket', () => {
  it('is private, limited, and closed to everyone signed in, whatever other policies say', async () => {
    expect((await db.query(`select public, file_size_limit::int as n from storage.buckets where id = 'bill-photos'`)).rows[0]).toEqual({ public: false, n: 1_000_000 });
    expect((await q(s, 'select bill_files from app.deployment_config'))[0].bill_files).toBe(true);
    // Someone adds a policy far too wide later on.
    await db.exec('create policy anyone_at_all on storage.objects for all to anon, authenticated using (true) with check (true)');
    await db.query(`insert into storage.objects (bucket_id, name) values ('bill-photos', $1)`, [`${DEFAULT_SHOP}/x`]);
    const device = await addUser(db, 'device', 'T9');
    for (const user of [s.owner, device, null]) {
      expect((await as(db, user, (tx) => tx.query(`select 1 from storage.objects where bucket_id = 'bill-photos'`))).rows).toEqual([]);
      await expect(as(db, user, (tx) => tx.query(`insert into storage.objects (bucket_id, name) values ('bill-photos', 'a/b')`))).rejects.toThrow(/row-level security/);
      await as(db, user, (tx) => tx.query(`update storage.objects set name = 'taken' where bucket_id = 'bill-photos'`));
      await as(db, user, (tx) => tx.query(`delete from storage.objects where bucket_id = 'bill-photos'`));
    }
    expect((await db.query(`select name from storage.objects where bucket_id = 'bill-photos'`)).rows).toEqual([{ name: `${DEFAULT_SHOP}/x` }]);
    await db.exec('drop policy anyone_at_all on storage.objects; delete from storage.objects');
  });

  it('keeps the service functions from signed-in people', async () => {
    for (const sql of [
      `select bill_file_stored('${DEFAULT_SHOP}', gen_random_uuid(), 'x', 1)`, `select bill_files_inline(null, 1)`,
      `select bill_file_moved('${DEFAULT_SHOP}', gen_random_uuid(), 'x')`, `select bill_files_trash(null, 1)`,
      `select bill_files_trash_done('{}')`, `select bill_files_orphans(1)`, `select schedule_bill_files()`,
    ]) await expect(as(db, s.owner, (tx) => tx.query(sql))).rejects.toThrow(/permission denied/);
  });
});

describe('keeping a photo as a file', () => {
  it('asks for the function, then keeps the file under the shop folder with its size and hash, and gives it back', async () => {
    const d = await draft(s, sup);
    const p = page(d.id);
    expect(await push(db, s.owner, 'bo_ap_photo', p)).toEqual({ status: 'files' });
    const r = await call('bo_ap_photo', p);
    const bytes = Buffer.from(String(p.data), 'base64');
    expect(await row(r.id)).toEqual({ shop_id: DEFAULT_SHOP, mime: 'image/jpeg', size_bytes: 2000, sha256: createHash('sha256').update(bytes).digest('hex'), pending: false });
    expect(await data(r.id)).toBe(`file:${r.id}`);
    expect(Buffer.from(files.get(`${DEFAULT_SHOP}/${r.id}`)!)).toEqual(bytes);
    expect((await push(db, s.owner, 'bo_ap_photo', { op: 'get', id: r.id })).data).toBe(`file:${r.id}`);
    expect(await call('bo_ap_photo', { op: 'get', id: r.id })).toEqual({ mime: 'image/jpeg', data: p.data });
    // Sent again after it arrived: the same answer, nothing written again, even with other bytes.
    files.set(`${DEFAULT_SHOP}/${r.id}`, new Uint8Array([1]));
    expect(await call('bo_ap_photo', { ...p, data: jpeg(3000) })).toEqual(r);
    expect(await push(db, s.owner, 'bo_ap_photo', p)).toEqual(r);
    expect(files.get(`${DEFAULT_SHOP}/${r.id}`)).toEqual(new Uint8Array([1]));
    // A file that is not the one recorded is never handed out.
    expect((await send({ fn: 'bo_ap_photo', p: { op: 'get', id: r.id } })).status).toBe(500);
  });

  it('judges the bytes itself', async () => {
    const d = await draft(s, sup);
    expect((await add(d.id, { data: Buffer.from('<svg onload=alert(1)>....').toString('base64') })).rejected).toMatch(/photo or a PDF/);
    expect((await add(d.id, { mime: 'image/webp' })).rejected).toMatch(/not what it says/);
    expect((await add(d.id, { data: jpeg(500_001) })).rejected).toMatch(/too large/);
    expect(files.size).toBe(0);
  });

  it('survives an upload cut off half way: the page waits, the bill cannot be approved, the retry finishes it', async () => {
    const d = await draft(s, sup);
    const p = page(d.id);
    failPut = true;
    expect((await send({ fn: 'bo_ap_photo', p })).status).toBe(500);
    const id = (await q(s, 'select id from ap_photos where request_id = $1', [p.request_id]))[0].id;
    expect((await row(id)).pending).toBe(true);
    await expect(approve(d.id)).rejects.toThrow(/finished arriving/);
    expect((await call('bo_ap_photo', { op: 'get', id })).rejected).toMatch(/not finished/);
    // The app's first try at the database still says it must be sent.
    expect(await push(db, s.owner, 'bo_ap_photo', p)).toEqual({ status: 'files' });
    failPut = false;
    expect((await call('bo_ap_photo', { ...p, data: jpeg(2000, 9) })).rejected).toMatch(/request id reused/);
    expect(await call('bo_ap_photo', p)).toEqual({ id, status: 'ok' });
    expect((await row(id)).pending).toBe(false);
    expect((await q(s, 'select 1 from ap_photos where ap_bill_id = $1', [d.id]))).toHaveLength(1);
    await approve(d.id);
  });

  it('lets one shop neither read nor touch another\'s, and staff without the right not see it', async () => {
    const d = await draft(s, sup);
    const r = await add(d.id);
    const other = await addShop(db);
    const stranger = await addUser(db, 'owner', undefined, other);
    expect((await call('bo_ap_photo', { op: 'get', id: r.id }, stranger)).rejected).toMatch(/no such photo/);
    expect((await add(d.id, {}, stranger)).rejected).toMatch(/no such photo or bill/);
    expect((await as(db, stranger, (tx) => tx.query<{ r: unknown }>('select bill_file_target($1) as r', [r.id]))).rows[0]!.r).toBeNull();
    const clerk = await manager(s);
    await limit(s, clerk, ['catalog']);
    expect((await call('bo_ap_photo', { op: 'get', id: r.id }, clerk)).rejected).toMatch(/permission/);
    expect((await send({ fn: 'bo_ap_photo', p: { op: 'get', id: r.id } }, null)).status).toBe(401);
    expect((await send({ fn: 'bo_ap', p: { op: 'info' } })).status).toBe(400);
  });

  it('keeps an approved bill\'s file for good, and deletes the file of a removed draft page', async () => {
    const d = await draft(s, sup);
    const kept = await add(d.id);
    const gone = await add(d.id);
    await push(db, s.owner, 'bo_ap_photo', { op: 'remove', id: gone.id });
    expect(files.has(`${DEFAULT_SHOP}/${gone.id}`)).toBe(true);
    await approve(d.id);
    await expect(push(db, s.owner, 'bo_ap_photo', { op: 'remove', id: kept.id })).rejects.toThrow(/cannot be changed/);
    for (const sql of [
      `update ap_photo_data set data = 'file:00000000-0000-4000-8000-000000000009' where ap_photo_id = '${kept.id}'`,
      `update ap_photos set sha256 = repeat('0', 64) where id = '${kept.id}'`, `update ap_photos set pending = true where id = '${kept.id}'`,
      `update ap_photos set size_bytes = 5, pending = false where id = '${kept.id}'`, `delete from ap_photos where id = '${kept.id}'`,
    ]) await expect(db.query(sql)).rejects.toThrow(/cannot be changed/);
    expect(await send({ action: 'sweep' }, null, { 'x-cron-secret': 'wrong' })).toMatchObject({ status: 401 });
    expect(await send({ action: 'sweep' }, null, { 'x-cron-secret': 'cron-1' })).toMatchObject({ status: 200, body: { removed: 1 } });
    expect([...files.keys()]).toEqual([`${DEFAULT_SHOP}/${kept.id}`]);
    expect(await q(s, 'select 1 from app.ap_file_trash')).toEqual([]);
  });

  it('counts the yearly number before anything is stored', async () => {
    const d = await draft(s, sup);
    const used = (await push(db, s.owner, 'bo_ap_photo', { op: 'usage' })).used as number;
    await db.query('insert into app.ap_photo_limits values ($1, $2) on conflict (shop_id) do update set per_year = $2', [DEFAULT_SHOP, used]);
    expect(await add(d.id)).toEqual({ status: 'limit' });
    expect(files.size).toBe(0);
    await db.query('delete from app.ap_photo_limits');
  });

  it('keeps the counter tablet\'s pages and an expense\'s receipt the same way, and hands them to the accountant', async () => {
    const bill = randomUUID();
    await push(db, s.t1, 'bill_counter_draft', { staff_id: 'stf1', request_id: bill, supplier_name: 'Kedai', number: '1', date: dayOf(2), total_sen: 500, note: '' });
    const p = { staff_id: 'stf1', bill_request_id: bill, request_id: randomUUID(), mime: 'image/jpeg', data: jpeg(), quality: 'good' };
    expect(await push(db, s.t1, 'bill_counter_photo', p)).toEqual({ status: 'files' });
    const r = await call('bill_counter_photo', p, s.t1);
    expect(files.has(`${DEFAULT_SHOP}/${r.id}`)).toBe(true);
    // A tablet sends; it does not read.
    expect((await call('bo_ap_photo', { op: 'get', id: r.id }, s.t1)).rejected).toBeTruthy();

    const x = await push(db, s.owner, 'bo_money_write', { op: 'expense_add', request_id: randomUUID(), date: dayOf(1), amount_sen: 900, category: 'other', paid_from: 'bank' });
    const e = { op: 'expense_photo', id: x.id, request_id: randomUUID(), mime: 'image/jpeg', data: jpeg(4000), quality: 'good' };
    await push(db, s.owner, 'bo_money_write', { ...e, data: undefined, file: { size: 4000, sha256: 'a'.repeat(64) }, request_id: randomUUID() });
    expect(await call('bo_money', { op: 'photo', id: x.id })).toEqual({ pending: true });
    const kept = await call('bo_money_write', e);
    expect(await call('bo_money_write', e)).toEqual(kept);
    expect(await call('bo_money', { op: 'photo', id: x.id })).toEqual({ mime: 'image/jpeg', data: e.data });
    const out = await call('bo_books_export', { op: 'photos', ids: [r.id, kept.id] });
    expect(out.rows.map((o: Json) => [o.id, o.data]).sort()).toEqual([[r.id, p.data], [kept.id, e.data]].sort());
  });

  it('moves pictures that arrived inside the database (a shop moved from a tablet) into the bucket, byte for byte', async () => {
    const d = await draft(s, sup);
    await db.query('update app.deployment_config set bill_files = false');
    const inline: any = await push(db, s.owner, 'bo_ap_photo', page(d.id));
    await db.query('update app.deployment_config set bill_files = true');
    await approve(d.id);
    expect((await call('bo_ap_photo', { op: 'get', id: inline.id })).data).toBe(jpeg());
    const answer = await send({ action: 'tidy' });
    expect(answer.body).toMatchObject({ left: 0 });
    expect(await data(inline.id)).toBe(`file:${inline.id}`);
    expect((await call('bo_ap_photo', { op: 'get', id: inline.id })).data).toBe(jpeg());
    const clerk = await addUser(db, 'device', 'T7');
    expect((await send({ action: 'tidy' }, clerk)).body.rejected).toBeTruthy();
  });

  it('never drops the database copy for a different file', async () => {
    const d = await draft(s, sup);
    await db.query('update app.deployment_config set bill_files = false');
    const inline: any = await push(db, s.owner, 'bo_ap_photo', page(d.id));
    await db.query('update app.deployment_config set bill_files = true');
    expect((await deps().service('bill_file_moved', { p_shop: DEFAULT_SHOP, p_id: inline.id, p_sha: '0'.repeat(64) }))).toBe(false);
    expect(await data(inline.id)).toBe(jpeg());
  });

  it('one picture Storage refuses does not hold up the others, and is not tried again at once', async () => {
    const d = await draft(s, sup);
    await db.query('update app.deployment_config set bill_files = false');
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(((await push(db, s.owner, 'bo_ap_photo', page(d.id))) as { id: string }).id);
    await db.query('update app.deployment_config set bill_files = true');
    const bad = [...ids].sort()[0]!;
    let tries = 0;
    const base = deps();
    const handler = createBillFileHandler({ ...base, async put(path, bytes, mime) {
      if (path.endsWith(bad)) {
        tries += 1;
        throw new Error('upload failed: too large');
      }
      await base.put(path, bytes, mime);
    } });
    const sweep = () => handler(new Request('https://x.test', { method: 'POST', headers: { 'x-cron-secret': 'cron-1' }, body: '{"action":"sweep"}' }));
    // An earlier test's picture may be waiting too: the database is shared.
    const waiting = ((await base.service('bill_files_inline', { p_shop: null, p_limit: 20 })) as unknown[]).length;
    expect(await (await sweep()).json()).toMatchObject({ moved: waiting - 1 });
    expect(waiting).toBeGreaterThanOrEqual(3);
    expect((await sweep()).status).toBe(200);
    expect(tries).toBe(1);
    for (const id of ids) expect(await data(id)).toBe(id === bad ? jpeg() : `file:${id}`);
  });
});
