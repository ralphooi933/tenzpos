import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { SupabaseClient } from '@supabase/supabase-js';
import { seedDemo } from '../../../src/counter/db/seed';
import { listSellable, loadPricingContext } from '../../../src/counter/services/catalog';
import { ValidationError } from '../../../src/counter/services/errors';
import { createPreorder } from '../../../src/counter/services/preorders';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { fullResync, pullChanges, pullCursor, signOutDevice } from '../../../src/counter/sync/pull';
import { currentStock, stockIn } from '../../../src/counter/services/stock';
import { TransientSyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, as, resetServer, sharedServer } from '../../server/harness';
import { testDeps, cartOf as poCart } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let aina: string;

const transport = () => pgliteTransport(server, device);
const pull = () => pullChanges(deps, transport());
const push = () => pushOutbox(deps, transport(), 'T1');

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
});

const sell = (requestId: string, voucherCode: string | null = null) =>
  completeSale(deps, {
    requestId,
    staffId: aina,
    cart: {
      lines: [{ lineId: 'l1', variantId: 'cake6', qty: 1, manualDiscount: null }],
      cartManualDiscount: null,
      voucherCode,
      paymentMethod: 'card',
    },
    tenderedSen: null,
  });

/** Rows seedServerFromDexie puts on the server: 3 categories, 4 items, 6 variants, 1 voucher, 3 staff, settings. */
const SEEDED_ROWS = 21; // +3: the shop's three default roles

const sellableIds = async () =>
  (await listSellable(deps)).flatMap((g) => g.items.flatMap((i) => i.variants.map((v) => v.id)));

