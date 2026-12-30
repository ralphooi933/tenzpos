/* Attack: the back office's own services over the real server: two windows, two shops, import, export, limited managers. */
import { describe, expect, it } from 'vitest';
import type { BoDeps } from '../../../src/backoffice/deps';
import { itemSnapshot, loadCatalog, saveItemForm } from '../../../src/backoffice/services/catalog';
import { loadExportData, neutraliseFormula, toCsv, LINES_COLUMNS } from '../../../src/backoffice/services/exportData';
import { applyItemImport, parseImportFile, planItemImport } from '../../../src/backoffice/services/itemImport';
import { createPreorder, pricePreorder } from '../../../src/backoffice/services/preorders';
import { loadSettings, saveBusiness } from '../../../src/backoffice/services/settings';
import { setActiveShop } from '../../../src/backoffice/services/auth';
import { pgliteGateway } from '../../backoffice/pgliteGateway';
import { addUser, DEFAULT_SHOP, errorOf, randomUUID, rows, world } from './s6-kit';
import { book, paidWith, sell, take, today } from './s6-res';

const w = world();
const deps = (userId: string): BoDeps => ({ gw: pgliteGateway(w.db, { userId }), now: () => new Date(), newId: () => randomUUID(), pinIterations: 1000 });
async function manager(perms: string[]) {
  const u = await addUser(w.db, 'manager');
  const id = `r-${randomUUID().slice(0, 8)}`;
  await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
  await w.db.query(`update shop_members set role_id = $1 where user_id = $2 and shop_id = $3`, [id, u, DEFAULT_SHOP]);
  return u;
}
const settingsOf = async (shop: string) => (await rows(w, `select business_name, sst_enabled, sst_no, phone from settings where shop_id = $1`, [shop]))[0];

describe('two windows', () => {
  it('a window still showing shop A cannot save shop A settings over shop B after the other window switched shop', async () => {
    await w.db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [w.shopB, w.owner]);
    const a = deps(w.owner), b = deps(w.owner);
    await setActiveShop(a, w.shopB);
    await saveBusiness(b, { ...(await loadSettings(b)).business, businessName: 'Shop B Sdn Bhd', phone: '08-222', sst: { enabled: true, rateBp: 800, sstNo: 'B-SST-1' } });
    await setActiveShop(a, DEFAULT_SHOP);
    await saveBusiness(a, { ...(await loadSettings(a)).business, businessName: 'Shop A Sdn Bhd', phone: '03-111' });
    const form = (await loadSettings(a)).business; // window 1 shows shop A's form
    await setActiveShop(b, w.shopB); // window 2 switches to shop B
    const r = await errorOf(saveBusiness(a, { ...form, phone: '03-999' })); // window 1 saves a phone number
    console.log('b4-20', r, JSON.stringify(await settingsOf(w.shopB)), JSON.stringify(await settingsOf(DEFAULT_SHOP)));
    expect(await settingsOf(w.shopB)).toMatchObject({ business_name: 'Shop B Sdn Bhd', sst_enabled: true, sst_no: 'B-SST-1' });
  });
  it('saving a phone number in an old window does not switch SST back off', async () => {
    const d = deps(w.owner);
    await saveBusiness(d, { ...(await loadSettings(d)).business, businessName: 'Kopi' });
    const old = (await loadSettings(d)).business;
    await saveBusiness(d, { ...old, sst: { enabled: true, rateBp: 800, sstNo: 'W10' } });
    const r = await errorOf(saveBusiness(d, { ...old, phone: '03-1' }));
    console.log('b4-21', r);
    expect((await settingsOf(DEFAULT_SHOP))!.sst_enabled).toBe(true);
  });
  it('changing a description in an old window does not put the old price back', async () => {
    const d = deps(w.owner);
    const form = (price: number, description: string) => ({ id: 'i1', name: 'Loaf', categoryId: 'c1', photoUrl: null, description, variants: [{ id: 'v1', name: 'Whole', sku: 'LOAF-1', priceSen: price, costSen: 200, lowStockThreshold: 0, clearancePriceSen: 200 }], removedVariantIds: [], addons: [] });
    const was = itemSnapshot(await loadCatalog(d), 'i1'); // what window 1's form loaded
    await saveItemForm(d, { ...form(500, ''), was } as never); // window 2 raises the price
    const r = await errorOf(saveItemForm(d, { ...form(450, 'nice'), was } as never)); // window 1 still held 4.50
    console.log('b4-22', r.slice(0, 200));
    expect((await rows(w, `select price_sen from variants where id = 'v1'`))[0]!.price_sen).toBe(500);
  });
});

