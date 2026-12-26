import { useState } from 'react';
import { formatRM, isWeighed, type CartAddon, type ItemAddon, type Variant } from '../../../../domain';
import type { Item } from '../../../db/schema';
import { AmountEntryDialog, type EntryMode } from '../../components/AmountEntryDialog';
import { Dialog } from '../../components/Dialog';
import { IngredientsDialog, ItemSheet } from '../../components/ItemSheet';
import type { UseCart } from '../../useCart';
import { Price, type Tile } from './ItemTiles';

function VariantPicker({
  item,
  variants,
  onPick,
  onCancel,
}: {
  item: Item;
  variants: Variant[];
  onPick: (variantId: string) => void;
  onCancel: () => void;
}) {
  return (
    <Dialog title={item.name} onClose={onCancel}>
      <div className="grid grid-cols-2 gap-3">
        {variants.map((v) => (
          <button
            key={v.id}
            type="button"
            aria-label={`${v.name} ${formatRM(v.priceSen)}`}
            onClick={() => onPick(v.id)}
            className="flex min-h-24 flex-col justify-between rounded-2xl border border-line bg-surface p-4 text-left hover:bg-raised active:translate-y-px"
          >
            <span className="text-lg font-bold text-ink">{v.name}</span>
            <Price sen={v.priceSen} />
          </button>
        ))}
      </div>
    </Dialog>
  );
}

/** What a tap on an item button leads to: straight into the cart, or first a choice, a price or a weight. */
export function useItemAdding(cartApi: UseCart) {
  const { ctx } = cartApi;
  const [picker, setPicker] = useState<{ item: Item; variants: Variant[] } | null>(null);
  const [sheet, setSheet] = useState<{ item: Item; variants: Variant[]; addons: ItemAddon[] } | null>(null);
  const [info, setInfo] = useState<Item | null>(null);
  // The price keypad or weight screen for an open-price or weighed variant, with the add-ons already picked for it.
  const [entry, setEntry] = useState<{ mode: EntryMode; variant: Variant; addons: CartAddon[] } | null>(null);

  /** Puts a variant in the cart: straight away, or after asking for its price or weight. */
  function addVariant(variantId: string, addons?: CartAddon[], qty?: number) {
    const v = ctx?.variants[variantId];
    if (v?.openPrice) setEntry({ mode: 'price', variant: v, addons: addons ?? [] });
    else if (v && isWeighed(v)) setEntry({ mode: 'weight', variant: v, addons: addons ?? [] });
    else cartApi.add(variantId, addons ? { addons, qty } : undefined);
  }

  function tap(tile: Tile) {
    if (tile.addons.length > 0) {
      setSheet({ item: tile.item, variants: tile.kind === 'variant' ? [tile.variant] : tile.variants, addons: tile.addons });
    } else if (tile.kind === 'picker') setPicker({ item: tile.item, variants: tile.variants });
    else addVariant(tile.variant.id);
  }

  const dialogs = (
    <>
      {sheet && (
        <ItemSheet
          item={sheet.item}
          variants={sheet.variants}
          addons={sheet.addons}
          onCancel={() => setSheet(null)}
          onAdd={(variantId, addons, qty) => {
            addVariant(variantId, addons, qty);
            setSheet(null);
          }}
        />
      )}
      {entry && (
        <AmountEntryDialog
          mode={entry.mode}
          name={ctx?.variants[entry.variant.id]?.name ?? entry.variant.name}
          variant={entry.variant}
          onCancel={() => setEntry(null)}
          onConfirm={(value) => {
            cartApi.add(entry.variant.id, {
              addons: entry.addons,
              ...(entry.mode === 'price' ? { openPriceSen: value } : { weightG: value }),
            });
            setEntry(null);
          }}
        />
      )}
      {info && <IngredientsDialog item={info} onClose={() => setInfo(null)} />}
      {picker && (
        <VariantPicker
          item={picker.item}
          variants={picker.variants}
          onCancel={() => setPicker(null)}
          onPick={(id) => {
            addVariant(id);
            setPicker(null);
          }}
        />
      )}
    </>
  );

  return { tap, showInfo: setInfo, dialogs };
}
