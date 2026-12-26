// A USB receipt printer from a computer's browser (WebUSB). The bytes are the same as the tablet's.
import { withTimeout } from './timeout';
import { PrinterError, errorInfo, type PrinterTransport } from './types';
import type { UsbId } from './usb';

interface Endpoint {
  endpointNumber: number;
  direction: 'in' | 'out';
  type: 'bulk' | 'interrupt' | 'isochronous';
}
interface Alternate {
  alternateSetting: number;
  interfaceClass: number;
  endpoints: Endpoint[];
}
/** As much of the browser's USBDevice as is used here. */
export interface UsbDeviceLike {
  vendorId: number;
  productId: number;
  serialNumber?: string | null;
  manufacturerName?: string | null;
  productName?: string | null;
  configuration: { interfaces: Array<{ interfaceNumber: number; alternates: Alternate[] }> } | null;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(value: number): Promise<void>;
  claimInterface(n: number): Promise<void>;
  selectAlternateInterface(n: number, alternate: number): Promise<void>;
  transferOut(endpoint: number, data: BufferSource): Promise<{ status: string }>;
}
export interface UsbLike {
  getDevices(): Promise<UsbDeviceLike[]>;
}

const PRINTER_CLASS = 7;
const VENDOR_CLASS = 0xff;

const alternates = (device: UsbDeviceLike) =>
  (device.configuration?.interfaces ?? []).flatMap((i) => i.alternates.map((a) => ({ ...a, iface: i.interfaceNumber })));

/** Does it say it is a printer? True also when the browser says nothing about it yet (the write checks again). */
export function saysPrinter(device: Pick<UsbDeviceLike, 'configuration'>): boolean {
  const all = alternates(device as UsbDeviceLike);
  return all.length === 0 || all.some((a) => a.interfaceClass === PRINTER_CLASS);
}

/**
 * The interface to write to: one that says it is a printer. With `vendor` (the owner chose this device), also a
 * maker-specific one on a device that is nothing else. Never storage, a keyboard or the like.
 */
function target(device: UsbDeviceLike, vendor: boolean): { iface: number; alternate: number; endpoint: number } | null {
  const all = alternates(device);
  const found = all.flatMap((a) => {
    const out = a.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
    return out ? [{ iface: a.iface, alternate: a.alternateSetting, endpoint: out.endpointNumber, cls: a.interfaceClass }] : [];
  });
  const printer = found.find((f) => f.cls === PRINTER_CLASS);
  if (printer) return printer;
  return vendor && all.every((a) => a.interfaceClass === VENDOR_CLASS) ? (found[0] ?? null) : null;
}

export class WebUsbTransport implements PrinterTransport {
  private open: UsbDeviceLike | null = null;

  constructor(
    private readonly usb: UsbLike | undefined,
    private readonly id: UsbId,
    private readonly o: { chunkBytes?: number; writeMs?: number; openMs?: number } = {},
  ) {}

  /** The browser only lists devices the owner has chosen before. Of two of a model, the serial number picks. */
  private async find(): Promise<UsbDeviceLike> {
    if (!this.usb) throw new PrinterError('unsupported');
    const same = (await this.usb.getDevices()).filter((d) => d.vendorId === this.id.vendorId && d.productId === this.id.productId);
    const device = same.find((d) => d.serialNumber === this.id.serialNumber) ?? same[0];
    if (!device) throw new PrinterError('unreachable');
    return device;
  }

  async send(bytes: Uint8Array, tail?: Uint8Array): Promise<void> {
    const openMs = this.o.openMs ?? 5000;
    const writeMs = this.o.writeMs ?? 8000;
    const chunk = this.o.chunkBytes ?? 4096;
    const device = await this.find();
    let sent = 0;
    try {
      let to: { iface: number; alternate: number; endpoint: number };
      try {
        await withTimeout(device.open(), openMs, 'open');
        this.open = device;
        if (!device.configuration) await withTimeout(device.selectConfiguration(1), openMs, 'open');
        const found = target(device, this.id.vendor === true);
        if (!found) throw new PrinterError('unreachable', false, 'this USB device takes no print data');
        to = found;
      } catch (e) {
        throw e instanceof PrinterError ? e : new PrinterError('unreachable', false, errorInfo(e).message);
      }
      try {
        await withTimeout(device.claimInterface(to.iface), openMs, 'open');
        if (to.alternate !== 0) await withTimeout(device.selectAlternateInterface(to.iface, to.alternate), openMs, 'open');
      } catch (e) {
        // Windows (and some Macs) keep a printer for their own driver.
        throw e instanceof PrinterError ? e : new PrinterError('held_by_system', false, errorInfo(e).message);
      }
      const write = async (data: Uint8Array): Promise<void> => {
        try {
          const r = await withTimeout(device.transferOut(to.endpoint, data.slice()), writeMs, 'write', sent > 0);
          if (r.status !== 'ok') throw new PrinterError('write_failed', sent > 0, r.status);
          sent++;
        } catch (e) {
          throw e instanceof PrinterError ? e : new PrinterError('write_failed', sent > 0, errorInfo(e).message);
        }
      };
      for (let i = 0; i < bytes.length; i += chunk) await write(bytes.subarray(i, i + chunk));
      // Only after the whole receipt went out, as its own write (the cash drawer kick).
      if (tail && tail.length > 0) await write(tail);
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    const device = this.open;
    this.open = null;
    // Closing releases the interface. A dead link must not hide the real outcome.
    if (device) await withTimeout(device.close(), 2000, 'close').catch(() => undefined);
  }
}
