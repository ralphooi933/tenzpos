import { has } from '../../../shared/mode';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DiscountType } from '../../../domain/types';
import type { CatalogData } from '../../services/catalog';
import {
  TYPE_HINT,
  TYPE_LABEL,
  conditionLine,
  toConditionInput,
  valueText,
  type CondErrors,
  type ConditionForm,
  type RewardForm,
  type SetPick,
} from '../../promotions/campaignForm';
import { Button, errorBoxClass } from '../../../ui';
import { Field } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { CategoryItemTree } from './CategoryItemTree';
import { selectClass } from './selectClass';


function Err({ id, children }: { id?: string; children?: string }) {
  return children ? (
    <p id={id} role="alert" className={`text-sm ${errorBoxClass}`}>
      {children}
    </p>
  ) : null;
}

// ---- Item and category picker ------------------------------------------------------------------

function ItemSetPicker({
  label,
  value,
  onChange,
  catalog,
  error,
}: {
  label: string;
  value: SetPick;
  onChange(v: SetPick): void;
  catalog: CatalogData | null;
  error?: string;
}) {
  const [open, setOpen] = useState(false);

  const variantName = useMemo(() => {
    const items = new Map((catalog?.items ?? []).map((i) => [i.id, i]));
    const usable = (catalog?.variants ?? []).filter((v) => v.active && !v.isClearance && items.get(v.itemId)?.active !== false);
    const perItem = new Map<string, number>();
    for (const v of usable) perItem.set(v.itemId, (perItem.get(v.itemId) ?? 0) + 1);
    const nameOf = (v: (typeof usable)[number]): string => {
      const item = items.get(v.itemId);
      return item && (perItem.get(v.itemId) ?? 0) > 1 ? `${item.name} – ${v.name}` : (item?.name ?? v.name);
    };
    return new Map((catalog?.variants ?? []).map((v) => [v.id, nameOf(v)]));
  }, [catalog]);
  const categoryName = useMemo(() => new Map((catalog?.categories ?? []).map((c) => [c.id, c.name])), [catalog]);

  const chips = [
    ...value.categoryIds.map((id) => ({ key: `c-${id}`, text: `${categoryName.get(id) ?? 'Category'} (category)`, remove: () => onChange({ ...value, categoryIds: value.categoryIds.filter((x) => x !== id) }) })),
    ...value.variantIds.map((id) => ({ key: `v-${id}`, text: variantName.get(id) ?? 'Item', remove: () => onChange({ ...value, variantIds: value.variantIds.filter((x) => x !== id) }) })),
  ];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-ink-2">{label}</span>
        <Button aria-expanded={open} onClick={() => setOpen(!open)} className="text-sm">
          {open ? 'Done' : chips.length > 0 ? 'Change selection' : 'Choose items'}
          <span className="sr-only"> for {label}</span>
        </Button>
      </div>
      {chips.length > 0 ? (
        <ul className="flex flex-wrap gap-2" aria-label={`Chosen for ${label}`}>
          {chips.map((c) => (
            <li key={c.key} className="flex items-center gap-1 rounded-full bg-raised py-0.5 pl-3 pr-1 text-sm text-ink">
              {c.text}
              <button type="button" aria-label={`Remove ${c.text}`} className="flex size-7 items-center justify-center rounded-full hover:bg-surface" onClick={c.remove}>
                <span aria-hidden="true">&times;</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-ink-3">Nothing chosen yet.</p>
      )}
      {open ? <CategoryItemTree label={label} value={value} onChange={onChange} catalog={catalog} /> : null}
      <Err>{error}</Err>
    </div>
  );
}

// ---- Type pieces ------------------------------------------------------------------------------

function Radios<T extends string>({
  legend,
  name,
  value,
  options,
  onChange,
}: {
  legend: string;
  name: string;
  value: T;
  options: { value: T; label: string }[];
  onChange(v: T): void;
}) {
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="text-sm font-medium text-ink-2">{legend}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => (
          <label
            key={o.value}
            className={`flex min-h-12 cursor-pointer items-center gap-2 rounded-lg border px-3 ${value === o.value ? 'border-live bg-raised' : 'border-line bg-surface'}`}
          >
            <input type="radio" name={name} className="size-4" checked={value === o.value} onChange={() => onChange(o.value)} />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function PercentOrAmount({ c, set, error }: { c: ConditionForm; set(p: Partial<ConditionForm>): void; error?: string }) {
  return (
    <div className="flex flex-col gap-2">
      <Radios
        legend="Discount by"
        name={`vm-${c.key}`}
        value={c.valueMode}
        options={[
          { value: 'percent', label: 'Percentage (%)' },
          { value: 'amount', label: 'Amount (RM)' },
        ]}
        onChange={(valueMode) => set({ valueMode })}
      />
      <div className="max-w-xs">
        {c.valueMode === 'percent' ? (
          <Field label="Percentage off" error={error}>
            <input className={selectClass} inputMode="decimal" placeholder="10" value={c.pct} onChange={(e) => set({ pct: e.target.value })} />
          </Field>
        ) : (
          <MoneyInput label="Amount off (RM)" value={c.amount} onChange={(amount) => set({ amount })} externalError={error} />
        )}
      </div>
    </div>
  );
}

function QtyField({ label, value, onChange, error }: { label: string; value: string; onChange(v: string): void; error?: string }) {
  return (
    <Field label={label} error={error}>
      <input className={selectClass} inputMode="numeric" value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function RewardEditor({ c, set, error }: { c: ConditionForm; set(p: Partial<ConditionForm>): void; error?: string }) {
  const r = c.reward;
  const kind = r.kind;
  const choose = (k: RewardForm['kind']): void =>
    set({ reward: k === 'free' ? { kind: 'free' } : k === 'percent' ? { kind: 'percent', pct: '' } : { kind: 'fixed', sen: null } });
  return (
    <div className="flex flex-col gap-2">
      <Radios
        legend="Reward"
        name={`rw-${c.key}`}
        value={kind}
        options={[
          { value: 'free', label: 'Free' },
          { value: 'percent', label: '% off' },
          { value: 'fixed', label: 'Fixed price (RM)' },
        ]}
        onChange={choose}
      />
      {r.kind === 'percent' ? (
        <div className="max-w-xs">
          <Field label="Reward percentage off" error={error}>
            <input className={selectClass} inputMode="decimal" value={r.pct} onChange={(e) => set({ reward: { kind: 'percent', pct: e.target.value } })} />
          </Field>
        </div>
      ) : null}
      {r.kind === 'fixed' ? (
        <div className="max-w-xs">
          <MoneyInput label="Reward price (RM)" value={r.sen} onChange={(sen) => set({ reward: { kind: 'fixed', sen } })} externalError={error} />
        </div>
      ) : null}
    </div>
  );
}

function OptionalSettings({ c, set, errors }: { c: ConditionForm; set(p: Partial<ConditionForm>): void; errors: CondErrors }) {
  const row = (on: boolean, label: string, hint: string, onToggle: (v: boolean) => void, input: ReactNode) => (
    <div className="flex flex-col gap-2">
      <label className="flex min-h-10 items-center gap-3 text-base font-medium">
        <input type="checkbox" className="size-5" checked={on} onChange={(e) => onToggle(e.target.checked)} />
        {label}
        <span className="text-sm font-normal text-ink-3">{hint}</span>
      </label>
      {on ? <div className="ml-8 max-w-xs">{input}</div> : null}
    </div>
  );
  return (
    <fieldset className="flex flex-col gap-1 border-t border-line pt-3">
      <legend className="text-sm font-semibold text-ink-2">Optional settings</legend>
      {c.type !== 'bill_discount'
        ? row(
            c.maxOn,
            'Max set discount',
            'Reward at most this many times per bill',
            (maxOn) => set({ maxOn }),
            <QtyField label="Max sets per bill" value={c.max} onChange={(max) => set({ max })} error={errors.max} />,
          )
        : null}
      {row(
        c.minOn,
        'Minimum spend',
        'Bill total before discounts',
        (minOn) => set({ minOn }),
        <MoneyInput label="Minimum spend (RM)" value={c.min} onChange={(min) => set({ min })} externalError={errors.min} />,
      )}
      {row(
        c.capOn,
        'Capped at',
        'Most this condition can take off a bill',
        (capOn) => set({ capOn }),
        <MoneyInput label="Cap (RM)" value={c.cap} onChange={(cap) => set({ cap })} externalError={errors.cap} />,
      )}
    </fieldset>
  );
}

function ConditionBody({ c, set, catalog, errors }: { c: ConditionForm; set(p: Partial<ConditionForm>): void; catalog: CatalogData | null; errors: CondErrors }) {
  const t = c.type;
  return (
    <div className="flex flex-col gap-4">
      {t === 'bill_discount' ? <PercentOrAmount c={c} set={set} error={errors.value} /> : null}
      {t === 'item_discount' ? (
        <>
          <ItemSetPicker label="Items and categories" value={c.set} onChange={(s) => set({ set: s })} catalog={catalog} error={errors.set} />
          <PercentOrAmount c={c} set={set} error={errors.value} />
        </>
      ) : null}
      {t === 'bxgy_same' || t === 'bxgy_mixed' || t === 'bxgy_different' ? (
        <>
          <ItemSetPicker
            label={t === 'bxgy_same' ? 'Product' : t === 'bxgy_different' ? 'Buy set (A)' : 'Items and categories'}
            value={c.set}
            onChange={(s) => set({ set: s })}
            catalog={catalog}
            error={errors.set}
          />
          <div className="grid max-w-md grid-cols-2 gap-3">
            <QtyField label="Buy quantity (X)" value={c.buyQty} onChange={(buyQty) => set({ buyQty })} error={errors.buyQty} />
            <QtyField label="Get quantity (Y)" value={c.getQty} onChange={(getQty) => set({ getQty })} error={errors.getQty} />
          </div>
          {t === 'bxgy_different' ? (
            <ItemSetPicker label="Reward set (B)" value={c.rewardSet} onChange={(s) => set({ rewardSet: s })} catalog={catalog} error={errors.rewardSet} />
          ) : null}
          <RewardEditor c={c} set={set} error={errors.reward} />
        </>
      ) : null}
      {t === 'combo' ? (
        <>
          <Radios
            legend="Combo type"
            name={`cm-${c.key}`}
            value={c.comboMode}
            options={[
              { value: 'any', label: 'Any N from a set' },
              { value: 'fixed', label: 'Fixed combo (one per slot)' },
            ]}
            onChange={(comboMode) => set({ comboMode })}
          />
          {c.comboMode === 'any' ? (
            <>
              <ItemSetPicker label="Items and categories" value={c.set} onChange={(s) => set({ set: s })} catalog={catalog} error={errors.set} />
              <div className="max-w-xs">
                <QtyField label="Quantity (N)" value={c.comboQty} onChange={(comboQty) => set({ comboQty })} error={errors.comboQty} />
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-3">
              {c.slots.map((s, i) => (
                <div key={i} className="rounded-xl border border-line bg-canvas p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex-1">
                      <ItemSetPicker
                        label={`Slot ${i + 1}`}
                        value={s}
                        onChange={(v) => set({ slots: c.slots.map((x, j) => (j === i ? v : x)) })}
                        catalog={catalog}
                      />
                    </div>
                    {c.slots.length > 2 ? (
                      <Button aria-label={`Remove slot ${i + 1}`} onClick={() => set({ slots: c.slots.filter((_, j) => j !== i) })} className="text-sm">
                        Remove
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))}
              <Button onClick={() => set({ slots: [...c.slots, { variantIds: [], categoryIds: [] }] })} className="text-sm self-start">
                + Add slot
              </Button>
              <Err>{errors.slots}</Err>
            </div>
          )}
          <div className="max-w-xs">
            <MoneyInput label="Combo price (RM)" value={c.price} onChange={(price) => set({ price })} externalError={errors.price} />
          </div>
        </>
      ) : null}
      {t === 'different_price' ? (
        <>
          <ItemSetPicker label="Items and categories" value={c.set} onChange={(s) => set({ set: s })} catalog={catalog} error={errors.set} />
          <div className="max-w-xs">
            <MoneyInput label="Price per item (RM)" value={c.price} onChange={(price) => set({ price })} externalError={errors.price} />
          </div>
        </>
      ) : null}
      <OptionalSettings c={c} set={set} errors={errors} />
    </div>
  );
}

// ---- The collapsible card ----------------------------------------------------------------------

export function ConditionCard({
  form,
  index,
  total,
  catalog,
  open,
  errors,
  showErrors,
  onToggle,
  onChange,
  onMove,
  onRemove,
}: {
  form: ConditionForm;
  index: number;
  total: number;
  catalog: CatalogData | null;
  open: boolean;
  errors: CondErrors;
  showErrors: boolean;
  onToggle(): void;
  onChange(next: ConditionForm): void;
  onMove(dir: -1 | 1): void;
  onRemove(): void;
}) {
  const problems = Object.keys(errors).length;
  const input = toConditionInput(form);
  const line = conditionLine(input, problems > 0 ? 'Not finished' : valueText(input));
  const bodyId = `cond-body-${form.key}`;
  return (
    <section aria-label={`Discount condition ${index + 1}`} data-testid="condition-card" className="rounded-2xl border border-line bg-surface">
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
          className="flex min-h-12 flex-1 items-center gap-3 rounded-lg px-2 text-left hover:bg-raised"
        >
          <span aria-hidden="true" className="text-xs text-ink-3">
            {open ? '▾' : '▸'}
          </span>
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-raised text-sm font-bold tabular-nums text-ink">{index + 1}</span>
          <span className="min-w-0">
            <span className="block font-semibold">{TYPE_LABEL[form.type]}</span>
            <span className="block truncate text-sm text-ink-2">{line.split(' | ').slice(1).join(' | ')}</span>
          </span>
          {showErrors && problems > 0 ? (
            <span className="ml-auto rounded-full bg-danger/15 px-2 py-0.5 text-xs font-bold text-danger">
              {problems} to fix
            </span>
          ) : null}
        </button>
        <Button aria-label={`Move condition ${index + 1} up`} disabled={index === 0} onClick={() => onMove(-1)} className="text-sm">
          <span aria-hidden="true">&uarr;</span>
        </Button>
        <Button aria-label={`Move condition ${index + 1} down`} disabled={index === total - 1} onClick={() => onMove(1)} className="text-sm">
          <span aria-hidden="true">&darr;</span>
        </Button>
        <Button aria-label={`Remove condition ${index + 1}`} onClick={onRemove} className="text-sm">
          Remove
        </Button>
      </div>
      {open ? (
        <div id={bodyId} className="border-t border-line-soft px-5 py-4">
          <ConditionBody c={form} set={(p) => onChange({ ...form, ...p })} catalog={catalog} errors={showErrors ? errors : {}} />
        </div>
      ) : null}
    </section>
  );
}

// ---- Type picker -------------------------------------------------------------------------------

const PICKABLE: DiscountType[] = ['bill_discount', 'item_discount', 'bxgy_same', 'bxgy_different', 'bxgy_mixed', 'combo', 'different_price'];

export function TypePicker({ onPick, onCancel }: { onPick(t: DiscountType): void; onCancel(): void }) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="type-title" className="w-full max-w-2xl rounded-2xl border border-line bg-surface p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <h2 id="type-title" className="text-xl font-semibold">
            Add discount condition
          </h2>
          <Button onClick={onCancel} className="text-sm">
            Cancel
          </Button>
        </div>
        <ul className="mt-4 grid grid-cols-2 gap-3">
          {PICKABLE.filter((t) => has('advancedPromotions') || (t !== 'combo' && t !== 'different_price')).map((t, i) => (
            <li key={t}>
              <button
                ref={i === 0 ? first : undefined}
                type="button"
                onClick={() => onPick(t)}
                className="flex h-full min-h-20 w-full flex-col items-start gap-1 rounded-xl border border-line p-4 text-left hover:border-live hover:bg-raised"
              >
                <span className="font-semibold">{TYPE_LABEL[t]}</span>
                <span className="text-sm text-ink-2">{TYPE_HINT[t]}</span>
              </button>
            </li>
          ))}
          <li>
            <button
              type="button"
              disabled
              className="flex h-full min-h-20 w-full flex-col items-start gap-1 rounded-xl border border-dashed border-line p-4 text-left text-ink-3"
            >
              <span className="font-semibold">Payment discount</span>
              <span className="text-sm">Coming later</span>
            </button>
          </li>
        </ul>
      </div>
    </div>
  );
}