describe('pullChanges', () => {
  it('brings item add-ons, ingredients and the SST switch into Dexie, and applies a delete', async () => {
    await server.exec(`
      insert into categories (id, name) values ('drinks', 'Drinks');
      insert into items (id, name, category_id, ingredients, sst_applicable)
        values ('coffee', 'Iced Coffee', 'drinks', 'Espresso, milk', false);
      insert into item_addons (id, item_id, name, price_sen, sort_order) values ('milk', 'coffee', 'Milk', 100, 1);`);
    await pull();
    expect(await deps.db.itemAddons.get('milk')).toEqual({
      id: 'milk', itemId: 'coffee', name: 'Milk', priceSen: 100, sortOrder: 1, active: true,
    });
    expect(await deps.db.items.get('coffee')).toMatchObject({ ingredients: 'Espresso, milk', sstApplicable: false });
    expect((await deps.db.itemAddons.where('itemId').equals('coffee').toArray()).map((a) => a.name)).toEqual(['Milk']);
    await server.exec(`delete from item_addons where id = 'milk'`);
    await pull();
    expect(await deps.db.itemAddons.count()).toBe(0);
  });

  it('a full resync clears and refills the add-ons', async () => {
    await server.exec(`
      insert into categories (id, name) values ('drinks', 'Drinks');
      insert into items (id, name, category_id) values ('coffee', 'Iced Coffee', 'drinks');
      insert into item_addons (id, item_id, name, price_sen) values ('milk', 'coffee', 'Milk', 100);`);
    await pull();
    await deps.db.itemAddons.put({ id: 'stale', itemId: 'coffee', name: 'Stale', priceSen: 1, sortOrder: 0, active: true });
    await fullResync(deps, transport());
    expect((await deps.db.itemAddons.toArray()).map((a) => a.id)).toEqual(['milk']);
  });

  it('brings back-office catalog rows into Dexie in client shape', async () => {
    await server.exec(`
      insert into categories (id, name, sort_order) values ('bread', 'Bread', 9);
      insert into items (id, name, category_id, sort_order) values ('loaf', 'Loaf', 'bread', 9);
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
        values ('loaf-l', 'LOAF-L', 'loaf', 'bread', 'Loaf L', 700, 300, 2);
      insert into vouchers (id, code, kind, max_uses, expires_at)
        values ('v-hello', 'HELLO', '{"type":"amount","sen":100}', 5, '2026-12-31 15:59:59+00');`);
    const r = await pull();
    expect(r.applied).toBe(SEEDED_ROWS + 4);
    expect(await deps.db.categories.get('bread')).toEqual({ id: 'bread', name: 'Bread', sortOrder: 9, active: true });
    expect(await deps.db.items.get('loaf')).toEqual({
      id: 'loaf', name: 'Loaf', categoryId: 'bread', photoUrl: null, sortOrder: 9, active: true,
      ingredients: null, sstApplicable: true,
      description: null, internalName: null, nameAlt: null, minQty: null, maxQty: null,
    });
    expect(await deps.db.variants.get('loaf-l')).toEqual({
      id: 'loaf-l', sku: 'LOAF-L', itemId: 'loaf', categoryId: 'bread', name: 'Loaf L', priceSen: 700,
      costSen: 300, lowStockThreshold: 2, isClearance: false, clearanceOfVariantId: null, active: true,
      soldBy: 'unit', openPrice: false, openPriceMinSen: null, openPriceMaxSen: null, madeToOrder: false,
    });
    expect(await deps.db.vouchers.get('v-hello')).toEqual({
      id: 'v-hello', code: 'HELLO', kind: { type: 'amount', sen: 100 }, minSpendSen: 0,
      expiresAt: '2026-12-31T15:59:59.000Z', maxUses: 5, usedCount: 0, active: true,
    });
    expect(await sellableIds()).toContain('loaf-l');
  });

  it('a variant deactivated on the server is hidden from Sell', async () => {
    await pull();
    expect(await sellableIds()).toContain('muffin');
    await server.query(`update variants set active = false where id = 'muffin'`);
    await pull();
    expect(await sellableIds()).not.toContain('muffin');
  });

  const serverCampaign = (id: string) =>
    server.query(`insert into campaigns (id, name, starts_at, ends_at) values ($1, 'Raya', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')`, [id]);

  it('a condition deleted on the server is gone locally', async () => {
    await serverCampaign('c1');
    await server.query(
      `insert into promotions (id, campaign_id, name, discount_type, rule, scope)
       values ('p1', 'c1', 'Pastry 10%', 'item_discount', '{"type":"percent_off","bp":1000}', '{"kind":"items","variantIds":[],"categoryIds":["pastry"]}')`,
    );
    await pull();
    expect(await deps.db.promotions.get('p1')).toMatchObject({ id: 'p1', name: 'Pastry 10%', discountType: 'item_discount' });
    await server.query(`delete from promotions where id = 'p1'`);
    await pull();
    expect(await deps.db.promotions.get('p1')).toBeUndefined();
  });

  it('pulls a campaign (every field) and its conditions into Dexie v7, and a deleted campaign takes its conditions with it', async () => {
    expect(deps.db.verno).toBe(14);
    await server.query(
      `insert into campaigns (id, name, description, starts_at, ends_at, time_limitation_type, days_of_week, start_time, end_time,
                              target_audience_type, target_audience_config, location_scope, location_ids, promotion_image, is_draft)
       values ('c1', 'Raya', 'Festive', '2026-11-01T00:00:00Z', null, 'custom', '{1,2}', '09:00', '18:00',
               'member_segment', '{"segment":"gold"}', 'selected', '{kl}', 'https://x.test/a.png', false)`,
    );
    await server.query(
      `insert into promotions (id, campaign_id, name, discount_type, display_order, rule, scope, optional_settings)
       values ('p1', 'c1', 'Cart 10%', 'bill_discount', 0, '{"type":"percent_off","bp":1000}', '{"kind":"cart"}', '{"capSen":500}'),
              ('p2', 'c1', 'Buy 2 get 1', 'bxgy_same', 1, '{"type":"bxgy_same","buyQty":2,"getQty":1,"reward":{"type":"free"}}',
               '{"kind":"items","variantIds":["croissant"],"categoryIds":[]}', '{"maxSets":2,"minSpendSen":1000}')`,
    );
    await pull();
    const c = await deps.db.campaigns.get('c1');
    expect(c).toMatchObject({
      id: 'c1', name: 'Raya', description: 'Festive', triggerType: 'making_order', startsAt: '2026-11-01T00:00:00.000Z', endsAt: null,
      timeLimitationType: 'custom', daysOfWeek: [1, 2], startTime: '09:00', endTime: '18:00',
      targetAudienceType: 'member_segment', targetAudienceConfig: { segment: 'gold' },
      locationScope: 'selected', locationIds: ['kl'], promotionImage: 'https://x.test/a.png', active: true, isDraft: false,
    });
    expect(typeof c!.createdAt).toBe('string');
    expect(await deps.db.promotions.get('p1')).toEqual({
      id: 'p1', campaignId: 'c1', name: 'Cart 10%', discountType: 'bill_discount', displayOrder: 0,
      rule: { type: 'percent_off', bp: 1000 }, scope: { kind: 'cart' }, optionalSettings: { capSen: 500 },
    });
    expect(await deps.db.promotions.get('p2')).toMatchObject({
      discountType: 'bxgy_same', displayOrder: 1, optionalSettings: { maxSets: 2, minSpendSen: 1000 },
      rule: { type: 'bxgy_same', buyQty: 2, getQty: 1, reward: { type: 'free' } },
    });
    const ctx = await loadPricingContext(deps);
    expect(ctx.campaigns).toHaveLength(1);
    expect(ctx.promotions).toHaveLength(2);
    await server.query(`delete from campaigns where id = 'c1'`);
    await pull();
    expect(await deps.db.campaigns.get('c1')).toBeUndefined();
    expect(await deps.db.promotions.get('p1')).toBeUndefined();
    expect(await deps.db.promotions.get('p2')).toBeUndefined();
  });

  it('loads the pulled conditions into the pricing context', async () => {
    await serverCampaign('c1');
    await server.query(
      `insert into promotions (id, campaign_id, name, discount_type, rule, scope)
       values ('p1', 'c1', 'Pastry 10%', 'item_discount', '{"type":"percent_off","bp":1000}', '{"kind":"items","variantIds":[],"categoryIds":["pastry"]}')`,
    );
    await pull();
    const ctx = await loadPricingContext(deps);
    expect(ctx.promotions.map((p) => p.id)).toEqual(['p1']);
    expect(ctx.campaigns!.map((c) => c.id)).toEqual(['c1']);
  });

  it('takes the server settings but keeps the local deviceId', async () => {
    await deps.db.settings.update('settings', { deviceId: 'T7' });
    await server.query(`update settings set footer_message = 'Selamat datang', sst_enabled = true, sst_rate_bp = 600`);
    await pull();
    expect(await deps.db.settings.get('settings')).toMatchObject({
      id: 'settings',
      deviceId: 'T7',
      footerMessage: 'Selamat datang',
      sst: { enabled: true, rateBp: 600, sstNo: '' },
      businessName: 'Demo Bakery',
    });
  });

  it('persists the cursor: a second pull with no changes applies 0', async () => {
    const first = await pull();
    expect(first.applied).toBe(SEEDED_ROWS);
    expect((await deps.db.meta.get('pullCursor'))?.value).toBe(first.cursor);
    expect(await pull()).toEqual({ applied: 0, cursor: first.cursor });
  });

  it('pages until hasMore is false', async () => {
    await server.exec(`insert into categories (id, name) select 'cat' || g, 'x' from generate_series(1, 1200) g`);
    const t = transport();
    const r = await pullChanges(deps, t);
    expect(t.calls).toBe(3); // 1218 log rows in pages of 500
    expect(await deps.db.categories.get('cat1200')).toMatchObject({ name: 'x' });
    expect(r.cursor).toBe((await server.query<{ m: number }>('select max(seq)::int as m from change_log')).rows[0]!.m);
  });

  it('a pulled voucher replaces a local one with the same code under another id', async () => {
    await deps.db.vouchers.put({ ...(await deps.db.vouchers.get('v-rm5off'))!, id: 'v-local', code: 'HELLO' });
    await server.query(`insert into vouchers (id, code, kind, max_uses) values ('v-hello', 'HELLO', '{"type":"amount","sen":100}', 5)`);
    await pull();
    expect(await deps.db.vouchers.get('v-local')).toBeUndefined();
    expect(await deps.db.vouchers.get('v-hello')).toMatchObject({ code: 'HELLO' });
  });

  it('voucher effective count never drops: server base plus still-provisional sales', async () => {
    await deps.db.vouchers.update('v-rm5off', { maxUses: 5 });
    await server.query(`update vouchers set max_uses = 5 where id = 'v-rm5off'`);
    await openShift(deps, aina, 0);
    await sell('r1', 'RM5OFF');
    await push(); // shift + first sale
    await sell('r2', 'RM5OFF'); // still provisional
    await pull();
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(1);
    expect(await deps.db.sales.where('voucherStatus').equals('provisional').count()).toBe(1);
    const ctx = await loadPricingContext(deps);
    expect(ctx.vouchers.find((v) => v.code === 'RM5OFF')!.usedCount).toBe(2);
  });
});

