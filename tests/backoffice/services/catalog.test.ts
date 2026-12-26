import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import {
  loadCatalog,
  saveCategory,
  saveItem,
  saveItemForm,
  photoProblem,
  saveVariant,
  setClearance,
  suggestSku,
} from '../../../src/backoffice/services/catalog';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

describe('catalog service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  async function seed() {
    const cat = await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const item = await saveItem(deps, { name: 'Loaf', categoryId: cat.id, sortOrder: 1, active: true });
    const base = await saveVariant(deps, {
      itemId: item.id, name: 'Whole', priceSen: 500, costSen: 200, lowStockThreshold: 3, active: true,
    });
    return { cat, item, base };
  }

  it('saves and loads a category, an item and a variant with a suggested SKU', async () => {
    const { cat, item, base } = await seed();
    expect(base).toMatchObject({ sku: 'LOAF-WHOLE', categoryId: cat.id, isClearance: false, clearanceOfVariantId: null });
    const data = await loadCatalog(deps);
    expect(data.categories).toEqual([{ id: cat.id, name: 'Bread', sortOrder: 1, active: true }]);
    expect(data.items).toEqual([
      { id: item.id, name: 'Loaf', categoryId: cat.id, photoUrl: null, sortOrder: 1, active: true, ingredients: null, sstApplicable: true,
        description: null, internalName: null, nameAlt: null, minQty: null, maxQty: null },
    ]);
    expect(data.variants).toEqual([base]);
  });

  it('trims names and rejects blank ones before any call', async () => {
    const cat = await saveCategory(deps, { name: '  Cakes  ', sortOrder: 0, active: true });
    expect(cat.name).toBe('Cakes');
    const select = vi.spyOn(deps.gw, 'select');
    const upsert = vi.spyOn(deps.gw, 'upsert');
    await expect(saveCategory(deps, { name: '   ', sortOrder: 0, active: true })).rejects.toThrow('Name is required');
    await expect(saveItem(deps, { name: '', categoryId: cat.id, sortOrder: 0, active: true })).rejects.toThrow('Name is required');
    await expect(
      saveVariant(deps, { itemId: 'x', name: ' ', priceSen: 1, costSen: 1, lowStockThreshold: 0, active: true }),
    ).rejects.toThrow('Name is required');
    expect(select).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each([-1, 4.5, Number.NaN])('rejects a variant price of %s before any call', async (priceSen) => {
    const sel = vi.spyOn(deps.gw, 'select');
    const up = vi.spyOn(deps.gw, 'upsert');
    await expect(
      saveVariant(deps, { itemId: 'x', name: 'A', priceSen, costSen: 0, lowStockThreshold: 0, active: true }),
    ).rejects.toThrow(/Price/);
    expect(sel).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
  });

  it('rejects a bad cost and a bad threshold before any call', async () => {
    const up = vi.spyOn(deps.gw, 'upsert');
    await expect(
      saveVariant(deps, { itemId: 'x', name: 'A', priceSen: 1, costSen: -5, lowStockThreshold: 0, active: true }),
    ).rejects.toThrow(/Cost/);
    await expect(
      saveVariant(deps, { itemId: 'x', name: 'A', priceSen: 1, costSen: 1, lowStockThreshold: 1.5, active: true }),
    ).rejects.toThrow(/threshold/i);
    await expect(
      saveVariant(deps, { itemId: 'x', name: 'A', priceSen: 1, costSen: 1, lowStockThreshold: -1, active: true }),
    ).rejects.toThrow(/threshold/i);
    expect(up).not.toHaveBeenCalled();
  });

  it('reports a duplicate SKU, for a new variant and for an edit', async () => {
    const { item, base } = await seed();
    const input = { itemId: item.id, name: 'Half', sku: base.sku, priceSen: 300, costSen: 100, lowStockThreshold: 0, active: true };
    await expect(saveVariant(deps, input)).rejects.toThrow('SKU already used');
    const other = await saveVariant(deps, { ...input, sku: 'HALF-1' });
    await expect(saveVariant(deps, { ...input, id: other.id, sku: base.sku })).rejects.toThrow('SKU already used');
    // Keeping its own SKU is not a duplicate.
    expect((await saveVariant(deps, { ...input, id: other.id, sku: 'HALF-1', priceSen: 310 })).priceSen).toBe(310);
  });

  it('gives a blank SKU the next free suggestion', async () => {
    const { item } = await seed();
    const again = await saveVariant(deps, {
      itemId: item.id, name: 'whole', sku: '  ', priceSen: 1, costSen: 1, lowStockThreshold: 0, active: true,
    });
    expect(again.sku).toBe('LOAF-WHOLE-2');
  });

  it('suggestSku upper-cases, strips symbols and adds a numeric suffix until unique', () => {
    expect(suggestSku('Butter Croissant', 'Whole', new Set())).toBe('BUTTER-CROISSANT-WHOLE');
    expect(suggestSku('Butter Croissant', 'Whole', new Set(['BUTTER-CROISSANT-WHOLE']))).toBe('BUTTER-CROISSANT-WHOLE-2');
    expect(
      suggestSku('Butter Croissant', 'Whole', new Set(['BUTTER-CROISSANT-WHOLE', 'BUTTER-CROISSANT-WHOLE-2'])),
    ).toBe('BUTTER-CROISSANT-WHOLE-3');
    expect(suggestSku('Kaya & Toast!', '1/2 loaf', new Set())).toBe('KAYA-TOAST-1-2-LOAF');
    expect(suggestSku('!!', '??', new Set())).toBe('SKU');
  });

  it('suggestSku uses only the item part when the variant is empty or repeats the item name', () => {
    expect(suggestSku('Tausa Bun', 'Tausa Bun', new Set())).toBe('TAUSA-BUN');
    expect(suggestSku('Tausa Bun', ' tausa-bun! ', new Set())).toBe('TAUSA-BUN');
    expect(suggestSku('Tausa Bun', '', new Set())).toBe('TAUSA-BUN');
    expect(suggestSku('Tausa Bun', 'Tausa Bun', new Set(['TAUSA-BUN']))).toBe('TAUSA-BUN-2');
    expect(suggestSku('Tausa Bun', 'Large', new Set())).toBe('TAUSA-BUN-LARGE');
  });

  it('creates a clearance variant with the base cost, and keeps its cost in step', async () => {
    const { item, base } = await seed();
    const clr = await setClearance(deps, base.id, { priceSen: 300 });
    expect(clr).toMatchObject({
      name: 'Whole (Clearance)', sku: 'LOAF-WHOLE-CL', isClearance: true, clearanceOfVariantId: base.id,
      costSen: 200, priceSen: 300, itemId: item.id, active: true,
    });
    await saveVariant(deps, { ...base, costSen: 250 });
    const data = await loadCatalog(deps);
    expect(data.variants.find((v) => v.id === clr!.id)!.costSen).toBe(250);
    // Renaming the base renames the clearance.
    await saveVariant(deps, { ...base, name: 'Large', sku: 'LOAF-L', costSen: 250 });
    const after = (await loadCatalog(deps)).variants.find((v) => v.id === clr!.id)!;
    expect(after).toMatchObject({ name: 'Large (Clearance)', sku: 'LOAF-L-CL' });
  });

  it('updates an existing clearance instead of adding a second', async () => {
    const { base } = await seed();
    const first = await setClearance(deps, base.id, { priceSen: 300 });
    const second = await setClearance(deps, base.id, { priceSen: 350 });
    expect(second!.id).toBe(first!.id);
    expect(second!.priceSen).toBe(350);
    expect((await loadCatalog(deps)).variants).toHaveLength(2);
  });

  it('rejects a clearance price above the base price, or a bad price, and one for a clearance', async () => {
    const { base } = await seed();
    await expect(setClearance(deps, base.id, { priceSen: 501 })).rejects.toThrow('Clearance price cannot exceed the base price');
    await expect(setClearance(deps, base.id, { priceSen: 3.5 })).rejects.toThrow(/Price/);
    const clr = (await setClearance(deps, base.id, { priceSen: 500 }))!;
    await expect(setClearance(deps, clr.id, { priceSen: 100 })).rejects.toThrow(
      'A clearance version cannot have its own clearance',
    );
    // Lowering the base under the clearance price is refused too.
    await expect(saveVariant(deps, { ...base, priceSen: 400 })).rejects.toThrow('Clearance price cannot exceed the base price');
  });

  it('refuses to save a clearance variant through saveVariant', async () => {
    const { base } = await seed();
    const clr = (await setClearance(deps, base.id, { priceSen: 300 }))!;
    await expect(saveVariant(deps, { ...clr, priceSen: 100 })).rejects.toThrow(
      'Clearance versions are managed from their base variant',
    );
  });

  it('refuses to move a variant with a clearance to another item', async () => {
    const { cat, base } = await seed();
    await setClearance(deps, base.id, { priceSen: 300 });
    const other = await saveItem(deps, { name: 'Bun', categoryId: cat.id, sortOrder: 2, active: true });
    await expect(saveVariant(deps, { ...base, itemId: other.id })).rejects.toThrow(
      'Remove the clearance version before moving this variant',
    );
  });

  it('archives the clearance with setClearance(base, null)', async () => {
    const { base } = await seed();
    const clr = (await setClearance(deps, base.id, { priceSen: 300 }))!;
    expect(await setClearance(deps, base.id, null)).toBeNull();
    const v = (await loadCatalog(deps)).variants.find((x) => x.id === clr.id)!;
    expect(v.active).toBe(false);
    // With none at all it is a no-op, and a later set re-activates the same row.
    expect(await setClearance(deps, 'missing-base', null)).toBeNull();
    const back = await setClearance(deps, base.id, { priceSen: 320 });
    expect(back).toMatchObject({ id: clr.id, active: true, priceSen: 320 });
  });

  it('archives the clearance when the base variant is archived', async () => {
    const { base } = await seed();
    const clr = (await setClearance(deps, base.id, { priceSen: 300 }))!;
    await saveVariant(deps, { ...base, active: false });
    const vs = (await loadCatalog(deps)).variants;
    expect(vs.find((x) => x.id === base.id)!.active).toBe(false);
    expect(vs.find((x) => x.id === clr.id)!.active).toBe(false);
    await expect(setClearance(deps, base.id, { priceSen: 100 })).rejects.toThrow('Base variant is archived');
  });

  it('hiding an item leaves its variants alone; unhiding changes nothing else', async () => {
    const { item, base } = await seed();
    await setClearance(deps, base.id, { priceSen: 300 });
    await saveItem(deps, { ...item, active: false });
    let data = await loadCatalog(deps);
    expect(data.items[0]!.active).toBe(false);
    expect(data.variants.every((v) => v.active)).toBe(true);
    await saveItem(deps, { ...item, active: true });
    data = await loadCatalog(deps);
    expect(data.items[0]!.active).toBe(true);
    expect(data.variants.map((v) => [v.name, v.priceSen, v.active])).toHaveLength(2);
    expect(data.variants.every((v) => v.active)).toBe(true);
  });

  it('unhiding repairs an item whose variants were all archived by the old behaviour', async () => {
    const { item, base } = await seed();
    const clr = (await setClearance(deps, base.id, { priceSen: 300 }))!;
    await saveItem(deps, { ...item, active: false });
    await db.query('update variants set active = false');
    await saveItem(deps, { ...item, active: true });
    const data = await loadCatalog(deps);
    expect(data.variants.find((v) => v.id === base.id)).toMatchObject({ active: true, priceSen: base.priceSen, costSen: base.costSen });
    expect(data.variants.find((v) => v.id === clr.id)!.active).toBe(true);
  });

  it('unhiding does not resurrect a deliberately archived variant when others are live', async () => {
    const { item, base } = await seed();
    const other = await saveVariant(deps, { itemId: item.id, name: 'Rye', priceSen: 600, costSen: 0, lowStockThreshold: 0, active: true });
    await saveVariant(deps, { ...other, active: false });
    await saveItem(deps, { ...item, active: false });
    await saveItem(deps, { ...item, active: true });
    const vs = (await loadCatalog(deps)).variants;
    expect(vs.find((v) => v.id === base.id)!.active).toBe(true);
    expect(vs.find((v) => v.id === other.id)!.active).toBe(false);
  });

  it('refuses to archive a category with an active item, then allows it once the item is archived', async () => {
    const { cat, item } = await seed();
    await expect(saveCategory(deps, { ...cat, active: false })).rejects.toThrow('Archive or move its items first');
    expect((await loadCatalog(deps)).categories[0]!.active).toBe(true);
    await saveItem(deps, { ...item, active: false });
    expect((await saveCategory(deps, { ...cat, active: false })).active).toBe(false);
  });

  it('moves an item to another category and the server moves its variants', async () => {
    const { item, base } = await seed();
    const c2 = await saveCategory(deps, { name: 'Pastry', sortOrder: 2, active: true });
    await saveItem(deps, { ...item, categoryId: c2.id });
    const v = (await loadCatalog(deps)).variants.find((x) => x.id === base.id)!;
    expect(v.categoryId).toBe(c2.id);
  });

  describe('saveItemForm', () => {
    const form = (over: Partial<Parameters<typeof saveItemForm>[1]> = {}) => ({
      name: 'Iced Coffee',
      categoryId: '',
      ingredients: '',
      sstApplicable: true,
      photoUrl: null,
      variants: [{ name: 'Iced Coffee', priceSen: 800, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null }],
      removedVariantIds: [] as string[],
      addons: [] as Array<{ id?: string; name: string; priceSen: number }>,
      ...over,
    });

    it('hide then unhide leaves every field of the item identical', async () => {
      const cat = await saveCategory(deps, { name: 'Cakes', sortOrder: 1, active: true });
      const item = await saveItemForm(
        deps,
        form({
          name: 'Muffin',
          categoryId: cat.id,
          ingredients: 'Flour, egg',
          sstApplicable: false,
          photoUrl: 'https://x.test/m.png',
          variants: [
            { name: 'Original', sku: 'MUF-O', priceSen: 600, costSen: 150, lowStockThreshold: 4, clearancePriceSen: 400 },
            { name: 'Chocolate', sku: 'MUF-C', priceSen: 700, costSen: 200, lowStockThreshold: 2, clearancePriceSen: null },
          ],
          addons: [{ name: 'Cream', priceSen: 150 }],
        }),
      );
      const before = await loadCatalog(deps);
      await saveItem(deps, { ...item, active: false });
      await saveItem(deps, { ...(await loadCatalog(deps)).items[0]!, active: true });
      const after = await loadCatalog(deps);
      const strip = (xs: object[]) => xs.map((x) => ({ ...x, updatedAt: undefined }));
      expect(strip(after.items)).toEqual(strip(before.items));
      expect(strip(after.variants)).toEqual(strip(before.variants));
      expect(strip(after.addons)).toEqual(strip(before.addons));
      expect(after.items[0]).toMatchObject({ ingredients: 'Flour, egg', sstApplicable: false, photoUrl: 'https://x.test/m.png' });
    });

    it('saving a hidden item keeps it hidden and its variants live; an archived variant stays archived', async () => {
      const cat = await saveCategory(deps, { name: 'Cakes', sortOrder: 1, active: true });
      const item = await saveItemForm(
        deps,
        form({
          name: 'Muffin',
          categoryId: cat.id,
          variants: [
            { name: 'Original', priceSen: 600, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null },
            { name: 'Chocolate', priceSen: 700, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null },
          ],
        }),
      );
      const { variants } = await loadCatalog(deps);
      const orig = variants.find((v) => v.name === 'Original')!;
      const choc = variants.find((v) => v.name === 'Chocolate')!;
      await saveItemForm(deps, form({
        id: item.id, name: 'Muffin', categoryId: cat.id,
        variants: [{ id: orig.id, name: 'Original', priceSen: 650, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null }],
        removedVariantIds: [choc.id],
      }));
      await saveItem(deps, { ...item, active: false });
      await saveItemForm(deps, form({
        id: item.id, name: 'Muffin', categoryId: cat.id, ingredients: 'Flour',
        variants: [{ id: orig.id, name: 'Original', priceSen: 650, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null }],
      }));
      const data = await loadCatalog(deps);
      expect(data.items[0]).toMatchObject({ active: false, ingredients: 'Flour' });
      expect(data.variants).toHaveLength(2);
      expect(data.variants.find((v) => v.id === orig.id)).toMatchObject({ active: true, priceSen: 650 });
      expect(data.variants.find((v) => v.id === choc.id)).toMatchObject({ active: false, priceSen: 700 });
    });

    it('creates an item with ingredients, SST off, a photo, one variant and add-ons in order', async () => {
      const cat = await saveCategory(deps, { name: 'Drinks', sortOrder: 1, active: true });
      const item = await saveItemForm(
        deps,
        form({
          categoryId: cat.id,
          ingredients: '  Espresso, milk ',
          sstApplicable: false,
          photoUrl: 'https://x.test/a.png',
          addons: [{ name: 'Sugar', priceSen: 0 }, { name: 'Milk', priceSen: 100 }, { name: 'Oat milk', priceSen: 200 }],
        }),
      );
      expect(item).toMatchObject({ name: 'Iced Coffee', ingredients: 'Espresso, milk', sstApplicable: false, photoUrl: 'https://x.test/a.png' });
      const data = await loadCatalog(deps);
      expect(data.variants.map((v) => [v.name, v.priceSen, v.sku])).toEqual([['Iced Coffee', 800, 'ICED-COFFEE-ICED-COFFEE']]);
      expect(data.addons.map((a) => [a.name, a.priceSen, a.sortOrder])).toEqual([['Sugar', 0, 0], ['Milk', 100, 1], ['Oat milk', 200, 2]]);
    });

    it('edits: replaces add-ons, archives removed variants, sets and clears a clearance price', async () => {
      const cat = await saveCategory(deps, { name: 'Cakes', sortOrder: 1, active: true });
      const item = await saveItemForm(
        deps,
        form({
          name: 'Muffin',
          categoryId: cat.id,
          variants: [
            { name: 'Original', priceSen: 600, costSen: 0, lowStockThreshold: 0, clearancePriceSen: 400 },
            { name: 'Chocolate', priceSen: 700, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null },
          ],
          addons: [{ name: 'Cream', priceSen: 150 }],
        }),
      );
      let data = await loadCatalog(deps);
      const orig = data.variants.find((v) => v.name === 'Original')!;
      const choc = data.variants.find((v) => v.name === 'Chocolate')!;
      expect(data.variants.find((v) => v.clearanceOfVariantId === orig.id)).toMatchObject({ priceSen: 400, active: true });
      const cream = data.addons[0]!;
      await saveItemForm(
        deps,
        form({
          id: item.id,
          name: 'Muffin',
          categoryId: cat.id,
          variants: [{ id: orig.id, name: 'Original', priceSen: 650, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null }],
          removedVariantIds: [choc.id],
          addons: [{ id: cream.id, name: 'Cream', priceSen: 200 }, { name: 'Jam', priceSen: 100 }],
        }),
      );
      data = await loadCatalog(deps);
      expect(data.variants.find((v) => v.id === orig.id)!.priceSen).toBe(650);
      expect(data.variants.find((v) => v.id === choc.id)!.active).toBe(false);
      expect(data.variants.find((v) => v.clearanceOfVariantId === orig.id)!.active).toBe(false);
      expect(data.addons.map((a) => [a.name, a.priceSen])).toEqual([['Cream', 200], ['Jam', 100]]);
      expect(data.items[0]!.sortOrder).toBe(item.sortOrder);
    });

    it('is one transaction: a failure part-way leaves the item, variants, clearance and add-ons untouched', async () => {
      const cat = await saveCategory(deps, { name: 'Cakes', sortOrder: 1, active: true });
      const item = await saveItemForm(
        deps,
        form({
          name: 'Muffin', categoryId: cat.id,
          variants: [{ name: 'Original', priceSen: 600, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null }],
          addons: [{ name: 'Cream', priceSen: 150 }],
        }),
      );
      const before = await loadCatalog(deps);
      const orig = before.variants[0]!;
      // The second variant reuses the first one's SKU, so the save fails after the item, the first
      // variant, its clearance and the add-ons would already have been written.
      await expect(
        saveItemForm(
          deps,
          form({
            id: item.id, name: 'Muffin RENAMED', categoryId: cat.id, ingredients: 'Flour',
            variants: [
              { id: orig.id, name: 'Original', priceSen: 650, costSen: 0, lowStockThreshold: 0, clearancePriceSen: 400 },
              { name: 'Chocolate', sku: 'MUFFIN-OTHER', priceSen: 700, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null },
              { name: 'Berry', sku: 'MUFFIN-OTHER', priceSen: 700, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null },
            ],
            addons: [{ name: 'Jam', priceSen: 100 }],
          }),
        ),
      ).rejects.toThrow('SKU already used');
      expect(await loadCatalog(deps)).toEqual(before);
    });

    it('is owner-only on the server: the superuser has no owner session, anon has no access', async () => {
      await expect(db.query(`select bo_save_item('{}'::jsonb)`)).rejects.toThrow(/not owner/);
      await db.exec(`set role anon`);
      try {
        await expect(db.query(`select bo_save_item('{}'::jsonb)`)).rejects.toThrow(/permission denied/);
      } finally {
        await db.exec(`reset role`);
      }
    });

    it('validates before writing anything', async () => {
      const cat = await saveCategory(deps, { name: 'Drinks', sortOrder: 1, active: true });
      const before = (await loadCatalog(deps)).items.length;
      await expect(saveItemForm(deps, form({ name: ' ', categoryId: cat.id }))).rejects.toThrow('Name is required');
      await expect(saveItemForm(deps, form({ categoryId: '' }))).rejects.toThrow('Category is required');
      await expect(saveItemForm(deps, form({ categoryId: cat.id, ingredients: 'x'.repeat(501) }))).rejects.toThrow(/500/);
      await expect(
        saveItemForm(deps, form({ categoryId: cat.id, addons: [{ name: 'x'.repeat(41), priceSen: 0 }] })),
      ).rejects.toThrow(/40/);
      await expect(
        saveItemForm(deps, form({ categoryId: cat.id, addons: [{ name: 'Milk', priceSen: -1 }] })),
      ).rejects.toThrow(/Add-on price/);
      expect((await loadCatalog(deps)).items.length).toBe(before);
    });
  });

  it('photoProblem accepts PNG/JPEG/WEBP up to 2 MB only', () => {
    expect(photoProblem({ type: 'image/png', size: 2 * 1024 * 1024 })).toBeNull();
    expect(photoProblem({ type: 'image/webp', size: 10 })).toBeNull();
    expect(photoProblem({ type: 'image/gif', size: 10 })).toMatch(/PNG, JPG or WEBP/);
    expect(photoProblem({ type: 'image/jpeg', size: 2 * 1024 * 1024 + 1 })).toMatch(/2 MB/);
  });
});
