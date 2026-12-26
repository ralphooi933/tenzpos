import type { Variant } from '../../domain';
import type { Deps } from '../services/deps';
import { hashPin } from '../services/pin';
import type { Category, Item, Settings, Staff, VoucherRecord } from './schema';

// Demo PINs (recorded here only): Owner 111111, Aina 222222, Ben 333333.
const OWNER_PIN = '111111';
const STAFF = [
  { name: 'Aina', pin: '222222' },
  { name: 'Ben', pin: '333333' },
];

function variant(
  id: string,
  itemId: string,
  categoryId: string,
  name: string,
  priceSen: number,
  costSen: number,
  extra: Partial<Variant> = {},
): Variant {
  return {
    id,
    sku: id.toUpperCase(),
    itemId,
    categoryId,
    name,
    priceSen,
    costSen,
    lowStockThreshold: 5,
    isClearance: false,
    clearanceOfVariantId: null,
    active: true,
    ...extra,
  };
}

export async function seedDemo(deps: Deps): Promise<{ ownerId: string; staffIds: string[] }> {
  const { db } = deps;

  // Seed only a brand-new tablet. Staff, a settings row or a stored server config means the data
  // is real (or comes from the server, which may have cleared it on purpose): never add demo rows.
  const existing = await db.staff.toArray();
  const bound = (await db.meta.get('syncConfig')) !== undefined;
  if (existing.length > 0 || bound || (await db.settings.count()) > 0) {
    return {
      ownerId: existing.find((s) => s.role === 'owner')?.id ?? '',
      staffIds: existing.filter((s) => s.role !== 'owner').map((s) => s.id),
    };
  }

  const categories: Category[] = [
    { id: 'pastry', name: 'Pastry', sortOrder: 1, active: true },
    { id: 'cake', name: 'Cakes', sortOrder: 2, active: true },
    { id: 'giftbox', name: 'Gift Boxes', sortOrder: 3, active: true },
  ];
  const items: Item[] = [
    { id: 'croissant', name: 'Butter Croissant', categoryId: 'pastry', photoUrl: null, ingredients: null, sstApplicable: true, sortOrder: 1, active: true },
    { id: 'muffin', name: 'Chocolate Muffin', categoryId: 'pastry', photoUrl: null, ingredients: null, sstApplicable: true, sortOrder: 2, active: true },
    { id: 'cake', name: 'Cake', categoryId: 'cake', photoUrl: null, ingredients: null, sstApplicable: true, sortOrder: 3, active: true },
    { id: 'giftboxM', name: 'Gift Box M', categoryId: 'giftbox', photoUrl: null, ingredients: null, sstApplicable: true, sortOrder: 4, active: true },
  ];
  const variants: Variant[] = [
    variant('croissant', 'croissant', 'pastry', 'Butter Croissant', 450, 150),
    variant('muffin', 'muffin', 'pastry', 'Chocolate Muffin', 550, 200),
    variant('cake6', 'cake', 'cake', 'Cake 6"', 6800, 2500),
    variant('cake8', 'cake', 'cake', 'Cake 8"', 9800, 3500),
    variant('giftboxM', 'giftboxM', 'giftbox', 'Gift Box M', 4500, 2000),
    variant('croissantClr', 'croissant', 'pastry', 'Butter Croissant (Clearance)', 200, 150, {
      isClearance: true,
      clearanceOfVariantId: 'croissant',
    }),
  ];
  const voucher: VoucherRecord = {
    id: 'v-rm5off',
    code: 'RM5OFF',
    kind: { type: 'amount', sen: 500 },
    minSpendSen: 0,
    expiresAt: null,
    maxUses: 1,
    usedCount: 0,
    active: true,
  };
  const settings: Settings = {
    id: 'settings',
    deviceId: 'T1',
    businessName: 'Demo Bakery',
    ssmNo: '',
    address: '',
    phone: '',
    footerMessage: 'Thank you, see you again!',
    sst: { enabled: false, rateBp: 800, sstNo: '' },
    paymentMethods: ['cash', 'duitnow', 'tng', 'card'],
    receiptWidth: 32,
    closedWeekdays: [],
    holidays: [],
  };

  const ownerId = deps.newId();
  const staffIds = STAFF.map(() => deps.newId());
  const hashes = await Promise.all(
    [OWNER_PIN, ...STAFF.map((s) => s.pin)].map((pin) => hashPin(pin, deps.pinIterations)),
  );
  const staff: Staff[] = [
    { id: ownerId, name: 'Owner', role: 'owner', pin: hashes[0]!, active: true },
    ...STAFF.map((s, i): Staff => ({
      id: staffIds[i]!,
      name: s.name,
      role: 'staff',
      pin: hashes[i + 1]!,
      active: true,
    })),
  ];

  await db.transaction(
    'rw',
    [db.categories, db.items, db.variants, db.vouchers, db.settings, db.staff],
    async () => {
      await db.categories.bulkPut(categories);
      await db.items.bulkPut(items);
      await db.variants.bulkPut(variants);
      await db.vouchers.put(voucher);
      await db.settings.put(settings);
      await db.staff.bulkPut(staff);
    },
  );
  return { ownerId, staffIds };
}

/**
 * A tablet that is not a demo starts with one empty settings row (no device id, SST off, all four
 * payment methods) and nothing else: no staff, no catalog. They arrive with the first bind.
 * Writes only when there is no settings row, so it never touches real data.
 */
export async function ensureBlankSettings(deps: Deps): Promise<void> {
  const { db } = deps;
  await db.transaction('rw', db.settings, async () => {
    if ((await db.settings.get('settings')) !== undefined) return;
    await db.settings.put({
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
    });
  });
}

/** Dev builds get the demo bakery; every other build starts blank. */
export async function bootstrapLocal(deps: Deps, dev: boolean): Promise<void> {
  if (dev) await seedDemo(deps);
  else await ensureBlankSettings(deps);
}
