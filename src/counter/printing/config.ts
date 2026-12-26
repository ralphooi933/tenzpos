import type { Deps } from '../services/deps';
import type { CutMode } from '../../domain';
import { SHEET_SIZES, type PrinterConfig, type PrinterConnection, type SheetSize } from './types';

const META_KEY = 'printerConfig';
const CUTS: CutMode[] = ['full', 'partial', 'none'];

function isIpv4(s: string): boolean {
  const parts = s.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

const isUsbId = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0xffff;

function parseConnection(raw: unknown): PrinterConnection | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (c.kind === 'lan') {
    const { host, port } = c;
    if (typeof host !== 'string' || !isIpv4(host)) return null;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { kind: 'lan', host, port };
  }
  if (c.kind === 'bluetooth') {
    const { address, name } = c;
    if (typeof address !== 'string' || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(address)) return null;
    return { kind: 'bluetooth', address: address.toUpperCase(), name: typeof name === 'string' ? name : '' };
  }
  if (c.kind === 'usb') {
    const { vendorId, productId, serialNumber, name, vendor } = c;
    if (!isUsbId(vendorId) || !isUsbId(productId)) return null;
    const serial = typeof serialNumber === 'string' && serialNumber !== '' ? { serialNumber } : {};
    return { kind: 'usb', vendorId, productId, ...serial, ...(vendor === true ? { vendor: true } : {}), name: typeof name === 'string' ? name : '' };
  }
  if (c.kind === 'serial') {
    const { baudRate, name, usbVendorId, usbProductId, bluetoothServiceClassId } = c;
    if (typeof baudRate !== 'number' || !Number.isInteger(baudRate) || baudRate < 1200 || baudRate > 1_000_000) return null;
    return {
      kind: 'serial',
      baudRate,
      name: typeof name === 'string' ? name : '',
      ...(isUsbId(usbVendorId) && isUsbId(usbProductId) ? { usbVendorId, usbProductId } : {}),
      ...(typeof bluetoothServiceClassId === 'string' ? { bluetoothServiceClassId } : {}),
    };
  }
  if (c.kind === 'system') {
    const { paper } = c;
    return typeof paper === 'string' && Object.hasOwn(SHEET_SIZES, paper) ? { kind: 'system', paper: paper as SheetSize } : null;
  }
  return null;
}

export function parsePrinterConfig(raw: unknown): PrinterConfig | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const connection = parseConnection(o.connection);
  if (!connection) return null;
  // Android's print screen has no cutter or drawer, and a sheet fits the wide layout.
  if (connection.kind === 'system') {
    return { connection, cut: 'none', kickDrawer: false, paperWidth: connection.paper === 'roll58' ? 32 : 48 };
  }
  const cut = o.cut === undefined ? 'full' : o.cut;
  if (typeof cut !== 'string' || !CUTS.includes(cut as CutMode)) return null;
  const kick = o.kickDrawer === undefined ? false : o.kickDrawer;
  if (typeof kick !== 'boolean') return null;
  // An unknown width falls back to the shop's setting rather than losing the printer.
  const paper = o.paperWidth === 32 || o.paperWidth === 48 ? { paperWidth: o.paperWidth as 32 | 48 } : {};
  return { connection, cut: cut as CutMode, kickDrawer: kick, ...paper };
}

export async function loadPrinterConfig(deps: Deps): Promise<PrinterConfig | null> {
  return parsePrinterConfig((await deps.db.meta.get(META_KEY))?.value);
}

export async function savePrinterConfig(deps: Deps, c: PrinterConfig): Promise<void> {
  const parsed = parsePrinterConfig(c);
  if (!parsed) throw new Error('invalid printer config');
  await deps.db.meta.put({ key: META_KEY, value: parsed });
}
