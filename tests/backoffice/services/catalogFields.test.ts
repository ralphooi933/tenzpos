import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { loadCatalog, saveCategory, saveItemForm } from '../../../src/backoffice/services/catalog';
import { applyItemImport, parseImportFile, planItemImport } from '../../../src/backoffice/services/itemImport';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

describe('catalog fields (back office)', () => {
  let db: PGlite;
  let deps: BoDeps;
  let categoryId: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    categoryId = (await saveCategory(deps, { name: 'Deli', sortOrder: 1, active: true })).id;
  });

  const form = (over: Record<string, unknown> = {}, vOver: Record<string, unknown> = {}) => ({
    name: 'Cheese', categoryId, ingredients: '', sstApplicable: true, photoUrl: null, removedVariantIds: [], addons: [],
    variants: [{ name: 'Cheese', priceSen: 1200, costSen: 700, lowStockThreshold: 0, clearancePriceSen: null, ...vOver }],
    ...over,
  });

  it('saves and reloads the extra item fields and a weighed variant', async () => {
    await saveItemForm(deps, form(
      { description: 'Aged cheddar', internalName: 'CH-1', nameAlt: '芝士', minQty: 1, maxQty: 5 },
      { soldBy: 'kg' },
    ));
    const { items, variants } = await loadCatalog(deps);
    expect(items[0]).toMatchObject({ description: 'Aged cheddar', internalName: 'CH-1', nameAlt: '芝士', minQty: 1, maxQty: 5 });
    expect(variants[0]).toMatchObject({ soldBy: 'kg', openPrice: false });
  });

  it('saves an open-price variant with its limits', async () => {
    await saveItemForm(deps, form({}, { openPrice: true, openPriceMinSen: 500, openPriceMaxSen: 20000 }));
    expect((await loadCatalog(deps)).variants[0]).toMatchObject({ openPrice: true, openPriceMinSen: 500, openPriceMaxSen: 20000 });
  });

  it('refuses bad combinations before calling the server', async () => {
    await expect(saveItemForm(deps, form({}, { openPrice: true, soldBy: 'kg' }))).rejects.toThrow(/not both/);
    await expect(saveItemForm(deps, form({ minQty: 5, maxQty: 2 }))).rejects.toThrow(/cannot exceed/);
    await expect(saveItemForm(deps, form({}, { openPrice: true, openPriceMinSen: 900, openPriceMaxSen: 100 }))).rejects.toThrow(/cannot exceed/);
    await expect(saveItemForm(deps, form({ nameAlt: 'x'.repeat(81) }))).rejects.toThrow(/80 characters/);
  });

  describe('import', () => {
    const csv = (...lines: string[]) => ({
      name: 'items.csv',
      bytes: new TextEncoder().encode(
        [
          'sku,category,item,variant,price,cost,low_stock_threshold,clearance_price,description,internal_name,name_alt,min_qty,max_qty,sold_by,open_price,open_price_min,open_price_max',
          ...lines,
        ].join('\r\n'),
      ),
    });
    const plan = async (...lines: string[]) => planItemImport(await parseImportFile(csv(...lines)), await loadCatalog(deps));

    it('creates an item with the new columns and applies them', async () => {
      const p = await plan(
        'W1,Deli,Cheese,Block,12.00,7.00,0,,Aged,CH-1,芝士,1,5,kg,,,',
        'C1,Deli,Cake,Custom,0,0,0,,,,,,,,yes,10.00,500.00',
      );
      expect(p.ok).toBe(true);
      expect(await applyItemImport(deps, p)).toEqual({ created: 2, updated: 0 });
      const { items, variants } = await loadCatalog(deps);
      expect(items.find((i) => i.name === 'Cheese')).toMatchObject({ description: 'Aged', internalName: 'CH-1', nameAlt: '芝士', minQty: 1, maxQty: 5 });
      expect(variants.find((v) => v.sku === 'W1')).toMatchObject({ soldBy: 'kg' });
      expect(variants.find((v) => v.sku === 'C1')).toMatchObject({ openPrice: true, openPriceMinSen: 1000, openPriceMaxSen: 50000 });
    });

    it('reads blank cells as leave-alone and flags an extra-only change as an update', async () => {
      await applyItemImport(deps, await plan('W1,Deli,Cheese,Block,12.00,7.00,0,,Aged,,,,,kg,,,'));
      expect((await plan('W1,Deli,Cheese,Block,12.00,7.00,0,,,,,,,,,,')).rows[0]!.action).toBe('unchanged');
      expect((await plan('W1,Deli,Cheese,Block,12.00,7.00,0,,Mature,,,,,,,,')).rows[0]!.action).toBe('update');
    });

    it('reports bad values per line', async () => {
      const p = await plan(
        'A1,Deli,A,A,1.00,,,,,,,3,2,,,,',
        'A2,Deli,B,B,1.00,,,,,,,,,pound,,,',
        'A3,Deli,C,C,1.00,,,,,,,,,kg,yes,,',
      );
      expect(p.ok).toBe(false);
      expect(p.rows.map((r) => r.action)).toEqual(['error', 'error', 'error']);
      expect(p.rows[0]!.messages.join()).toMatch(/cannot exceed/);
      expect(p.rows[1]!.messages.join()).toMatch(/sold_by/);
      expect(p.rows[2]!.messages.join()).toMatch(/not both/);
    });
  });
});
