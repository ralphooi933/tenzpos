/* Saves after your own save, lost answers with a picture, two windows with two shops, transfers. */
import { expect, it } from 'vitest';
import type { BoDeps } from '../../../src/backoffice/deps';
import { GatewayError } from '../../../src/backoffice/data/gateway';
import { setActiveShop, whoami } from '../../../src/backoffice/services/auth';
import { itemSnapshot, loadCatalog, saveCategory, saveItem, saveItemForm } from '../../../src/backoffice/services/catalog';
import { uploadQr } from '../../../src/backoffice/services/events';
import { savePaymentType } from '../../../src/backoffice/services/paymentTypes';
import { getCampaign, saveCampaign } from '../../../src/backoffice/services/promotions';
import { listRoles, saveRole } from '../../../src/backoffice/services/roles';
import { loadClosedDays, loadOrderSettings, loadSettings, saveBusiness, saveClosedDays, saveOrderSettings, saveReport } from '../../../src/backoffice/services/settings';
import { pgliteGateway } from '../../backoffice/pgliteGateway';
import { bo, DEFAULT_SHOP, errorOf, randomUUID, rows, world } from './s6-kit';

const w = world();
const deps = (userId: string): BoDeps => ({ gw: pgliteGateway(w.db, { userId }), now: () => new Date(), newId: () => randomUUID(), pinIterations: 1000 });
const lose = async <T,>(p: Promise<T>): Promise<T> => { await p; throw new GatewayError('network', 'Failed to fetch'); };
const bun = { name: 'Bun', categoryId: 'c1', photoUrl: null, variants: [{ name: 'Bun', sku: '', priceSen: 100, costSen: 1, lowStockThreshold: 0, clearancePriceSen: null }], removedVariantIds: [], addons: [] };

it('your own save is never called somebody else\'s, twice in a row, in a shop with no settings yet', async () => {
  const d = deps(w.owner);
  let b = (await loadSettings(d)).business;
  for (const phone of ['03-1', '03-2']) b = await saveBusiness(d, { ...b, businessName: ' Kopi ', phone, address: '1 Jln A \nKL ' });
  for (const h of [['2027-02-01', '2027-01-01'], []]) await saveClosedDays(d, { closedWeekdays: [3, 1], holidays: h }, await loadClosedDays(d));
  for (const bp of [1000, 0]) await saveOrderSettings(d, { ...(await loadOrderSettings(d)), orderTypes: ['takeaway', 'dine_in'], serviceChargeBp: bp }, await loadOrderSettings(d));
  for (const e of ['B@x.test, a@x.test', 'a@x.test']) await saveReport(d, { emails: [e], sendTime: '21:30' }, (await loadSettings(d)).report);
  // The business form still open since before the other sections were saved.
  b = await saveBusiness(d, { ...b, phone: '03-3' });
  let t = await savePaymentType(d, { name: 'Grab', kind: 'other', opensDrawer: false, needsReference: true, active: true, sortOrder: 9 } as never);
  for (const name of ['Grab 1', 'Grab 2']) t = await savePaymentType(d, { ...t, name, was: t });
  let r = await saveRole(d, { name: 'Lead', permissions: ['sell', 'refund'], maxDiscountPct: 10 });
  for (const name of ['Lead 1', 'Lead 2']) r = await saveRole(d, { ...r, name, was: r });
  r = (await listRoles(d)).find((x) => x.id === r.id)!;
  await saveRole(d, { ...r, name: 'Lead 3', was: r });
  let c = await saveCategory(d, { name: 'Tea', sortOrder: 5, active: true });
  for (const name of ['Tea 1', 'Tea 2']) c = await saveCategory(d, { ...c, name, was: c });
  let i = await saveItemForm(d, bun as never);
  for (const active of [false, true]) i = await saveItem(d, { ...i, active, was: i });
  for (const priceSen of [110, 120]) {
    const cat = await loadCatalog(d);
    const v = cat.variants.find((x) => x.itemId === i.id)!;
    await saveItemForm(d, { ...bun, id: i.id, was: itemSnapshot(cat, i.id), variants: [{ ...bun.variants[0]!, id: v.id, sku: v.sku, priceSen }] } as never);
  }
  const base = { name: 'Raya', description: '', triggerType: 'making_order', startsAt: '2027-01-01T00:00:00Z', endsAt: null, timeLimitationType: 'all_time', daysOfWeek: null, startTime: null, endTime: null, targetAudienceType: 'all', targetAudienceConfig: {}, locationScope: 'all', locationIds: [], promotionImage: null, active: true, isDraft: false };
  const cond = (name: string, bp: number) => ({ name, discountType: 'item_discount', rule: { type: 'percent_off', bp }, scope: { kind: 'items', variantIds: ['v1'], categoryIds: [] }, optionalSettings: { minSpendSen: 500 } });
  let k = await saveCampaign(d, base as never, [cond('b', 500), cond('a', 700)] as never);
  for (const name of ['Raya 1', 'Raya 2']) k = await saveCampaign(d, { ...k.campaign, name }, k.conditions, k);
  k = (await getCampaign(d, k.campaign.id))!;
  k = await saveCampaign(d, { ...k.campaign, name: 'Raya 3' }, [...k.conditions].reverse(), k);
  expect(k.campaign.name).toBe('Raya 3');
});

