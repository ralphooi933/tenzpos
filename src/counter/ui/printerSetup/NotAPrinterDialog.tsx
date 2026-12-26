import { OwnerPinDialog } from '../components/OwnerPinDialog';

/** A USB device that does not say it is a printer is written to only when the owner says, knowing what it is. */
export function NotAPrinterDialog({ name, onYes, onCancel }: { name: string; onYes: () => void; onCancel: () => void }) {
  return (
    <OwnerPinDialog
      title={`Is "${name}" your receipt printer?`}
      note="It does not say it is a printer. Some cheap receipt printers do not. TenzPOS will send your receipts to it, so choose it only if it is the printer you plugged in yourself. The owner enters their PIN to say yes."
      onVerified={() => onYes()}
      onCancel={onCancel}
    />
  );
}
