import { formatAmount, formatRate, formatRM, isWeighed, type ItemAddon, type Sen, type Variant } from '../../../../domain';
import type { Item } from '../../../db/schema';
import { Badge, Icon } from '../../../../ui';
import { useLongPress } from '../../useLongPress';
// EVENT:
import { EventTileNote } from '../../event/EventStockContext';
import { eventFeaturesEnabled } from '../../../../shared/eventFlag';

// EVENT: fewer, bigger item buttons.
export const tileGrid = (): string =>
  eventFeaturesEnabled() ? 'grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3' : 'grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-2.5';
const tileHeight = (): string => (eventFeaturesEnabled() ? 'min-h-[180px] [&_span]:text-lg' : 'min-h-[132px]');
/** Hold an item tile this long to rename the item. */
const RENAME_HOLD_MS = 500;

export type Tile =
  | { key: string; kind: 'variant'; label: string; item: Item; addons: ItemAddon[]; variant: Variant }
  | { key: string; kind: 'picker'; label: string; item: Item; addons: ItemAddon[]; variants: Variant[] };

export function tilesFor(item: Item, variants: Variant[], addons: ItemAddon[]): Tile[] {
  const regular = variants.filter((v) => !v.isClearance);
  const tiles: Tile[] = [];
  if (regular.length === 1) {
    const v = regular[0]!;
    tiles.push({ key: v.id, kind: 'variant', label: `${item.name} ${formatRM(v.priceSen)}`, item, addons, variant: v });
  } else if (regular.length > 1) {
    const from = Math.min(...regular.map((v) => v.priceSen));
    tiles.push({ key: item.id, kind: 'picker', label: `${item.name} from ${formatRM(from)}`, item, addons, variants: regular });
  }
  // Clearance variants get their own tile, named after the variant so it is clearly different.
  for (const v of variants.filter((x) => x.isClearance)) {
    tiles.push({ key: v.id, kind: 'variant', label: `${v.name} ${formatRM(v.priceSen)}`, item, addons, variant: v });
  }
  return tiles;
}

/** "RM 2.80" as a small RM prefix and the amount, so the amount leads. */
export function Price({ sen, from = false }: { sen: Sen; from?: boolean }) {
  return (
    <span className="text-[17px] font-bold tabular-nums tracking-tight text-ink">
      {from && <small className="mr-1 text-xs font-semibold text-ink-3">from</small>}
      <small className="mr-[3px] text-xs font-semibold text-ink-3">RM</small>
      {formatAmount(sen)}
    </span>
  );
}

export function ItemTile({
  tile,
  count,
  onTap,
  onInfo,
  onHold,
  showNameAlt = false,
}: {
  tile: Tile;
  count: number;
  /** Show the item's second-language name under its name (a per-shop setting). */
  showNameAlt?: boolean;
  onTap: () => void;
  onInfo: () => void;
  onHold: () => void;
}) {
  // A hold opens the rename and never adds; moving more than 10 px (a scroll) cancels it, and a plain tap still adds.
  const clearance = tile.kind === 'variant' && tile.variant.isClearance;
  // A clearance tile is named after its variant, so a rename of the item would not show on it: no hold there.
  const hold = useLongPress(() => {
    if (!clearance) onHold();
  }, { ms: RENAME_HOLD_MS });
  const name = tile.kind === 'variant' && clearance ? tile.variant.name : tile.item.name;
  const hasInfo = (tile.item.ingredients ?? '').trim() !== '';
  return (
    <div className="relative flex">
      <button
        type="button"
        aria-label={tile.label}
        onClick={onTap}
        {...hold}
        data-big={eventFeaturesEnabled() || undefined}
        className={`group relative flex ${tileHeight()} flex-1 flex-col items-stretch overflow-hidden rounded-2xl border bg-surface text-left transition-[transform,background-color] hover:bg-raised active:scale-[0.97] ${
          count > 0 ? 'border-live/55' : 'border-line'
        }`}
      >
        {tile.item.photoUrl && (
          <img src={tile.item.photoUrl} alt="" className="h-20 w-full object-cover transition-transform duration-300 group-hover:scale-105" />
        )}
        <span className="flex flex-1 flex-col px-3.5 pb-3 pt-3.5">
          {clearance && (
            <span className="mb-1.5 self-start">
              <Badge tone="warn">Clearance</Badge>
            </span>
          )}
          {/* EVENT: how many are left of an event's counted item. */}
          <EventTileNote variantIds={tile.kind === 'variant' ? [tile.variant.id] : tile.variants.map((v) => v.id)} />
          <span className="pr-7 text-[15px] font-semibold leading-snug text-ink">{name}</span>
          {showNameAlt && !clearance && (tile.item.nameAlt ?? '').trim() !== '' && (
            <span data-testid="tile-name-alt" className="pr-7 text-[13px] leading-snug text-ink-3">
              {tile.item.nameAlt}
            </span>
          )}
          <span className="mt-auto pt-2">
            {tile.kind === 'variant' && tile.variant.openPrice ? (
              <span className="text-[17px] font-bold text-ink">Open price</span>
            ) : tile.kind === 'variant' && isWeighed(tile.variant) ? (
              <span className="text-[17px] font-bold tabular-nums text-ink">{formatRate(tile.variant.priceSen, tile.variant.soldBy!)}</span>
            ) : tile.kind === 'variant' ? (
              <Price sen={tile.variant.priceSen} />
            ) : (
              <Price sen={Math.min(...tile.variants.map((v) => v.priceSen))} from />
            )}
          </span>
        </span>
        {count > 0 && (
          <span className="absolute right-2.5 top-2.5 flex h-[26px] min-w-[26px] items-center justify-center rounded-full bg-live px-2 text-[13px] font-extrabold tabular-nums text-canvas">
            {count}
          </span>
        )}
      </button>
      {hasInfo && (
        <button
          type="button"
          aria-label={`Ingredients of ${tile.item.name}`}
          title="Ingredients"
          onClick={onInfo}
          className="absolute bottom-0 right-0 flex min-h-12 min-w-12 items-center justify-center"
        >
          <span aria-hidden="true" className="flex h-8 w-8 items-center justify-center rounded-full bg-raised text-ink-2 ring-1 ring-line">
            <Icon name="info" className="h-[18px] w-[18px]" />
          </span>
        </button>
      )}
    </div>
  );
}

export function AddItemTile({ onTap }: { onTap: () => void }) {
  return (
    <button
      type="button"
      aria-label="Add item"
      onClick={onTap}
      className={`flex ${tileHeight()} flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-line bg-transparent text-ink-2 transition-transform hover:bg-surface active:scale-[0.97]`}
    >
      <Icon name="plus" className="h-9 w-9" />
      <span className="text-lg font-bold">Add item</span>
    </button>
  );
}
