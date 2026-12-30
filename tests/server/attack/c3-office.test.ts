/* The back office over the real server. */
import { describe, expect, it } from 'vitest';
import type { BoDeps } from '../../../src/backoffice/deps';
import { GatewayError } from '../../../src/backoffice/data/gateway';
import { loadDashboard, describeFlag } from '../../../src/backoffice/services/dashboard';
import { loadExportData } from '../../../src/backoffice/services/exportData';
import { applyItemImport, parseImportFile, planItemImport } from '../../../src/backoffice/services/itemImport';
import { loadCatalog, saveItemForm } from '../../../src/backoffice/services/catalog';
import { changeCredit, planMemberImport, saveMember } from '../../../src/backoffice/services/members';
import { createPreorder } from '../../../src/backoffice/services/preorders';
import { SALE_REVIEW_LABELS } from '../../../src/backoffice/services/sales';
import { adjustStock, stockOwners } from '../../../src/backoffice/services/stock';
import { listDevices } from '../../../src/backoffice/services/devices';
import { pgliteGateway } from '../../backoffice/pgliteGateway';
import { purgeProof } from '../fixtures';
import { addUser, bo, DEFAULT_SHOP, errorOf, prng, randomTrade, randomUUID, rows, sum, world } from './s6-kit';
import { book, paidWith, sell, settle, take, today, act } from './s6-res';

const w = world();
const deps = (userId: string): BoDeps => ({ gw: pgliteGateway(w.db, { userId }), now: () => new Date(), newId: () => randomUUID(), pinIterations: 1000 });
async function manager(perms: string[]) {
  const u = await addUser(w.db, 'manager');
  const id = `r-${randomUUID().slice(0, 8)}`;
  await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
  await w.db.query(`update shop_members set role_id = $1 where user_id = $2 and shop_id = $3`, [id, u, DEFAULT_SHOP]);
  return u;
}
/** The first `name` call reaches the server but its answer is lost. */
function loseAnswer(d: BoDeps, name: string): BoDeps {
  let lost = false;
  const rpc = d.gw.rpc;
  return { ...d, gw: { ...d.gw, rpc: (async (n: string, a?: Record<string, unknown>) => {
    const r = await rpc(n, a);
    if (n === name && !lost) { lost = true; throw new GatewayError('network', 'Failed to fetch'); }
    return r;
  }) as typeof rpc } };
}
const balance = async (id: string) => (await rows(w, `select credit_balance_sen n from members where id = $1`, [id]))[0]!.n;
const onHand = async () => (await rows(w, `select coalesce(sum(qty),0)::int n from stock_movements where variant_id = 'v1' and outlet_id = $1`, [w.A]))[0]!.n;

describe('retries', () => {
  it('a top-up retried after a lost answer is added once', async () => {
    const d = loseAnswer(deps(w.owner), 'bo_member_credit');
    const m = await saveMember(d, { phone: '0123456789', name: 'Aisyah' });
    // The same open form both times: the screen holds its id and sends it with the save.
    await errorOf(changeCredit(d, m.id, 5000, 'topup', '', 'cash', 'form-1'));
    expect(await errorOf(changeCredit(d, m.id, 5000, 'topup', '', 'cash', 'form-1'))).toContain('already saved at');
    expect(await balance(m.id)).toBe(5000);
  });
  it('a later, new top-up of the same amount is not swallowed because an earlier answer was lost', async () => {
    const d = loseAnswer(deps(w.owner), 'bo_member_credit');
    const m = await saveMember(d, { phone: '0123456789', name: 'Aisyah' });
    await errorOf(changeCredit(d, m.id, 5000, 'topup', '', 'cash')); // went through; the person reloads the member, sees RM50 and leaves it
    expect(await balance(m.id)).toBe(5000);
    await w.db.query(`update credit_ledger set created_at = created_at - interval '3 hours'`).catch(() => undefined);
    const r = await errorOf(changeCredit(d, m.id, 5000, 'topup', '', 'cash')); // three hours later the member pays RM50 again
    console.log('c3-11', r, await balance(m.id));
    expect(await balance(m.id)).toBe(10000);
  });
  it('a stock change retried after a lost answer is added once', async () => {
    const d = loseAnswer(deps(w.owner), 'bo_adjust_stock');
    const before = await onHand();
    const a = { variantId: 'v1', deltaQty: 6, reason: 'found', staffId: 'own1', outletId: w.A, formId: 'form-1' }; // one open panel
    console.log('c3-12', await errorOf(adjustStock(d, a)), await errorOf(adjustStock(d, a)), before, await onHand());
    expect(await onHand()).toBe(before + 6);
  });
});

