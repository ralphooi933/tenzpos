import type { ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { formatRM, type PaymentType, type Sen } from '../../../domain';
import { Button, errorBoxClass, inputClass } from '../../../ui';
import { qrImageFor } from '../../services/eventQr';
import { useDeps } from '../DepsContext';

/** The seller's own payment QR, big, for the customer to scan. "Paid" is the seller's word: nothing checks the money. */
export function EventQrPay({
  type,
  amount,
  reference,
  onReference,
  busy,
  error,
  notice,
  onPaid,
  onBack,
}: {
  type: PaymentType;
  amount: Sen;
  reference: string;
  onReference: (v: string) => void;
  busy: boolean;
  error: string | null;
  /** Shown instead of "Paid" when the price has changed since this amount was shown. */
  notice?: ReactNode;
  onPaid: () => void;
  onBack: () => void;
}) {
  const deps = useDeps();
  const image = useLiveQuery(() => qrImageFor(deps, type), [deps, type.id, type.qrImageUrl]);
  const missingRef = type.needsReference && reference.trim() === '';
  return (
    <div role="dialog" aria-modal="true" aria-label={`Pay by ${type.name} QR`} className="fixed inset-0 z-[60] flex flex-wrap items-center justify-center gap-8 overflow-y-auto bg-canvas p-6">
      <div className="flex flex-col items-center gap-3">
        <p className="text-2xl font-bold text-ink">Scan to pay with {type.name}</p>
        {image ? (
          <img src={image} alt={`${type.name} payment QR`} className="max-h-[70vh] w-[min(70vh,90vw)] rounded-2xl object-contain p-4" style={{ background: '#fff' }} />
        ) : image === null ? (
          <p className="max-w-sm text-center text-xl text-ink-2">The QR picture is not on this tablet yet. Connect to the internet once, or show your own QR.</p>
        ) : null}
      </div>
      <div className="flex w-full max-w-sm flex-col gap-4">
        <p data-testid="qr-amount" className="text-6xl font-bold tabular-nums text-ink">
          {formatRM(amount)}
        </p>
        <p className="text-lg text-ink-2">
          Check that the money has arrived in your own bank or e-wallet app, then tap Paid. TenzPOS does not check that the money arrived.
        </p>
        <input
          aria-label={type.needsReference ? 'Reference' : 'Reference (optional)'}
          placeholder={type.needsReference ? 'Reference (required)' : 'Reference (optional)'}
          maxLength={60}
          value={reference}
          disabled={busy}
          onChange={(e) => onReference(e.target.value)}
          className={`${inputClass} min-h-14 w-full text-lg`}
        />
        <p role="alert" className={`min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
          {error}
        </p>
        {notice || (
          <Button variant="primary" size="xl" disabled={busy || missingRef} onClick={onPaid} className="min-h-20 text-3xl font-bold">
            Paid
          </Button>
        )}
        <Button size="lg" disabled={busy} onClick={onBack} className="text-lg font-semibold">
          Back: pay another way
        </Button>
      </div>
    </div>
  );
}
