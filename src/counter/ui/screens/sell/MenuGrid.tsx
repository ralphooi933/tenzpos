import type { CartInput, Variant } from '../../../../domain';
import { formatRM } from '../../../../domain';
import type { Item } from '../../../db/schema';
import { searchSellable, type listSellable } from '../../../services/catalog';
import { onDevice } from '../../../../shared/mode';
import { ALL } from './CategoryBar';
import { AddItemTile, ItemTile, tileGrid, tilesFor, type Tile } from './ItemTiles';

type Groups = Awaited<ReturnType<typeof listSellable>>;

/** The item buttons: the chosen category (or all of them), or what a search found. */
export function MenuGrid({
  groups,
  category,
  query,
  lines,
  showNameAlt,
  onTap,
  onInfo,
  onRename,
  onAddItem,
}: {
  /** undefined until the menu has loaded. */
  groups: Groups | undefined;
  category: string;
  /** What is being searched for; null when not searching. */
  query: string | null;
  /** The cart's lines, for the count on each button. */
  lines: CartInput['lines'];
  showNameAlt: boolean;
  onTap: (tile: Tile) => void;
  onInfo: (item: Item) => void;
  onRename: (item: Item) => void;
  onAddItem: () => void;
}) {
  const searching = query !== null;
  const found = searching ? searchSellable(groups ?? [], query) : [];
  const shown = searching ? [] : (groups ?? []).filter((g) => category === ALL || g.category.id === category);

  const qtyByVariant = new Map<string, number>();
  for (const l of lines) qtyByVariant.set(l.variantId, (qtyByVariant.get(l.variantId) ?? 0) + l.qty);
  function countFor(t: Tile): number {
    if (t.kind === 'variant' && t.variant.isClearance) return qtyByVariant.get(t.variant.id) ?? 0;
    const ids = t.kind === 'variant' ? [t.variant.id] : t.variants.map((v: Variant) => v.id);
    return ids.reduce((n, id) => n + (qtyByVariant.get(id) ?? 0), 0);
  }

  const itemTile = (t: Tile) => (
    <ItemTile key={t.key} tile={t} count={countFor(t)} onTap={() => onTap(t)} onInfo={() => onInfo(t.item)} onHold={() => onRename(t.item)} showNameAlt={showNameAlt} />
  );
  const addTile = <AddItemTile onTap={onAddItem} />;

  return (
    <div className="flex-1 overflow-y-auto px-6 pb-6 pt-0.5 max-sm:px-3">
      {shown.map((g, gi) => (
        <div key={g.category.id} className="mb-6">
          <h2 className="mb-3 text-xl font-bold text-ink">{g.category.name}</h2>
          <div className={tileGrid()}>
            {g.items.flatMap(({ item, variants, addons }) => tilesFor(item, variants, addons).map(itemTile))}
            {gi === shown.length - 1 && addTile}
          </div>
        </div>
      ))}
      {searching && (
        <div className={tileGrid()}>
          {found.flatMap(({ item, variants, addons }) =>
            tilesFor(item, variants, addons).map((t) =>
              // A search that narrowed an item to one named variant says which one ("Swiss Roll - Pandan").
              itemTile(
                t.kind === 'variant' && !t.variant.isClearance && t.variant.name !== t.item.name
                  ? { ...t, label: `${t.item.name} - ${t.variant.name} ${formatRM(t.variant.priceSen)}` }
                  : t,
              ),
            ),
          )}
        </div>
      )}
      {searching && found.length === 0 && <p className="py-16 text-center text-lg text-ink-3">No items match</p>}
      {!searching && groups !== undefined && shown.length === 0 && (
        <>
          {onDevice() && (
            <p className="py-6 text-center text-xl text-ink-2">
              No items yet. Tap <strong>Setup guide</strong> to add your first items.
            </p>
          )}
          <div className={tileGrid()}>{addTile}</div>
        </>
      )}
    </div>
  );
}
