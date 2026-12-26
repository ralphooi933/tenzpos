import { useRef, useState } from 'react';
import { formatOrderSlip } from '../../../domain';
import type { Preorder, Settings } from '../../db/schema';
import { orderSlipInput } from '../../services/receipt';
import { printErrorMessage, usePrint, usePrinterConfigured } from '../PrintContext';
import { Button, errorBoxClass } from '../../../ui';
import { Dialog } from './Dialog';

/** Shows the order slip of a pre-order just taken, with a Print button. The slip never opens the drawer. */
export function OrderSlipDialog({
  order,
  settings,
  staffName,
  onDone,
}: {
  order: Preorder;
  settings: Settings;
  staffName: string;
  onDone: () => void;
}) {
  const print = usePrint();
  const configured = usePrinterConfigured();
  const [printing, setPrinting] = useState(false);
  const [printed, setPrinted] = useState(false);
  const [printError, setPrintError] = useState<string | null>(null);
  const inFlight = useRef(false);

  async function doPrint() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPrinting(true);
    setPrintError(null);
    try {
      await print.printOrderSlip(order.id);
      setPrinted(true);
    } catch (e) {
      setPrintError(printErrorMessage(e));
    } finally {
      inFlight.current = false;
      setPrinting(false);
    }
  }

  const text = formatOrderSlip(orderSlipInput(order, settings, staffName), settings.receiptWidth).join('\n');
  return (
    <Dialog title="Order slip" onClose={onDone}>
      <p className="mb-3 text-lg text-ink-2">Order saved. Give the customer this slip.</p>
      <pre
        data-testid="order-slip"
        className="mx-auto mb-4 w-fit max-w-full overflow-x-auto rounded-xl bg-sunk p-4 font-mono text-sm leading-snug text-ink ring-1 ring-line"
      >
        {text}
      </pre>
      {printError && (
        <p role="alert" className={`mb-3 text-lg font-medium ${errorBoxClass}`}>
          {printError}
        </p>
      )}
      <div className="flex gap-3">
        <Button
          disabled={configured !== true || printing}
          onClick={() => void doPrint()}
          size="lg"
          className="flex flex-1 flex-col items-center justify-center"
        >
          <span className="text-lg font-semibold">{printing ? 'Printing…' : printed ? 'Printed ✓' : 'Print'}</span>
          {configured !== true && <span className="text-sm">Printer not set up</span>}
        </Button>
        <Button variant="primary" size="lg" onClick={onDone} className="flex-1 text-xl">
          Done
        </Button>
      </div>
    </Dialog>
  );
}
