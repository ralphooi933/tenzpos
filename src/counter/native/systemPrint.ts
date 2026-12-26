// The system's print screen: Android's, through the local SystemPrint plugin (android/.../SystemPrintPlugin.java), or on a
// computer the browser's print window (webPrint.ts).
import { PrinterError, errorInfo, type SheetSize } from '../printing/types';
import { isNative, onComputer } from './platform';
import { printInBrowser } from './webPrint';

export interface SystemPrintJob {
  html: string;
  /** Shown in the print screen and used as the file name for "Save as PDF". */
  name: string;
  paper: SheetSize;
}

interface SystemPrintPlugin {
  printHtml(o: SystemPrintJob): Promise<void>;
  printPage(o: { name: string; paper: SheetSize }): Promise<void>;
}

let registered: SystemPrintPlugin | null = null;
/** Wrapped: a plugin proxy returned straight from a promise would be taken for one. */
async function plugin(): Promise<{ print: SystemPrintPlugin }> {
  const { registerPlugin } = await import('@capacitor/core');
  registered ??= registerPlugin<SystemPrintPlugin>('SystemPrint');
  return { print: registered };
}

/** Opens the print screen for a slip page; resolves when that screen is closed. */
export async function printSystemPage(job: SystemPrintJob): Promise<void> {
  if (onComputer()) return printInBrowser(job);
  if (!isNative()) throw new PrinterError('unsupported');
  try {
    await (await plugin()).print.printHtml(job);
  } catch (e) {
    throw new PrinterError('write_failed', false, errorInfo(e).message);
  }
}

/** Android's WebView ignores window.print(), so in the app it goes to the print screen. A browser keeps its own. */
export function installNativePrint(): void {
  if (!isNative()) return;
  window.print = () => {
    void plugin()
      .then((p) => p.print.printPage({ name: document.title || 'TenzPOS', paper: 'a4' }))
      .catch((e: unknown) => console.warn('could not print', e));
  };
}
