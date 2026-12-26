import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { sharedServer } from './harness';
import * as fx from './fixtures';
import { line, preorder, preorderAction, resetReceipts, saleAction, shift, type Json } from './fixtures';

let db: PGlite;
let t1: string;

const push = (fn: string, p: Json) => fx.push(db, t1, fn, p);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);

const server1 = sharedServer();
beforeEach(async () => {
  resetReceipts();
  db = server1();
  ({ t1 } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
});

const MILK = { addonId: 'milk', name: 'Milk', priceSen: 100 };

describe('sale line add-ons on the server', () => {
  it('stores the add-ons a pushed line carries', async () => {
    const a = saleAction('s1');
    a.lines = [line('s1', 0, { qty: 2, unit_price_sen: 550, gross_sen: 1100, net_sen: 1100, addons: [MILK] }), line('s1', 1)];
    (a.sale as Json).subtotal_sen = 1550;
    (a.sale as Json).total_before_rounding_sen = 1550;
    (a.sale as Json).total_sen = 1550;
    (a.sale as Json).tendered_sen = 2000;
    (a.sale as Json).change_sen = 450;
    expect((await push('sync_push_sale', a)).status).toBe('ok');
    const r = await one<{ addons: unknown }>(`select addons from sale_lines where id = 's1-l0'`);
    expect(r.addons).toEqual([MILK]);
  });

  it('a line pushed without the key (an action queued by an older tablet) stores []', async () => {
    await push('sync_push_sale', saleAction('s1'));
    const r = await one<{ addons: unknown; n: number }>(`select addons, count(*) over ()::int as n from sale_lines limit 1`);
    expect(r.addons).toEqual([]);
    expect(r.n).toBe(2);
  });

  it('rejects an add-ons value that is not an array', async () => {
    const a = saleAction('s1');
    a.lines = [line('s1', 0, { addons: { name: 'Milk' } }), line('s1', 1)];
    await expect(push('sync_push_sale', a)).rejects.toThrow();
    expect(await fx.count(db, 'select * from sale_lines')).toBe(0);
  });

  it('rejects malformed add-on entries on a sale line', async () => {
    const bad: unknown[] = [
      ['milk'],
      [{ addonId: 'a', name: '', priceSen: 1 }],
      [{ addonId: 'a', name: '   ', priceSen: 1 }],
      [{ addonId: 'a', name: 'x'.repeat(41), priceSen: 1 }],
      [{ addonId: 'a', name: 'Milk', priceSen: -1 }],
      [{ addonId: 'a', name: 'Milk', priceSen: 1.5 }],
      [{ addonId: 'a', name: 'Milk', priceSen: '100' }],
      [{ addonId: 7, name: 'Milk', priceSen: 100 }],
      [{ name: 'Milk', priceSen: 100 }],
    ];
    for (const addons of bad) {
      const a = saleAction('s1');
      a.lines = [line('s1', 0, { addons }), line('s1', 1)];
      await expect(push('sync_push_sale', a), JSON.stringify(addons)).rejects.toThrow();
    }
    expect(await fx.count(db, 'select * from sale_lines')).toBe(0);
  });
});

describe('unpaid pre-order with an SST-exempt line', () => {
  const frozen = (over: Json = {}): Json => ({
    line_id: 'ln0',
    variant_id: 'v1',
    qty: 2,
    unit_price_sen: 450,
    promotion_id: null,
    promotion_discount_sen: 0,
    ...over,
  });
  const unpaid = (lines: Json[], due: number): Json =>
    preorder({ status: 'open', sale_id: null, frozen_lines: lines, due_sen: due });

  beforeEach(async () => {
    // i2 never carries SST; i1 (v1) follows the shop setting.
    await db.exec(`
      insert into items (id, name, category_id, sst_applicable) values ('i2', 'Water', 'c1', false);
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
        values ('v2', 'WATER-1', 'i2', 'c1', 'Bottle', 450, 100);`);
    await db.exec(`insert into settings (id, business_name, sst_enabled, sst_rate_bp) values ('settings', 'Test Bakery', true, 600)
                   on conflict (shop_id) do update set sst_enabled = true, sst_rate_bp = 600`);
  });

  it('adds SST only for lines that are not exempt', async () => {
    const lines = [frozen({ addons: [MILK] }), frozen({ line_id: 'ln1', variant_id: 'v2' })];
    // 900 + 900 = 1800 net; SST 54 on the first line only.
    await expect(push('sync_push_preorder', preorderAction(unpaid(lines, 1800 + 108)))).rejects.toThrow('rejected: bad totals');
    expect(await push('sync_push_preorder', preorderAction(unpaid(lines, 1800 + 54)))).toEqual({ status: 'ok', server: null });
  });

  it('ignores a forged sst_exempt flag: a taxable item still carries SST', async () => {
    const lines = [frozen(), frozen({ line_id: 'ln1', sst_exempt: true })];
    // 1800 net; SST is 54 per line, so the amount due is 1800 or 1800 + 108 - never 1800 + 54.
    await expect(push('sync_push_preorder', preorderAction(unpaid(lines, 1800 + 54)))).rejects.toThrow('rejected: bad totals');
    expect(await push('sync_push_preorder', preorderAction(unpaid(lines, 1800 + 108)))).toEqual({ status: 'ok', server: null });
  });

  it('a flag saying not exempt cannot add SST to an exempt item', async () => {
    const lines = [frozen({ variant_id: 'v2', sst_exempt: false })];
    await expect(push('sync_push_preorder', preorderAction(unpaid(lines, 900 + 54)))).rejects.toThrow('rejected: bad totals');
  });

  it('rejects malformed add-ons on a frozen line', async () => {
    for (const addons of [[{ name: 'Milk', priceSen: 100 }], [{ addonId: 'm', name: '', priceSen: 100 }], [{ addonId: 'm', name: 'Milk', priceSen: -5 }]]) {
      await expect(push('sync_push_preorder', preorderAction(unpaid([frozen({ addons })], 954)))).rejects.toThrow('rejected: bad payload');
    }
  });

  it('rejects a non-boolean sst_exempt or non-array addons', async () => {
    for (const bad of [frozen({ sst_exempt: 'yes' }), frozen({ addons: 'milk' })]) {
      await expect(push('sync_push_preorder', preorderAction(unpaid([bad], 954)))).rejects.toThrow('rejected: bad payload');
    }
  });
});
