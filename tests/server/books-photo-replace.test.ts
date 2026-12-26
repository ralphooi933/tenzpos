// A pending photo replaced by someone else, twice, and from another shop. The files setting is on, with no Storage.
import { beforeEach, describe, expect, it } from 'vitest';
import { booksShop, dayOf, DEFAULT_SHOP, enable, push, q, randomUUID, type BooksShop } from './books-kit';
import { apw, draft, limit, manager, supplier } from './books-ap-kit';
import { addShop, addUser, sharedServer } from './harness';
import { calls } from './books-refix-kit';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
  await enable(s, 60);
  await s.db.exec(`update app.deployment_config set bill_files = true`);
});
const { money, look } = calls(() => s);
const file = (c: string) => ({ request_id: randomUUID(), mime: 'image/jpeg', quality: 'good', file: { size: 5000, sha256: c.repeat(64) } });
const stored = async (id: string, c: string) => (await q(s, `select bill_file_stored($1, $2, $3, 5000) as r`, [DEFAULT_SHOP, id, c.repeat(64)]))[0].r;
const photo = (p: object, user = s.owner): Promise<any> => push(s.db, user, 'bo_ap_photo', p as any);

describe('a receipt photo that has not arrived', () => {
  it('can be replaced by others, once arrived never, and is counted once', async () => {
    const m = await manager(s);
    await limit(s, m, ['bookkeeping']);
    const x = await money({ op: 'expense_add', request_id: randomUUID(), date: dayOf(2), amount_sen: 3000, category: 'supplies', paid_from: 'petty' });
    const send = (c: string, user?: string) => money({ op: 'expense_photo', id: x.id, ...file(c) }, user);
    const a = await send('a');
    const b = await send('b', m);
    const c = await send('c');
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(await stored(a.id, 'a')).toBe(false);
    expect(await stored(b.id, 'b')).toBe(false);
    expect((await look({ op: 'expenses', from: dayOf(5), to: dayOf(0) })).rows[0].photoId).toBeNull();
    expect(await stored(c.id, 'c')).toBe(true);
    expect((await look({ op: 'expenses', from: dayOf(5), to: dayOf(0) })).rows[0].photoId).toBe(c.id);
    await expect(send('d', m)).rejects.toThrow(/already has its photo/);
    await expect(s.db.query(`update expenses set photo_id = null where id = $1`, [x.id])).rejects.toThrow();
    await expect(s.db.query(`delete from ap_photos where id = $1`, [c.id])).rejects.toThrow();
    expect((await photo({ op: 'usage' })).used).toBe(1);
  });
});

describe('a bill page that has not arrived', () => {
  it('is replaced only on its own bill, by its own shop, and only while pending', async () => {
    const sup = await supplier(s);
    const one = (await draft(s, sup)).id;
    const two = (await draft(s, sup)).id;
    const a = await photo({ op: 'add', bill_id: one, ...file('a') });
    // Another bill of the shop: nothing of the first is touched.
    await photo({ op: 'add', bill_id: two, ...file('b'), replace: a.id });
    expect(await q(s, 'select 1 from ap_photos where id = $1', [a.id])).toHaveLength(1);
    // Another shop.
    const other = await addShop(s.db);
    const stranger = await addUser(s.db, 'owner', undefined, other);
    await expect(photo({ op: 'add', bill_id: one, ...file('c'), replace: a.id }, stranger)).rejects.toThrow(/no such|not part|rejected/);
    expect(await q(s, 'select 1 from ap_photos where id = $1', [a.id])).toHaveLength(1);
    // The same request again after a replacement is the same page.
    const again = { op: 'add', bill_id: one, ...file('d'), replace: a.id };
    const d = await photo(again);
    expect(await photo(again)).toEqual(d);
    expect(await q(s, 'select page from ap_photos where ap_bill_id = $1', [one])).toHaveLength(1);
    await stored(d.id, 'd');
    await expect(photo({ op: 'add', bill_id: one, ...file('e'), replace: d.id })).rejects.toThrow(/has arrived/);
    await apw(s, { op: 'approve', id: one, confirm_own: true, confirm_duplicate: true });
    await expect(photo({ op: 'add', bill_id: one, ...file('f'), replace: d.id })).rejects.toThrow(/cannot be changed/);
  });
});
