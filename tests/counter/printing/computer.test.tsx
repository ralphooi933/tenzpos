// The computer version's printing: the browser's print window, and receipt printers over WebUSB and Web Serial.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeDrawerKick, encodeReceipt, createTextEncoder, toPrinterAscii, type BillInput } from '../../../src/domain';
import { makeNativeTransport } from '../../../src/counter/native/printers';
import { printSystemPage } from '../../../src/counter/native/systemPrint';
import { printInBrowser } from '../../../src/counter/native/webPrint';
import { loadPrinterConfig, parsePrinterConfig, savePrinterConfig } from '../../../src/counter/printing/config';
import { createPrintService } from '../../../src/counter/printing/service';
import { slipHtml } from '../../../src/counter/printing/systemHtml';
import { UsbTransport } from '../../../src/counter/printing/usb';
import { WebSerialTransport, type SerialPortLike } from '../../../src/counter/printing/webserial';
import { WebUsbTransport, type UsbDeviceLike } from '../../../src/counter/printing/webusb';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { PrinterSetup } from '../../../src/counter/ui/printerSetup';
import { setMode } from '../../../src/shared/mode';
import { testDeps } from '../helpers';

beforeAll(() => setMode({ edition: 'full', run: 'device' }));
afterAll(() => setMode({ edition: 'full', run: 'server' }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.dispatchEvent(new Event('afterprint'));
  Reflect.deleteProperty(navigator, 'usb');
  Reflect.deleteProperty(navigator, 'serial');
});

const bytes = new Uint8Array(Array.from({ length: 10_000 }, (_, i) => i % 251));
const kick = encodeDrawerKick();
const joined = (parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

function fakeUsb(o: { claim?: () => Promise<void>; status?: string } = {}) {
  const written: Uint8Array[] = [];
  const log: string[] = [];
  const device: UsbDeviceLike = {
    vendorId: 0x1fc9,
    productId: 0x2016,
    serialNumber: 'A1',
    configuration: null,
    open: async () => void log.push('open'),
    close: async () => void log.push('close'),
    selectConfiguration: async function (this: UsbDeviceLike) {
      this.configuration = {
        interfaces: [
          { interfaceNumber: 0, alternates: [{ alternateSetting: 0, interfaceClass: 7, endpoints: [{ endpointNumber: 3, direction: 'out', type: 'bulk' }] }] },
        ],
      };
    },
    claimInterface: o.claim ?? (async () => void log.push('claim')),
    selectAlternateInterface: async () => undefined,
    transferOut: async (endpoint, data) => {
      log.push(`out ${endpoint}`);
      written.push(new Uint8Array(data as Uint8Array));
      return { status: o.status ?? 'ok' };
    },
  };
  return { written, log, device, usb: { getDevices: async () => [device] } };
}

function fakeSerial() {
  const written: Uint8Array[] = [];
  const log: string[] = [];
  const port: SerialPortLike = {
    getInfo: () => ({ usbVendorId: 1, usbProductId: 2 }),
    writable: null,
    async open({ baudRate }) {
      log.push(`open ${baudRate}`);
      this.writable = new WritableStream<Uint8Array>({ write: (c) => void written.push(c), close: () => void log.push('flushed') });
    },
    close: async () => void log.push('close'),
  };
  return { written, log, port, serial: { getPorts: async () => [port] } };
}

describe('a USB receipt printer on a computer', () => {
  const id = { vendorId: 0x1fc9, productId: 0x2016, serialNumber: 'A1' };

  it('gets the same bytes as the tablet, the drawer kick last and on its own', async () => {
    const web = fakeUsb();
    await new WebUsbTransport(web.usb, id).send(bytes, kick);
    const tablet: Uint8Array[] = [];
    await new UsbTransport(
      {
        requestPermission: async () => ({ granted: true }),
        open: async () => undefined,
        write: async ({ data }) => void tablet.push(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))),
        close: async () => undefined,
      },
      id,
    ).send(bytes, kick);
    expect(web.written.map((w) => w.length)).toEqual(tablet.map((w) => w.length));
    expect(joined(web.written)).toEqual(joined(tablet));
    expect(web.written.at(-1)).toEqual(kick);
    expect(web.log).toEqual(['open', 'claim', 'out 3', 'out 3', 'out 3', 'out 3', 'close']);
  });

  it('says so when the computer’s own driver holds the printer, and never opens the drawer after a failed receipt', async () => {
    const held = fakeUsb({ claim: () => Promise.reject(new DOMException('Unable to claim interface', 'NetworkError')) });
    await expect(new WebUsbTransport(held.usb, id).send(bytes, kick)).rejects.toMatchObject({ code: 'held_by_system' });
    expect(held.written).toEqual([]);
    expect(held.log.at(-1)).toBe('close');
    const stalled = fakeUsb({ status: 'stall' });
    await expect(new WebUsbTransport(stalled.usb, id).send(bytes, kick)).rejects.toMatchObject({ code: 'write_failed' });
    expect(stalled.written).toHaveLength(1);
    await expect(new WebUsbTransport({ getDevices: async () => [] }, id).send(bytes)).rejects.toMatchObject({ code: 'unreachable' });
  });
});

