import { useRef, useState } from 'react';
import { formatReceipt } from '../../../domain';
import type { Sale, SaleLine, Settings } from '../../db/schema';
import { receiptInputFromSale } from '../../services/receipt';
import { Button, errorBoxClass } from '../../../ui';
import { Dialog } from '../components/Dialog';
import { printErrorMessage, usePrint, usePrinterConfigured } from '../PrintContext';

export function ReceiptPreview({
  sale,
  lines,
  settings,
  staffName,
  collectAt,
  onDone,
}: {
  sale: Sale;
  lines: SaleLine[];
  settings: Settings;
  staffName: string;
  /** Pickup time, when the sale was paid ahead of collection. */
  collectAt?: string;
  onDone: () => void;
}) {
  const print = usePrint();
  const configured = usePrinterConfigured();
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState<string | null>(null);
  // After one successful print, further taps print a REPRINT (no drawer kick).
  const [printed, setPrinted] = useState(false);
  // Set synchronously, so a double tap before the re-render still prints once.
  const inFlight = useRef(false);

  async function doPrint() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPrinting(true);
    setPrintError(null);
    try {
      await (printed ? print.printSale(sale.id, { reprint: true }) : print.printSale(sale.id));
      setPrinted(true);
    } catch (e) {
      // The dialog stays open and the sale is untouched; the owner can tap Print again.
      setPrintError(printErrorMessage(e));
    } finally {
      inFlight.current = false;
      setPrinting(false);
    }
  }

  const text = formatReceipt(receiptInputFromSale(sale, lines, settings, staffName, false, collectAt), settings.receiptWidth).join(
    '\n',
  );
  return (
    <Dialog title="Receipt" onClose={onDone}>
      <pre
        data-testid="receipt"
        data-paper
        style={{ background: '#fff', color: '#000' }}
        className="mx-auto mb-4 w-fit max-w-full overflow-x-auto rounded-2xl p-5 font-mono text-sm leading-snug shadow-sm"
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
          size="xl"
          className="flex flex-1 flex-col items-center justify-center"
        >
          <span className="text-lg font-semibold">{printing ? 'Printing…' : printed ? 'Printed ✓' : 'Print'}</span>
          {configured !== true && <span className="text-sm">Printer not set up</span>}
          {configured === true && printed && !printing && <span className="text-sm">Tap to print again</span>}
        </Button>
        <Button variant="primary" size="xl" onClick={onDone} className="flex-1">
          Done
        </Button>
      </div>
    </Dialog>
  );
}
