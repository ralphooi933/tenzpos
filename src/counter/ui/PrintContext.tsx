import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { onDevice } from '../../shared/mode';
import { onComputer } from '../native/platform';
import type { PrintService } from '../printing/service';
import { PrinterError, type PrinterErrorCode } from '../printing/types';

/** Used when no print service is provided (the browser, tests): every print says the printer is not set up. */
const notSetUp = async (): Promise<never> => {
  throw new PrinterError('not_configured');
};
const fallback: PrintService = {
  isConfigured: async () => false,
  printSale: notSetUp,
  printLast: notSetUp,
  printTest: notSetUp,
  printSetupTest: notSetUp,
  openDrawer: notSetUp,
  printOrderSlip: notSetUp,
  printBill: notSetUp,
  printDeposit: notSetUp,
  printKitchen: notSetUp,
};

const PrintContext = createContext<PrintService>(fallback);

export function PrintProvider({ service, children }: { service: PrintService; children: ReactNode }) {
  return <PrintContext.Provider value={service}>{children}</PrintContext.Provider>;
}

export function usePrint(): PrintService {
  return useContext(PrintContext);
}

/** Whether a printer is set up; null until that is known. */
export function usePrinterConfigured(): boolean | null {
  const print = usePrint();
  const [configured, setConfigured] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    print.isConfigured().then(
      (v) => {
        if (live) setConfigured(v);
      },
      () => {
        if (live) setConfigured(false);
      },
    );
    return () => {
      live = false;
    };
  }, [print]);
  return configured;
}

const MESSAGES: Record<PrinterErrorCode, string> = {
  not_configured: 'Printer not set up. Set it up in Sync settings.',
  unreachable: 'Cannot reach the printer. Check it is on and on the same Wi-Fi or cable.',
  timeout: 'The printer did not respond. Check it is on and has paper.',
  write_failed: 'The printer stopped taking data. Check the paper and cover, then try again.',
  bluetooth_off: 'Turn Bluetooth on.',
  permission_denied: 'The app is not allowed to use the printer. Allow Nearby devices (Bluetooth) or the USB device, then try again.',
  no_drawer: 'A cash drawer cannot be opened through an office or home printer.',
  held_by_system: 'The computer is keeping this printer for its own driver. Choose "Print through this computer" in the printer settings.',
  unsupported: 'Printing works in the tablet app only.',
};

/** Where the words for a computer differ. */
const ON_COMPUTER: Partial<Record<PrinterErrorCode, string>> = {
  unreachable: 'Cannot reach the printer. Check it is on and plugged into this computer, then choose it again in the printer settings.',
  permission_denied: 'The browser is not allowed to use the printer. Choose it again in the printer settings.',
  unsupported: 'This browser cannot print to that printer. Choose another way in the printer settings.',
};

/** Plain English for a failed print. A partial print says so, since the receipt may be half out. */
export function printErrorMessage(e: unknown): string {
  if (!(e instanceof PrinterError)) return 'Printing failed. Try again.';
  const base =
    e.code === 'not_configured' && onDevice()
      ? 'Printer not set up yet. Open Settings and set up the printer.'
      : ((onComputer() ? ON_COMPUTER[e.code] : undefined) ?? MESSAGES[e.code]);
  return e.partial ? `${base} The receipt may have partly printed.` : base;
}
