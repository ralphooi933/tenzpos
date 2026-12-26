// The one place the setup guide meets printer set-up: it only opens the counter's guided printer screen.
import type { Staff } from '../counter/db/schema';
import { PrinterSetup } from '../counter/ui/printerSetup';

/** `staff` is the person whose PIN opened it, so the screen's own permission checks apply to them. */
export function PrinterStep({ staff, onClose }: { staff: Staff; onClose: () => void }) {
  return (
    <main className="h-dvh overflow-y-auto bg-canvas p-6 text-ink">
      <div className="mx-auto max-w-3xl">
        <PrinterSetup staff={staff} onClose={onClose} />
      </div>
    </main>
  );
}
