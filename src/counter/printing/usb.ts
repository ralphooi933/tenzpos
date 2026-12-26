import { withTimeout } from './timeout';
import { PrinterError, errorInfo, type PrinterTransport } from './types';

/** Which USB device. Vendor and product id identify the model; the serial number tells two of a model apart. */
export interface UsbId {
  vendorId: number;
  productId: number;
  serialNumber?: string | undefined;
  /** It does not say it is a printer, and the owner chose it anyway: a maker-specific interface may then be written to. */
  vendor?: boolean | undefined;
}

/** The native UsbPrinter plugin (android/.../UsbPrinterPlugin.java). One link is open at a time. */
export interface UsbPrinterPort {
  /** Resolves at once when permission is already given, else after the user answers Android's question. */
  requestPermission(o: UsbId): Promise<{ granted: boolean; serialNumber?: string }>;
  open(o: UsbId): Promise<void>;
  /** `data` is base64. A rejection may carry `data.written`, the bytes that reached the printer. */
  write(o: { data: string; timeoutMs: number }): Promise<void>;
  close(): Promise<void>;
}

const PERMISSION_TEXT = 'Allow TenzPOS to use the USB printer';

/** Turns a plugin rejection into a PrinterError. */
export function usbError(e: unknown, fallback: 'unreachable' | 'write_failed', partial = false): PrinterError {
  if (e instanceof PrinterError) return e;
  const { code, message } = errorInfo(e);
  const written = (e as { data?: { written?: unknown } } | null)?.data?.written;
  const some = partial || (typeof written === 'number' && written > 0);
  if (code === 'NOT_FOUND' || code === 'UNPLUGGED' || code === 'OPEN_FAILED') return new PrinterError('unreachable', some, message);
  if (code === 'PERMISSION_DENIED') return new PrinterError('permission_denied', some, PERMISSION_TEXT);
  if (code === 'TIMEOUT') return new PrinterError('timeout', some, message);
  if (code === 'UNSUPPORTED' || code === 'UNIMPLEMENTED') return new PrinterError('unsupported', some, message);
  return new PrinterError(fallback, some, message);
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export class UsbTransport implements PrinterTransport {
  private readonly chunkBytes: number;
  private readonly writeMs: number;
  private readonly openMs: number;
  private readonly closeMs: number;
  private readonly graceMs: number;

  constructor(
    private readonly port: UsbPrinterPort,
    private readonly c: UsbId,
    o: {
      chunkBytes?: number;
      /** How long the printer may take to accept one chunk (a full buffer makes it wait). */
      writeMs?: number;
      openMs?: number;
      closeMs?: number;
      /** Extra time before giving up on a plugin that never answers. */
      graceMs?: number;
    } = {},
  ) {
    this.chunkBytes = o.chunkBytes ?? 4096;
    this.writeMs = o.writeMs ?? 8000;
    this.openMs = o.openMs ?? 5000;
    this.closeMs = o.closeMs ?? 2000;
    this.graceMs = o.graceMs ?? 2000;
  }

  private get id(): UsbId {
    const { vendorId, productId, serialNumber, vendor } = this.c;
    return { vendorId, productId, ...(serialNumber ? { serialNumber } : {}), ...(vendor ? { vendor } : {}) };
  }

  /** Android forgets the permission when the cable is pulled, so it is checked (and asked again) before each job. */
  async prepare(): Promise<void> {
    let granted: boolean;
    try {
      granted = (await this.port.requestPermission(this.id)).granted;
    } catch (e) {
      throw usbError(e, 'unreachable');
    }
    if (!granted) throw new PrinterError('permission_denied', false, PERMISSION_TEXT);
  }

  async send(bytes: Uint8Array, tail?: Uint8Array): Promise<void> {
    let sentChunks = 0;
    const write = (chunk: Uint8Array) =>
      withTimeout(this.port.write({ data: toBase64(chunk), timeoutMs: this.writeMs }), this.writeMs + this.graceMs, 'write', sentChunks > 0);
    try {
      try {
        await withTimeout(this.port.open(this.id), this.openMs, 'open');
      } catch (e) {
        throw usbError(e, 'unreachable');
      }
      try {
        for (let i = 0; i < bytes.length; i += this.chunkBytes) {
          await write(bytes.subarray(i, i + this.chunkBytes));
          sentChunks++;
        }
        // Only after the whole receipt went out, as its own write (the cash drawer kick).
        if (tail && tail.length > 0) await write(tail);
      } catch (e) {
        throw usbError(e, 'write_failed', sentChunks > 0);
      }
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    try {
      await withTimeout(this.port.close(), this.closeMs, 'close');
    } catch {
      // Closing a dead link must not hide the real outcome.
    }
  }
}
