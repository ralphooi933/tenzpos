import type { SupabaseClient } from '@supabase/supabase-js';
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { clearQueue, queued, queueSends } from '../../src/shared/billQueue';
import { refundSale } from '../../src/counter/services/refunds';
import { completeSale } from '../../src/counter/services/sales';
import { openShift } from '../../src/counter/services/shift';
import { dumpCounter } from '../../src/solo/backup/counterData';
import { newId } from '../../src/solo/move/ids';
import { addTabletLogin, cancelMove, claimSwitch, loadMove, MOVE_KEY, MOVED_KEY, saveMove, switchTablet, upload } from '../../src/solo/move/move';
import { sendPhotos } from '../../src/solo/move/photos';
import { localSummary } from '../../src/solo/move/read';
import { MoveError } from '../../src/solo/move/server';
import { localRuntime } from '../../src/counter/ui/SyncContext';
import { localTransport } from '../../src/solo/transport';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser } from '../server/harness';
import { addEverything } from './move-everything';
import { fakeServer, otherShopsServer, PIN, populatedSolo, setup, snapshot, type FakeServer, type Solo } from './move-kit';

let solo: Solo;
let server: PGlite;

beforeAll(async () => {
  setup();
  solo = await populatedSolo();
  await addEverything(solo);
  server = await otherShopsServer();
});

const args = (link: FakeServer, s: Solo = solo) => ({ deps: s.deps, db: s.db, shop: s.shop, server: link, acceptedTerms: true });
const n = async (sql: string, values: unknown[]) => Number((await server.query<{ n: number }>(sql, values)).rows[0]!.n);
const shopsOf = async (user: string) => (await server.query<{ id: string }>('select shop_id as id from shop_members where user_id = $1', [user])).rows.map((r) => r.id);
const offline = () => new MoveError('Cannot reach the server.');

