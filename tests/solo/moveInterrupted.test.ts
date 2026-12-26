// The move with photos, stopped, repeated and killed at the worst moments.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendBills } from '../../src/counter/services/billSend';
import * as billQueue from '../../src/shared/billQueue';
import { clearQueue, queued, queueSends } from '../../src/shared/billQueue';
import { finishQueueMove, noteLeft, type Moved } from '../../src/solo/move/afterSwitch';
import { sendPhotos } from '../../src/solo/move/photos';
import { newId } from '../../src/solo/move/ids';
import { sendOffice, sendOldPhotos } from '../../src/solo/move/leftBehind';
import { addTabletLogin, claimSwitch, switchTablet, upload } from '../../src/solo/move/move';
import { MoveError } from '../../src/solo/move/server';
import { localTransport } from '../../src/solo/transport';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser } from '../server/harness';
import { billWithPhoto, call, fakeServer, otherShopsServer, PHOTO, populatedSolo, setup, type FakeServer, type Solo } from './move-kit';

vi.mock('../../src/shared/billQueue', async (real) => {
  const m = await real<typeof import('../../src/shared/billQueue')>();
  return { ...m, moveSends: vi.fn(m.moveSends) };
});

let solo: Solo;
let server: PGlite;
let photos: string[];
const args = (link: FakeServer) => ({ deps: solo.deps, db: solo.db, shop: solo.shop, server: link, acceptedTerms: true });
const offline = () => new MoveError('Cannot reach the server.');
const limit = (n: number) => server.query('update app.deployment_config set import_trial_bytes = $1', [n]);
const count = async (sql: string, a: unknown[] = []) => Number((await server.query<{ n: number }>(sql, a)).rows[0]!.n);
const sell = () => solo.db.query('insert into suppliers (shop_id, id, name) values ($1, $2, $3)', [solo.shop.shopId, crypto.randomUUID(), `Man ${crypto.randomUUID()}`]);

beforeAll(async () => {
  setup();
  solo = await populatedSolo();
  server = await otherShopsServer();
  photos = [await billWithPhoto(solo, '2024-01-05'), await billWithPhoto(solo, '2024-01-06')];
});

describe('a copy that was stopped', () => {
  it('is not refused for size because its own pieces are already there', async () => {
    const link = await fakeServer(server);
    link.fail = (name) => (name === 'bo_import_commit' ? offline() : null);
    await expect(upload(args(link))).rejects.toThrow('Cannot reach');
    link.fail = null;
    const sent = await count('select sum(c.bytes)::int as n from app.import_chunks c join app.import_jobs j on j.id = c.job_id where j.started_by = $1', [link.userId]);
    // Room for the whole shop with its photos, and half the records again.
    await limit(Math.round(sent * 1.5) + 2 * PHOTO.length);
    const again = await upload(args(link)).finally(() => limit(629_145_600));
    expect(again).toMatchObject({ ok: true });
  });
});

describe('a free trial that sells between the copy and the switch', () => {
  it('is not out of moves through copies no tablet ever used, though their bytes count', async () => {
    await solo.deps.db.meta.delete('soloMove');
    const link = await fakeServer(server);
    // Three is the number of moves of a free trial; each day's copy replaces the one before.
    for (let day = 1; day <= 4; day += 1) {
      await expect(upload({ ...args(link), fresh: day > 1 }), `day ${day}`).resolves.toMatchObject({ ok: true });
      await sell();
    }
    expect(await upload(args(link))).toMatchObject({ ok: false, outdated: true });
    const mine = 'from app.import_jobs where started_by = $1';
    expect(await count(`select count(*)::int as n ${mine} and used`, [link.userId])).toBe(0);
    const bytes = () => count(`select coalesce((select sum(c.bytes) from app.import_chunks c join app.import_jobs j on j.id = c.job_id where j.started_by = $1), 0)::int
      + coalesce((select sum(p.bytes) from app.import_past p where p.user_id = $1), 0)::int as n`, [link.userId]);
    const before = await bytes();
    // Deleting an old, unused copy does not make it a move either; its bytes stay counted.
    await server.query(`delete from app.import_jobs where started_by = $1`, [link.userId]);
    expect(await count('select count(*)::int as n from app.import_past where user_id = $1 and not counted', [link.userId])).toBe(4);
    expect(await bytes()).toBe(before);
    await expect(upload({ ...args(link), fresh: true })).resolves.toMatchObject({ ok: true });
  });
});

