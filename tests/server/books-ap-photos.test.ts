// Photos of supplier bills: what is accepted, who sees them, when they become fixed, the yearly limit and the counter's calls.
import { beforeEach, describe, expect, it } from 'vitest';
import { apw, draft, limit, manager, supplier } from './books-ap-kit';
import { booksShop, dayOf, DEFAULT_SHOP, enable, push, q, randomUUID, type BooksShop, type Json } from './books-kit';
import { addShop, addUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
let sup: string;
beforeEach(async () => {
  s = await booksShop(server());
  await enable(s);
  sup = await supplier(s);
});

/** Base64 of a file of `size` bytes that starts like a JPEG. */
const jpeg = (size = 2000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(size - 3, 7)]).toString('base64');
const photo = (p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_ap_photo', p);
const add = (billId: string, over: Json = {}, user = s.owner) =>
  photo({ op: 'add', bill_id: billId, request_id: randomUUID(), mime: 'image/jpeg', data: jpeg(), quality: 'good', ...over }, user);
const approve = (id: string) => apw(s, { op: 'approve', id, confirm_own: true, confirm_duplicate: true });

describe('keeping photos', () => {
  it('keeps the pages in order, gives them back unchanged, and takes a repeat once', async () => {
    const d = await draft(s, sup);
    const request = randomUUID();
    const first = await add(d.id, { request_id: request });
    expect(await add(d.id, { request_id: request })).toEqual(first);
    await add(d.id, { mime: 'application/pdf', data: Buffer.from('%PDF-1.4 test').toString('base64') });
    const list = await photo({ op: 'list', bill_id: d.id });
    expect(list.rows.map((r: Json) => [r.page, r.quality])).toEqual([[1, 'good'], [2, 'pdf']]);
    expect(list.usage).toEqual({ used: 2, limit: 1000 });
    expect((await photo({ op: 'get', id: first.id })).data).toBe(jpeg());
  });

  it('checks the type and the size itself', async () => {
    const d = await draft(s, sup);
    await expect(add(d.id, { mime: 'image/png' })).rejects.toThrow(/photo or a PDF/);
    await expect(add(d.id, { data: `data:image/jpeg;base64,${jpeg()}` })).rejects.toThrow(/photo or a PDF/);
    await expect(add(d.id, { data: Buffer.from('<svg onload=alert(1)>').toString('base64') })).rejects.toThrow(/not what it says/);
    await expect(add(d.id, { mime: 'image/webp' })).rejects.toThrow(/not what it says/);
    await expect(add(d.id, { data: jpeg(500_001) })).rejects.toThrow(/too large/);
    await add(d.id, { data: jpeg(500_000) });
  });

  it('needs a manager\'s reason for an unclear photo before the bill is approved, and is then fixed', async () => {
    const d = await draft(s, sup);
    const p = await add(d.id, { quality: 'unclear', problem: 'Blurry. Hold still and take it again.' });
    await expect(approve(d.id)).rejects.toThrow(/unclear/);
    const clerk = await manager(s);
    await limit(s, clerk, ['purchasing']);
    await expect(photo({ op: 'accept', id: p.id, reason: 'x' }, clerk)).rejects.toThrow(/permission/);
    await expect(photo({ op: 'accept', id: p.id, reason: ' ' })).rejects.toThrow(/reason|bad payload|required/);
    await photo({ op: 'accept', id: p.id, reason: 'Faded thermal paper, checked by hand' });
    await approve(d.id);
    await expect(photo({ op: 'remove', id: p.id })).rejects.toThrow(/cannot be changed/);
    await expect(add(d.id)).rejects.toThrow(/cannot be changed/);
    await expect(s.db.query('delete from ap_photo_data')).rejects.toThrow(/cannot be changed/);
    await expect(s.db.query(`update ap_photo_data set data = 'AAAA'`)).rejects.toThrow(/cannot be changed/);
    await expect(s.db.query(`update ap_photos set accepted_reason = 'other'`)).rejects.toThrow(/cannot be changed/);
    // Someone who only enters drafts no longer sees it.
    await expect(photo({ op: 'get', id: p.id }, clerk)).rejects.toThrow(/no such photo/);
    const audit = await q(s, `select action from audit_log where shop_id = $1 and action like 'ap.photo%' order by action desc`, [DEFAULT_SHOP]);
    expect(audit.map((a) => a.action)).toEqual(['ap.photo_add', 'ap.photo_accept']);
  });

  it('lets a bill approved without a photo get its pages later, which then stay', async () => {
    const d = await draft(s, sup);
    await approve(d.id);
    const first = await add(d.id);
    await add(d.id);
    await expect(photo({ op: 'remove', id: first.id })).rejects.toThrow(/cannot be changed/);
  });

  it('removes pages of a draft, also with the draft itself', async () => {
    const d = await draft(s, sup);
    const p = await add(d.id);
    await add(d.id);
    await photo({ op: 'remove', id: p.id });
    await photo({ op: 'remove', id: p.id });
    await apw(s, { op: 'discard', id: d.id });
    expect(await q(s, 'select 1 from ap_photos')).toEqual([]);
    expect(await q(s, 'select 1 from ap_photo_data')).toEqual([]);
  });

  it('is private to the shop, with no direct reading or writing', async () => {
    const d = await draft(s, sup);
    const p = await add(d.id);
    const other = await addShop(s.db);
    const stranger = await addUser(s.db, 'owner', undefined, other);
    await expect(photo({ op: 'get', id: p.id }, stranger)).rejects.toThrow(/no such photo|rejected/);
    await expect(add(d.id, {}, stranger)).rejects.toThrow(/rejected/);
    for (const table of ['ap_photos', 'ap_photo_data']) {
      await expect(as(s.db, s.owner, (tx) => tx.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
    }
    await expect(photo({ op: 'get', id: p.id }, s.t1)).rejects.toThrow();
  });

  it('counts a hosted shop\'s photos per year, never stops the bill, and has no limit when self-hosted', async () => {
    await s.db.query('insert into app.ap_photo_limits (shop_id, per_year) values ($1, 1)', [DEFAULT_SHOP]);
    const d = await draft(s, sup);
    expect((await add(d.id)).status).toBe('ok');
    expect(await add(d.id)).toEqual({ status: 'limit' });
    await approve((await draft(s, sup, { number: 'NO-PHOTO', date: dayOf(2) })).id);
    await s.db.query(`update shops set plan = 'selfhost' where id = $1`, [DEFAULT_SHOP]);
    expect((await add(d.id)).status).toBe('ok');
    expect(await photo({ op: 'usage' })).toEqual({ used: 2, limit: null });
  });
});

describe('from the counter', () => {
  const send = (fn: string, p: Json, user = s.t1): Promise<any> => push(s.db, user, fn, p);

  beforeEach(async () => {
    await s.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ('buyer', $1, 'Buyer', '{purchasing}'), ('till', $1, 'Till only', '{}')`, [DEFAULT_SHOP]);
    await s.db.query(`update staff set role = 'staff', role_id = 'till' where id = 'stf1'`);
  });

  it('takes a draft and its photo from staff with purchasing, once however often it is sent', async () => {
    const req = randomUUID();
    const d = { staff_id: 'stf1', request_id: req, supplier_name: 'Kedai Telur', number: '88', date: dayOf(1), total_sen: 4200, note: '' };
    await expect(send('bill_counter_draft', d)).rejects.toThrow(/no permission/);
    await s.db.query(`update staff set role_id = 'buyer' where id = 'stf1'`);
    const first = await send('bill_counter_draft', d);
    expect(await send('bill_counter_draft', d)).toEqual(first);
    const page = { staff_id: 'stf1', bill_request_id: req, request_id: randomUUID(), mime: 'image/jpeg', data: jpeg(), quality: 'good' };
    expect((await send('bill_counter_photo', page)).status).toBe('ok');
    expect((await send('bill_counter_photo', page)).status).toBe('ok');
    const rows = await q(s, 'select b.status, b.supplier_name, b.entered_staff, count(p.id)::int as pages from ap_bills b join ap_photos p on p.ap_bill_id = b.id group by b.shop_id, b.id');
    expect(rows).toEqual([{ status: 'draft', supplier_name: 'Kedai Telur', entered_staff: 'stf1', pages: 1 }]);
    expect(await send('bill_counter_info', {})).toEqual({ available: true, used: 1, limit: 1000 });
    // The back office and strangers are not tablets.
    await expect(send('bill_counter_draft', { ...d, request_id: randomUUID() }, s.owner)).rejects.toThrow();
  });

  it('keeps a date from a tablet whose clock runs ahead', async () => {
    await s.db.query(`update staff set role_id = 'buyer' where id = 'stf1'`);
    await send('bill_counter_draft', { staff_id: 'stf1', request_id: randomUUID(), date: '2099-01-01', total_sen: 100 });
    const rows = await q(s, `select (bill_date <= (now() at time zone 'Asia/Kuala_Lumpur')::date) as ok from ap_bills`);
    expect(rows).toEqual([{ ok: true }]);
  });
});