describe('a serial or Bluetooth receipt printer on a computer', () => {
  const c = { usbVendorId: 1, usbProductId: 2, baudRate: 19200 };

  it('gets all the bytes, waits for them to leave, then closes', async () => {
    const s = fakeSerial();
    await new WebSerialTransport(s.serial, c).send(bytes, kick);
    expect(joined(s.written)).toEqual(joined([bytes, kick]));
    expect(s.written.at(-1)).toEqual(kick);
    expect(s.log).toEqual(['open 19200', 'flushed', 'close']);
  });

  it('reports a port that is gone or will not open', async () => {
    await expect(new WebSerialTransport({ getPorts: async () => [] }, c).send(bytes)).rejects.toMatchObject({ code: 'unreachable' });
    const s = fakeSerial();
    s.port.open = () => Promise.reject(new DOMException('busy', 'NetworkError'));
    await expect(new WebSerialTransport(s.serial, c).send(bytes)).rejects.toMatchObject({ code: 'unreachable' });
    expect(s.written).toEqual([]);
  });

  it('is what the computer uses for these connections, and nothing else', () => {
    expect(makeNativeTransport({ kind: 'serial', ...c, name: 'p' })).toBeInstanceOf(WebSerialTransport);
    expect(makeNativeTransport({ kind: 'usb', vendorId: 1, productId: 2, name: 'p' })).toBeInstanceOf(WebUsbTransport);
    expect(() => makeNativeTransport({ kind: 'lan', host: '10.0.0.1', port: 9100 })).toThrow('unsupported');
    expect(parsePrinterConfig({ connection: { kind: 'serial', ...c, name: 'p' }, kickDrawer: true })).toMatchObject({
      connection: { kind: 'serial', baudRate: 19200 },
      kickDrawer: true,
    });
    expect(parsePrinterConfig({ connection: { kind: 'serial', baudRate: 'fast' } })).toBeNull();
  });
});

/** Every rule added to the page, however it was added. */
const pageCss = () =>
  [
    ...[...(document.adoptedStyleSheets ?? [])].flatMap((s) => [...s.cssRules].map((r) => r.cssText)),
    ...[...document.head.querySelectorAll('style')].map((s) => s.textContent),
  ].join('\n');

