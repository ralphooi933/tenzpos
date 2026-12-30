import { afterAll, describe, expect, it } from 'vitest';
import { demoGateway, openDemoServer } from '../../src/backoffice/demo/boot';
import { listAudit } from '../../src/backoffice/services/audit';
import { whoami } from '../../src/backoffice/services/auth';
import { realBoDeps } from '../../src/backoffice/deps';

describe('demo server', () => {
  let close: (() => Promise<void>) | undefined;
  afterAll(async () => close?.());

  it('migrates, seeds, and serves the owner', async () => {
    const db = await openDemoServer(null);
    close = () => db.close();
    const deps = realBoDeps(demoGateway(db));
    expect(await whoami(deps)).toMatchObject({ role: 'owner', shopName: 'Demo Café', plan: 'selfhost', canSync: true });
    expect((await deps.gw.select('settings'))[0]).toMatchObject({ business_name: 'Demo Café' });
    expect(JSON.stringify((await db.query('select * from shops')).rows)).not.toMatch(/Bakery/);
    expect((await deps.gw.select('variants')).length).toBeGreaterThanOrEqual(15);
    // Roles and the audit log work in the demo too.
    expect((await deps.gw.select('shop_roles')).map((r) => r.name).sort()).toEqual(['Cashier', 'Manager', 'Supervisor']);
    expect((await listAudit(deps, {})).total).toBeGreaterThan(0);
    expect((await deps.gw.select('sales')).length).toBeGreaterThan(30);
    expect((await deps.gw.select('promotions')).length).toBe(3);
    expect((await deps.gw.select('campaigns')).length).toBe(2);
    expect((await deps.gw.select('campaigns', { filters: [{ col: 'ends_at', op: 'is_null' }] })).length).toBe(1);
    // Reservations: one deposit still held, one kept from a no-show.
    // The deposit tables have no direct reads; the demo's own database is asked.
    expect((await db.query(`select sen, status from deposits order by sen`)).rows).toEqual([{ sen: 3000, status: 'forfeited' }, { sen: 5000, status: 'held' }]);
    const pos = await deps.gw.select('preorders');
    expect(pos.length).toBe(4);
    expect(pos.filter((p) => p.status === 'collected').length).toBe(1);
    expect(pos.filter((p) => p.sale_id === null).length).toBe(2);
    for (const p of pos) {
      const m = new Date(new Date(p.pickup_at as string).getTime() + 8 * 3_600_000);
      expect(m.getUTCMinutes() % 15).toBe(0);
      const mins = m.getUTCHours() * 60 + m.getUTCMinutes();
      expect(mins).toBeGreaterThanOrEqual(450);
      expect(mins).toBeLessThanOrEqual(1200);
    }
    expect(pos.filter((p) => new Date(p.pickup_at as string).getTime() > Date.now()).length).toBe(3);

    // Sales sit inside shop hours in Malaysia time (07:30-20:00), over two weeks.
    const sales = await deps.gw.select('sales');
    for (const s of sales) {
      const m = new Date(new Date(s.created_at as string).getTime() + 8 * 3_600_000);
      const mins = m.getUTCHours() * 60 + m.getUTCMinutes();
      expect(mins).toBeGreaterThanOrEqual(450);
      expect(mins).toBeLessThanOrEqual(1200);
    }
    expect(new Set(sales.map((s) => s.business_date)).size).toBeGreaterThanOrEqual(13);
    expect(sales.filter((s) => s.status === 'voided').length).toBeGreaterThanOrEqual(2);
    expect(new Set(sales.map((s) => s.payment_method))).toEqual(new Set(['cash', 'duitnow', 'tng', 'card']));
    expect(sales.some((s) => (s.promotion_discount_sen as number) > 0)).toBe(true);
    expect(sales.some((s) => (s.sst_sen as number) > 0)).toBe(true);
    expect((await deps.gw.select('refunds')).some((r) => r.is_void === false)).toBe(true);
    expect((await deps.gw.select('sale_lines')).some((l) => JSON.stringify(l.addons).includes('Milk'))).toBe(true);
    // Two outlets, each with its own tablet, stock and sales; the main one is the default.
    const outlets = await deps.gw.select('outlets', { order: [{ col: 'sort_order' }] });
    expect(outlets.map((o) => [o.name, o.is_default])).toEqual([['Demo Café', true], ['Demo Café - Mall', false]]);
    const mall = outlets[1]!.id as string;
    expect((await deps.gw.select('sales', { filters: [{ col: 'outlet_id', op: 'eq', value: mall }] })).length).toBeGreaterThan(3);
    expect((await deps.gw.select('sales', { filters: [{ col: 'outlet_id', op: 'neq', value: mall }] })).length).toBeGreaterThan(30);
    const devices = (await deps.gw.rpc<Array<{ deviceId: string; outletName: string }>>('bo_list_devices')).map((d) => [d.deviceId, d.outletName]);
    expect(devices.sort()).toEqual([['T1', 'Demo Café'], ['T2', 'Demo Café - Mall']]);
    const stock = await deps.gw.select('stock_levels_by_outlet', { filters: [{ col: 'outlet_id', op: 'eq', value: mall }] });
    expect(stock.length).toBeGreaterThanOrEqual(15);
    // Purchasing: a supplier, three orders (draft, sent, partly received) and one receipt, all through the real RPCs.
    expect((await deps.gw.select('suppliers')).map((x) => x.name).sort()).toEqual(['Old Mill Flour', 'Sweet Supplies Sdn Bhd']);
    expect((await deps.gw.select('kitchen_stations')).map((x) => x.name).sort()).toEqual(['Drinks bar', 'Hot counter']);
    expect(await deps.gw.select('kitchen_category_routes')).toHaveLength(2);
    expect((await deps.gw.select('purchase_orders', { order: [{ col: 'po_no' }] })).map((o) => [o.po_no, o.status])).toEqual([[1, 'draft'], [2, 'sent'], [3, 'partly_received']]);
    expect((await deps.gw.select('purchase_receipts')).length).toBe(1);
    // Transfers (draft, in transit, received short, cancelled) and a stock-take being counted.
    expect((await deps.gw.select('stock_transfers', { order: [{ col: 'transfer_no' }] })).map((t) => [t.transfer_no, t.status])).toEqual([[1, 'draft'], [2, 'sent'], [3, 'received'], [4, 'cancelled']]);
    expect((await deps.gw.select('stock_transfers', { filters: [{ col: 'transfer_no', op: 'eq', value: 3 }] }))[0]!.loss_sen).toBeGreaterThan(0);
    expect((await deps.gw.select('stock_in_transit')).reduce((a, r) => a + Number(r.qty), 0)).toBe(8);
    expect((await deps.gw.select('stock_takes')).map((t) => t.status)).toEqual(['draft']);
    // Ingredients and recipes: staples with stock, a recipe used when baked and one used when sold, and the usage they produced.
    expect((await deps.gw.select('ingredients')).length).toBe(7);
    expect((await deps.gw.select('recipes', { order: [{ col: 'use_mode' }] })).map((r) => r.use_mode)).toEqual(['when_baked', 'when_sold']);
    expect((await deps.gw.select('variants', { filters: [{ col: 'made_to_order', op: 'eq', value: true }] })).length).toBe(1);
    const types = new Set((await deps.gw.select('ingredient_movements')).map((m) => m.type));
    expect(types).toEqual(new Set(['supplier_in', 'bake_use', 'sale_use']));
    await expect(deps.gw.invoke('daily-report', {})).rejects.toThrow(/demo/i);
  }, 120_000);
});
