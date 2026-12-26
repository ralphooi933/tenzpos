import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff } from '../../src/backoffice/services/staff';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import type { Deps } from '../../src/counter/services/deps';
import { verifyBackOfficePin, verifyOwnerPin } from '../../src/counter/services/pin';
import { completeSale } from '../../src/counter/services/sales';
import { openShift } from '../../src/counter/services/shift';
import { bindLocal } from '../../src/counter/sync/pull';
import { localRuntime } from '../../src/counter/ui/SyncContext';
import { openSoloDb } from '../../src/solo/database';
import { guideSteps, loadProgress, saveProgress } from '../../src/solo/guide';
import { officeDeps } from '../../src/solo/officeDeps';
import { addSampleMenu, removeSampleMenu } from '../../src/solo/sample';
import { backOfficeUser, createSoloShop, loadShop, newShopProblem, storageInfo } from '../../src/solo/shop';
import { localTransport } from '../../src/solo/transport';
import { setMode } from '../../src/shared/mode';

beforeAll(() => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
});

const realDeps = (name: string): Deps => ({ db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 });

describe('device mode from nothing to a sale in the reports', () => {
  it('sells on the counter, shows it in the back office, and keeps the permission gates', async () => {
    const deps = realDeps('e2e-counter');
    await ensureBlankSettings(deps);
    const db = await openSoloDb({ name: 'e2e' });
    expect(await loadShop(db)).toBeNull();

    expect(newShopProblem({ shopName: 'Kedai', ownerName: 'Aina', pin: '123456' })).toBeTruthy();
    const shop = await createSoloShop(db, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
    const transport = localTransport(db, shop.deviceUserId);
    await bindLocal(deps, transport);
    const sync = localRuntime(deps, transport);
    expect((await deps.db.settings.get('settings'))?.deviceId).toBe('T1');
    const owner = (await deps.db.staff.toArray())[0]!;
    await expect(verifyOwnerPin(deps, '482913')).resolves.toMatchObject({ id: owner.id });

    const office = officeDeps(db, shop.ownerUserId, new Map());
    const sample = await addSampleMenu(office);
    const flush = async () => {
      sync.scheduler!.syncNow();
      await new Promise((r) => setTimeout(r, 700)); // past the debounce
      await sync.scheduler!.settled();
    };
    await flush();
    const coffee = (await deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!;
    expect(coffee.priceSen).toBe(400);

    await openShift(deps, owner.id, 10_000);
    await completeSale(deps, {
      requestId: 'sale-1',
      staffId: owner.id,
      cart: { lines: [{ lineId: 'l1', variantId: coffee.id, qty: 3, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
      tenderedSen: 2_000,
    });
    for (let i = 0; i < 40 && (await deps.db.outbox.count()) > 0; i++) await flush();
    expect(await deps.db.outbox.count()).toBe(0);
    sync.scheduler!.stop();

    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const report = await office.gw.rpc<Array<Record<string, unknown>>>('bo_sales_summary', { p_from: today, p_to: today });
    expect(JSON.stringify(report)).toContain('1200');

    // The tablet's own login cannot read back-office reports, and a plain cashier cannot open the back office.
    await expect(officeDeps(db, shop.deviceUserId, new Map()).gw.rpc('bo_sales_summary', { p_from: today, p_to: today })).rejects.toThrow();
    const cashier = await addStaff(office, { name: 'Ben', pin: '730164', role: 'staff' });
    await flush();
    expect(await backOfficeUser(db, shop, cashier.id)).toBeNull();
    await flush();
    await expect(verifyBackOfficePin(deps, '730164')).rejects.toThrow();
    expect(await backOfficeUser(db, shop, owner.id)).toBe(shop.ownerUserId);

    // A role that allows one back-office area gives exactly that area.
    const role = (await db.query<{ id: string }>(
      `insert into shop_roles (id, shop_id, name, permissions) values (gen_random_uuid(), $1, 'Menu only', array['catalog']) returning id`,
      [shop.shopId],
    )).rows[0]!.id;
    await db.query('update staff set role_id = $2 where id = $1', [cashier.id, role]);
    const managerUser = (await backOfficeUser(db, shop, cashier.id))!;
    expect(managerUser).not.toBe(shop.ownerUserId);
    const manager = officeDeps(db, managerUser, new Map());
    await expect(manager.gw.rpc('bo_sales_summary', { p_from: today, p_to: today })).rejects.toThrow();
    await expect(addStaff(manager, { name: 'Sneaky', pin: '918273', role: 'owner' })).rejects.toThrow();

    // The guide reads what is done from the shop itself; the sample menu can be taken away again.
    const done = async () => (await guideSteps(deps)).filter((s) => s.done).map((s) => s.id);
    expect(await done()).toEqual(['shop', 'items', 'sale']);
    await removeSampleMenu(office, sample);
    expect((await office.gw.select('items', { filters: [{ col: 'active', op: 'eq', value: true }] })).length).toBe(0);

    // The guide's place survives closing the app (a new connection to the same stored data).
    await saveProgress(deps, { step: 'printer', skipped: ['staff'] });
    deps.db.close();
    const again = realDeps('e2e-counter');
    expect(await loadProgress(again)).toMatchObject({ step: 'printer', skipped: ['staff'] });
    expect((await guideSteps(again)).find((s) => s.id === 'staff')?.skipped).toBe(true);

    expect((await storageInfo(db)).dataBytes).toBeGreaterThan(1_000_000);
    await db.close();
    const reopened = await openSoloDb({ name: 'e2e' });
    expect(await loadShop(reopened)).toEqual(shop);
  });
});
