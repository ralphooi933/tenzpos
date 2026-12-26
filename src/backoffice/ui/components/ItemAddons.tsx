import { ADDON_NAME_MAX } from '../../services/catalog';
import { Button } from '../../../ui';
import { Field, inputClass } from './Field';
import { MoneyInput } from './MoneyInput';
import { nextKey, type AddonRow, type ItemErrors } from './itemForm';

export function AddonFields({ addons, errors, shown, onChange }: {
  addons: AddonRow[];
  errors: ItemErrors;
  shown: (message: string | null) => string | null;
  onChange: (addons: AddonRow[]) => void;
}) {
  const patch = (a: AddonRow) => onChange(addons.map((x) => (x.key === a.key ? a : x)));
  return (
    <section className="flex flex-col gap-2" aria-label="Add-ons">
      <h3 className="font-semibold">Add-ons (optional)</h3>
      <p className="text-sm text-ink-2">Extras the customer can add, like Milk +RM1.00.</p>
      {addons.map((a, i) => (
        <div key={a.key} className="grid grid-cols-[1fr_8rem_auto] items-start gap-2">
          <Field label={`Add-on ${i + 1} name`} error={shown(errors.addonNames[i] ?? null)}>
            <input
              className={inputClass}
              maxLength={ADDON_NAME_MAX}
              value={a.name}
              onChange={(e) => patch({ ...a, name: e.target.value })}
            />
          </Field>
          <MoneyInput label={`Add-on ${i + 1} price`} value={a.price} onChange={(price) => patch({ ...a, price })} />
          <Button
            aria-label={`Remove add-on ${i + 1}`}
            className="mt-6"
            onClick={() => onChange(addons.filter((x) => x.key !== a.key))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button className="self-start" onClick={() => onChange([...addons, { key: nextKey(), name: '', price: 0 }])}>
        + Add add-on
      </Button>
    </section>
  );
}
