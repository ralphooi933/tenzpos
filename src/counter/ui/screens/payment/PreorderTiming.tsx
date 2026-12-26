import { Chip } from '../../../../ui';
import type { CollectDetails } from '../../components/CollectDialog';
import { shortWhen } from '../../pickupFormat';

/** A cart for later: who collects when, and whether it is paid now or at collection. */
export function PreorderTiming({
  preorder,
  later,
  onLater,
  hasDiscount,
  pending,
}: {
  preorder: CollectDetails;
  later: boolean;
  onLater: (later: boolean) => void;
  hasDiscount: boolean;
  pending: boolean;
}) {
  return (
    <div className="mb-4">
      <p className="mb-3 rounded-2xl bg-preorder/15 p-4 text-lg text-preorder-ink">
        Collect <b>{shortWhen(preorder.pickupAt)}</b> · <b>{preorder.customerName}</b>
        {preorder.phone && ` · ${preorder.phone}`}
      </p>
      <div role="group" aria-label="When to pay" className="grid grid-cols-2 gap-3">
        {[
          { later: false, label: 'Pay now' },
          { later: true, label: 'Pay at collection' },
        ].map((o) => (
          <Chip
            key={o.label}
            selected={later === o.later}
            disabled={pending || (o.later && hasDiscount)}
            onClick={() => onLater(o.later)}
            className="min-h-14 text-lg font-semibold disabled:opacity-40"
          >
            {o.label}
          </Chip>
        ))}
      </div>
      {hasDiscount && (
        <p className="mt-2 text-base text-ink-3">Discounts and vouchers are added when the customer pays, so this sale is paid now.</p>
      )}
    </div>
  );
}
