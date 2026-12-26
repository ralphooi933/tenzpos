// A small sample menu to start from, added through the same catalog functions the back office uses, and removable again.
import { loadCatalog, saveCategory, saveItem, saveVariant } from '../backoffice/services/catalog';
import type { BoDeps } from '../backoffice/deps';

const MENU: Array<{ category: string; items: Array<[string, number]> }> = [
  { category: 'Sample drinks', items: [['Coffee (sample)', 400], ['Teh tarik (sample)', 300], ['Mineral water (sample)', 150]] },
  { category: 'Sample food', items: [['Nasi lemak (sample)', 650], ['Kaya toast (sample)', 350]] },
];

export async function addSampleMenu(deps: BoDeps): Promise<{ itemIds: string[]; categoryIds: string[] }> {
  const itemIds: string[] = [];
  const categoryIds: string[] = [];
  const existing = await loadCatalog(deps);
  for (const [c, group] of MENU.entries()) {
    const old = existing.categories.find((x) => x.name === group.category);
    const category = await saveCategory(deps, { id: old?.id, name: group.category, sortOrder: 100 + c, active: true });
    categoryIds.push(category.id);
    for (const [i, [name, priceSen]] of group.items.entries()) {
      const had = existing.items.find((x) => x.name === name);
      const item = await saveItem(deps, { id: had?.id, name, categoryId: category.id, sortOrder: i, active: true });
      itemIds.push(item.id);
      if (!existing.variants.some((v) => v.itemId === item.id)) {
        await saveVariant(deps, { itemId: item.id, name, priceSen, costSen: 0, lowStockThreshold: 0, active: true });
      }
    }
  }
  return { itemIds, categoryIds };
}

/** Takes the sample menu off the counter. Past sales of it stay in the records. */
export async function removeSampleMenu(deps: BoDeps, sample: { itemIds: string[]; categoryIds: string[] }): Promise<void> {
  let catalog = await loadCatalog(deps);
  for (const item of catalog.items.filter((i) => sample.itemIds.includes(i.id) && i.active)) {
    await saveItem(deps, { id: item.id, name: item.name, categoryId: item.categoryId, sortOrder: item.sortOrder, active: false });
  }
  catalog = await loadCatalog(deps);
  for (const cat of catalog.categories.filter((c) => sample.categoryIds.includes(c.id) && c.active)) {
    // A category the owner has since put their own items in stays.
    if (catalog.items.some((i) => i.categoryId === cat.id && i.active)) continue;
    await saveCategory(deps, { id: cat.id, name: cat.name, sortOrder: cat.sortOrder, active: false });
  }
}
