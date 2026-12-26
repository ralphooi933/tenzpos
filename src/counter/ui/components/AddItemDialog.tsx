import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Sen } from '../../../domain';
import type { Item, Staff } from '../../db/schema';
import { addItem, ITEM_NAME_MAX } from '../../services/catalogItem';
import { NoOpenShiftError, ValidationError } from '../../services/errors';
import { useDeps } from '../DepsContext';
import { Button, inputClass, errorBoxClass } from '../../../ui';
import { Dialog } from './Dialog';
import { NumberPad } from './NumberPad';

function errorMessage(e: unknown): string {
  if (e instanceof NoOpenShiftError) return 'Open a shift first';
  if (e instanceof ValidationError) return e.message;
  return 'Something went wrong — please try again';
}

/** The owner's "Add item" form: name, category, price and optional opening stock. */
export function AddItemDialog({
  staff,
  approvedBy,
  onAdded,
  onCancel,
}: {
  staff: Staff;
  /** The owner who approved adding the item: the signed-in owner, or the one whose PIN was entered. */
  approvedBy: Staff;
  onAdded: (item: Item) => void;
  onCancel: () => void;
}) {
  const deps = useDeps();
  const categories = useLiveQuery(async () => (await deps.db.categories.toArray()).filter((c) => c.active).sort((a, b) => a.sortOrder - b.sortOrder), [deps]);
  // One set of ids per dialog open, so a double tap or a retry cannot create the item twice.
  const [ids] = useState(() => ({ itemId: deps.newId(), variantId: deps.newId(), requestId: deps.newId() }));
  const [name, setName] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [price, setPrice] = useState<Sen>(0);
  const [stock, setStock] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    const trimmed = name.trim();
    const qtyText = stock.trim();
    if (trimmed === '') return setError('Enter a name');
    if (trimmed.length > ITEM_NAME_MAX) return setError(`Name can be at most ${ITEM_NAME_MAX} characters`);
    if (categoryId === '') return setError('Pick a category');
    if (price < 1) return setError('Enter a price');
    if (qtyText !== '' && !/^\d+$/.test(qtyText)) return setError('Opening stock must be a whole number');
    setBusy(true);
    try {
      const { item } = await addItem(deps, {
        ...ids,
        staffId: staff.id,
        approvedBy: approvedBy.id,
        name: trimmed,
        categoryId,
        priceSen: price,
        openingStock: qtyText === '' ? 0 : Number(qtyText),
      });
      onAdded(item);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <Dialog title="Add item" onClose={busy ? undefined : onCancel} size="lg">
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="space-y-4">
          <label className="block">
            <span className="mb-1 block text-lg font-semibold">Name</span>
            <input
              type="text"
              value={name}
              maxLength={ITEM_NAME_MAX}
              onChange={(e) => setName(e.target.value)}
              disabled={busy}
              className={`${inputClass} w-full px-4 text-lg`}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-lg font-semibold">Category</span>
            <select
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
              disabled={busy}
              className={`${inputClass} w-full px-4 text-lg`}
            >
              <option value="">Pick a category</option>
              {(categories ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-lg font-semibold">Opening stock (optional)</span>
            <input
              type="text"
              inputMode="numeric"
              value={stock}
              onChange={(e) => setStock(e.target.value)}
              disabled={busy}
              placeholder="0"
              className={`${inputClass} w-full px-4 text-lg tabular-nums`}
            />
          </label>
        </div>
        <div>
          <p className="mb-1 text-lg font-semibold">Price</p>
          <div className="flex justify-center">
            <NumberPad value={price} onChange={setPrice} disabled={busy} />
          </div>
        </div>
      </div>
      {error && (
        <p role="alert" className={`mt-4 text-lg font-medium ${errorBoxClass}`}>
          {error}
        </p>
      )}
      <Button variant="primary" size="lg" disabled={busy} onClick={save} className="mt-5 w-full text-xl">
        Save item
      </Button>
    </Dialog>
  );
}