describe('the print window', () => {
  const encoder = createTextEncoder(toPrinterAscii);
  const rows = [{ text: 'KEDAI AINA', bold: true }, { text: encoder.encode('1x 面包          3.00') }, { text: '', kind: 'qr' as const, qr: 'x' }];

  it('shows only the slip, laid out for the roll, with no inline style attributes in the markup it parses', async () => {
    const html = slipHtml(rows, encoder, { width: 32, paper: 'roll58', title: 't' });
    expect(html).toContain('@page{size:58mm 297mm;margin:0}');
    let seen = '';
    let css = '';
    vi.spyOn(window, 'print').mockImplementation(() => {
      seen = document.getElementById('tz-print')!.outerHTML;
      css = pageCss();
    });
    await printInBrowser({ html, name: 't', paper: 'roll58' });
    expect(seen).toContain('class="print-area"');
    expect(seen).toContain('KEDAI AINA');
    expect(seen).toContain('面包');
    const span = document.querySelector<HTMLElement>('#tz-print .cols span')!;
    expect(span.style.left || span.style.right).not.toBe('');
    expect(css).toContain('@media print');
    // The page is as long as the slip, not a whole sheet, and nothing restyles the app.
    expect(css.replace(/\s/g, '')).toMatch(/@page\{size:58mm\d+mm;margin:0(px)?;?\}/);
    expect(css).not.toContain('297mm');
    expect(css).not.toMatch(/^body\{/m);
    expect(css.replace(/\s/g, '')).toContain('.slip{width:32ch;');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.getElementById('tz-print')).toBeNull();
    expect(pageCss()).toBe('');
  });

  it('prints a bill through it on 80 mm paper, or A4', async () => {
    const deps = testDeps();
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    const service = createPrintService(deps, makeNativeTransport, { appVersion: 't', systemPrint: printSystemPage });
    await savePrinterConfig(deps, { connection: { kind: 'system', paper: 'roll80' }, cut: 'full', kickDrawer: true });
    expect(await loadPrinterConfig(deps)).toMatchObject({ cut: 'none', kickDrawer: false, paperWidth: 48 });
    expect(await service.isConfigured()).toBe(true);
    const bill: BillInput = { shopName: 'Kedai', tableName: 'T1', at: '2026-12-24T10:00:00Z', lines: [], subtotalSen: 0, discountSen: 0, serviceChargeSen: 0, sstSen: 0, totalSen: 0 } as unknown as BillInput;
    await service.printBill(bill);
    expect(print).toHaveBeenCalledOnce();
    expect(document.querySelector('#tz-print .slip')!.textContent).toContain('T1');
    // The drawer is for receipt printers only.
    await expect(service.openDrawer()).rejects.toMatchObject({ code: 'no_drawer' });
  });

  it('sends a receipt printer the same bytes as the tablet would', async () => {
    const usb = fakeUsb();
    Object.defineProperty(navigator, 'usb', { value: usb.usb, configurable: true });
    const deps = testDeps();
    const service = createPrintService(deps, makeNativeTransport, { appVersion: 't' });
    await savePrinterConfig(deps, { connection: { kind: 'usb', vendorId: 0x1fc9, productId: 0x2016, name: 'p' }, cut: 'full', kickDrawer: false, paperWidth: 32 });
    await service.openDrawer();
    expect(usb.written).toEqual([kick]);
    expect(encodeReceipt([{ text: 'a' }], { width: 32, cut: 'full' }).length).toBeGreaterThan(0);
  });
});

describe('printer setup on a computer', () => {
  const mount = () => {
    const deps = testDeps();
    render(
      <DepsProvider deps={deps}>
        <PrintProvider service={createPrintService(deps, makeNativeTransport, { appVersion: 't', systemPrint: printSystemPage })}>
          <PrinterSetup onClose={() => undefined} />
        </PrintProvider>
      </DepsProvider>,
    );
    return deps;
  };

  it('offers only the print window where the browser cannot reach a printer', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole('button', { name: /Print through this computer/ }));
    expect(screen.queryByRole('button', { name: /Connect a receipt printer/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Bluetooth/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /80 mm receipt roll/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Printing works only in the tablet app')).not.toBeInTheDocument();
  });

  it('connects a USB receipt printer from the browser’s list', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'usb', {
      value: { requestDevice: async () => ({ vendorId: 7, productId: 8, productName: 'POS-80' }), getDevices: async () => [] },
      configurable: true,
    });
    mount();
    await user.click(await screen.findByRole('button', { name: /Connect a receipt printer \(USB cable\)/ }));
    await user.click(screen.getByRole('button', { name: 'Choose your USB printer' }));
    expect(await screen.findByText('Chosen: POS-80')).toBeInTheDocument();
  });
});

describe('a USB device that does not say it is a printer', () => {
  const withClasses = (...classes: number[]) => {
    const web = fakeUsb();
    web.device.configuration = {
      interfaces: classes.map((interfaceClass, n) => ({
        interfaceNumber: n,
        alternates: [{ alternateSetting: 0, interfaceClass, endpoints: [{ endpointNumber: 3, direction: 'out' as const, type: 'bulk' as const }] }],
      })),
    };
    return web;
  };
  const id = { vendorId: 0x1fc9, productId: 0x2016 };

  it('is not written to unless the owner chose it', async () => {
    const web = withClasses(0xff);
    await expect(new WebUsbTransport(web.usb, id).send(bytes, kick)).rejects.toMatchObject({ code: 'unreachable' });
    expect(web.written).toEqual([]);
    await new WebUsbTransport(web.usb, { ...id, vendor: true }).send(kick);
    expect(web.written).toEqual([kick]);
  });

  it.each([[[8]], [[0xff, 3]], [[0xff, 8]]])('is never written to when it is storage, a keyboard or the like (%j)', async (classes) => {
    const web = withClasses(...classes);
    await expect(new WebUsbTransport(web.usb, { ...id, vendor: true }).send(bytes, kick)).rejects.toMatchObject({ code: 'unreachable' });
    expect(web.written).toEqual([]);
  });
});
