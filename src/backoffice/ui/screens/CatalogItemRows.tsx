import { Fragment } from 'react';
import { has } from '../../../shared/mode';
import type { Variant } from '../../../domain/types';
import { formatRM } from '../../../domain/money';
import type { Item } from '../../../counter/db/schema';
import { Badge, Button } from '../../../ui';
import { hiddenTag } from './hiddenTag';

/** The price, or the lowest and highest, of an item's active versions (clearance apart). */
function priceText(bases: Variant[]): string {
  if (bases.length === 0) return '—';
  const prices = bases.map((v) => v.priceSen);
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? formatRM(lo) : `${formatRM(lo)} – ${formatRM(hi)}`;
}

/** One item's table row, with a row per variant under it when expanded. */
export function CatalogItemRows({ item, rows, variants, categoryName, expanded, isSelected, onSelect, onExpand, onEdit, onToggleHidden, onRecipe }: {
  item: Item;
  /** The variants to show when expanded. */
  rows: Variant[];
  /** Every variant of the item. */
  variants: Variant[];
  categoryName: string | undefined;
  expanded: boolean;
  isSelected: boolean;
  onSelect: () => void;
  onExpand: () => void;
  onEdit: () => void;
  onToggleHidden: () => void;
  onRecipe: (variantId: string) => void;
}) {
  const baseCount = rows.filter((v) => !v.isClearance).length;
  const canExpand = baseCount > 1;
  const open = canExpand && expanded;
  const bases = variants.filter((v) => !v.isClearance && v.active);
  return (
    <Fragment>
      <tr
        data-item={item.id}
        data-selected={isSelected ? 'true' : 'false'}
        className={`hover:bg-surface ${isSelected ? 'bg-raised' : ''} ${item.active ? '' : 'text-ink-3'}`}
      >
        <td className="w-12 px-3 py-2">
          <input
            type="checkbox"
            className="size-5"
            aria-label={`Select ${item.name}`}
            checked={isSelected}
            onChange={onSelect}
          />
        </td>
        <td className="w-16 px-2 py-2">
          {item.photoUrl ? (
            <img src={item.photoUrl} alt="" className="size-12 rounded-lg object-cover" />
          ) : (
            <div className="size-12 rounded-lg bg-raised" aria-hidden="true" />
          )}
        </td>
        <td className="px-2 py-2 font-mono text-xs text-ink-2">
          {bases[0]?.sku ?? '—'}
          {bases.length > 1 ? <span className="ml-1 font-sans text-ink-3">+{bases.length - 1}</span> : null}
        </td>
        <td className="px-2 py-2">
          <div className="flex items-center gap-1">
            {canExpand ? (
              <button
                type="button"
                className="flex size-12 items-center justify-center rounded-xl text-ink-2 hover:bg-raised active:translate-y-px"
                aria-expanded={open}
                aria-label={`${open ? 'Hide' : 'Show'} variants of ${item.name}`}
                onClick={onExpand}
              >
                <span aria-hidden="true">{open ? '▾' : '▸'}</span>
              </button>
            ) : null}
            <span className="font-medium">{item.name}</span>
            {!item.active ? hiddenTag : null}
          </div>
        </td>
        <td className="px-2 py-2 text-right tabular-nums">{priceText(bases)}</td>
        <td className="px-2 py-2 text-sm">{item.sstApplicable === false ? <span className="text-ink-3">No SST</span> : 'SST'}</td>
        <td className="px-2 py-2">
          <Badge tone="neutral">{categoryName ?? '—'}</Badge>
        </td>
        <td className="px-2 py-2">
          <div className="flex justify-end gap-2">
            <Button
              className="text-sm"
              aria-label={`Edit item ${item.name}`}
              onClick={onEdit}
            >
              Edit
            </Button>
            {bases.length === 1 && has('recipes') ? (
              <Button className="text-sm" aria-label={`Recipe for ${item.name}`} onClick={() => onRecipe(bases[0]!.id)}>
                Recipe
              </Button>
            ) : null}
            <Button
              className="text-sm"
              aria-label={`${item.active ? 'Hide' : 'Unhide'} item ${item.name}`}
              onClick={onToggleHidden}
            >
              {item.active ? 'Hide' : 'Unhide'}
            </Button>
          </div>
        </td>
      </tr>
      {open
        ? rows.map((v) => (
            <tr
              key={v.id}
              data-variant={v.id}
              data-clearance={v.isClearance ? 'true' : 'false'}
              className={`bg-surface text-sm hover:bg-raised ${v.active ? '' : 'text-ink-3'}`}
            >
              <td />
              <td />
              <td className="px-2 py-1.5 font-mono text-xs text-ink-2">{v.sku}</td>
              <td className={`py-1.5 pr-2 ${v.isClearance ? 'pl-24' : 'pl-14'}`}>
                {v.name}
                {!v.active ? hiddenTag : null}
              </td>
              <td className="px-2 py-1.5 text-right tabular-nums">{formatRM(v.priceSen)}</td>
              <td colSpan={2} />
              <td className="px-2 py-1.5 text-right">
                {v.isClearance || !has('recipes') ? null : (
                  <Button className="text-sm" aria-label={`Recipe for ${item.name} - ${v.name}`} onClick={() => onRecipe(v.id)}>
                    Recipe
                  </Button>
                )}
              </td>
            </tr>
          ))
        : null}
    </Fragment>
  );
}