describe('who may send the pictures of a moved shop', () => {
  let link: FakeServer;
  let shop: string;
  let photo: string;
  beforeAll(async () => {
    await solo.deps.db.meta.delete('soloMove');
    link = await fakeServer(server);
    const r = await upload(args(link));
    if (!r.ok) throw new Error('not moved');
    shop = r.shopId;
    photo = await newId(shop, photos[0]!);
  });
  const send = (user: string | null, more: object = {}) => call(server, user, 'bo_import_photo', { p: { shop, id: photo, data: PHOTO, ...more } });

  it('nobody but an owner of it, and only the picture that the row describes', async () => {
    const stranger = await addAuthUser(server);
    await call(server, stranger, 'create_shop_accepting', { p_name: 'Stranger', p_terms_version: TERMS_VERSION });
    const manager = await addAuthUser(server);
    await server.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'manager')`, [shop, manager]);
    for (const user of [stranger, manager]) {
      await expect(send(user)).rejects.toThrow(/not owner/);
      await expect(call(server, user, 'bo_import_photos', { p: { shop } })).rejects.toThrow(/not owner/);
    }
    await expect(send(null)).rejects.toThrow();
    await expect(send(link.userId, { data: 'AAAA' })).rejects.toThrow(/not what it says/);
    await expect(send(link.userId, { data: `AAAA${PHOTO.slice(4)}` })).rejects.toThrow(/not what it says/);
    await expect(send(link.userId, { data: 'file:x' })).rejects.toThrow(/cannot be kept/);
    await expect(send(link.userId, { id: crypto.randomUUID() })).rejects.toThrow(/no such photo/);
    await expect(call(server, link.userId, 'bo_ap_photo_prune', { p: { op: 'remove', ids: [photo] } })).rejects.toThrow(/never removed/);
    expect(await count('select count(*)::int as n from app.photo_writing')).toBe(0);
  });

  it('not a second owner past what the account that moved the shop may bring in, nor past one move', async () => {
    const second = await addAuthUser(server);
    await server.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [shop, second]);
    await limit(1000); // the mover's account is far over
    try {
      await expect(send(link.userId)).rejects.toThrow(/as much as/);
      await expect(send(second)).rejects.toThrow(/as much as/);
    } finally {
      await limit(629_145_600);
    }
    await server.query('update app.deployment_config set import_max_bytes = $1', [PHOTO.length]);
    try {
      await send(second);
      expect(await count('select photo_bytes::int as n from app.import_jobs where shop_id = $1', [shop])).toBe(PHOTO.length);
      const next = await newId(shop, photos[1]!);
      await expect(send(second, { id: next })).rejects.toThrow(/too much data/);
    } finally {
      await server.query('update app.deployment_config set import_max_bytes = 314572800');
    }
  });
});

/** Switches `solo` to a copy of itself on the server; the queue holds what `fill` puts there. */
async function switched(email: string, fill: (newShop: string) => Promise<void>) {
  await solo.deps.db.meta.delete('soloMove');
  const link = await fakeServer(server);
  const r = await upload(args(link));
  if (!r.ok) throw new Error(JSON.stringify(r));
  const device = await addAuthUser(server, email);
  const login = await addTabletLogin(link, r.shopId, { email, password: 'x' });
  const client = { auth: { signInWithPassword: async () => ({ error: null }), signOut: async () => ({}) } } as unknown as SupabaseClient;
  const transport = localTransport(server, device);
  // Bookkeeping is on for the moved shop, so nothing but the move itself can stop a bill.
  await server.query('insert into app.books_entitlements (shop_id) values ($1)', [r.shopId]);
  await fill(r.shopId);
  await switchTablet({ deps: solo.deps, db: solo.db, shop: solo.shop, address: link.address, newShopId: r.shopId, login, client, transport });
  return { link, transport, shop: r.shopId };
}

describe('bills still waiting when the tablet is switched', () => {
  // The first is the ordinary switch, so a failure of the second is the kill's doing.
  it.each([['the switch ends normally', false], ['the app is killed before they were moved over', true]])('are sent to the moved shop when %s', async (_, killed) => {
    solo = await populatedSolo();
    await clearQueue();
    const bill = crypto.randomUUID();
    const { transport, shop } = await switched(`till-${String(killed)}@server.test`, async () => {
      const staff = (await solo.deps.db.staff.toArray()).find((s) => s.role === 'owner')!.id;
      await queueSends([{
        id: bill, fn: 'bill_counter_draft', bill, label: 'Bill', createdAt: 1, shop: solo.shop.shopId,
        p: { staff_id: staff, request_id: bill, supplier_name: 'Flour man', number: 'K-1', date: '2026-01-05', total_sen: 100, note: '' },
      }]);
      if (killed) vi.mocked(billQueue.moveSends).mockRejectedValueOnce(new Error('killed'));
    });
    // The app starts again as a tablet of the new shop.
    expect((await solo.deps.db.meta.get('shopId'))?.value).toBe(shop);
    await sendBills(transport, solo.deps.db);
    expect(await queued()).toEqual([]);
    await finishQueueMove(solo.deps.db);
    expect(await count('select count(*)::int as n from ap_bills where shop_id = $1', [shop])).toBe(1);
  });
});

describe('after the switch, with the app closed in between', () => {
  it('sends the old photos and the back office’s waiting pages with the owner signed in', async () => {
    solo = await populatedSolo();
    await clearQueue();
    await billWithPhoto(solo, '2024-01-05');
    const draft = crypto.randomUUID();
    const supplier = crypto.randomUUID();
    await solo.db.query('insert into suppliers (shop_id, id, name) values ($1, $2, $3)', [solo.shop.shopId, supplier, 'Sugar man']);
    await solo.db.query(`insert into ap_bills (shop_id, id, kind, supplier_id, number, bill_date, total_sen, request_id) values ($1, $2, 'bill', $3, 'S-1', '2026-01-05', 500, $4)`,
      [solo.shop.shopId, draft, supplier, crypto.randomUUID()]);
    const { link, shop } = await switched('till-office@server.test', async () => {
      const page = crypto.randomUUID();
      await queueSends([{
        id: page, fn: 'bo_ap_photo', bill: draft, label: 'Page 1', createdAt: 1, shop: solo.shop.shopId,
        p: { op: 'add', bill_id: draft, request_id: page, mime: 'image/jpeg', data: PHOTO, quality: 'good', problem: '' },
      }]);
    });
    await solo.db.close();
    await sendOffice(link, shop);
    expect(await queued()).toEqual([]);
    expect(await sendOldPhotos({ server: link, newShopId: shop, name: solo.name })).toBeNull();
    expect(await count('select count(*)::int as n from ap_photo_data where shop_id = $1', [shop])).toBe(2);
    expect(await count('select count(*)::int as n from app.import_jobs where started_by = $1', [link.userId])).toBe(1);
  });
});

describe('a free trial whose switch did not go through', () => {
  it('is not out of moves: the tablet never used those copies', async () => {
    solo = await populatedSolo();
    const link = await fakeServer(server);
    for (let day = 1; day <= 4; day += 1) {
      const r = await upload({ ...args(link), fresh: day > 1 });
      expect(r, `day ${day}`).toMatchObject({ ok: true });
      // "Switch this tablet": the server notes it, then making the tablet's login fails. The owner goes back to selling.
      if (r.ok) await claimSwitch(solo.deps, link, r.shopId);
      await sell();
      expect(await upload(args(link))).toMatchObject({ ok: false, outdated: true });
    }
  });

  it('counts the copy once the tablet has switched and reported in', async () => {
    await solo.deps.db.meta.delete('soloMove');
    const link = await fakeServer(server);
    const r = await upload(args(link));
    if (!r.ok) throw new Error('not moved');
    const used = () => count('select count(*)::int as n from app.import_jobs where started_by = $1 and used', [link.userId]);
    await claimSwitch(solo.deps, link, r.shopId);
    expect(await used()).toBe(0);
    await server.query('insert into device_status (shop_id, device_id, reported_at, pending_actions, problems) values ($1, $2, now(), 0, 0)', [r.shopId, 'T1']);
    expect(await used()).toBe(1);
  });
});

describe('photos the server has no record of', () => {
  it('are still said to be only on this tablet when the connection drops at the last question', async () => {
    solo = await populatedSolo();
    await billWithPhoto(solo, '2024-01-05');
    const link = await fakeServer(server);
    const r = await upload(args(link));
    if (!r.ok) throw new Error('not moved');
    const send = async () => {
      const p = await sendPhotos({ db: solo.db, shopId: solo.shop.shopId, newShopId: r.shopId, server: link });
      await noteLeft(solo.deps.db, p); // as OldCopy and MoveScreen do
      return p;
    };
    await send();
    // A bill the moved shop has no record of, photographed on a tablet that joined it.
    await billWithPhoto(solo, '2024-02-01');
    await solo.deps.db.meta.put({ key: 'soloMoved', value: { at: 'x', shop: r.shopId, photosLeft: 2 } satisfies Moved });
    const left = async () => ((await solo.deps.db.meta.get('soloMoved'))!.value as Moved).photosLeft;
    // Never reached: nothing is confirmed, and the note stays.
    link.fail = (name) => (name === 'bo_import_photos' ? offline() : null);
    expect(await send()).toMatchObject({ left: 2, unconfirmed: true });
    expect(await left()).toBe(2);
    let asked = 0;
    link.fail = (name) => (name === 'bo_import_photos' && (asked += 1) === 2 ? offline() : null);
    expect((await send())?.left).toBe(1);
    link.fail = null;
    expect((await send())?.left).toBe(1); // the server itself says one is missing
    expect(await left()).toBe(1);
  });
});