it('a payment QR that was saved keeps its picture when the answer is lost', async () => {
  const d = deps(w.owner);
  const files = new Set<string>();
  const gone: BoDeps = {
    ...d, gw: { ...d.gw, update: (...a) => lose(d.gw.update(...a)) },
    uploadPhoto: async (_f, ext, shop, prefix = '') => { const u = `https://x.test/storage/v1/object/public/product-photos/${shop}/${prefix}${randomUUID()}.${ext}`; files.add(u); return u; },
    deletePhoto: async (u) => void files.delete(u),
  };
  const [t] = await rows(w, `select id, name, kind from payment_types where kind not in ('cash', 'card', 'store_credit') and shop_id = $1 limit 1`, [DEFAULT_SHOP]);
  const r = await errorOf(uploadQr(gone, { ...t, qrImageUrl: null }, new Blob(['x'], { type: 'image/png' }), 'png', DEFAULT_SHOP));
  const [now] = await rows(w, `select qr_image_url u from payment_types where id = $1 and shop_id = $2`, [t.id, DEFAULT_SHOP]);
  console.log('c3-41', r, now!.u, [...files]);
  expect(now!.u === null || files.has(now!.u)).toBe(true);
});

it('a new item saved again after a lost answer is one item', async () => {
  const d = deps(w.owner); const rpc = d.gw.rpc; let lost = false;
  const flaky: BoDeps = { ...d, gw: { ...d.gw, rpc: ((n: string, a?: Record<string, unknown>) => (n === 'bo_save_item' && !lost ? ((lost = true), lose(rpc(n, a))) : rpc(n, a))) as typeof rpc } };
  const form = { ...bun, formId: 'form-1' }; // one open panel
  const a = await errorOf(saveItemForm(flaky, form as never)); const b = await errorOf(saveItemForm(flaky, form as never));
  const all = await rows(w, `select i.id, v.sku from items i join variants v on v.item_id = i.id where i.name = 'Bun'`);
  console.log('c3-42', a.slice(0, 60), '|', b.slice(0, 60), JSON.stringify(all));
  expect(all).toHaveLength(1);
});

it('a window still showing the first shop can neither read nor write the shop chosen in the second window', async () => {
  await w.db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [w.shopB, w.owner]);
  const one = deps(w.owner); const two = deps(w.owner);
  await setActiveShop(one, DEFAULT_SHOP); await setActiveShop(two, w.shopB);
  let told = 0; one.gw.shop!.onChanged(() => told++);
  const tries = await Promise.all([
    errorOf(saveCategory(one, { name: 'Wrong shop', sortOrder: 1, active: true })), errorOf(loadCatalog(one)), errorOf(saveItemForm(one, bun as never)),
    errorOf(one.gw.update('categories', { name: 'X' }, [{ col: 'id', op: 'eq', value: 'c1' }])), errorOf(one.gw.remove('categories', [{ col: 'id', op: 'eq', value: 'c1' }])),
    errorOf(one.gw.upsert('settings', [{ id: 'settings', business_name: 'X' }], 'shop_id')), errorOf(one.gw.rpc('bo_sales_summary', { p_from: '2027-01-01', p_to: '2027-01-01' })),
  ]);
  expect(tries.filter((t) => !t.includes('You switched to another shop'))).toEqual([]);
  expect(told).toBeGreaterThan(0);
  expect((await whoami(one)).shopId).toBe(w.shopB); // the way back in
  expect(await rows(w, `select 1 from categories where name in ('Wrong shop', 'X')`)).toHaveLength(0);
  expect(await errorOf(saveCategory(two, { name: 'Right', sortOrder: 1, active: true }))).toMatch(/^ANSWERED/);
  expect((await rows(w, `select shop_id s from categories where name = 'Right'`))[0]!.s).toBe(w.shopB);
});

it('a transfer sent and received after a count moves stock once and raises no alert', async () => {
  await w.db.query(`insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, outlet_id) values ('a1', 'BO', 'v1', 'adjustment', 10, 200, now() - interval '1 day', 'own1', $1)`, [w.A]);
  for (const o of [w.A, w.B]) {
    const t = await bo(w, 'bo_stocktake_save', { request_id: `st${o}`, outlet_id: o });
    const ls = await rows(w, `select id from stock_take_lines where stocktake_id = $1 and variant_id = 'v1'`, [t.id]);
    if (ls.length) await bo(w, 'bo_stocktake_count', { id: t.id, lines: [{ line_id: ls[0]!.id, counted_qty: o === w.A ? 10 : 0 }] });
  }
  const t = await bo(w, 'bo_transfer_save', { request_id: 'tr', from_outlet_id: w.A, to_outlet_id: w.B, remark: '', lines: [{ variant_id: 'v1', qty: 4 }] });
  for (let i = 0; i < 2; i++) await bo(w, 'bo_transfer_send', { id: t.id, request_id: 's1' });
  const [l] = await rows(w, `select id from stock_transfer_lines where transfer_id = $1`, [t.id]);
  for (let i = 0; i < 2; i++) await bo(w, 'bo_transfer_receive', { id: t.id, request_id: 'r1', lines: [{ line_id: l!.id, qty: 3 }] });
  const at = async (o: string) => (await rows(w, `select coalesce(sum(qty), 0)::int n from stock_movements where variant_id = 'v1' and outlet_id = $1`, [o]))[0]!.n;
  expect([await at(w.A), await at(w.B)]).toEqual([6, 3]);
  expect(await rows(w, `select detail from owner_flags`)).toEqual([]);
});
