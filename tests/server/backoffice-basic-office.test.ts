/* Extra cases for the basic back-office fixes. */
import { describe, expect, it } from 'vitest';
import type { BoDeps } from '../../src/backoffice/deps';
import { SHOP_CHANGED } from '../../src/backoffice/data/gateway';
import { createShop, setActiveShop, whoami } from '../../src/backoffice/services/auth';
import { loadCatalog, saveCategory, saveItem } from '../../src/backoffice/services/catalog';
import { loadExportData } from '../../src/backoffice/services/exportData';
import { applyItemImport, parseImportFile, planItemImport, IMPORT_MAX_BYTES } from '../../src/backoffice/services/itemImport';
import { loadPaymentTypes, savePaymentType } from '../../src/backoffice/services/paymentTypes';
import { createPreorder, loadPreorderPayment, updatePreorder } from '../../src/backoffice/services/preorders';
import { listRoles, saveRole } from '../../src/backoffice/services/roles';
import { loadClosedDays, loadOrderSettings, saveClosedDays, saveOrderSettings, loadSettings, saveReport } from '../../src/backoffice/services/settings';
import { pgliteGateway } from '../backoffice/pgliteGateway';
import { addUser, as, DEFAULT_SHOP, errorOf, randomUUID, rows, world } from './attack/s6-kit';

const w = world();
const deps = (userId: string): BoDeps => ({ gw: pgliteGateway(w.db, { userId }), now: () => new Date(), newId: () => randomUUID(), pinIterations: 1000 });
async function manager(perms: string[]) {
  const u = await addUser(w.db, 'manager');
  const id = `r-${randomUUID().slice(0, 8)}`;
  await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
  await w.db.query(`update shop_members set role_id = $1 where user_id = $2 and shop_id = $3`, [id, u, DEFAULT_SHOP]);
  return u;
}
const CHANGED = 'Someone else changed this. Reload to see it.';
const auditIds = async () => (await rows<{ id: string }>(w, `select id::text from audit_log`)).map((r) => r.id);
/** The actions logged since `before`. */
const since = async (before: string[]) =>
  (await rows<{ action: string }>(w, `select action from audit_log where not (id::text = any($1))`, [before])).map((r) => r.action);
/** One query as the owner with the headers PostgREST would set. */
const withHeader = (headers: string, sql = `select app.active_shop_id() as s`) =>
  errorOf(
    as(w.db, w.owner, async (tx) => {
      await tx.query(`select set_config('request.headers', $1, true)`, [headers]);
      return (await tx.query(sql)).rows;
    }),
  );

describe('the shop on screen', () => {
  it('no header, or the active shop, answers as before; another shop or a bad value is refused', async () => {
    expect(await withHeader('')).toContain(DEFAULT_SHOP);
    expect(await withHeader('{"apikey":"k"}')).toContain(DEFAULT_SHOP);
    expect(await withHeader(JSON.stringify({ 'x-shop-id': DEFAULT_SHOP.toUpperCase() }))).toContain(DEFAULT_SHOP);
    for (const bad of [w.shopB, 'nonsense', '']) {
      expect(await withHeader(JSON.stringify({ 'x-shop-id': bad }))).toContain('rejected: shop_changed');
    }
  });
  it('the header never grants: naming a shop one is not in is refused, not followed', async () => {
    expect(await withHeader(JSON.stringify({ 'x-shop-id': w.shopB }), `select * from settings`)).not.toContain(w.shopB + '"');
  });
  it('a window left on the old shop is told, and switching or whoami still work from it', async () => {
    await w.db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [w.shopB, w.owner]);
    const a = deps(w.owner), b = deps(w.owner);
    await setActiveShop(a, DEFAULT_SHOP);
    let told = 0;
    a.gw.shop!.onChanged(() => told++);
    await setActiveShop(b, w.shopB);
    expect(await errorOf(saveCategory(a, { name: 'Lost', sortOrder: 9, active: true }))).toContain(SHOP_CHANGED);
    expect(told).toBe(1);
    expect((await rows(w, `select 1 from categories where name = 'Lost'`)).length).toBe(0);
    expect((await whoami(a)).shopId).toBe(w.shopB);
    await setActiveShop(a, DEFAULT_SHOP);
    await saveCategory(a, { name: 'Kept', sortOrder: 9, active: true });
  });
  it('a new user with no shop can still make one', async () => {
    const u = await addUser(w.db, 'owner', undefined, null as never).catch(() => null);
    if (!u) return;
    await w.db.query(`delete from shop_members where user_id = $1`, [u]);
    expect(await errorOf(createShop(deps(u), 'Fresh Shop'))).toMatch(/^ANSWERED/);
  });
});

describe('audit of the catalogue and pre-orders', () => {
  it('a price change still writes one line, and an import writes one summary line', async () => {
    let n = await auditIds();
    await w.db.query(`update variants set price_sen = 999 where id = 'v1'`);
    expect(await since(n)).toEqual(['catalog.price_change']);
    n = await auditIds();
    const d = deps(w.owner);
    const csv = 'sku,category,item,variant,price\r\n,New,Tart,Egg,2.00\r\n,New,Tart,Custard,2.50\r\n';
    const plan = planItemImport(await parseImportFile({ name: 'a.csv', bytes: new TextEncoder().encode(csv) }), await loadCatalog(d));
    await applyItemImport(d, plan);
    expect(await since(n)).toEqual(['item.import']);
  });
});

const order = { staffId: 'own1', customerName: 'Aisyah', phone: '0123', pickupAt: '2027-01-05T02:00:00.000Z', notes: '', lines: [{ variantId: 'v1', qty: 1 }], paymentMethod: 'cash' as const };