describe('accountant export', () => {
  it('the Payments sheet and the Summary sheet agree on what each payment type took when a deposit was used', async () => {
    await book(w, 'r1');
    console.log('b4-23 take', await errorOf(take(w, 'r1', 'd1', 500)));
    console.log('b4-23 sell', await errorOf(sell(w, paidWith('s1', 'd1', 500))));
    const x = await loadExportData(deps(w.owner), { from: today(), to: today() });
    const cash = x.payments.filter((p) => p.method === 'Cash').reduce((n, p) => n + Math.round(Number(p.amount) * 100), 0);
    const day = x.summary[0]!;
    console.log('b4-23', JSON.stringify(x.payments), JSON.stringify(Object.fromEntries(Object.entries(day).filter(([k, v]) => /sales|refunds/.test(k) && v))));
    expect(cash).toBe(Math.round((Number(day.cash_sales) - Number(day.cash_refunds)) * 100));
  });
  it('item names that look like formulas are neutralised in the exports', () => {
    for (const evil of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1']) expect(neutraliseFormula(evil).startsWith("'")).toBe(true);
    const csv = toCsv([{ item: '=HYPERLINK("http://x","y")', qty: 1 }], LINES_COLUMNS);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"",""y"")"`);
  });
});

const HEAD = 'sku,category,item,variant,price\r\n';
describe('item import', () => {
  it('a CSV that is not UTF-8 is refused instead of writing broken names', async () => {
    const bytes = new Uint8Array([...new TextEncoder().encode(`${HEAD}LOAF-1,Bread,Loaf,Caf`), 0xe9, ...new TextEncoder().encode(',4.50\r\n')]); // Excel "CSV" in windows-1252
    const d = deps(w.owner);
    const r = await errorOf((async () => applyItemImport(d, planItemImport(await parseImportFile({ name: 'a.csv', bytes }), await loadCatalog(d))))());
    const [v] = await rows(w, `select name from variants where id = 'v1'`);
    console.log('b4-25', r, JSON.stringify(v));
    expect(v!.name).not.toContain('\uFFFD');
  });
  it('an import cannot leave two variants of one item with the same name', async () => {
    await w.db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 250, 100)`);
    const d = deps(w.owner);
    const bytes = new TextEncoder().encode(`${HEAD}LOAF-2,Bread,Loaf,Whole,2.50\r\n`);
    const r = await errorOf((async () => applyItemImport(d, planItemImport(await parseImportFile({ name: 'a.csv', bytes }), await loadCatalog(d))))());
    const names = (await rows<{ name: string }>(w, `select name from variants where item_id = 'i1' and not is_clearance order by id`)).map((x) => x.name);
    console.log('b4-26', r, names);
    expect(new Set(names).size).toBe(names.length);
  });
  it('money written in another style is an error, never a wrong price', async () => {
    const d = deps(w.owner);
    const cat = await loadCatalog(d);
    for (const bad of ['"1,234.50"', '"12,5"', 'abc', '-5', '1e3', '4.505']) {
      const plan = planItemImport(await parseImportFile({ name: 'a.csv', bytes: new TextEncoder().encode(`${HEAD}LOAF-1,Bread,Loaf,Whole,${bad}\r\n`) }), cat);
      expect([bad, plan.ok]).toEqual([bad, false]);
    }
  });
});

describe('pre-orders by a manager with a role', () => {
  const order = { staffId: 'own1', customerName: 'Aisyah', phone: '0123', pickupAt: '2027-01-05T02:00:00.000Z', notes: '', lines: [{ variantId: 'v1', qty: 1 }], paymentMethod: 'cash' as const };
  it('a manager with the pre-order permission can make a pre-order', async () => {
    const d = deps(await manager(['edit_preorders']));
    const r = await errorOf(createPreorder(d, { ...order, outletId: w.A }));
    console.log('b4-28', r);
    expect(r).toMatch(/^ANSWERED/);
  });
  it('the price he gets is the price the owner gets, promotions included', async () => {
    await loadSettings(deps(w.owner));
    await w.db.query(`insert into campaigns (id, name, starts_at, ends_at, time_limitation_type) values ('k1', 'Raya', '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z', 'all_time')`);
    await w.db.query(`insert into promotions (id, name, rule, scope, campaign_id, discount_type) values ('pr1', 'Ten off', '{"type":"percent_off","bp":1000}', '{"kind":"cart"}', 'k1', 'bill_discount')`);
    const own = await errorOf(pricePreorder(deps(w.owner), order).then((x) => x.priced.totalSen));
    const man = await errorOf(pricePreorder(deps(await manager(['edit_preorders', 'settings', 'staff'])), order).then((x) => x.priced.totalSen));
    console.log('b4-29', own, man);
    expect(man).toBe(own);
  });
});
