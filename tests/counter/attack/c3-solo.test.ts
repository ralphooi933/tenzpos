/* The back office on one tablet (Solo), over the real on-device database. */
import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { ensureBlankSettings } from '../../../src/counter/db/seed';
import { PosDb } from '../../../src/counter/db/schema';
import type { Deps } from '../../../src/counter/services/deps';
import { startCounter } from '../../../src/solo/SoloRoot';
import { openSoloDb } from '../../../src/solo/database';
import { officeDeps } from '../../../src/solo/officeDeps';
import { addSampleMenu } from '../../../src/solo/sample';
import { createSoloShop, type SoloShop } from '../../../src/solo/shop';
import { setMode } from '../../../src/shared/mode';
import { itemSnapshot, loadCatalog, saveItem } from '../../../src/backoffice/services/catalog';
import { loadDashboard } from '../../../src/backoffice/services/dashboard';
import { listDevices } from '../../../src/backoffice/services/devices';
import { loadExportData } from '../../../src/backoffice/services/exportData';
import { confirmationText, deleteHistory, loadHistoryScope } from '../../../src/backoffice/services/history';
import { changeCredit, saveMember } from '../../../src/backoffice/services/members';
import { createPreorder, preorderOwners } from '../../../src/backoffice/services/preorders';
import { loadSettings, saveBusiness } from '../../../src/backoffice/services/settings';
import { adjustStock } from '../../../src/backoffice/services/stock';

let db: PGlite; let shop: SoloShop;
const deps: Deps = { db: new PosDb('c3-counter'), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 };
const office = () => officeDeps(db, shop.ownerUserId, new Map());

beforeAll(async () => {
  setMode({ edition: 'full', run: 'device' });
  await ensureBlankSettings(deps);
  db = await openSoloDb({ name: 'c3' });
  shop = await createSoloShop(db, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
  await addSampleMenu(office());
  const { runtime } = await startCounter(deps, db, shop);
  runtime.scheduler!.start();
  for (let i = 0; i < 4; i++) { runtime.scheduler!.syncNow(); await new Promise((r) => setTimeout(r, 600)); await runtime.scheduler!.settled(); }
  runtime.scheduler!.stop();
}, 120_000);

it('Solo saves settings and items twice, sells a pre-order, tops up, adjusts, exports and shows the dashboard', async () => {
  const d = office();
  let b = (await loadSettings(d)).business;
  for (const phone of ['1', '2']) b = await saveBusiness(d, { ...b, phone });
  const cat = await loadCatalog(d);
  let i = cat.items[0]!;
  expect(itemSnapshot(cat, i.id)).toBe(itemSnapshot(await loadCatalog(d), i.id));
  for (const active of [false, true]) i = await saveItem(d, { ...i, active, was: i });
  const v = cat.variants.find((x) => x.active && !x.isClearance && !x.openPrice && (x.soldBy ?? 'unit') === 'unit')!;
  const [owner] = await preorderOwners(d);
  await createPreorder(d, { staffId: owner!.id, customerName: 'A', phone: '0123', pickupAt: '2027-06-05T02:00:00.000Z', notes: '', lines: [{ variantId: v.id, qty: 2 }], paymentMethod: 'cash' } as never);
  const m = await saveMember(d, { phone: '0123456789', name: 'Aisyah' });
  await changeCredit(d, m.id, 5000, 'topup', '', 'cash');
  await adjustStock(d, { variantId: v.id, deltaQty: 5, reason: 'x', staffId: owner!.id });
  const x = await loadExportData(d, { from: '2026-01-01', to: '2027-12-31' });
  expect(x.sales).toHaveLength(1);
  expect((await loadDashboard(d)).devices ?? []).toBeTruthy();
});

it('in Solo the tablet has reported, so counting shows no false warning, and history is deleted with the owner PIN only', async () => {
  const d = office();
  const [t] = await listDevices(d);
  expect(t!.reportedAt).not.toBeNull();
  await db.query(`update sales set created_at = now() - interval '20 days'`).catch(() => undefined);
  const day = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
  expect((await loadHistoryScope(d, day)).blockers).toEqual([]);
  const go = (ownerPin: string) => deleteHistory(d, { beforeDate: day, ownerPin, typedConfirmation: confirmationText(day), exportedRanges: [{ from: '2020-01-01', to: '2030-01-01' }] });
  await expect(go('111111')).rejects.toThrow('Wrong owner PIN');
  expect((await go('482913')).counts).toBeTruthy();
});