describe('moving a populated Solo shop to a server with other shops', () => {
  let link: FakeServer;
  let others: Record<string, string>;
  let shopId: string;
  const before = { sales: 0, variants: 0 };

  it('survives the connection failing at every step, one try after another, and leaves the tablet as it was', async () => {
    others = await snapshot(server, []);
    link = await fakeServer(server);
    const counter = await dumpCounter(solo.deps.db);
    const tablet = await localSummary(solo.db, solo.shop.shopId);
    const steps: Array<[string, number]> = [
      ['bo_import_status', 1], ['create_shop_accepting', 1], ['set_active_shop', 1], ['bo_import_start', 1], ['bo_import_chunk', 1],
      ['bo_import_chunk', 5], ['bo_import_commit', 1],
    ];
    for (const [step, at] of steps) {
      let seen = 0;
      link.fail = (name) => (name === step && ++seen === at ? offline() : null);
      await expect(upload(args(link)), `${step} ${at}`).rejects.toThrow('Cannot reach');
    }
    link.fail = null;
    expect(await localSummary(solo.db, solo.shop.shopId)).toEqual(tablet);
    // Only the move's own note was added to the counter.
    expect(await dumpCounter(solo.deps.db)).toEqual(counter);
  });

  it('arrives with equal totals, in one new shop, leaving the other shops byte for byte as they were', async () => {
    link.calls.length = 0;
    const result = await upload(args(link));
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    shopId = result.shopId;
    expect(await shopsOf(link.userId)).toEqual([shopId]);
    // Pieces that arrived before are not sent again.
    expect(link.calls.filter((c) => c === 'create_shop_accepting')).toEqual([]);
    expect(result.summary).toEqual(await localSummary(solo.db, solo.shop.shopId));
    expect(result.summary['sales.total_sen']).toBeGreaterThan(0);
    expect(result.summary['members.credit_sen']).toBeGreaterThan(0);
    before.sales = Number(result.summary['rows.sales']);
    before.variants = Number(result.summary['rows.variants']);
    expect(await snapshot(server, [shopId])).toEqual(others);
  });

  it('keeps receipt numbers, business dates and ledgers, and gives the ids the tablet expects', async () => {
    const mine = await solo.db.query<{ id: string; receipt_no: string; business_date: unknown; total_sen: number }>('select id, receipt_no, business_date::text, total_sen from sales order by receipt_no');
    const theirs = await server.query<{ id: string; receipt_no: string; business_date: unknown; total_sen: number }>('select id, receipt_no, business_date::text, total_sen from sales where shop_id = $1 order by receipt_no', [shopId]);
    expect(theirs.rows).toEqual(await Promise.all(mine.rows.map(async (r) => ({ ...r, id: await newId(shopId, r.id) }))));
    for (const table of ['stock_movements', 'points_ledger', 'credit_ledger', 'shifts', 'refunds', 'cash_movements', 'vouchers', 'deposits']) {
      const here = Number((await solo.db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n);
      expect(await n(`select count(*)::int as n from ${table} where shop_id = $1`, [shopId]), table).toBe(here);
    }
    // Bill photos are sent after the data, unchanged, and the bill's payment went with the data.
    expect(await sendPhotos({ db: solo.db, shopId: solo.shop.shopId, newShopId: shopId, server: link })).toBeNull();
    for (const table of ['supplier_banks', 'ap_bills', 'ap_photos', 'ap_photo_data', 'ap_payments', 'ap_allocations']) {
      expect(await n(`select count(*)::int as n from ${table} where shop_id = $1`, [shopId]), table).toBe(1);
    }
    expect(await n('select length(data) as n from ap_photo_data where shop_id = $1', [shopId])).toBe(400000);
    expect(await n('select settled_sen::int as n from ap_bills where shop_id = $1', [shopId])).toBe(200);
    // Pictures went to the new shop's own folder.
    expect([...link.uploads.keys()].every((k) => k.startsWith(`${shopId}/`))).toBe(true);
    expect([...link.uploads.keys()].some((k) => k.startsWith(`${shopId}/logo-`))).toBe(true);
    expect(await n(`select count(*)::int as n from items where shop_id = $1 and photo_url like 'data:%'`, [shopId])).toBe(0);
    expect(await n(`select count(*)::int as n from change_log where shop_id = $1 and table_name = 'variants'`, [shopId])).toBe(before.variants);
  });

  it('switches the tablet in one step, and then sells on the server with nothing sent twice', async () => {
    const email = 'till@server.test';
    const device = await addAuthUser(server, email);
    const login = await addTabletLogin(link, shopId, { email, password: 'x' });
    const client = { auth: { signInWithPassword: async () => ({ error: null }), signOut: async () => ({}) } } as unknown as SupabaseClient;
    const transport = localTransport(server, device);
    const switchArgs = { deps: solo.deps, db: solo.db, shop: solo.shop, address: link.address, newShopId: shopId, login, client, transport };

    // A login that does not work changes nothing.
    const counter = await dumpCounter(solo.deps.db);
    const refused = { auth: { signInWithPassword: async () => ({ error: new Error('no') }) } } as unknown as SupabaseClient;
    await expect(switchTablet({ ...switchArgs, client: refused })).rejects.toThrow('could not sign in');
    const down = { rpc: async () => { throw new Error('offline'); } };
    await expect(switchTablet({ ...switchArgs, transport: down })).rejects.toThrow('offline');
    expect(await dumpCounter(solo.deps.db)).toEqual(counter);

    const last = (await solo.deps.db.sales.toArray()).length;
    // A receipt photo that was still waiting goes along, with the ids its expense has on the server.
    const expense = '0b0e7a52-1111-4222-8333-444455556666';
    await queueSends([{ id: 'w1', fn: 'bo_money_write', p: { op: 'expense_photo', id: expense, data: 'AAAA' }, bill: expense, label: 'Rent', createdAt: 1, shop: switchArgs.shop.shopId }]);
    await switchTablet(switchArgs);
    const there = await newId(switchArgs.newShopId, expense);
    expect(await queued()).toEqual([expect.objectContaining({ shop: switchArgs.newShopId, bill: there, p: { op: 'expense_photo', id: there, data: 'AAAA' } })]);
    await clearQueue();
    const meta = async (key: string) => (await solo.deps.db.meta.get(key))?.value;
    expect(await meta('shopId')).toBe(shopId);
    expect(await meta('syncConfig')).toEqual({ url: link.address.url, anonKey: 'anon' });
    expect(await meta('appMode')).toMatchObject({ run: 'server' });
    expect(await meta(MOVED_KEY)).toMatchObject({ url: link.address.url });
    expect(await meta(MOVE_KEY)).toBeUndefined();
    expect(await solo.deps.db.outbox.count()).toBe(0);
    // The old on-device shop is still there, unchanged.
    expect((await localSummary(solo.db, solo.shop.shopId))['rows.sales']).toBe(before.sales);

    const sync = localRuntime(solo.deps, transport);
    const flush = async () => {
      for (let i = 0; i < 40; i++) {
        sync.scheduler!.syncNow();
        await new Promise((r) => setTimeout(r, 700));
        await sync.scheduler!.settled();
        if ((await solo.deps.db.outbox.count()) === 0) break;
      }
    };
    await flush();
    // Everything pulled from the server lands on the records already here: no second copy of anything.
    expect((await solo.deps.db.sales.toArray()).length).toBe(last);
    expect((await solo.deps.db.variants.toArray()).length).toBe(before.variants);
    expect(await n('select count(*)::int as n from sales where shop_id = $1', [shopId])).toBe(before.sales);

    // The shift that was open on the tablet is open on the server: sell in it, and the owner's PIN still approves a refund.
    const coffee = (await solo.deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!;
    const receipts = (await solo.deps.db.sales.toArray()).map((s) => s.receiptNo);
    const sold = await completeSale(solo.deps, {
      requestId: crypto.randomUUID(),
      staffId: (await solo.deps.db.staff.toArray()).find((x) => x.role === 'owner')!.id,
      cart: { lines: [{ lineId: crypto.randomUUID(), variantId: coffee.id, qty: 1, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
      tenderedSen: 1000,
    });
    expect(receipts).not.toContain(sold.sale.receiptNo);
    const ownerNow = (await solo.deps.db.staff.toArray()).find((s) => s.role === 'owner')!;
    await refundSale(solo.deps, {
      requestId: crypto.randomUUID(), staffId: ownerNow.id, ownerPin: PIN, saleId: sold.sale.id, reason: 'Test',
      lines: [{ saleLineId: sold.lines[0]!.id, qty: 1, restock: true }],
    });
    await flush();
    sync.scheduler!.stop();
    expect(await solo.deps.db.syncProblems.toArray()).toEqual([]);
    expect(await n('select count(*)::int as n from sales where shop_id = $1', [shopId])).toBe(before.sales + 1);
    expect(await n('select count(*)::int as n from (select receipt_no from sales where shop_id = $1 group by 1 having count(*) > 1) d', [shopId])).toBe(0);
    expect(await snapshot(server, [shopId])).toEqual(others);
  });
});

describe('selling between the copy and the switch', () => {
  it('refuses the out-of-date copy and makes a new one, and cancelling loses nothing', async () => {
    const s = await populatedSolo();
    const link = await fakeServer(server);
    const first = await upload(args(link, s));
    expect(first).toMatchObject({ ok: true });
    // The app was closed here; the owner went back to selling.
    const owner = (await s.deps.db.staff.toArray()).find((x) => x.role === 'owner')!;
    const coffee = (await s.deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!;
    await completeSale(s.deps, {
      requestId: crypto.randomUUID(), staffId: owner.id,
      cart: { lines: [{ lineId: crypto.randomUUID(), variantId: coffee.id, qty: 1, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
      tenderedSen: 1000,
    });
    await expect(upload(args(link, s))).rejects.toThrow('still being saved');
    const sync = localRuntime(s.deps, localTransport(s.db, s.shop.deviceUserId));
    for (let i = 0; i < 40 && (await s.deps.db.outbox.count()) > 0; i++) {
      sync.scheduler!.syncNow();
      await new Promise((r) => setTimeout(r, 700));
      await sync.scheduler!.settled();
    }
    sync.scheduler!.stop();

    const again = await upload(args(link, s));
    expect(again).toMatchObject({ ok: false, outdated: true });
    if (again.ok) return;
    expect(again.differences?.map((d) => d.key)).toContain('sales.total_sen');

    const fresh = await upload({ ...args(link, s), fresh: true });
    expect(fresh).toMatchObject({ ok: true });
    if (!first.ok || !fresh.ok) return;
    expect(fresh.shopId).not.toBe(first.shopId);

    await saveMove(s.deps, { url: 'x' });
    await cancelMove(s.deps, link);
    expect(await loadMove(s.deps)).toBeNull();
    expect((await s.deps.db.sales.toArray()).length).toBe(5);
  });

  it('finds its finished copy again when the answer to the last step was lost', async () => {
    const s = await populatedSolo();
    const link = await fakeServer(server);
    link.lose = (name) => name === 'bo_import_commit';
    await expect(upload(args(link, s))).rejects.toThrow('Cannot reach');
    expect((await loadMove(s.deps))?.finishing).toBe(true);
    link.lose = null;
    link.calls.length = 0;
    expect(await upload(args(link, s))).toMatchObject({ ok: true });
    expect(link.calls).not.toContain('bo_import_chunk');
    expect(await shopsOf(link.userId)).toHaveLength(1);
  });

  it('cancelling an unfinished upload clears it from the server', async () => {
    const s = await populatedSolo();
    const link = await fakeServer(server);
    link.fail = (name, k) => (name === 'bo_import_chunk' && k === 3 ? offline() : null);
    await expect(upload(args(link, s))).rejects.toThrow('Cannot reach');
    link.fail = null;
    await cancelMove(s.deps, link);
    expect(await n('select count(*)::int as n from app.import_jobs where started_by = $1', [link.userId])).toBe(0);
    expect((await localSummary(s.db, s.shop.shopId))['rows.sales']).toBe(4);
  });
});

describe('moving with an account whose free trial is used', () => {
  it('says to subscribe for the new shop instead of showing a server error', async () => {
    const again = await fakeServer(server);
    await again.rpc('create_shop_accepting', { p_name: 'First', p_terms_version: TERMS_VERSION });
    const fresh = await populatedSolo();
    await expect(upload({ ...args(again, fresh), fresh: true })).rejects.toThrow('no free trial');
  });
});

describe('a second tablet that the owner adds to a shop already moved', () => {
  it('asks first, then joins as T2 without touching T1, and their receipt numbers never meet', async () => {
    const s = await populatedSolo();
    const link = await fakeServer(server);
    const first = await upload(args(link, s));
    expect(first).toMatchObject({ ok: true });
    if (!first.ok) return;
    // The first tablet (another one, with its own key) takes the shop.
    const other = 'first-tablet-key-000000';
    await link.rpc('bo_import_switched', { p: { shop: first.shopId, key: other, replace: false } });
    const t1 = await addAuthUser(server, 't1@extra.test');
    await link.rpc('set_active_shop', { p_shop: first.shopId });
    await link.rpc('bo_provision_device', { p_email: 't1@extra.test', p_device_id: 'T1' });

    const told = await upload(args(link, s));
    expect(told).toMatchObject({ ok: false, moved: { at: expect.any(String) } });
    await expect(claimSwitch(s.deps, link, first.shopId)).rejects.toThrow('already moved');

    const joined = await upload({ ...args(link, s), replace: true });
    expect(joined).toMatchObject({ ok: true, replacement: true, shopId: first.shopId });
    const deviceId = await claimSwitch(s.deps, link, first.shopId, true);
    expect(deviceId).toBe('T2');
    const t2 = await addAuthUser(server, 't2@extra.test');
    const login = await addTabletLogin(link, first.shopId, { email: 't2@extra.test', password: 'x' }, deviceId);
    const client = { auth: { signInWithPassword: async () => ({ error: null }), signOut: async () => ({}) } } as unknown as SupabaseClient;
    const transport = localTransport(server, t2);
    await switchTablet({ deps: s.deps, db: s.db, shop: s.shop, address: link.address, newShopId: first.shopId, login, deviceId, client, transport });
    expect((await s.deps.db.settings.get('settings'))?.deviceId).toBe('T2');
    expect((await s.deps.db.shifts.toArray()).filter((x) => !x.closedAt)).toEqual([]);

    const sync = localRuntime(s.deps, transport);
    const flush = async () => {
      for (let i = 0; i < 40; i++) {
        sync.scheduler!.syncNow();
        await new Promise((r) => setTimeout(r, 700));
        await sync.scheduler!.settled();
        if ((await s.deps.db.outbox.count()) === 0) break;
      }
    };
    await flush();
    // One shift is open at a time in an outlet, on the server: the owner closes the first tablet's before this one opens its own.
    await server.query('update shifts set closed_at = now(), closed_by = opened_by, counted_cash_sen = 0, expected_cash_sen = 0 where shop_id = $1 and closed_at is null', [first.shopId]);
    const owner = (await s.deps.db.staff.toArray()).find((x) => x.role === 'owner')!;
    const coffee = (await s.deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!;
    await openShift(s.deps, owner.id, 1000);
    const sold = await completeSale(s.deps, {
      requestId: crypto.randomUUID(), staffId: owner.id,
      cart: { lines: [{ lineId: crypto.randomUUID(), variantId: coffee.id, qty: 1, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
      tenderedSen: 1000,
    });
    expect(sold.sale.receiptNo).toBe('T2-000001');
    await flush();
    sync.scheduler!.stop();
    expect(await s.deps.db.syncProblems.toArray()).toEqual([]);
    expect(await n('select count(*)::int as n from sales where shop_id = $1 and receipt_no = $2', [first.shopId, 'T2-000001'])).toBe(1);
    // T1's login still works.
    expect(await n('select count(*)::int as n from app_users where user_id = $1', [t1])).toBe(1);
  });
});
