// Receipt printers reached from a computer's browser: choosing one (the browser shows its own list) and talking to it.
import type { UsbId } from '../printing/usb';
import { WebSerialTransport, type SerialLike, type SerialPortLike } from '../printing/webserial';
import { saysPrinter, WebUsbTransport, type UsbDeviceLike, type UsbLike } from '../printing/webusb';
import { PrinterError, errorInfo, type PrinterConnection, type PrinterTransport, type SerialId } from '../printing/types';

type BrowserUsb = UsbLike & { requestDevice(o: { filters: object[] }): Promise<UsbDeviceLike> };
type BrowserSerial = SerialLike & { requestPort(): Promise<SerialPortLike> };

const usb = (): BrowserUsb | undefined => (navigator as { usb?: BrowserUsb }).usb;
const serial = (): BrowserSerial | undefined => (navigator as { serial?: BrowserSerial }).serial;

/** Chrome and Edge can; Safari and Firefox cannot, and print through the print window. */
export const webUsbAvailable = (): boolean => !!usb();
export const webSerialAvailable = (): boolean => !!serial();

export function makeWebTransport(c: PrinterConnection): PrinterTransport {
  if (c.kind === 'usb') return new WebUsbTransport(usb(), c);
  if (c.kind === 'serial') return new WebSerialTransport(serial(), c);
  throw new PrinterError('unsupported');
}

/** The person closed the browser's list without picking. */
const cancelled = (e: unknown): boolean => (e as { name?: string } | null)?.name === 'NotFoundError';

/** Must be called from a tap or click. Null when nothing was picked. */
export async function chooseUsbPrinter(): Promise<(UsbId & { name: string }) | null> {
  const api = usb();
  if (!api) throw new PrinterError('unsupported');
  try {
    const d = await api.requestDevice({ filters: [] });
    const name = [d.manufacturerName, d.productName].filter(Boolean).join(' ') || `USB device ${d.vendorId}:${d.productId}`;
    const vendor = saysPrinter(d) ? {} : { vendor: true };
    return { vendorId: d.vendorId, productId: d.productId, ...(d.serialNumber ? { serialNumber: d.serialNumber } : {}), ...vendor, name };
  } catch (e) {
    if (cancelled(e)) return null;
    throw new PrinterError('unreachable', false, errorInfo(e).message);
  }
}

/** Must be called from a tap or click. Null when nothing was picked. */
export async function chooseSerialPrinter(): Promise<(SerialId & { name: string }) | null> {
  const api = serial();
  if (!api) throw new PrinterError('unsupported');
  try {
    const { usbVendorId, usbProductId, bluetoothServiceClassId } = (await api.requestPort()).getInfo();
    return {
      ...(usbVendorId !== undefined && usbProductId !== undefined ? { usbVendorId, usbProductId } : {}),
      ...(bluetoothServiceClassId !== undefined ? { bluetoothServiceClassId: String(bluetoothServiceClassId) } : {}),
      name: bluetoothServiceClassId !== undefined ? 'Bluetooth port' : usbVendorId !== undefined ? 'USB serial port' : 'Serial port',
    };
  } catch (e) {
    if (cancelled(e)) return null;
    throw new PrinterError('unreachable', false, errorInfo(e).message);
  }
}
