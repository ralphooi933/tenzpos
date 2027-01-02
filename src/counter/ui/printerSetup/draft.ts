import type { CutMode } from '../../../domain';
import { loadPrinterConfig } from '../../printing/config';
import { onComputer } from '../../native/platform';
import type { PrinterConnection, SerialId, SheetSize } from '../../printing/types';

/** The paper sizes this device's print screen is offered. */
export const sheetSizes = (): SheetSize[] => (onComputer() ? ['roll80', 'roll58', 'a4', 'a5', 'letter'] : ['a4', 'a5', 'letter']);
export const defaultSheet = (): SheetSize => (onComputer() ? 'roll80' : 'a4');
import type { Deps } from '../../services/deps';

const META_KEY = 'printerSetupDraft';

export const STEPS = ['connect', 'find', 'test', 'check', 'save'] as const;
export type Step = (typeof STEPS)[number];
export const STEP_NAME: Record<Step, string> = { connect: 'Connection', find: 'Find it', test: 'Test page', check: 'Check', save: 'Save' };

/** Where the owner has got to. Kept on the tablet so the setup can be left and picked up again. */
export interface SetupDraft {
  step: Step;
  kind: PrinterConnection['kind'] | null;
  host: string;
  port: string;
  address: string;
  name: string;
  /** The chosen USB device. */
  usb?: { vendorId: number; productId: number; serialNumber?: string | undefined; vendor?: boolean | undefined } | undefined;
  /** The paper of a printer used through the print screen; A4 (on a computer, the 80 mm roll) until chosen. */
  sheet?: SheetSize | undefined;
  /** The chosen serial port, and its speed. */
  serial?: SerialId | undefined;
  baud?: number | undefined;
  /** Unanswered questions stay absent: the shop's width, a full cut, no drawer. */
  paper?: 32 | 48;
  cut?: CutMode;
  kick?: boolean;
  /** The owner saw a page come out of this printer. */
  tested?: boolean;
}

const EMPTY: SetupDraft = { step: 'connect', kind: null, host: '', port: '9100', address: '', name: '' };

function savedConnection(c: PrinterConnection): Partial<SetupDraft> {
  if (c.kind === 'lan') return { host: c.host, port: String(c.port) };
  if (c.kind === 'bluetooth') return { address: c.address, name: c.name };
  if (c.kind === 'system') return { sheet: c.paper };
  if (c.kind === 'serial') {
    const { kind: _, baudRate, name, ...serial } = c;
    return { serial, baud: baudRate, name };
  }
  const { vendorId, productId, serialNumber, vendor, name } = c;
  return { usb: { vendorId, productId, serialNumber, ...(vendor ? { vendor } : {}) }, name };
}

/** The unfinished setup, else one filled in from the saved printer, else a blank one. */
export async function loadDraft(deps: Deps): Promise<SetupDraft> {
  const kept = (await deps.db.meta.get(META_KEY))?.value as Partial<SetupDraft> | undefined;
  if (kept && STEPS.includes(kept.step as Step)) return { ...EMPTY, ...kept } as SetupDraft;
  const c = await loadPrinterConfig(deps);
  if (!c) return EMPTY;
  return {
    ...EMPTY,
    kind: c.connection.kind,
    tested: true,
    ...savedConnection(c.connection),
    // An office printer has no paper, cut or drawer answers to carry over to a receipt printer.
    ...(c.connection.kind === 'system' ? {} : { ...(c.paperWidth ? { paper: c.paperWidth } : {}), cut: c.cut, kick: c.kickDrawer }),
  };
}

export async function saveDraft(deps: Deps, draft: SetupDraft): Promise<void> {
  await deps.db.meta.put({ key: META_KEY, value: draft });
}

export async function clearDraft(deps: Deps): Promise<void> {
  await deps.db.meta.delete(META_KEY);
}
