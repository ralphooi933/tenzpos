import { useState } from 'react';
import { Button, inputClass } from '../../../ui';
import { Dialog } from './Dialog';

/** Enter or remove the voucher code. Validation happens in the cart pricing, as before. */
export function VoucherDialog({
  code,
  onApply,
  onRemove,
  onClose,
}: {
  code: string | null;
  onApply: (code: string) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  return (
    <Dialog title="Voucher" onClose={onClose}>
      {code === null ? (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim() === '') return;
            onApply(text);
          }}
        >
          <input
            type="text"
            autoFocus
            aria-label="Voucher code"
            placeholder="Voucher code"
            value={text}
            onChange={(e) => setText(e.target.value)}
            className={`${inputClass} min-w-0 flex-1 text-base uppercase`}
          />
          <Button type="submit" disabled={text.trim() === ''} className="min-h-12 text-base font-semibold">
            Apply
          </Button>
        </form>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <span className="text-base text-ink">
            Voucher <strong className="text-live">{code.toUpperCase()}</strong>
          </span>
          <Button onClick={onRemove} className="min-h-12 text-base font-semibold">
            Remove voucher
          </Button>
        </div>
      )}
    </Dialog>
  );
}