describe('pull races and local-only fields', () => {
  it('a pull whose cursor a resync reset mid-flight restarts from the stored cursor', async () => {
    await pull(); // at the head
    const inner = transport();
    let raced = false;
    const racing: SyncTransport = {
      async rpc(name, args) {
        const page = await inner.rpc(name, args);
        // A full resync replaces the catalog and the cursor while this (empty) page is in flight.
        if (!raced) {
          raced = true;
          await server.query(`update categories set name = 'Pastry 2' where id = 'pastry'`);
          await fullResync(deps, transport());
        }
        return page;
      },
    };
    await pullChanges(deps, racing);
    expect(await deps.db.categories.get('pastry')).toMatchObject({ name: 'Pastry 2' });
    expect(await pullCursor(deps)).toBe((await server.query<{ m: number }>('select max(seq)::int as m from change_log')).rows[0]!.m);
    expect(await sellableIds()).toContain('muffin');
    expect(await deps.db.vouchers.get('v-rm5off')).toBeDefined();
  });

  it('a pulled variant keeps an unsynced local costSen while its stock action is queued', async () => {
    await openShift(deps, aina, 0);
    await stockIn(deps, {
      requestId: 's1', staffId: aina, variantId: 'muffin', qty: 5,
      source: 'supplier', supplierName: 'Mill', unitCostSen: 260,
    });
    await server.query(`update variants set price_sen = 600 where id in ('muffin', 'croissant')`);
    await pull();
    expect(await deps.db.variants.get('muffin')).toMatchObject({ priceSen: 600, costSen: 260 });
    expect(await deps.db.variants.get('croissant')).toMatchObject({ priceSen: 600, costSen: 150 });
  });
});

