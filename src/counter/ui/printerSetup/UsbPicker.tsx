import { useState } from 'react';
import { Button, errorBoxClass } from '../../../ui';
import type { UsbDeviceInfo } from '../../native/printers';
import { NotAPrinterDialog } from './NotAPrinterDialog';

export const usbName = (d: UsbDeviceInfo): string =>
  [d.manufacturer, d.name].filter(Boolean).join(' ') || `USB device ${d.vendorId}:${d.productId}`;

interface Chosen {
  vendorId: number;
  productId: number;
}

/**
 * Finding a USB printer: plug in, find, pick, read what Android is about to ask, then allow. Used by the guided setup and
 * the printer settings.
 */
export function UsbPicker({ devices, chosen, busy, onFind, onAllow }: {
  devices: UsbDeviceInfo[] | null;
  chosen: Chosen | undefined;
  busy: boolean;
  onFind: () => void;
  onAllow: (d: UsbDeviceInfo) => void;
}) {
  const [picked, setPicked] = useState<UsbDeviceInfo | null>(null);
  const [asking, setAsking] = useState(false);
  const same = (a: Chosen | null | undefined, b: Chosen) => a?.vendorId === b.vendorId && a.productId === b.productId;
  return (
    <div className="space-y-3">
      <p className="text-lg text-ink-2">
        Plug the printer into the tablet with a USB cable (you may need an OTG adapter), and switch the printer on.
      </p>
      <Button
        disabled={busy}
        onClick={() => {
          setPicked(null);
          onFind();
        }}
        className="text-lg font-semibold"
      >
        Find USB printers
      </Button>
      {devices?.length === 0 && (
        <p role="alert" className={`text-lg ${errorBoxClass}`}>
          Nothing found. Check the cable and the adapter and that the printer is on, then tap again.
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        {(devices ?? []).map((d, i) => (
          <button
            key={`${d.vendorId}:${d.productId}:${i}`}
            type="button"
            aria-pressed={same(picked ?? chosen, d)}
            onClick={() => setPicked(d)}
            className={`flex min-h-16 flex-1 basis-56 flex-col items-center gap-1 rounded-2xl p-4 text-center ring-2 ${same(picked ?? chosen, d) ? 'bg-surface ring-ink' : 'ring-ink/15'}`}
          >
            <span className="text-lg font-bold">{usbName(d)}</span>
            <span className="text-base text-ink-2">{d.printer ? 'Says it is a printer' : 'May not be a printer'}</span>
          </button>
        ))}
      </div>
      {picked && (
        <div className="space-y-2">
          <p className="text-lg">
            Next, Android asks whether TenzPOS may use this USB device. Tap <strong>OK</strong>. If it offers to always open
            TenzPOS for this device, tick that, so it does not ask again after the cable is unplugged.
          </p>
          <Button variant="primary" disabled={busy} onClick={() => (picked.printer ? onAllow(picked) : setAsking(true))} className="text-lg font-semibold">
            Allow and use this printer
          </Button>
        </div>
      )}
      {picked && asking && (
        <NotAPrinterDialog
          name={usbName(picked)}
          onCancel={() => setAsking(false)}
          onYes={() => {
            setAsking(false);
            onAllow(picked);
          }}
        />
      )}
    </div>
  );
}