describe('one permission', () => {
  it('a manager with only "stock" can adjust stock as the screen does', async () => {
    const d = deps(await manager(['stock']));
    const owners = await stockOwners(d); // Stock.tsx: the staff list itself stays hidden (it holds PIN hashes)
    const r = await errorOf(adjustStock(d, { variantId: 'v1', deltaQty: 1, reason: 'x', staffId: owners[0]?.id ?? '', outletId: w.A }));
    console.log('c3-13', owners.length, r);
    expect(r).toMatch(/^ANSWERED/);
  });
  it('a manager with only "stock" is warned on the count sheet about tablets that have not synced', async () => {
    const r = await errorOf(listDevices(deps(await manager(['stock'])))); // StocktakeSheet.tsx hides the refusal, so no warning is shown
    console.log('c3-14', r.slice(0, 200));
    expect(r).toMatch(/^ANSWERED/);
  });
  it('a manager with only "reports" can open the dashboard', async () => {
    const r = await errorOf(loadDashboard(deps(await manager(['reports'])), { multi: true }));
    console.log('c3-15', r.slice(0, 200));
    expect(r).toMatch(/^ANSWERED/);
  });
});

describe('stock-take and history', () => {
  it('deleting history does not raise "count the item again" for counts that are right', async () => {
    await w.db.query(`insert into stock_movements (id, shop_id, device_id, variant_id, type, qty, created_at, outlet_id, staff_id) values ('old1', $1, 'T1', 'v1', 'baked_in', 10, now() - interval '20 days', $2, 'own1')`, [DEFAULT_SHOP, w.A]);
    const t = await bo(w, 'bo_stocktake_save', { request_id: 'st1', outlet_id: w.A });
    const [l] = await rows(w, `select id from stock_take_lines where stocktake_id = $1 and variant_id = 'v1'`, [t.id]);
    const c = await bo(w, 'bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: 10 }] });
    await bo(w, 'bo_stocktake_post', { id: t.id, request_id: 'p1', confirm: true, base_version: c.version });
    expect(await rows(w, `select 1 from owner_flags where kind = 'stock_after_count'`)).toHaveLength(0);
    await w.db.query(`insert into device_status (shop_id, device_id, reported_at, pending_actions, problems) select $1, d, now(), 0, 0 from unnest(array['T1','T2']) d on conflict (shop_id, device_id) do update set reported_at = now(), pending_actions = 0, problems = 0`, [DEFAULT_SHOP]);
    const day = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
    const r = await errorOf(bo(w, 'bo_delete_history', purgeProof({ request_id: 'del1', before_date: day, confirm: `DELETE HISTORY BEFORE ${day}`, staff_id: 'own1' })));
    const flags = await rows(w, `select kind, device_id, record_id, detail from owner_flags where kind = 'stock_after_count'`);
    console.log('c3-16', r, JSON.stringify(flags), flags.map((f) => describeFlag({ id: 1, kind: f.kind, deviceId: f.device_id, recordId: f.record_id, detail: f.detail, createdAt: '' })));
    expect(r).toMatch(/^ANSWERED/);
    expect(flags).toHaveLength(0);
  });
});

describe('late sales', () => {
  it('a late sale of two counted items names both, not only the first', async () => {
    await w.db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 250, 100)`);
    const t = await bo(w, 'bo_stocktake_save', { request_id: 'st1', outlet_id: w.A });
    const lines = (await rows(w, `select id from stock_take_lines where stocktake_id = $1`, [t.id])).map((l) => ({ line_id: l.id, counted_qty: 0 }));
    await bo(w, 'bo_stocktake_count', { id: t.id, lines });
    for (const v of ['v1', 'v2']) await w.db.query(`insert into stock_movements (id, shop_id, device_id, variant_id, type, qty, created_at, outlet_id, staff_id, ref_id) values ('m' || $2, $1, 'T1', $2, 'sale', -1, now() - interval '1 hour', $3, 'stf1', 'S9')`, [DEFAULT_SHOP, v, w.A]);
    const said = JSON.stringify(await rows(w, `select detail from owner_flags where kind = 'stock_after_count'`));
    console.log('c3-23', said);
    expect(said).toContain('Whole');
    expect(said).toContain('Half');
  });
});

describe('imports', () => {
  const csv = (s: string) => new TextEncoder().encode(s);
  it('a member CSV that is not UTF-8 is refused, as for items', async () => {
    const bytes = new Uint8Array([...csv('phone,name\r\n0123456789,Ren'), 0xe9, ...csv('e\r\n')]);
    const d = deps(w.owner);
    const m = await saveMember(d, { phone: '0123456789', name: 'Renée' });
    // MemberImportDialog.tsx decodes exactly like this.
    const r = (() => { try { return planMemberImport(new TextDecoder('utf-8').decode(bytes), [m]).rows[0]!.input!.name; } catch (e) { return String(e); } })();
    console.log('c3-17', r);
    expect(r).not.toContain('\uFFFD');
  });
  it('a variant name still in use is refused before anything is written', async () => {
    await w.db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 250, 100)`);
    const d = deps(w.owner);
    const plan = planItemImport(await parseImportFile({ name: 'a.csv', bytes: csv('sku,category,item,variant,price\r\nLOAF-1,Bread,Loaf,Half,4.50\r\nLOAF-2,Bread,Loaf,Half2,2.50\r\n') }), await loadCatalog(d));
    console.log('c3-18', plan.ok, await errorOf(applyItemImport(d, plan)));
    expect(plan.ok).toBe(false);
  });
});

