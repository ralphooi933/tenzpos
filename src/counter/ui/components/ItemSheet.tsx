import { useState } from 'react';
import { formatRM, MAX_LINE_QTY, type CartAddon, type ItemAddon, type Variant } from '../../../domain';
import type { Item } from '../../db/schema';
import { Button, Icon } from '../../../ui';
import { Dialog } from './Dialog';

const stepBtn =
  'flex min-h-12 min-w-12 items-center justify-center rounded-full border border-line bg-surface text-ink hover:bg-raised active:translate-y-px disabled:opacity-40';

/**
 * Sheet for an item that has add-ons: pick a variant (when there are several), tick add-ons, set
 * the quantity, then Add to cart. The add-ons are copied (name and price now) into the cart line.
 */
export function ItemSheet({
  item,
  variants,
  addons,
  onAdd,
  onCancel,
}: {
  item: Item;
  variants: Variant[];
  addons: ItemAddon[];
  onAdd: (variantId: string, addons: CartAddon[], qty: number) => void;
  onCancel: () => void;
}) {
  const [variantId, setVariantId] = useState(variants[0]!.id);
  const [picked, setPicked] = useState<string[]>([]);
  const [qty, setQty] = useState(1);
  const variant = variants.find((v) => v.id === variantId) ?? variants[0]!;
  const chosen = addons.filter((a) => picked.includes(a.id));
  const unit = variant.priceSen + chosen.reduce((s, a) => s + a.priceSen, 0);
  const ingredients = (item.ingredients ?? '').trim();

  return (
    <Dialog title={item.name} onClose={onCancel}>
      {ingredients !== '' && <p className="mb-4 text-base text-ink-2">{ingredients}</p>}

      {variants.length > 1 && (
        <div role="group" aria-label="Size" className="mb-4 grid grid-cols-2 gap-2">
          {variants.map((v) => (
            <button
              key={v.id}
              type="button"
              aria-label={`${v.name} ${formatRM(v.priceSen)}`}
              aria-pressed={v.id === variantId}
              onClick={() => setVariantId(v.id)}
              className={`flex min-h-14 flex-col justify-center rounded-2xl px-4 py-2 text-left ${
                v.id === variantId ? 'bg-ink text-canvas' : 'border border-line bg-surface text-ink hover:bg-raised'
              }`}
            >
              <span className="text-lg font-bold">{v.name}</span>
              <span className="text-base font-semibold tabular-nums">{formatRM(v.priceSen)}</span>
            </button>
          ))}
        </div>
      )}

      <fieldset className="mb-4">
        <legend className="mb-1 text-base font-semibold text-ink-2">Add-ons</legend>
        <ul>
          {addons.map((a) => (
            <li key={a.id}>
              <label className="flex min-h-12 items-center gap-3 text-lg">
                <input
                  type="checkbox"
                  className="h-6 w-6"
                  checked={picked.includes(a.id)}
                  onChange={(e) => setPicked((p) => (e.target.checked ? [...p, a.id] : p.filter((x) => x !== a.id)))}
                />
                <span className="flex-1 font-semibold">{a.name}</span>
                <span className="tabular-nums text-ink-2">+{formatRM(a.priceSen)}</span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>

      <div className="mb-5 flex items-center justify-center gap-4">
        <button type="button" aria-label="Fewer" disabled={qty <= 1} onClick={() => setQty((q) => Math.max(1, q - 1))} className={stepBtn}>
          <Icon name="minus" className="h-6 w-6" />
        </button>
        <span aria-label="Quantity" className="w-10 text-center text-2xl font-bold tabular-nums">
          {qty}
        </span>
        <button type="button" aria-label="More" disabled={qty >= MAX_LINE_QTY} onClick={() => setQty((q) => Math.min(MAX_LINE_QTY, q + 1))} className={stepBtn}>
          <Icon name="plus" className="h-6 w-6" />
        </button>
      </div>

      <Button
        variant="primary"
        size="lg"
        onClick={() => onAdd(variant.id, chosen.map((a) => ({ addonId: a.id, name: a.name, priceSen: a.priceSen })), qty)}
        className="w-full text-xl"
      >
        Add to cart · {formatRM(unit * qty)}
      </Button>
    </Dialog>
  );
}

/** Ingredients for the cashier to read out. Does not touch the cart. */
export function IngredientsDialog({ item, onClose }: { item: Item; onClose: () => void }) {
  return (
    <Dialog title={`${item.name}: ingredients`} onClose={onClose}>
      <p className="text-lg text-ink">{(item.ingredients ?? '').trim()}</p>
    </Dialog>
  );
}