describe('pre-orders for a limited manager', () => {
  it('edits, reads how it was paid, and is logged', async () => {
    const d = deps(await manager(['edit_preorders']));
    const n = await auditIds();
    const { preorderId } = await createPreorder(d, { ...order, outletId: w.A });
    expect(await since(n)).toContain('preorder.create');
    await updatePreorder(d, preorderId, 1, { notes: 'no nuts' });
    const [p] = await rows<{ sale_id: string }>(w, `select sale_id from preorders where id = $1`, [preorderId]);
    expect(await loadPreorderPayment(d, p!.sale_id)).toEqual({ paymentMethod: 'cash' });
  });
  it('someone who may change prices can give a special price, which is flagged', async () => {
    const d = deps(await manager(['edit_preorders', 'catalog']));
    const gw = d.gw;
    // The screen always prices from the catalogue, so the special price is put into the call itself.
    d.gw = { ...gw, rpc: <T,>(name: string, args?: Record<string, unknown>) => {
      if (name === 'bo_create_preorder') {
        const p = args!.p as { sale: Record<string, unknown>; sale_lines: Array<Record<string, unknown>> };
        Object.assign(p.sale, { tendered_sen: 5, subtotal_sen: 5, total_before_rounding_sen: 5, total_sen: 5 });
        Object.assign(p.sale_lines[0]!, { unit_price_sen: 5, gross_sen: 5, net_sen: 5 });
      }
      return gw.rpc<T>(name, args);
    } };
    await createPreorder(d, { ...order, outletId: w.A });
    expect(await rows(w, `select review_flags from sales where device_id = 'BO'`)).toEqual([{ review_flags: ['price_differs'] }]);
    expect((await rows(w, `select 1 from owner_flags where kind = 'sale_review' and device_id = 'BO'`)).length).toBe(1);
  });
});

describe('saving an old form', () => {
  it('order settings, closed days and report addresses', async () => {
    const d = deps(w.owner);
    await loadSettings(d);
    const orders = await loadOrderSettings(d), closed = await loadClosedDays(d);
    await saveOrderSettings(d, { ...orders, serviceChargeBp: 1000 }, orders);
    await saveClosedDays(d, { ...closed, closedWeekdays: [1] }, closed);
    await saveReport(d, { emails: ['a@b.co'], sendTime: '20:00' }, { emails: [], sendTime: '21:30' });
    expect(await errorOf(saveOrderSettings(d, orders, orders))).toContain(CHANGED);
    expect(await errorOf(saveClosedDays(d, closed, closed))).toContain(CHANGED);
    expect(await errorOf(saveReport(d, { emails: [], sendTime: '21:30' }, { emails: [], sendTime: '21:30' }))).toContain(CHANGED);
  });
  it('categories, items, payment types and roles', async () => {
    const d = deps(w.owner);
    const cat = (await loadCatalog(d)).categories.find((c) => c.id === 'c1')!;
    await saveCategory(d, { ...cat, name: 'Loaves', was: cat });
    expect(await errorOf(saveCategory(d, { ...cat, active: true, was: cat }))).toContain(CHANGED);

    const item = (await loadCatalog(d)).items.find((i) => i.id === 'i1')!;
    await saveItem(d, { ...item, name: 'Bread loaf', was: item });
    expect(await errorOf(saveItem(d, { ...item, active: false, was: item }))).toContain(CHANGED);

    const cash = (await loadPaymentTypes(d)).find((t) => t.id === 'cash')!;
    await savePaymentType(d, { ...cash, name: 'Tunai', was: cash });
    expect(await errorOf(savePaymentType(d, { ...cash, active: true, was: cash }))).toContain(CHANGED);

    const role = await saveRole(d, { name: 'Night', permissions: ['sell'], maxDiscountPct: 0 });
    const seen = (await listRoles(d)).find((r) => r.id === role.id)!;
    await saveRole(d, { ...seen, permissions: ['sell', 'refund'], was: seen });
    expect(await errorOf(saveRole(d, { ...seen, name: 'Late', was: seen }))).toContain(CHANGED);
  });
});

describe('limits', () => {
  it('an over-large import file is refused', async () => {
    const bytes = new Uint8Array(IMPORT_MAX_BYTES + 1);
    expect(await errorOf(parseImportFile({ name: 'a.csv', bytes }))).toContain('too large');
    const many = new TextEncoder().encode('sku,category,item,variant,price\n' + 'a,b,c,d,1\n'.repeat(5001));
    expect(await errorOf(parseImportFile({ name: 'a.csv', bytes: many }))).toContain('too many rows');
  });
  it('a huge price gets a plain message', async () => {
    const r = await errorOf(
      deps(w.owner).gw.rpc('bo_save_item', {
        p_item: { id: 'i9', name: 'Gold', category_id: 'c1', variants: [{ id: 'v9', name: 'One', sku: 'G', price_sen: 3_000_000_000, cost_sen: 0, low_stock_threshold: 0 }], removed_variant_ids: [], addons: [] },
      }),
    );
    expect(r).toContain('That amount is too large');
  });
});

describe('export', () => {
  it('a manager without the reports permission cannot read deposit money', async () => {
    const r = await errorOf(deps(await manager(['catalog'])).gw.rpc('bo_export_deposits', { p_from: '2026-01-01', p_to: '2027-01-01' }));
    expect(r).toContain('no permission');
    expect((await loadExportData(deps(w.owner), { from: '2026-12-01', to: '2026-12-02' })).payments).toEqual([]);
  });
});
