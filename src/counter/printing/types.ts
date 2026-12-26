import type { CutMode } from '../../domain';

/** The paper of a printer used through the system's print screen. The two rolls are offered on a computer only. */
export type SheetSize = 'a4' | 'a5' | 'letter' | 'roll80' | 'roll58';
export const SHEET_SIZES: Record<SheetSize, string> = {
  a4: 'A4',
  a5: 'A5',
  letter: 'Letter',
  roll80: '80 mm receipt roll',
  roll58: '58 mm receipt roll',
};

/** A serial port as the browser describes it (Web Serial gives no name and no fixed address). */
export interface SerialId {
  usbVendorId?: number;
  usbProductId?: number;
  bluetoothServiceClassId?: string;
}

export type PrinterConnection =
  | { kind: 'lan'; host: string; port: number }
  | { kind: 'bluetooth'; address: string; name: string }
  | { kind: 'usb'; vendorId: number; productId: number; serialNumber?: string; vendor?: boolean; name: string }
  /** A receipt printer on a serial (or paired Bluetooth) port of a computer, through the browser. */
  | ({ kind: 'serial'; baudRate: number; name: string } & SerialId)
  /** The system's own print screen (Android, or the browser's), for any printer. No cutter and no cash drawer. */
  | { kind: 'system'; paper: SheetSize };

export interface PrinterConfig {
  connection: PrinterConnection;
  cut: CutMode;
  kickDrawer: boolean;
  /** The paper this printer takes, when it was set on this tablet; absent: the shop's receipt width. */
  paperWidth?: 32 | 48;
}

export type PrinterErrorCode =
  | 'not_configured'
  | 'unreachable'
  | 'timeout'
  | 'write_failed'
  | 'bluetooth_off'
  | 'permission_denied'
  | 'no_drawer'
  /** A computer's own printer driver holds the USB printer, so the browser cannot. */
  | 'held_by_system'
  | 'unsupported';

export class PrinterError extends Error {
  override name = 'PrinterError';
  readonly code: PrinterErrorCode;
  /** True when some bytes had already reached the printer before the failure. */
  readonly partial: boolean;
  constructor(code: PrinterErrorCode, partial = false, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.partial = partial;
  }
}

export interface PrinterTransport {
  /**
   * Anything that may wait on the user (the Bluetooth permission prompt). Called before the job's
   * time limit starts, so a slow answer never counts against it.
   */
  prepare?(): Promise<void>;
  /**
   * Writes `bytes`, then, only if all of them were written, `tail` as a separate write on the same
   * connection (the cash drawer kick: it must never fire for a receipt that did not print).
   */
  send(bytes: Uint8Array, tail?: Uint8Array): Promise<void>;
  /** Drops whatever connection a stuck `send` left open. Safe to call at any time. */
  close?(): Promise<void>;
}

/** The error text and `code` of whatever a native plugin rejected with. */
export function errorInfo(e: unknown): { code: string; message: string } {
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    return { code: typeof code === 'string' ? code : '', message: e.message };
  }
  if (typeof e === 'object' && e !== null) {
    const o = e as { code?: unknown; message?: unknown };
    return { code: typeof o.code === 'string' ? o.code : '', message: typeof o.message === 'string' ? o.message : '' };
  }
  return { code: '', message: String(e) };
}