describe('pulled pre-orders (Review Focus 4)', () => {
  const preorderRow = async (id: string) =>
    (await server.query<Record<string, unknown>>('select * from preorders where id = $1', [id])).rows[0]!;

  async function pushedPreorder() {
    await openShift(deps, aina, 0);
    const p = await createPreorder(deps, {
      requestId: 'po-1',
      staffId: aina,
      customerName: 'Siti',
      phone: '0123456789',
      pickupAt: '2026-11-20T07:00:00.000Z',
      notes: '',
      cart: poCart([{ variantId: 'cake6', qty: 1 }], 'duitnow'), payment: { tenderedSen: null },
    });
    expect(await push()).toMatchObject({ stoppedBy: 'done', problems: 0 });
    expect(await preorderRow(p.id)).toBeDefined();
    return p;
  }

  it('a newer server row with no local outbox row replaces the local one', async () => {
    const p = await pushedPreorder();
    await deps.db.preorders.update(p.id, { version: 2, status: 'open' });
    await server.query(`update preorders set status = 'ready', version = 3 where id = $1`, [p.id]);
    await pull();
    expect(await deps.db.preorders.get(p.id)).toMatchObject({ status: 'ready', version: 3 });
    expect(await deps.db.syncConflicts.count()).toBe(0);
  });

  it('a local row with a pending push is kept and the pull conflict is listed', async () => {
    const p = await pushedPreorder();
    await server.query(`update preorders set notes = 'back office', version = 3 where id = $1`, [p.id]);
    const local = { ...(await deps.db.preorders.get(p.id))!, status: 'ready' as const, version: 3 };
    await deps.db.preorders.put(local);
    await deps.db.outbox.add({
      actionId: randomUUID(), kind: 'preorder', recordId: p.id, createdAt: deps.now().toISOString(),
      payload: { kind: 'preorder', preorder: local, movements: [] },
    });
    await pull();
    expect(await deps.db.preorders.get(p.id)).toEqual(local);
    const conflicts = await deps.db.syncConflicts.toArray();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'pull_preorder', recordId: p.id, local, server: { notes: 'back office', version: 3 } });
  });

  it('item 12: an older or identical server row with a pending push is not a conflict', async () => {
    const p = await pushedPreorder();
    // The tablet is ahead (v3 queued); the server still has v1 and sends it again.
    const local = { ...(await deps.db.preorders.get(p.id))!, status: 'ready' as const, version: 3 };
    await deps.db.preorders.put(local);
    await deps.db.outbox.add({
      actionId: randomUUID(), kind: 'preorder', recordId: p.id, createdAt: deps.now().toISOString(),
      payload: { kind: 'preorder', preorder: local, movements: [] },
    });
    await server.query(`update preorders set phone = phone where id = $1`, [p.id]); // logged again, unchanged, v1
    await pull();
    expect(await deps.db.preorders.get(p.id)).toEqual(local);
    // Same version, same row: nothing to tell the owner either.
    await server.query(`update preorders set status = 'ready', version = 3, updated_at = $2 where id = $1`, [p.id, local.updatedAt]);
    await pull();
    expect(await deps.db.preorders.get(p.id)).toEqual(local);
    expect(await deps.db.syncConflicts.count()).toBe(0);
  });
});

