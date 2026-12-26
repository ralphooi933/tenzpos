import { useState } from 'react';
import { buyerFormatProblem, cleanBuyer, emptyBuyer, type BuyerDetails } from '../../../domain/einvoice';
import { BuyerFields } from '../../../shared/BuyerFields';
import { Button, errorBoxClass } from '../../../ui';
import { Dialog } from './Dialog';

/** The optional "customer wants an e-invoice" step at payment. Works offline: the details travel with the sale. */
export function BuyerDialog({
  initial,
  onSave,
  onRemove,
  onCancel,
}: {
  initial: BuyerDetails | null;
  onSave: (b: BuyerDetails) => void;
  onRemove: () => void;
  onCancel: () => void;
}) {
  const [buyer, setBuyer] = useState<BuyerDetails>(initial ?? emptyBuyer());
  const [error, setError] = useState<string | null>(null);

  function save() {
    const b = cleanBuyer(buyer);
    if (b.name === '') return setError('Enter the buyer name');
    if (b.tin === '' && b.idNo === '') return setError('Enter the TIN or an ID number');
    const problem = buyerFormatProblem(b);
    if (problem) return setError(problem);
    onSave(b);
  }

  return (
    <Dialog title="E-invoice details" size="lg" onClose={onCancel}>
      <p className="mb-3 text-base text-ink-2">
        Used only for this sale&apos;s e-invoice. Anything missing can be added in the back office before the month is exported.
      </p>
      <BuyerFields value={buyer} onChange={setBuyer} />
      <p role="alert" className={`mt-3 min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
        {error}
      </p>
      <div className="mt-2 flex gap-3">
        {initial && (
          <Button size="lg" onClick={onRemove} className="text-lg font-semibold">
            Remove
          </Button>
        )}
        <Button variant="primary" size="lg" onClick={save} className="flex-1 text-xl">
          Save
        </Button>
      </div>
    </Dialog>
  );
}
