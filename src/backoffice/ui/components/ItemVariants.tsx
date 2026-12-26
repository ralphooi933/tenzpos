import type { SoldBy } from '../../../domain/types';
import { Button, errorBoxClass } from '../../../ui';
import { Field, inputClass } from './Field';
import { MoneyInput } from './MoneyInput';
import type { ItemErrors, VariantRow } from './itemForm';

/** The extra fields of a variant (stock details), folded away by default. */
function MoreFields({
  row,
  label,
  onChange,
  error,
}: {
  row: VariantRow;
  label: string;
  onChange(r: VariantRow): void;
  error?: string;
}) {
  return (
    <details className="mt-1" open={error ? true : undefined}>
      <summary className="min-h-12 cursor-pointer py-3 text-sm text-ink-2">Stock details ({label})</summary>
      <div className="grid grid-cols-2 gap-3 pb-2">
        <Field label={`${label} sold by`}>
          <select
            className={`${inputClass} min-h-12`}
            value={row.soldBy}
            onChange={(e) => onChange({ ...row, soldBy: e.target.value as SoldBy, openPrice: e.target.value === 'unit' ? row.openPrice : false, clearance: e.target.value === 'unit' ? row.clearance : '' })}
          >
            <option value="unit">Each</option>
            <option value="kg">By weight, price per kg</option>
            <option value="100g">By weight, price per 100 g</option>
          </select>
        </Field>
        <label className="flex min-h-12 items-center gap-3 self-end text-sm font-medium">
          <input
            type="checkbox"
            className="size-5"
            checked={row.openPrice}
            disabled={row.soldBy !== 'unit'}
            onChange={(e) => onChange({ ...row, openPrice: e.target.checked, clearance: e.target.checked ? '' : row.clearance })}
          />
          Open price (cashier types it)
        </label>
        {row.openPrice ? (
          <>
            <Field label={`${label} lowest price (optional)`}>
              <input className={inputClass} inputMode="decimal" value={row.openMin} onChange={(e) => onChange({ ...row, openMin: e.target.value })} />
            </Field>
            <Field label={`${label} highest price (optional)`}>
              <input className={inputClass} inputMode="decimal" value={row.openMax} onChange={(e) => onChange({ ...row, openMax: e.target.value })} />
            </Field>
          </>
        ) : null}
        {row.soldBy !== 'unit' ? (
          <p className="col-span-2 text-xs text-ink-3">
            The price above is the price of {row.soldBy === 'kg' ? '1 kg' : '100 g'}. Stock for this variant is counted in grams.
          </p>
        ) : null}
        <Field label={`${label} SKU (optional)`}>
          <input className={inputClass} value={row.sku} onChange={(e) => onChange({ ...row, sku: e.target.value })} />
        </Field>
        <MoneyInput label={`${label} cost`} value={row.cost} onChange={(cost) => onChange({ ...row, cost })} />
        <Field label={`${label} low-stock threshold`}>
          <input
            className={inputClass}
            inputMode="numeric"
            value={row.threshold}
            onChange={(e) => onChange({ ...row, threshold: e.target.value })}
          />
        </Field>
        <Field label={`${label} clearance price (optional)`} error={error}>
          <input
            className={inputClass}
            inputMode="decimal"
            value={row.clearance}
            onChange={(e) => onChange({ ...row, clearance: e.target.value })}
          />
        </Field>
      </div>
    </details>
  );
}

/** The price of an item sold in one kind, or the list of its variants, and the archived ones. */
export function VariantFields({ single, rows, archived, errors, shown, onSingle, onRow, onAdd, onRemove, onRestore }: {
  single: VariantRow;
  rows: VariantRow[];
  archived: VariantRow[];
  errors: ItemErrors;
  /** A message only once Save has been tried. */
  shown: (message: string | null) => string | null;
  onSingle: (row: VariantRow) => void;
  onRow: (row: VariantRow) => void;
  onAdd: () => void;
  onRemove: (key: string) => void;
  onRestore: (row: VariantRow) => void;
}) {
  const variantMode = rows.length > 0;
  return (
    <>
      {!variantMode ? (
        <div className="flex flex-col gap-1">
          <MoneyInput label="Selling price" value={single.price} onChange={(price) => onSingle({ ...single, price })} />
          {shown(errors.price) ? (
            <p role="alert" className={`text-sm ${errorBoxClass}`}>
              {errors.price}
            </p>
          ) : null}
          <MoreFields
            row={single}
            label="Item"
            onChange={onSingle}
            error={shown(errors.openLimits[0] ?? errors.clearance[0] ?? errors.stock[0] ?? null) ?? undefined}
          />
        </div>
      ) : null}

      <section className="flex flex-col gap-2" aria-label="Variants">
        <h3 className="font-semibold">Variants (optional)</h3>
        <p className="text-sm text-ink-2">
          For items sold in more than one kind or size, like Original and Chocolate. Each has its own price.
        </p>
        {rows.map((r, i) => (
          <div key={r.key} className="rounded-xl border border-line bg-sunk p-3">
            <div className="grid grid-cols-[1fr_8rem_auto] items-start gap-2">
              <Field label={`Variant ${i + 1} name`} error={shown(errors.variantNames[i] ?? null)}>
                <input className={inputClass} value={r.name} onChange={(e) => onRow({ ...r, name: e.target.value })} />
              </Field>
              <div>
                <MoneyInput label={`Variant ${i + 1} price`} value={r.price} onChange={(price) => onRow({ ...r, price })} />
              </div>
              <Button aria-label={`Remove variant ${i + 1}`} className="mt-6" onClick={() => onRemove(r.key)}>
                Remove
              </Button>
            </div>
            <MoreFields
              row={r}
              label={`Variant ${i + 1}`}
              onChange={onRow}
              error={shown(errors.openLimits[i] ?? errors.clearance[i] ?? errors.stock[i] ?? null) ?? undefined}
            />
          </div>
        ))}
        <Button className="self-start" onClick={onAdd}>
          + Add variant
        </Button>
      </section>

      {archived.length > 0 ? (
        <details className="rounded-xl border border-line p-3" aria-label="Archived variants">
          <summary className="min-h-12 cursor-pointer py-3 font-semibold">Archived variants ({archived.length})</summary>
          <ul className="flex flex-col gap-2">
            {archived.map((r) => (
              <li key={r.key} className="flex items-center justify-between gap-3">
                <span>
                  {r.name} <span className="text-sm text-ink-3">{r.price === null ? '' : `RM ${(r.price / 100).toFixed(2)}`}</span>
                </span>
                <Button aria-label={`Restore variant ${r.name}`} onClick={() => onRestore(r)}>
                  Restore
                </Button>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-ink-3">Restored variants come back when you save the item.</p>
        </details>
      ) : null}
    </>
  );
}