describe('alerts', () => {
  it('every alert kind and every review flag the server can raise has words', async () => {
    const src = (await rows<{ s: string }>(w, `select p.prosrc s from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','app')`)).map((x) => x.s).join('\n');
    const kinds = new Set<string>();
    for (const m of src.matchAll(/insert into (?:public\.)?owner_flags\s*\(([^)]*)\)\s*(?:values\s*\(|select\s)([^;]*?)jsonb?_build|insert into owner_flags[^;]*?'([a-z_]+)'/g)) {
      const k = m[3] ?? /'([a-z_]+)'/.exec(m[2] ?? '')?.[1];
      if (k) kinds.add(k);
    }
    const mute = [...kinds].filter((k) => describeFlag({ id: 1, kind: k, deviceId: 'T1', recordId: 'x', detail: {}, createdAt: '' }).startsWith('Needs a look'));
    const flags = new Set([...src.matchAll(/(?:array_append\(\s*\w*(?:flags|review|more|out)\w*\s*,|(?:flags|review|more|out) \|\|)\s*'([a-z_]+)'/g)].map((m) => m[1]!));
    const noLabel = [...flags].filter((f) => !(f in SALE_REVIEW_LABELS));
    console.log('c3-19', kinds.size, [...kinds].join(), flags.size, mute, noLabel);
    expect(kinds.size).toBeGreaterThan(20);
    expect(flags.size).toBeGreaterThan(5);
    expect(mute).toEqual([]);
    expect(noLabel).toEqual([]);
  });
});

describe('money', () => {
  it('random: Payments agree with Summary for every payment type, with deposits, refunds and an own type', async () => {
    const own = await errorOf(w.db.query(`insert into payment_types (id, shop_id, name, kind, active) values ('grab', $1, 'Grab', 'other', true)`, [DEFAULT_SHOP]));
    console.log('c3-20 own', own.slice(0, 80));
    await randomTrade(w, 77, 30, { onSale: (a, s) => { if (s.method === 'card' && s.total % 2) { (a.sale as { payment_method: string }).payment_method = 'grab'; s.method = 'grab'; } } });
    const r = prng(5);
    for (let i = 0; i < 6; i++) {
      const dep = 100 * (1 + r(12));
      await book(w, `b${i}`); await take(w, `b${i}`, `d${i}`, dep);
      if (r(3)) console.log('sell', (await errorOf(sell(w, paidWith(`dx${i}`, `d${i}`, Math.min(900, dep), 'T1', r(2) ? 'cash' : 'grab', { receipt_no: `T1-00090${i}` })))).slice(0, 60));
      else console.log('settle', (await errorOf(act(w, settle('cancel', `b${i}`, `d${i}`, r(2) ? 'refund' : 'forfeit', 'T1', dep)))).slice(0, 90));
    }
    const [n] = await rows(w, `select (select count(*)::int from sales where payment_method = 'grab') g, (select count(*)::int from sales where deposit_sen > 0) d, (select count(*)::int from refunds) r, (select count(*)::int from deposit_events where kind = 'refunded') back`);
    expect([own.slice(0, 8), n!.g > 0, n!.d > 0, n!.r > 0, n!.back > 0]).toEqual(['ANSWERED', true, true, true, true]);
    const d = deps(w.owner);
    for (const outletId of [null, w.A, w.B]) {
      const x = await loadExportData(d, { from: '2026-11-01', to: today() }, { outletId });
      const sen = (n: unknown) => Math.round(Number(n) * 100);
      const names = [...new Set(x.payments.map((p) => String(p.method)).filter((m) => !m.endsWith('(deposit)') && m !== 'Deposit'))];
      const cols = x.summaryColumns!;
      for (const m of names) {
        const sheet = sum(x.payments.filter((p) => p.method === m), (p) => sen(p.amount));
        const sk = cols.find((c) => c.header === `${m} sales (RM)`)!.key, rk = cols.find((c) => c.header === `${m} refunds (RM)`)!.key;
        expect([outletId, m, sheet]).toEqual([outletId, m, sum(x.summary, (s) => sen(s[sk]) - sen(s[rk]))]);
      }
      const [q] = await rows(w, `select coalesce(sum(case kind when 'taken' then sen else -sen end),0)::int n from deposit_events where kind in ('taken','refunded') and ($1::uuid is null or outlet_id = $1)`, [outletId]);
      expect(sum(x.payments.filter((p) => String(p.method).endsWith('(deposit)')), (p) => sen(p.amount))).toBe(q!.n);
      expect(sum(x.sales, (s) => sen(s.total))).toBe(sum(x.payments.filter((p) => p.type === 'sale'), (p) => sen(p.amount)));
    }
  });
  it('random: an honest back-office pre-order is never refused or flagged for promotions, SST or limits', async () => {
    await w.db.query(`insert into settings (id, sst_enabled, sst_rate_bp) values ('settings', true, 800)`);
    await w.db.query(`insert into items (id, name, category_id, sst_applicable) values ('i2', 'Water', 'c1', false)`);
    await w.db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'W', 'i2', 'c1', 'Btl', 333, 100), ('v3', 'L2', 'i1', 'c1', 'Half', 277, 90)`);
    await w.db.query(`insert into campaigns (id, name, starts_at, ends_at, time_limitation_type) values ('k1', 'Raya', '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z', 'all_time'), ('k2', 'Three', '2026-01-01T00:00:00Z', null, 'all_time')`);
    await w.db.query(`insert into promotions (id, name, rule, scope, campaign_id, discount_type) values ('pr1', 'Ten off', '{"type":"percent_off","bp":1000}', '{"kind":"cart"}', 'k1', 'bill_discount'), ('pr2', 'Loaf 5', '{"type":"percent_off","bp":500}', '{"kind":"items","variantIds":["v1"],"categoryIds":[]}', 'k2', 'item_discount')`);
    const d = deps(await manager(['edit_preorders']));
    const r = prng(9); const bad: string[] = [];
    for (let i = 0; i < 25; i++) {
      const lines = ['v1', 'v2', 'v3'].filter((_, k) => k === i % 3 || r(2)).map((variantId) => ({ variantId, qty: 1 + r(7) }));
      const x = await errorOf(createPreorder(d, { staffId: 'own1', customerName: 'A', phone: '0123', pickupAt: '2027-01-05T02:00:00.000Z', notes: '', lines, paymentMethod: r(2) ? 'cash' : 'card', outletId: w.A } as never));
      if (!x.startsWith('ANSWERED')) bad.push(`${JSON.stringify(lines)} ${x}`);
    }
    console.log('c3-21', bad.slice(0, 3), (await rows(w, `select sum(promotion_discount_sen)::int p, sum(sst_sen)::int s from sales`))[0]);
    expect(bad).toEqual([]);
    expect(await rows(w, `select 1 from owner_flags`)).toHaveLength(0);
    const [tot] = await rows(w, `select sum(promotion_discount_sen)::int p, sum(sst_sen)::int s from sales`);
    expect([tot!.p > 0, tot!.s > 0]).toEqual([true, true]);
  });
  it('a full round of changes leaves no PIN hash or customer phone in the audit log, and no double lines', async () => {
    const d = deps(w.owner);
    const form = { name: 'Bun', categoryId: 'c1', photoUrl: null, description: 'x', variants: [{ name: 'One', sku: '', priceSen: 100, costSen: 1, lowStockThreshold: 0, clearancePriceSen: null }], removedVariantIds: [], addons: [{ name: 'Egg', priceSen: 50 }] };
    const it = await saveItemForm(d, form as never);
    await createPreorder(d, { staffId: 'own1', customerName: 'Aisyah Zz', phone: '0129998887', pickupAt: '2027-01-05T02:00:00.000Z', notes: '', lines: [{ variantId: 'v1', qty: 1 }], paymentMethod: 'cash', outletId: w.A } as never);
    const log = await rows(w, `select action, entity_id, before, after from audit_log order by id`);
    const txt = JSON.stringify(log);
    console.log('c3-22', JSON.stringify(log.filter((x) => /item|variant|addon|preorder/.test(x.action))));
    expect(txt).not.toMatch(/"salt"|"hash"|0129998887|Aisyah/);
    expect(log.filter((x) => x.entity_id === it.id)).toHaveLength(1);
  });
});
