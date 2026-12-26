// Choosing a receipt printer on a computer, in the browser's own list. Used by the guided setup and the printer settings.
import { Button, inputClass } from '../../../ui';

export const BAUD_RATES = [9600, 19200, 38400, 57600, 115200];

export function ComputerPrinter({ kind, chosen, baudRate, busy, onChoose, onBaud }: {
  kind: 'usb' | 'serial';
  /** The name of the printer chosen already. */
  chosen: string | null;
  baudRate: number;
  busy: boolean;
  onChoose: () => void;
  onBaud: (rate: number) => void;
}) {
  return (
    <div className="space-y-3">
      <p className="text-lg text-ink-2">
        {kind === 'usb'
          ? 'Plug the printer into this computer and switch it on. Then tap the button, pick the printer in the browser’s list and click Connect.'
          : 'Switch the printer on. For Bluetooth, pair it in the computer’s own Bluetooth settings first. Then tap the button and pick its port in the browser’s list.'}
      </p>
      <Button disabled={busy} onClick={onChoose} className="text-lg font-semibold">
        {kind === 'usb' ? 'Choose your USB printer' : 'Choose the port'}
      </Button>
      {chosen && <p className="text-lg font-semibold">Chosen: {chosen}</p>}
      {kind === 'serial' && (
        <label className="block text-lg font-semibold">
          Speed (try 9600 first)
          <select value={baudRate} onChange={(e) => onBaud(Number(e.target.value))} className={`${inputClass} mt-1 w-full text-lg font-normal`}>
            {BAUD_RATES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === 'usb' && (
        <p className="text-base text-ink-2">
          On Windows the computer often keeps a USB printer for its own driver. If the test page fails, go back and choose “Print
          through this computer”.
        </p>
      )}
    </div>
  );
}
