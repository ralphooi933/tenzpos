import { Button, Icon } from '../../../ui';
import { Dialog } from './Dialog';

/** Options for one cart line: quantity, discount and remove. Opened by tapping the row. */
export function CartLineSheet({
  name,
  qty,
  editable,
  onQty,
  onDiscount,
  onRemove,
  onClose,
  note,
  onNote,
}: {
  name: string;
  qty: number;
  /** False when the item no longer exists: only Remove is offered. */
  editable: boolean;
  onQty: (qty: number) => void;
  onDiscount: () => void;
  onRemove: () => void;
  onClose: () => void;
  /** A remark for the kitchen; offered only when both are given. */
  note?: string | undefined;
  onNote?: ((note: string) => void) | undefined;
}) {
  return (
    <Dialog title={name} onClose={onClose}>
      <div className="flex flex-col gap-3">
        {editable && (
          <div className="flex items-center justify-between overflow-hidden rounded-xl border border-line">
            <button
              type="button"
              aria-label={`Fewer ${name}`}
              disabled={qty <= 1}
              onClick={() => onQty(qty - 1)}
              className="flex min-h-12 min-w-14 items-center justify-center text-ink-2 hover:bg-surface active:bg-raised disabled:opacity-40"
            >
              <Icon name="minus" className="h-5 w-5" />
            </button>
            <span className="text-lg font-bold tabular-nums text-ink" aria-label="Quantity">
              {qty}
            </span>
            <button
              type="button"
              aria-label={`More ${name}`}
              onClick={() => onQty(qty + 1)}
              className="flex min-h-12 min-w-14 items-center justify-center text-ink-2 hover:bg-surface active:bg-raised"
            >
              <Icon name="plus" className="h-5 w-5" />
            </button>
          </div>
        )}
        {editable && onNote && (
          <label className="text-base font-semibold text-ink">
            Remark for the kitchen
            <input
              value={note ?? ''}
              maxLength={200}
              onChange={(e) => onNote(e.target.value)}
              placeholder="e.g. less sugar"
              className="mt-1 block min-h-12 w-full rounded-xl border border-line bg-surface px-3 text-lg"
            />
          </label>
        )}
        {editable && (
          <Button onClick={onDiscount} className="min-h-12 text-base font-semibold">
            Discount
          </Button>
        )}
        <Button variant="danger" onClick={onRemove} className="min-h-12 text-base font-semibold">
          Remove
        </Button>
      </div>
    </Dialog>
  );
}
