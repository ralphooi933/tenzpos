import { describe, expect, it } from 'vitest';
import { bootstrapLocal, ensureBlankSettings, seedDemo } from '../../../src/counter/db/seed';
import { testDeps } from '../helpers';

describe('blank tablet bootstrap', () => {
  it('ensureBlankSettings writes one empty settings row and nothing else', async () => {
    const deps = testDeps();
    await ensureBlankSettings(deps);
    expect(await deps.db.settings.toArray()).toEqual([
      {
        id: 'settings',
        deviceId: '',
        businessName: '',
        ssmNo: '',
        address: '',
        phone: '',
        footerMessage: '',
        sst: { enabled: false, rateBp: 800, sstNo: '' },
        paymentMethods: ['cash', 'duitnow', 'tng', 'card'],
        receiptWidth: 32,
        closedWeekdays: [],
        holidays: [],
      },
    ]);
    for (const t of [deps.db.staff, deps.db.categories, deps.db.items, deps.db.variants, deps.db.vouchers, deps.db.promotions]) {
      expect(await t.count()).toBe(0);
    }
  });

  it('is idempotent and never touches an existing settings row', async () => {
    const deps = testDeps();
    await ensureBlankSettings(deps);
    await deps.db.settings.update('settings', { deviceId: 'T7', businessName: 'Roti Kita', receiptWidth: 48 });
    await ensureBlankSettings(deps);
    await ensureBlankSettings(deps);
    expect(await deps.db.settings.count()).toBe(1);
    expect(await deps.db.settings.get('settings')).toMatchObject({ deviceId: 'T7', businessName: 'Roti Kita', receiptWidth: 48 });
  });

  it('leaves a seeded demo tablet alone', async () => {
    const deps = testDeps();
    await seedDemo(deps);
    const before = await deps.db.settings.get('settings');
    await ensureBlankSettings(deps);
    expect(await deps.db.settings.get('settings')).toEqual(before);
  });

  it('a production bootstrap seeds no demo PINs, staff or catalog; a dev one does', async () => {
    const prod = testDeps();
    await bootstrapLocal(prod, false);
    expect(await prod.db.staff.count()).toBe(0);
    expect(await prod.db.variants.count()).toBe(0);
    expect(await prod.db.settings.count()).toBe(1);
    // Running it again on the same tablet changes nothing.
    await bootstrapLocal(prod, false);
    expect(await prod.db.staff.count()).toBe(0);

    const dev = testDeps();
    await bootstrapLocal(dev, true);
    expect((await dev.db.staff.toArray()).map((s) => s.name).sort()).toEqual(['Aina', 'Ben', 'Owner']);
  });
});
