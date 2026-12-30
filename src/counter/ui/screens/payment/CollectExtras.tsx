import { useState } from 'react';
import type { ManualDiscount, PricingError } from '../../../../domain';
import { Button, inputClass, errorBoxClass } from '../../../../ui';
import { describeManual, ManualDiscountDialog } from '../../components/ManualDiscountDialog';
import { pricingErrorMessage } from '../../useCart';
import { has } from '../../../../shared/mode';

/** Collect & pay: a voucher or a manual discount may be added now (not at key-in). */
export function CollectExtras({
  voucher,
  onVoucher,
  discount,
  onDiscount,
  errors,
  pending,
}: {
  voucher: string | null;
  onVoucher: (code: string | null) => void;
  discount: ManualDiscount | null;
  /** May ask a manager first; calls back once the discount is allowed. */
  onDiscount: (d: ManualDiscount | null) => void;
  errors: PricingError[];
  pending: boolean;
}) {
  const [voucherText, setVoucherText] = useState('');
  const [discountOpen, setDiscountOpen] = useState(false);
  return (
    <>
      <div className="mb-4">
        {!has('vouchers') && voucher === null ? null : voucher === null ? (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (voucherText.trim() === '') return;
              onVoucher(voucherText.trim());
              setVoucherText('');
            }}
          >
            <input
              type="text"
              aria-label="Voucher code"
              placeholder="Voucher code"
              value={voucherText}
              disabled={pending}
              onChange={(e) => setVoucherText(e.target.value)}
              className={`${inputClass} min-w-0 flex-1 text-lg uppercase`}
            />
            <Button type="submit" disabled={voucherText.trim() === '' || pending} className="text-lg font-semibold">
              Apply
            </Button>
          </form>
        ) : (
          <div className="flex items-center justify-between">
            <span className="text-lg text-ink">
              Voucher <strong>{voucher.toUpperCase()}</strong>
            </span>
            <Button variant="ghost" disabled={pending} onClick={() => onVoucher(null)} className="text-base font-semibold">
              Remove voucher
            </Button>
          </div>
        )}
        <div className="mt-2 flex items-center">
          <Button disabled={pending} onClick={() => setDiscountOpen(true)} className="text-base font-semibold">
            Discount sale
          </Button>
          {discount && <span className="ml-2 truncate text-sm text-ink-3">{describeManual(discount)}</span>}
        </div>
        {errors.map((e) => (
          <p key={e.code} role="alert" className={`mt-1 text-base font-medium ${errorBoxClass}`}>
            {pricingErrorMessage(e)}
          </p>
        ))}
      </div>
      {discountOpen && (
        <ManualDiscountDialog
          title="Discount sale"
          initial={discount}
          onCancel={() => setDiscountOpen(false)}
          onSave={(d) => {
            onDiscount(d);
            setDiscountOpen(false);
          }}
        />
      )}
    </>
  );
}
