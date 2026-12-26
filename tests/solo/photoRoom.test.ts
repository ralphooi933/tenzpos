// The photos on a device have a total by size, and old ones can be removed after a copy was saved. A move sends them after
// the tablet has switched, one at a time, and can be stopped and carried on at any time.
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { removablePhotos, removePhotos } from '../../src/backoffice/services/ap';
import { newId } from '../../src/solo/move/ids';
import { upload } from '../../src/solo/move/move';
import { sendPhotos } from '../../src/solo/move/photos';
import { MoveError } from '../../src/solo/move/server';
import { officeDeps } from '../../src/solo/officeDeps';
import { backOfficeUser, storageInfo } from '../../src/solo/shop';
import { localTransport } from '../../src/solo/transport';
import { fakeServer, otherShopsServer, populatedSolo, setup, call, type FakeServer, type Solo } from './move-kit';

let solo: Solo;
let server: PGlite;
const id = () => crypto.randomUUID();
/** A 300,000 byte JPEG as base64. */
const DATA = `/9j/${'A'.repeat(399996)}`;
let supplier: string;

const rows = async <T>(sql: string, args: unknown[] = []) => (await solo.db.query<T>(sql, args)).rows;
const office = () => officeDeps(solo.db, solo.shop.ownerUserId, new Map());
const usage = async () => (await rows<{ u: { bytes: number; maxBytes: number } }>('select app.ap_photo_usage($1) as u', [solo.shop.shopId]))[0]!.u;

/** An approved bill of `date` with one photo. */
async function billWithPhoto(date: string): Promise<string> {
  const s = solo.shop.shopId;
  const [bill, photo] = [id(), id()];
  await rows(`insert into ap_bills (shop_id, id, kind, supplier_id, number, bill_date, total_sen, request_id) values ($1, $2, 'bill', $3, $4, $5, 500, $6)`, [s, bill, supplier, bill.slice(0, 8), date, id()]);
  await rows(`insert into ap_photos (shop_id, id, ap_bill_id, request_id, page, mime, size_bytes, quality) values ($1, $2, $3, $4, 1, 'image/jpeg', 300000, 'good')`, [s, photo, bill, id()]);
  await rows('insert into ap_photo_data (shop_id, ap_photo_id, data) values ($1, $2, $3)', [s, photo, DATA]);
  await rows(`update ap_bills set status = 'approved', photos_at_approval = 1 where shop_id = $1 and id = $2`, [s, bill]);
  return photo;
}

let old: string;
const fresh: string[] = [];

beforeAll(async () => {
  setup();
  solo = await populatedSolo();
  server = await otherShopsServer();
  supplier = id();
  await rows(`insert into suppliers (shop_id, id, name) values ($1, $2, 'Flour man')`, [solo.shop.shopId, supplier]);
  old = await billWithPhoto('2024-01-05');
  const today = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < 2; i++) fresh.push(await billWithPhoto(today));
});