describe('staged full resync (item 8)', () => {
  it('a failure on page 2 leaves the old catalog, staff and cursor as they were', async () => {
    await pull();
    const before = {
      categories: await deps.db.categories.toArray(),
      staff: await deps.db.staff.toArray(),
      variants: await deps.db.variants.toArray(),
      cursor: await pullCursor(deps),
    };
    await server.exec(`insert into categories (id, name) select 'cat' || g, 'x' from generate_series(1, 1200) g`);
    const inner = transport();
    let pulls = 0;
    const failing: SyncTransport = {
      async rpc(name, args) {
        if (name === 'sync_pull' && ++pulls === 2) throw new TransientSyncError('simulated: network down');
        return inner.rpc(name, args);
      },
    };
    await expect(fullResync(deps, failing)).rejects.toThrow('simulated: network down');
    expect(await deps.db.categories.toArray()).toEqual(before.categories);
    expect(await deps.db.staff.toArray()).toEqual(before.staff);
    expect(await deps.db.variants.toArray()).toEqual(before.variants);
    expect(await pullCursor(deps)).toBe(before.cursor);
  });

  it('applies every page in one go and moves the cursor to the end', async () => {
    await server.exec(`insert into categories (id, name) select 'cat' || g, 'x' from generate_series(1, 1200) g`);
    const t = transport();
    await fullResync(deps, t);
    expect(t.calls).toBe(3);
    expect(await deps.db.categories.count()).toBe(1203);
    expect(await pullCursor(deps)).toBe((await server.query<{ m: number }>('select max(seq)::int as m from change_log')).rows[0]!.m);
  });

  it('an empty server is refused, and the local catalog and staff stay', async () => {
    await resetServer(server);
    device = await addUser(server, 'device', 'T1');
    const staff = await deps.db.staff.toArray();
    const e = await fullResync(deps, transport()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe('The server has no active owner — set one up on the back office first');
    expect(await deps.db.staff.toArray()).toEqual(staff);
    expect(await deps.db.categories.count()).toBe(3);
    expect(await pullCursor(deps)).toBe(0);
  });

  it('a server whose only owner is inactive is refused too', async () => {
    // The server now refuses this state (last-owner guard); the tablet's own defence is still tested.
    await server.exec(`alter table staff disable trigger staff_keep_owner;
      update staff set active = false where role = 'owner';
      alter table staff enable trigger staff_keep_owner;`);
    await expect(fullResync(deps, transport())).rejects.toThrow('The server has no active owner');
    expect((await deps.db.staff.toArray()).filter((s) => s.role === 'owner')).toHaveLength(1);
  });
});

describe('fullResync and signOutDevice', () => {
  const fakeClient = () => {
    const signOut = vi.fn(async () => ({ error: null }));
    return { client: { auth: { signOut } } as unknown as SupabaseClient, signOut };
  };

  it('fullResync refuses while the outbox has rows', async () => {
    await openShift(deps, aina, 0);
    const e = await fullResync(deps, transport()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe('Sync pending changes first');
    expect(await deps.db.categories.count()).toBe(3);
  });

  it('fullResync drops local catalog rows the server does not have and pulls from 0', async () => {
    await pull();
    await deps.db.categories.put({ id: 'ghost', name: 'Ghost', sortOrder: 0, active: true });
    await fullResync(deps, transport());
    expect(await deps.db.categories.get('ghost')).toBeUndefined();
    expect(await deps.db.categories.get('pastry')).toMatchObject({ name: 'Pastry' });
    expect(await deps.db.staff.count()).toBe(3);
  });

  it('signOutDevice refuses with the outbox pending, and otherwise clears the config and keeps sales', async () => {
    await deps.db.meta.bulkPut([
      { key: 'syncConfig', value: { url: 'https://x.supabase.co', anonKey: 'k' } },
      { key: 'pullCursor', value: 5 },
    ]);
    await openShift(deps, aina, 0);
    await sell('r1');
    const { client, signOut } = fakeClient();
    const stop = vi.fn();
    const e = await signOutDevice(deps, client, { stop }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe('2 records not synced — sync or export a backup first');
    expect(signOut).not.toHaveBeenCalled();
    expect(await deps.db.meta.get('syncConfig')).toBeDefined();

    await push();
    await signOutDevice(deps, client, { stop });
    expect(signOut).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(await deps.db.meta.get('syncConfig')).toBeUndefined();
    expect(await deps.db.meta.get('pullCursor')).toBeUndefined();
    expect(await deps.db.sales.count()).toBe(1);
  });
});

describe('owner stock adjustments reach the tablet', () => {
  let owner: string;
  let ownerStaff: string;
  beforeEach(async () => {
    owner = await addUser(server, 'owner');
    ownerStaff = (await deps.db.staff.toArray()).find((s) => s.role === 'owner')!.id;
  });

  const adjust = (id: string, qty: number, variantId = 'muffin') =>
    as(server, owner, (tx) =>
      tx.query(`select bo_adjust_stock($1::jsonb)`, [
        JSON.stringify({ id, request_id: `req-${id}`, variant_id: variantId, qty, reason: 'Count', staff_id: ownerStaff }),
      ]),
    );
  const onHand = async (id = 'muffin') => (await currentStock(deps))[id]!.onHand;

  it('adds exactly one local movement, so on-hand rises, and a second pull changes nothing', async () => {
    await pull();
    const before = await onHand();
    const n = await deps.db.stockMovements.count();
    await adjust('adj1', 7);
    expect((await pull()).applied).toBe(1);
    expect(await deps.db.stockMovements.count()).toBe(n + 1);
    expect(await onHand()).toBe(before + 7);
    expect(await deps.db.stockMovements.get('adj1')).toEqual({
      id: 'adj1', variantId: 'muffin', type: 'adjustment', qty: 7, unitCostSen: null,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/), requestId: 'req-adj1', staffId: ownerStaff,
      refId: null, supplierName: null, reason: 'Count',
    });
    expect((await pull()).applied).toBe(0);
    expect(await deps.db.stockMovements.count()).toBe(n + 1);
    expect(await onHand()).toBe(before + 7);
  });

  it('applying the same change again by id does not add a second row', async () => {
    await adjust('adj1', 3);
    await pull();
    await deps.db.meta.put({ key: 'pullCursor', value: 0 });
    await pull();
    expect(await deps.db.stockMovements.where('variantId').equals('muffin').filter((m) => m.type === 'adjustment').count()).toBe(1);
  });

  it('a full resync keeps local sale movements and re-applies the adjustment once', async () => {
    await pull();
    await openShift(deps, aina, 0);
    await sell('r1');
    await push();
    await adjust('adj1', 4);
    await pull();
    const sales = await deps.db.stockMovements.filter((m) => m.type === 'sale').count();
    expect(sales).toBeGreaterThan(0);
    const total = await deps.db.stockMovements.count();
    await fullResync(deps, transport());
    expect(await deps.db.stockMovements.filter((m) => m.type === 'sale').count()).toBe(sales);
    expect(await deps.db.stockMovements.filter((m) => m.type === 'adjustment').count()).toBe(1);
    expect(await deps.db.stockMovements.count()).toBe(total);
  });

  it('deleting the adjustment on the server removes it locally', async () => {
    await pull();
    const before = await onHand();
    await adjust('adj1', 5);
    await pull();
    expect(await onHand()).toBe(before + 5);
    await server.query(`delete from stock_movements where id = 'adj1'`);
    await pull();
    expect(await deps.db.stockMovements.get('adj1')).toBeUndefined();
    expect(await onHand()).toBe(before);
  });

  it('on-hand and reserved match the server view after a sale and an adjustment', async () => {
    await pull();
    await openShift(deps, aina, 0);
    await stockIn(deps, { requestId: 's1', staffId: aina, variantId: 'cake6', qty: 6, source: 'supplier', supplierName: 'Mill', unitCostSen: 100 });
    await createPreorder(deps, {
      requestId: 'po-1', staffId: aina, customerName: 'Siti', phone: '0123456789', pickupAt: '2026-11-20T07:00:00.000Z',
      notes: '', cart: poCart([{ variantId: 'cake6', qty: 2 }], 'duitnow'), payment: { tenderedSen: null },
    });
    await sell('r1');
    await push();
    await adjust('adj1', -1, 'cake6');
    await pull();
    const local = (await currentStock(deps))['cake6']!;
    const view = (await as(server, owner, (tx) => tx.query<Record<string, number>>(`select * from stock_levels where variant_id = 'cake6'`))).rows[0]!;
    expect({ onHand: local.onHand, reserved: local.reserved, available: local.available }).toEqual({
      onHand: view.on_hand, reserved: view.reserved, available: view.available,
    });
    expect(local.reserved).toBe(2);
  });
});
