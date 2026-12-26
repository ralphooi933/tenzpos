// Attack: is a write on disk when the app says it is saved? "Killed" opens a copy of what is on disk (m2-killed.ts).
// PGlite's transaction() runs COMMIT while still marked "in a transaction", and then skips syncToFs: nothing reaches IndexedDB
// until the next query or transaction starts. Every counter and back-office write goes through transaction().
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ensureBlankSettings } from '../../../src/counter/db/seed';
import { PosDb } from '../../../src/counter/db/schema';
import type { Deps } from '../../../src/counter/services/deps';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { openSoloDb } from '../../../src/solo/database';
import { localGateway } from '../../../src/solo/gateway';
import { IdbBackend } from '../../../src/solo/idbFs';
import { officeDeps } from '../../../src/solo/officeDeps';
import { addSampleMenu } from '../../../src/solo/sample';
import { createSoloShop, loadShop, type SoloShop } from '../../../src/solo/shop';
import { startCounter } from '../../../src/solo/SoloRoot';
import { setMode } from '../../../src/shared/mode';
import { killedShop } from './m2-killed';

const NAME = 'm2-dur';
const deps: Deps = { db: new PosDb('m2-dur-counter'), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 };
let db: PGlite;
let shop: SoloShop;
const realApply = IdbBackend.prototype.apply;
afterEach(() => void (IdbBackend.prototype.apply = realApply));

beforeAll(async () => {
  setMode({ edition: 'full', run: 'device' });
  await ensureBlankSettings(deps);
  db = await openSoloDb({ name: NAME });
});

describe('saved means saved', () => {
  it('[S16] a shop that was just made is there after the app is killed', async () => {
    shop = await createSoloShop(db, { shopName: 'Kedai', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
    const killed = await openSoloDb({ name: await killedShop(NAME) });
    const found = await loadShop(killed);
    await killed.close();
    expect(found).toEqual(shop);
  });

  it('[S16] an owner’s change that was answered is there after the app is killed', async () => {
    await addSampleMenu(officeDeps(db, shop.ownerUserId, new Map()));
    const gw = localGateway(db, { userId: shop.ownerUserId });
    const item = (await gw.select('items', { limit: 1 }))[0] as { id: string };
    const answer = await gw.update('items', { name: 'New name' }, [{ col: 'id', op: 'eq', value: item.id }]);
    expect(answer).toHaveLength(1); // the back office shows "saved"
    await new Promise((r) => setTimeout(r, 2000)); // two seconds later nothing has saved it yet
    const killed = await openSoloDb({ name: await killedShop(NAME) });
    const name = (await killed.query<{ name: string }>('select name from items where id = $1', [item.id])).rows[0]?.name;
    await killed.close();
    expect(name).toBe('New name');
  });

  it('[S16] with the storage full, a sale is never dropped from the queue before the books have it on disk', async () => {
    const { runtime } = await startCounter(deps, db, shop);
    const s = runtime.scheduler!;
    const run = async () => {
      s.syncNow();
      await new Promise((r) => setTimeout(r, 700));
      await s.settled();
    };
    s.start();
    await run();
    const owner = (await deps.db.staff.toArray())[0]!;
    const coffee = (await deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!;
    await openShift(deps, owner.id, 10_000);
    for (let i = 0; i < 5 && (await deps.db.outbox.count()) > 0; i++) await run();
    expect(await deps.db.outbox.count()).toBe(0);
    const booksBefore = (await db.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n;
    expect(booksBefore).toBe(0);
    // The on-device server's store cannot grow any more; the counter's small rows still fit.
    IdbBackend.prototype.apply = async () => {
      throw new DOMException('no room', 'QuotaExceededError');
    };
    await completeSale(deps, {
      requestId: 'r1', staffId: owner.id, tenderedSen: 2_000,
      cart: { lines: [{ lineId: 'l1', variantId: coffee.id, qty: 2, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
    });
    await run();
    s.stop();
    const queued = await deps.db.outbox.where('kind').equals('sale').count();
    const problems = await deps.db.syncProblems.count();
    // Killed. What is in the books when the app opens again?
    IdbBackend.prototype.apply = realApply;
    const again = await openSoloDb({ name: await killedShop(NAME) });
    const inBooks = (await again.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n;
    await again.close();
    console.log({ queued, problems, inBooks, counterSales: await deps.db.sales.count() });
    expect(queued + problems + inBooks).toBeGreaterThanOrEqual(1);
  });
});