describe('the room for photos on a device', () => {
  it('is counted by size, warns before it is full, and then refuses the photo but not the bill', async () => {
    expect(await usage()).toMatchObject({ bytes: 900_000, maxBytes: 104_857_600 });
    await rows('update app.deployment_config set solo_photo_max_bytes = 1100000');
    expect((await storageInfo(solo.db)).warning).toContain('For your accountant');
    const till = localTransport(solo.db, solo.shop.deviceUserId);
    const staff_id = (await rows<{ id: string }>(`select id from staff where role = 'owner'`))[0]!.id;
    const bill = id();
    expect(await till.rpc('bill_counter_draft', { p: { staff_id, request_id: bill, supplier_name: 'Flour man', number: 'D-1', date: '2026-01-05', total_sen: 100, note: '' } }))
      .toMatchObject({ status: 'ok' });
    expect(await till.rpc('bill_counter_photo', { p: { staff_id, bill_request_id: bill, request_id: id(), mime: 'image/jpeg', data: DATA, quality: 'good', problem: '' } }))
      .toEqual({ status: 'full' });
    await rows('update app.deployment_config set solo_photo_max_bytes = 104857600');
  });

  it('lets only the owner remove, and only old photos; the row, its hash and who removed it stay', async () => {
    const list = await removablePhotos(office());
    expect(list.map((p) => p.id)).toEqual([old]);
    const managerRole = (await rows<{ id: string }>(`select id from shop_roles where shop_id = $1 and 'bookkeeping' = any(permissions) limit 1`, [solo.shop.shopId]))[0];
    if (managerRole) {
      await rows(`update staff set role_id = $2 where shop_id = $1 and name = 'Ben'`, [solo.shop.shopId, managerRole.id]);
      const ben = (await rows<{ id: string }>(`select id from staff where name = 'Ben'`))[0]!.id;
      const manager = await backOfficeUser(solo.db, solo.shop, ben);
      await expect(removePhotos(officeDeps(solo.db, manager!, new Map()), [old])).rejects.toThrow();
    }
    // A recent one is left alone even when asked for.
    expect(await removePhotos(office(), [old, fresh[0]!])).toEqual({ removed: 1 });
    const kept = await rows<{ removed_label: string; removed_sha256: string; removed_at: unknown }>('select removed_label, removed_sha256, removed_at from ap_photos where id = $1', [old]);
    expect(kept[0]!.removed_at).not.toBeNull();
    expect(kept[0]!.removed_label).not.toBe('');
    expect(kept[0]!.removed_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await rows('select 1 from ap_photo_data where ap_photo_id = $1', [old])).toEqual([]);
    expect((await usage()).bytes).toBe(600_000);
    // The flag that let it through does not stay open.
    await expect(solo.db.query('delete from ap_photo_data')).rejects.toThrow(/cannot be changed/);
  });

  it('never removes on a server', async () => {
    const link = await fakeServer(server);
    await call(server, link.userId, 'create_shop_accepting', { p_name: 'Hosted', p_terms_version: (await import('../../src/shared/terms')).TERMS_VERSION });
    await expect(call(server, link.userId, 'bo_ap_photo_prune', { p: { op: 'list' } })).rejects.toThrow(/never removed on a server/);
  });
});

describe('moving the photos', () => {
  let link: FakeServer;
  let shop: string;
  const args = () => ({ deps: solo.deps, db: solo.db, shop: solo.shop, server: link, acceptedTerms: true });
  const onServer = async () =>
    Number((await server.query<{ n: number }>('select count(*)::int as n from ap_photo_data where shop_id = $1', [shop])).rows[0]!.n);
  const send = () => sendPhotos({ db: solo.db, shopId: solo.shop.shopId, newShopId: shop, server: link });

  it('says before anything is sent that the account may not take them', async () => {
    link = await fakeServer(server);
    await server.query('update app.deployment_config set import_trial_bytes = 600000');
    const result = await upload(args());
    expect(result).toMatchObject({ ok: false, photos: { left: 2 } });
    expect(link.calls).not.toContain('create_shop_accepting');
    await server.query('update app.deployment_config set import_trial_bytes = 629145600');
  });

  it('copies the records without them, so the tablet can switch first', async () => {
    const result = await upload(args());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    shop = result.shopId;
    expect(link.calls).not.toContain('bo_import_photo');
    expect(await onServer()).toBe(0);
  });

  it('goes on to the next photo when the server refuses one', async () => {
    link.calls.length = 0;
    link.fail = (name) => (name === 'bo_import_photo' ? new MoveError('rejected: that file is not what it says it is') : null);
    expect(await send()).toEqual({ left: 2, problem: 'The server refused some photos: that file is not what it says it is.' });
    expect(link.calls.filter((c) => c === 'bo_import_photo')).toHaveLength(2);
    link.fail = null;
  });

  it('carries on after a lost connection without sending a photo twice, and is not done until all are there', async () => {
    let seen = 0;
    link.fail = (name) => (name === 'bo_import_photo' && ++seen === 2 ? new MoveError('Cannot reach the server.') : null);
    expect(await send()).toEqual({ left: 1, problem: 'Cannot reach the server.' });
    link.fail = (name) => (name === 'bo_import_photo' ? new MoveError('rejected: the file is too large') : null);
    expect(await send()).toEqual({ left: 1, problem: 'the file is too large' });
    link.fail = null;
    link.calls.length = 0;
    expect(await send()).toBeNull();
    expect(link.calls.filter((c) => c === 'bo_import_photo')).toHaveLength(1);
    expect(await onServer()).toBe(2);
    const moved = await server.query<{ removed_sha256: string | null }>('select removed_sha256 from ap_photos where shop_id = $1 and id = $2', [shop, await newId(shop, old)]);
    expect(moved.rows[0]!.removed_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never counts a picture the server has no record of as sent', async () => {
    const extra = await billWithPhoto(new Date().toISOString().slice(0, 10));
    expect(await send()).toMatchObject({ left: 1 });
    expect((await rows('select 1 from ap_photo_data where ap_photo_id = $1', [extra])).length).toBe(1);
  });
});
