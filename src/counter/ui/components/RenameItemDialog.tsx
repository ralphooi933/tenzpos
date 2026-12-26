import { useState } from 'react';
import type { Item, Staff } from '../../db/schema';
import { ITEM_NAME_MAX } from '../../services/catalogItem';
import { ValidationError } from '../../services/errors';
import { renameItem } from '../../services/itemRename';
import { useDeps } from '../DepsContext';
import { Button, inputClass, errorBoxClass } from '../../../ui';
import { Dialog } from './Dialog';

/** The owner's "Rename item" form: one text box with the current name. */
export function RenameItemDialog({
  item,
  approvedBy,
  onDone,
  onCancel,
}: {
  item: Item;
  /** The owner who approved the rename: the signed-in owner, or the one whose PIN was entered. */
  approvedBy: Staff;
  onDone: () => void;
  onCancel: () => void;
}) {
  const deps = useDeps();
  const [name, setName] = useState(item.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await renameItem(deps, { itemId: item.id, name, approvedBy: approvedBy.id });
      onDone();
    } catch (e) {
      setError(e instanceof ValidationError ? e.message : 'Something went wrong — please try again');
      setBusy(false);
    }
  }

  return (
    <Dialog title="Rename item" onClose={busy ? undefined : onCancel}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="block">
          <span className="mb-1 block text-lg font-semibold">Name</span>
          <input
            type="text"
            autoFocus
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            disabled={busy}
            className={`${inputClass} w-full px-4 text-lg`}
          />
        </label>
        <p className="mt-1 text-sm text-ink-3">Up to {ITEM_NAME_MAX} characters</p>
        {error && (
          <p role="alert" className={`mt-4 text-lg font-medium ${errorBoxClass}`}>
            {error}
          </p>
        )}
        <div className="mt-5 flex gap-3">
          <Button type="button" variant="secondary" size="lg" disabled={busy} onClick={onCancel} className="flex-1 text-xl">
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="lg" disabled={busy} className="flex-1 text-xl">
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
