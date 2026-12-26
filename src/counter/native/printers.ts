// The only place the printer plugins are imported (lazily, so a browser or test never loads them).
import { BluetoothTransport, type BluetoothSerialPort } from '../printing/bluetooth';
import { LanTransport, type TcpSocketPort } from '../printing/lan';
import { UsbTransport, usbError, type UsbId, type UsbPrinterPort } from '../printing/usb';
import { PrinterError, errorInfo, type PrinterConnection, type PrinterTransport } from '../printing/types';
import { isNative, onComputer } from './platform';
import { makeWebTransport } from './webPrinters';

const tcpPort: TcpSocketPort = {
  async connect(o) {
    const { TcpSocket } = await import('capacitor-tcp-socket');
    return TcpSocket.connect(o);
  },
  async send(o) {
    const { TcpSocket, DataEncoding } = await import('capacitor-tcp-socket');
    await TcpSocket.send({ client: o.client, data: o.data, encoding: DataEncoding.BASE64 });
  },
  async disconnect(o) {
    const { TcpSocket } = await import('capacitor-tcp-socket');
    await TcpSocket.disconnect(o);
  },
};

const PERMISSION_TEXT = 'Allow Nearby devices for this app in Settings';

/** Turns a plugin rejection into a PrinterError. "Bluetooth is disabled" means off, a permission refusal means denied. */
function mapBluetoothError(e: unknown): PrinterError {
  if (e instanceof PrinterError) return e;
  const { code, message } = errorInfo(e);
  if (/bluetooth is disabled/i.test(message)) return new PrinterError('bluetooth_off');
  if (/permission|denied/i.test(`${code} ${message}`)) return new PrinterError('permission_denied', false, PERMISSION_TEXT);
  return new PrinterError('unreachable', false, message);
}

/**
 * Android 12+ needs the "Nearby devices" permission before the plugin will even report Bluetooth as on,
 * so ask first (the plugin declares this call, but not in its typings). Then make sure Bluetooth is on:
 * on Android 13+ an app cannot switch it on, so `enable()` answers false and the user must do it.
 */
async function ensureBluetooth(): Promise<void> {
  const { BluetoothSerial } = await import('@e-is/capacitor-bluetooth-serial');
  try {
    const asked = BluetoothSerial as unknown as {
      requestPermissions(o: { permissions: string[] }): Promise<Record<string, string>>;
    };
    const result = await asked.requestPermissions({ permissions: ['bluetooth-31'] });
    if (Object.values(result).some((state) => state === 'denied')) {
      throw new PrinterError('permission_denied', false, PERMISSION_TEXT);
    }
    if ((await BluetoothSerial.isEnabled()).enabled) return;
    if ((await BluetoothSerial.enable()).enabled) return;
  } catch (e) {
    throw mapBluetoothError(e);
  }
  throw new PrinterError('bluetooth_off');
}

const bluetoothPort: BluetoothSerialPort = {
  prepare: ensureBluetooth,
  async isEnabled() {
    await ensureBluetooth();
    return true;
  },
  async connect(o) {
    const { BluetoothSerial } = await import('@e-is/capacitor-bluetooth-serial');
    await BluetoothSerial.connect(o);
  },
  async write(o) {
    const { BluetoothSerial } = await import('@e-is/capacitor-bluetooth-serial');
    await BluetoothSerial.write(o);
  },
  async disconnect(o) {
    const { BluetoothSerial } = await import('@e-is/capacitor-bluetooth-serial');
    await BluetoothSerial.disconnect(o);
  },
};

export interface UsbDeviceInfo extends UsbId {
  name: string;
  manufacturer: string;
  /** True when the device says it is a printer; false for one that only might be. */
  printer: boolean;
}

interface UsbPlugin extends UsbPrinterPort {
  list(): Promise<{ devices: UsbDeviceInfo[] }>;
}

let registered: UsbPlugin | null = null;
/** The local UsbPrinter plugin, wrapped: a plugin proxy returned straight from a promise would be taken for one. */
async function usbPlugin(): Promise<{ usb: UsbPlugin }> {
  const { registerPlugin } = await import('@capacitor/core');
  registered ??= registerPlugin<UsbPlugin>('UsbPrinter');
  return { usb: registered };
}

const usbPort: UsbPrinterPort = {
  async requestPermission(o) {
    return (await usbPlugin()).usb.requestPermission(o);
  },
  async open(o) {
    await (await usbPlugin()).usb.open(o);
  },
  async write(o) {
    await (await usbPlugin()).usb.write(o);
  },
  async close() {
    await (await usbPlugin()).usb.close();
  },
};

/** The USB devices plugged in now that could be a printer, printers first. */
export async function listUsbPrinters(): Promise<UsbDeviceInfo[]> {
  if (!isNative()) throw new PrinterError('unsupported');
  try {
    const { devices } = await (await usbPlugin()).usb.list();
    return [...devices].sort((a, b) => Number(b.printer) - Number(a.printer));
  } catch (e) {
    throw usbError(e, 'unreachable');
  }
}

/** Android's permission question for one device (printer setup). Returns its serial number when it has one. */
export async function requestUsbAccess(id: UsbId): Promise<{ serialNumber?: string }> {
  if (!isNative()) throw new PrinterError('unsupported');
  let answer: { granted: boolean; serialNumber?: string };
  try {
    answer = await usbPort.requestPermission(id);
  } catch (e) {
    throw usbError(e, 'unreachable');
  }
  if (!answer.granted) throw new PrinterError('permission_denied');
  return answer.serialNumber ? { serialNumber: answer.serialNumber } : {};
}

/** Asks for the Nearby devices permission now (printer setup), so the prompt does not appear mid-sale. */
export async function requestBluetoothAccess(): Promise<void> {
  if (!isNative()) return;
  try {
    await ensureBluetooth();
  } catch (e) {
    throw mapBluetoothError(e);
  }
}

export function makeNativeTransport(c: PrinterConnection): PrinterTransport {
  // The system printer takes a page, not bytes: the print service sends it to native/systemPrint.ts.
  if (c.kind === 'system') throw new PrinterError('unsupported');
  if (onComputer()) return makeWebTransport(c);
  if (!isNative() || c.kind === 'serial') throw new PrinterError('unsupported');
  if (c.kind === 'lan') return new LanTransport(tcpPort, c);
  if (c.kind === 'usb') return new UsbTransport(usbPort, c);
  return new BluetoothTransport(bluetoothPort, c);
}

/** Bluetooth devices already paired with the tablet, for the printer settings screen. */
export async function listPairedPrinters(): Promise<Array<{ address: string; name: string }>> {
  if (!isNative()) throw new PrinterError('unsupported');
  try {
    await ensureBluetooth();
    const { BluetoothSerial } = await import('@e-is/capacitor-bluetooth-serial');
    const { devices } = await BluetoothSerial.scan();
    return devices.map((d) => ({ address: d.address.toUpperCase(), name: d.name || d.address }));
  } catch (e) {
    throw mapBluetoothError(e);
  }
}
