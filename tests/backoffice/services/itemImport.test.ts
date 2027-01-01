import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import ExcelJS from 'exceljs';
import {
  applyItemImport,
  buildImportTemplate,
  buildSimpleTemplate,
  IMPORT_COLUMNS,
  parseImportFile,
  planItemImport,
} from '../../../src/backoffice/services/itemImport';
import { loadCatalog, saveCategory, saveItem, saveVariant, setClearance } from '../../../src/backoffice/services/catalog';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

const HEADER = IMPORT_COLUMNS.slice(0, 8).join(',');
const csv = (...lines: string[]) => ({ name: 'items.csv', bytes: new TextEncoder().encode([HEADER, ...lines].join('\r\n')) });

describe('parseImportFile', () => {
  it('reads a CSV with a BOM, quotes, CRLF and a newline inside a quoted field', async () => {
    const text = `﻿${HEADER}\r\nB1,Bread,"Loaf, ""big""",Whole,5.50,2.00,3,\r\n\r\nB2,Bread,Bun,"Plain\nSeeded",1,0.5,,0.5\r\n`;
    const rows = await parseImportFile({ name: 'x.CSV', bytes: new TextEncoder().encode(text) });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ sku: 'B1', item: 'Loaf, "big"', price: '5.50', low_stock_threshold: '3', clearance_price: '', __line: '2' });
    expect(rows[1]).toMatchObject({ sku: 'B2', variant: 'Plain\nSeeded', clearance_price: '0.5', __line: '4' });
  });

  it('matches headers regardless of case and spaces, and refuses a file without the needed columns', async () => {
    const ok = await parseImportFile({
      name: 'a.csv',
      bytes: new TextEncoder().encode('SKU, Category ,Item,Variant,Price\r\nB1,Bread,Loaf,Whole,5'),
    });
    expect(ok[0]).toMatchObject({ category: 'Bread', price: '5' });
    await expect(
      parseImportFile({ name: 'a.csv', bytes: new TextEncoder().encode('sku,item\r\nB1,Loaf') }),
    ).rejects.toThrow(/Missing column.*category/);
  });

  describe('malformed CSV is refused, naming the line', () => {
    const parse = (...lines: string[]) =>
      parseImportFile({ name: 'x.csv', bytes: new TextEncoder().encode(lines.join('\r\n')) });
    const H = 'sku,category,item,variant,price';

    it('an unterminated quote, at the line where it opened', async () => {
      await expect(parse(H, 'B1,Bread,Loaf,Whole,5', 'B2,Bread,"Bun,Plain,3', 'B3,Bread,Roll,Soft,2')).rejects.toThrow(/line 3.*quote/i);
    });

    it('a recognised header written twice, at line 1', async () => {
      await expect(parse('sku,category,item,variant,price,Price', 'B1,Bread,Loaf,Whole,5,6')).rejects.toThrow(/line 1.*price.*twice/i);
      await expect(parse('sku,category,item,variant,price, SKU', 'B1,Bread,Loaf,Whole,5,6')).rejects.toThrow(/line 1.*sku.*twice/i);
    });

    it('an unknown header, at line 1', async () => {
      await expect(parse('sku,category,item,variant,price,colour', 'B1,Bread,Loaf,Whole,5,red')).rejects.toThrow(/line 1.*unknown column.*colour/i);
    });

    it('a blank header over data, but not over an empty column', async () => {
      await expect(parse('sku,category,item,variant,price,', 'B1,Bread,Loaf,Whole,5,oops')).rejects.toThrow(/line 1.*unnamed column/i);
      const ok = await parse('sku,category,item,variant,price,', 'B1,Bread,Loaf,Whole,5,');
      expect(ok).toHaveLength(1);
    });

    it('a row with more or fewer columns than the header, at its own line', async () => {
      await expect(parse(H, 'B1,Bread,Loaf,Whole,5', 'B2,Bread,Bun,Plain,3,extra')).rejects.toThrow(/line 3.*6 columns.*header has 5/i);
      await expect(parse(H, 'B1,Bread,Loaf,Whole,5', '', 'B2,Bread,Bun,Plain')).rejects.toThrow(/line 4.*4 columns.*header has 5/i);
    });

    it('counts physical lines, so a row after a multi-line quoted value is named correctly', async () => {
      await expect(parse(H, 'B1,Bread,"Loaf\nbig",Whole,5', 'B2,Bread,Bun')).rejects.toThrow(/line 4/i);
      const rows = await parse(H, 'B1,Bread,"Loaf\nbig",Whole,5', 'B2,Bread,Bun,Plain,3');
      expect(rows.map((r) => r.__line)).toEqual(['2', '4']);
    });

    it('a well-formed file still reads, with optional columns left out or in any order', async () => {
      const rows = await parse('price,Item,variant,CATEGORY', '5,Loaf,Whole,Bread');
      expect(rows[0]).toMatchObject({ item: 'Loaf', price: '5', sku: '' });
    });
  });

  it('refuses other file types', async () => {
    await expect(parseImportFile({ name: 'items.pdf', bytes: new Uint8Array([1, 2]) })).rejects.toThrow(/\.xlsx or \.csv/);
  });

  it('reads an Excel file, numbers as text and blank rows skipped', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Items');
    ws.addRow([...IMPORT_COLUMNS]);
    ws.addRow(['B1', 'Bread', 'Loaf', 'Whole', 5.5, 2, 3, null]);
    ws.addRow([]);
    ws.addRow(['', 'Bread', 'Loaf', 'Large', '8.00', '3.00', '', '6']);
    const bytes = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    const rows = await parseImportFile({ name: 'items.xlsx', bytes });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ sku: 'B1', price: '5.5', cost: '2', low_stock_threshold: '3', clearance_price: '', __line: '2' });
    expect(rows[1]).toMatchObject({ sku: '', variant: 'Large', price: '8.00', clearance_price: '6', __line: '4' });
  });
});

describe('buildImportTemplate', () => {
  it('is a workbook whose header is exactly the import columns', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildImportTemplate()) as unknown as ArrayBuffer);
    expect(wb.worksheets).toHaveLength(1);
    expect((wb.worksheets[0]!.getRow(1).values as unknown[]).slice(1)).toEqual([...IMPORT_COLUMNS]);
    const rows = await parseImportFile({ name: 'template.xlsx', bytes: await buildImportTemplate() });
    expect(rows).toEqual([]);
  });
});

describe('item import', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    ({ deps } = await bootOwner(db));
  });

  async function seed() {
    const cat = await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const item = await saveItem(deps, { name: 'Loaf', categoryId: cat.id, sortOrder: 1, active: true });
    const whole = await saveVariant(deps, {
      itemId: item.id, name: 'Whole', sku: 'LOAF-W', priceSen: 500, costSen: 200, lowStockThreshold: 2, active: true,
    });
    const half = await saveVariant(deps, {
      itemId: item.id, name: 'Half', sku: 'LOAF-H', priceSen: 300, costSen: 120, lowStockThreshold: 0, active: true,
    });
    const other = await saveCategory(deps, { name: 'Cakes', sortOrder: 2, active: true });
    return { cat, item, whole, half, other };
  }
  const plan = async (...lines: string[]) => {
    const rows = await parseImportFile(csv(...lines));
    return planItemImport(rows, await loadCatalog(deps));
  };
  const count = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

  describe('planItemImport', () => {
    it('plans create, update and unchanged', async () => {
      await seed();
      const p = await plan(
        'LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,', // unchanged
        'LOAF-H,Bread,Loaf,Half,3.50,1.20,0,', // price changed
        'BUN-1,Bread,Bun,Plain,1.20,0.40,5,', // new item and variant
      );
      expect(p.ok).toBe(true);
      expect(p.rows.map((r) => [r.line, r.action, r.sku])).toEqual([
        [2, 'unchanged', 'LOAF-W'],
        [3, 'update', 'LOAF-H'],
        [4, 'create', 'BUN-1'],
      ]);
    });

    it('gives a blank SKU on a new row a suggested one that is not taken', async () => {
      await seed();
      const p = await plan(',Bread,Bun,Plain,1.20,0.40,0,', ',Bread,Bun,Plain 2,1.20,0.40,0,');
      expect(p.ok).toBe(true);
      expect(p.rows.map((r) => r.sku)).toEqual(['BUN-PLAIN', 'BUN-PLAIN-2']);
    });

    it('reports a bad price, a duplicate SKU in the file and a negative threshold as errors, and not ok', async () => {
      await seed();
      const bad = await plan('NEW-1,Bread,Bun,Plain,abc,1,0,');
      expect(bad.ok).toBe(false);
      expect(bad.rows[0]).toMatchObject({ action: 'error' });
      expect(bad.rows[0]!.messages.join(' ')).toMatch(/price/i);

      const dup = await plan('NEW-1,Bread,Bun,Plain,1,1,0,', 'new-1,Bread,Bun,Seeded,1,1,0,');
      expect(dup.ok).toBe(false);
      expect(dup.rows.map((r) => r.action)).toEqual(['error', 'error']);
      expect(dup.rows[0]!.messages.join(' ')).toMatch(/duplicate/i);

      const neg = await plan('NEW-1,Bread,Bun,Plain,1,1,-1,');
      expect(neg.ok).toBe(false);
      expect(neg.rows[0]!.messages.join(' ')).toMatch(/threshold/i);
    });

    it('rejects blank names, a bad cost, a clearance price above the price and a bad clearance price', async () => {
      await seed();
      const p = await plan(
        'A,,Bun,Plain,1,1,0,',
        'B,Bread,,Plain,1,1,0,',
        'C,Bread,Bun,,1,1,0,',
        'D,Bread,Bun,Plain,1,x,0,',
        'E,Bread,Bun,Plain,1,1,0,2',
        'F,Bread,Bun,Plain,1,1,0,zz',
      );
      expect(p.ok).toBe(false);
      expect(p.rows.every((r) => r.action === 'error')).toBe(true);
      expect(p.rows[4]!.messages.join(' ')).toMatch(/clearance/i);
    });

    it('leaves an existing variant in its item and category, and says so', async () => {
      await seed();
      const p = await plan('LOAF-W,Cakes,Cupcake,Whole,5.00,2.00,2,');
      expect(p.ok).toBe(true);
      expect(p.rows[0]!.action).toBe('unchanged');
      expect(p.rows[0]!.messages.join(' ')).toMatch(/not moved|not changed/i);
    });

    it('refuses a row that names a clearance variant, a blank-SKU duplicate of an existing variant, and an archived item or category', async () => {
      const s = await seed();
      await setClearance(deps, s.whole.id, { priceSen: 250 });
      await saveCategory(deps, { id: s.other.id, name: 'Cakes', sortOrder: 2, active: false });
      const p = await plan(
        'LOAF-W-CL,Bread,Loaf,Whole (Clearance),2.50,2.00,0,',
        ',Bread,Loaf,Whole,5,2,0,',
        'CK-1,Cakes,Cupcake,Plain,2,1,0,',
      );
      expect(p.ok).toBe(false);
      expect(p.rows.map((r) => r.action)).toEqual(['error', 'error', 'error']);
    });

    it('refuses to drop a price under the existing clearance price', async () => {
      const s = await seed();
      await setClearance(deps, s.whole.id, { priceSen: 450 });
      const p = await plan('LOAF-W,Bread,Loaf,Whole,4.00,2.00,2,');
      expect(p.rows[0]).toMatchObject({ action: 'error' });
      expect(p.rows[0]!.messages.join(' ')).toMatch(/clearance/i);
    });

    it('treats a blank clearance as none for a new row and as leave-alone for an existing one', async () => {
      const s = await seed();
      await setClearance(deps, s.whole.id, { priceSen: 250 });
      const p = await plan('LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,', 'LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,2.50');
      // The second row repeats the SKU, so both are duplicate errors; check the blank one alone.
      expect(p.ok).toBe(false);
      const single = await plan('LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,');
      expect(single.rows[0]!.action).toBe('unchanged');
      const sameClearance = await plan('LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,2.50');
      expect(sameClearance.rows[0]!.action).toBe('unchanged');
      const newClearance = await plan('LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,2.00');
      expect(newClearance.rows[0]!.action).toBe('update');
    });

    it('notes a blank cost or threshold on a new row as zero', async () => {
      await seed();
      const p = await plan('NEW-1,Bread,Bun,Plain,1.00,,,');
      expect(p.ok).toBe(true);
      expect(p.rows[0]!.messages.join(' ')).toMatch(/cost/i);
    });
  });

  describe('applyItemImport', () => {
    it('throws on a plan that is not ok and writes nothing', async () => {
      await seed();
      const before = [await count('categories'), await count('items'), await count('variants')];
      const p = await plan('NEW-1,Fresh,Bun,Plain,1,1,0,', 'BAD-1,Fresh,Bun,Seeded,abc,1,0,');
      expect(p.ok).toBe(false);
      await expect(applyItemImport(deps, p)).rejects.toThrow(/error/i);
      expect([await count('categories'), await count('items'), await count('variants')]).toEqual(before);
    });

    it('creates the category, item, variant and a clearance variant at the clearance price', async () => {
      await seed();
      const p = await plan('BUN-1,Pastry,Bun,Plain,2.00,0.80,4,1.50');
      expect(p.ok).toBe(true);
      expect(await applyItemImport(deps, p)).toEqual({ created: 1, updated: 0 });
      const cat = await loadCatalog(deps);
      const pastry = cat.categories.find((c) => c.name === 'Pastry')!;
      const bun = cat.items.find((i) => i.name === 'Bun')!;
      expect(bun.categoryId).toBe(pastry.id);
      const base = cat.variants.find((v) => v.sku === 'BUN-1')!;
      expect(base).toMatchObject({ itemId: bun.id, categoryId: pastry.id, name: 'Plain', priceSen: 200, costSen: 80, lowStockThreshold: 4, active: true });
      const cl = cat.variants.find((v) => v.clearanceOfVariantId === base.id)!;
      expect(cl).toMatchObject({ isClearance: true, priceSen: 150, costSen: 80, active: true });
    });

    it('updates a changed variant, leaves items missing from the file alone, and does not move an existing variant', async () => {
      const s = await seed();
      const p = await plan('LOAF-H,Cakes,Cupcake,Half,3.50,1.20,0,');
      expect(p.ok).toBe(true);
      expect(await applyItemImport(deps, p)).toEqual({ created: 0, updated: 1 });
      const cat = await loadCatalog(deps);
      const half = cat.variants.find((v) => v.id === s.half.id)!;
      expect(half).toMatchObject({ priceSen: 350, itemId: s.item.id, categoryId: s.cat.id });
      const whole = cat.variants.find((v) => v.id === s.whole.id)!;
      expect(whole).toMatchObject({ priceSen: 500, costSen: 200, lowStockThreshold: 2, active: true });
      expect(cat.items.some((i) => i.name === 'Cupcake')).toBe(false);
      expect(cat.categories.map((c) => c.name).sort()).toEqual(['Bread', 'Cakes']);
    });

    it('adds a clearance to an existing variant and counts it as an update', async () => {
      const s = await seed();
      const p = await plan('LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,3.00');
      expect(await applyItemImport(deps, p)).toEqual({ created: 0, updated: 1 });
      const cat = await loadCatalog(deps);
      expect(cat.variants.find((v) => v.clearanceOfVariantId === s.whole.id)).toMatchObject({ priceSen: 300, active: true });
    });

    it('shares a new category and a new item between rows and applies a second import as unchanged', async () => {
      await seed();
      const first = await plan('P-1,Pastry,Bun,Plain,2,1,0,', 'P-2,Pastry,Bun,Seeded,2.5,1,0,');
      expect(await applyItemImport(deps, first)).toEqual({ created: 2, updated: 0 });
      const cat = await loadCatalog(deps);
      expect(cat.categories.filter((c) => c.name === 'Pastry')).toHaveLength(1);
      expect(cat.items.filter((i) => i.name === 'Bun')).toHaveLength(1);
      const again = await plan('P-1,Pastry,Bun,Plain,2,1,0,', 'P-2,Pastry,Bun,Seeded,2.5,1,0,');
      expect(again.rows.map((r) => r.action)).toEqual(['unchanged', 'unchanged']);
    });

    it('writes through one server call and no other table write', async () => {
      await seed();
      const p = await plan('P-1,Pastry,Bun,Plain,2,1,0,1', 'LOAF-H,Bread,Loaf,Half,3.50,1.20,0,');
      const base = deps.gw;
      const calls: string[] = [];
      const gw = {
        ...base,
        rpc: (n: string, a?: Record<string, unknown>) => (calls.push(`rpc ${n}`), base.rpc(n, a)),
        insert: (t: string, r: never) => (calls.push(`insert ${t}`), base.insert(t, r)),
        upsert: (t: string, r: never, k: never) => (calls.push(`upsert ${t}`), base.upsert(t, r, k)),
        update: (t: string, v: never, f: never) => (calls.push(`update ${t}`), base.update(t, v, f)),
      } as typeof base;
      expect(await applyItemImport({ ...deps, gw }, p)).toEqual({ created: 1, updated: 1 });
      expect(calls).toEqual(['rpc bo_import_items']);
    });

    it('leaves nothing written when the server refuses a row late in the file, and says which line', async () => {
      await seed();
      const p = await plan('P-1,Pastry,Bun,Plain,2,1,0,1', 'P-2,Pastry,Bun,Seeded,2,1,0,', 'P-3,Cakes,Muffin,Blue,2,1,0,', 'P-4,Cakes,Muffin,Choc,3,1,0,');
      const base = deps.gw;
      const gw = {
        ...base,
        rpc: (n: string, a?: Record<string, unknown>) => {
          const rows = (a!.p_rows as Array<Record<string, unknown>>).map((r) => ({ ...r }));
          rows[rows.length - 1]!.price_sen = -1; // the browser's plan is fine; the server must not trust it
          return base.rpc(n, { ...a, p_rows: rows });
        },
      } as typeof base;
      const before = [await count('categories'), await count('items'), await count('variants')];
      await expect(applyItemImport({ ...deps, gw }, p)).rejects.toThrow(/line 5/);
      expect([await count('categories'), await count('items'), await count('variants')]).toEqual(before);
    });

    it('refuses a preview that the catalog has since outgrown, and writes nothing', async () => {
      await seed();
      const p = await plan('BUN-1,Pastry,Bun,Plain,2.00,0.80,4,');
      const bun = await saveCategory(deps, { name: 'Pastry', sortOrder: 9, active: true });
      const bunItem = await saveItem(deps, { name: 'Bun', categoryId: bun.id, sortOrder: 1, active: true });
      await saveVariant(deps, { itemId: bunItem.id, name: 'Other', sku: 'BUN-1', priceSen: 1, costSen: 1, lowStockThreshold: 0, active: true });
      const variants = await count('variants');
      await expect(applyItemImport(deps, p)).rejects.toThrow(/changed/i);
      expect(await count('variants')).toBe(variants);
    });
  });
});

describe('the simple sheet', () => {
  const file = (text: string) => parseImportFile({ name: 'menu.csv', bytes: new TextEncoder().encode(text) });
  const none = { categories: [], items: [], variants: [] } as unknown as Parameters<typeof planItemImport>[1];

  it('is read by its own words, with the size and cost left out, and says nothing about codes', async () => {
    const rows = await file('Category,Item,Size (optional),Price (RM),"Cost (RM, optional)"\nDrinks,Coffee,Small,RM 4.00,1.20\nDrinks,Coffee,Large,"1,005.50",\nFood,Nasi lemak,,6.5,\n');
    const plan = planItemImport(rows, none);
    expect(plan.ok).toBe(true);
    expect(plan.rows.map((r) => [r.action, r.item, r.variant, r.priceSen, r.costSen, r.messages])).toEqual([
      ['create', 'Coffee', 'Small', 400, 120, []],
      ['create', 'Coffee', 'Large', 100550, null, []],
      ['create', 'Nasi lemak', 'Nasi lemak', 650, null, []],
    ]);
    expect(plan.newItems).toHaveLength(2);
  });

  it('matches what is there by name, so a corrected sheet can be uploaded again', async () => {
    const there = {
      categories: [{ id: 'c', name: 'Food', active: true, sortOrder: 0 }],
      items: [{ id: 'i', name: 'Nasi lemak', categoryId: 'c', active: true, sortOrder: 0 }],
      variants: [{ id: 'v', itemId: 'i', categoryId: 'c', name: 'Nasi lemak', sku: 'NASI', priceSen: 650, costSen: 0, lowStockThreshold: 0, active: true, isClearance: false }],
    } as unknown as Parameters<typeof planItemImport>[1];
    const plan = planItemImport(await file('Category,Item,Price\nfood,nasi lemak,7\nFood,Nasi lemak,8\n'), there);
    expect(plan.rows[0]).toMatchObject({ action: 'update', variantId: 'v', sku: 'NASI' });
    expect(plan.rows[1]).toMatchObject({ action: 'error', messages: ['The same item appears twice in the file'] });
  });

  it('gives an empty first sheet and an example beside it', async () => {
    const bytes = await buildSimpleTemplate();
    expect(await parseImportFile({ name: 'my-menu.xlsx', bytes })).toEqual([]);
  });
});
