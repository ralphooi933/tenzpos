import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CartInput } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { loadPrinterConfig, savePrinterConfig } from '../../../src/counter/printing/config';
import type { PrintService } from '../../../src/counter/printing/service';
import { PrinterError } from '../../../src/counter/printing/types';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider, printErrorMessage } from '../../../src/counter/ui/PrintContext';
import { History } from '../../../src/counter/ui/screens/History';
import { PrinterSettings } from '../../../src/counter/ui/screens/PrinterSettings';
import { ReceiptPreview } from '../../../src/counter/ui/screens/ReceiptPreview';
import { testDeps } from '../helpers';

const access = vi.hoisted(() => ({ request: vi.fn(async () => {}) }));
vi.mock('../../../src/counter/native/printers', () => ({
  listPairedPrinters: vi.fn(async () => []),
  requestBluetoothAccess: access.request,
}));

beforeEach(() => {
  sessionStorage.clear();
  access.request.mockReset();
  access.request.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

function fakePrint(over: Partial<PrintService> = {}) {
  return {
    isConfigured: vi.fn<PrintService['isConfigured']>(async () => true),
    printSale: vi.fn<PrintService['printSale']>(async () => {}),
    printLast: vi.fn<PrintService['printLast']>(async () => ({ receiptNo: 'T1-000001' })),
    printTest: vi.fn<PrintService['printTest']>(async () => {}),
    openDrawer: vi.fn<PrintService['openDrawer']>(async () => {}),
    printOrderSlip: vi.fn<PrintService['printOrderSlip']>(async () => {}),
    printBill: vi.fn<PrintService['printBill']>(async () => {}),
    printDeposit: vi.fn<PrintService['printDeposit']>(async () => {}),
    printKitchen: vi.fn<PrintService['printKitchen']>(async () => {}),
    printSetupTest: vi.fn<PrintService['printSetupTest']>(async () => {}),
    ...over,
  };
}

const cart = (qty = 2): CartInput => ({
  lines: [{ lineId: 'l1', variantId: 'croissant', qty, manualDiscount: null }],
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'card',
});

async function setupSale(width: 32 | 48 = 32) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  const result = await completeSale(deps, { requestId: 'sale-1', staffId: aina.id, cart: cart(), tenderedSen: null });
  const settings = (await deps.db.settings.get('settings'))!;
  const withWidth = { ...settings, receiptWidth: width };
  await deps.db.settings.put(withWidth);
  return { deps, aina, sale: result.sale, lines: result.lines, settings: withWidth };
}

describe('ReceiptPreview print button', () => {
  it('is enabled when configured, calls printSale(sale.id) once on a double tap', async () => {
    const s = await setupSale();
    // The job stays in flight until released, as a real print does.
    let release!: () => void;
    const svc = fakePrint({
      printSale: vi.fn<PrintService['printSale']>(() => new Promise<void>((r) => (release = r))),
    });
    const user = userEvent.setup();
    render(
      <PrintProvider service={svc}>
        <ReceiptPreview sale={s.sale} lines={s.lines} settings={s.settings} staffName="Aina" onDone={() => {}} />
      </PrintProvider>,
    );
    const print = screen.getByRole('button', { name: /^Print/ });
    await waitFor(() => expect(print).toBeEnabled());
    await user.dblClick(print);
    expect(svc.printSale).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Printing…' })).toBeDisabled();
    release();
    expect(svc.printSale).toHaveBeenCalledWith(s.sale.id);
  });

  it('shows "Printed ✓" after a successful print, and later taps print a REPRINT', async () => {
    const s = await setupSale();
    const svc = fakePrint();
    const user = userEvent.setup();
    render(
      <PrintProvider service={svc}>
        <ReceiptPreview sale={s.sale} lines={s.lines} settings={s.settings} staffName="Aina" onDone={() => {}} />
      </PrintProvider>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /^Print/ }));
    const printed = await screen.findByRole('button', { name: /Printed ✓/ });
    expect(printed).toBeEnabled();
    expect(svc.printSale).toHaveBeenLastCalledWith(s.sale.id);
    await user.click(printed);
    await waitFor(() => expect(svc.printSale).toHaveBeenCalledTimes(2));
    expect(svc.printSale).toHaveBeenLastCalledWith(s.sale.id, { reprint: true });
    expect(await screen.findByRole('button', { name: /Printed ✓/ })).toBeInTheDocument();
  });

  it('a failed first print does not count as printed: the next tap is still a first print', async () => {
    const s = await setupSale();
    let n = 0;
    const svc = fakePrint({
      printSale: vi.fn<PrintService['printSale']>(async () => {
        if (n++ === 0) throw new PrinterError('unreachable');
      }),
    });
    const user = userEvent.setup();
    render(
      <PrintProvider service={svc}>
        <ReceiptPreview sale={s.sale} lines={s.lines} settings={s.settings} staffName="Aina" onDone={() => {}} />
      </PrintProvider>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /^Print/ }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: /^Print/ }));
    await screen.findByRole('button', { name: /Printed ✓/ });
    expect(svc.printSale).toHaveBeenNthCalledWith(2, s.sale.id);
  });

  it('shows the error text when the print rejects and keeps the receipt open', async () => {
    const s = await setupSale();
    const svc = fakePrint({
      printSale: vi.fn<PrintService['printSale']>(async () => {
        throw new PrinterError('unreachable');
      }),
    });
    const user = userEvent.setup();
    render(
      <PrintProvider service={svc}>
        <ReceiptPreview sale={s.sale} lines={s.lines} settings={s.settings} staffName="Aina" onDone={() => {}} />
      </PrintProvider>,
    );
    const print = screen.getByRole('button', { name: /^Print/ });
    await waitFor(() => expect(print).toBeEnabled());
    await user.click(print);
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot reach the printer.');
    expect(screen.getByRole('dialog', { name: 'Receipt' })).toBeInTheDocument();
  });

  it('says "Printer not set up" and stays disabled when isConfigured is false', async () => {
    const s = await setupSale();
    const svc = fakePrint({ isConfigured: vi.fn<PrintService['isConfigured']>(async () => false) });
    render(
      <PrintProvider service={svc}>
        <ReceiptPreview sale={s.sale} lines={s.lines} settings={s.settings} staffName="Aina" onDone={() => {}} />
      </PrintProvider>,
    );
    const print = await screen.findByRole('button', { name: /Printer not set up/ });
    expect(print).toBeDisabled();
    expect(svc.printSale).not.toHaveBeenCalled();
  });
});

describe('History Print again', () => {
  it('calls printSale(id, { reprint: true })', async () => {
    const s = await setupSale();
    const svc = fakePrint();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={svc}>
          <History staff={s.aina} />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.click((await screen.findByText(s.sale.receiptNo)).closest('button')!);
    await user.click(await screen.findByRole('button', { name: 'Print again' }));
    await waitFor(() => expect(svc.printSale).toHaveBeenCalledWith(s.sale.id, { reprint: true }));
  });
});

describe('PrinterSettings', () => {
  it('rejects 192.168.1 and port 0 with a message and does not save', async () => {
    const s = await setupSale();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={fakePrint()}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.type(screen.getByLabelText('Printer IP address'), '192.168.1');
    await user.clear(screen.getByLabelText('Printer port'));
    await user.type(screen.getByLabelText('Printer port'), '0');
    await user.click(screen.getByRole('button', { name: 'Save printer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter an IP like 192.168.1.50');
    expect(await loadPrinterConfig(s.deps)).toBeNull();
  });

  it('says printing works only in the tablet app when opened in a browser', async () => {
    const s = await setupSale();
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={fakePrint()}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    expect(screen.getByText('Printing works only in the tablet app')).toBeInTheDocument();
  });

  it('saves a valid LAN config, then Test print calls printTest and shows "Sent"', async () => {
    const s = await setupSale();
    const svc = fakePrint();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={svc}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.type(screen.getByLabelText('Printer IP address'), '192.168.1.50');
    await user.click(screen.getByRole('button', { name: 'Save printer' }));
    expect(await screen.findByText('Printer settings saved')).toBeInTheDocument();
    expect(await loadPrinterConfig(s.deps)).toMatchObject({
      connection: { kind: 'lan', host: '192.168.1.50', port: 9100 },
      cut: 'full',
      kickDrawer: false,
    });
    await user.click(screen.getByRole('button', { name: 'Test print' }));
    await waitFor(() => expect(svc.printTest).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Sent/)).toBeInTheDocument();
  });

  it('Open cash drawer calls openDrawer and shows "Drawer opened"; a failure shows the printer message', async () => {
    const s = await setupSale();
    const openDrawer = vi.fn<PrintService['openDrawer']>(async () => {});
    const svc = fakePrint({ openDrawer });
    const user = userEvent.setup();
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={svc}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Open cash drawer' }));
    await waitFor(() => expect(openDrawer).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Drawer opened')).toBeInTheDocument();
    openDrawer.mockRejectedValueOnce(new PrinterError('unreachable'));
    await user.click(screen.getByRole('button', { name: 'Open cash drawer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot reach the printer');
  });

  it('saves a Bluetooth printer whose MAC address is typed by hand', async () => {
    const s = await setupSale();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={fakePrint()}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.selectOptions(screen.getByLabelText('Connection'), 'bluetooth');
    await user.type(screen.getByLabelText('Bluetooth address'), 'not-a-mac');
    await user.click(screen.getByRole('button', { name: 'Save printer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('AA:BB:CC:DD:EE:FF');
    expect(await loadPrinterConfig(s.deps)).toBeNull();
    await user.clear(screen.getByLabelText('Bluetooth address'));
    await user.type(screen.getByLabelText('Bluetooth address'), ' aa:bb:cc:dd:ee:01 ');
    await user.click(screen.getByRole('button', { name: 'Save printer' }));
    expect(await screen.findByText('Printer settings saved')).toBeInTheDocument();
    expect(await loadPrinterConfig(s.deps)).toMatchObject({
      connection: { kind: 'bluetooth', address: 'AA:BB:CC:DD:EE:01' },
    });
  });

  it('choosing Bluetooth asks for the Nearby devices permission right away, and shows a denial', async () => {
    const s = await setupSale();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={fakePrint()}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.selectOptions(screen.getByLabelText('Connection'), 'bluetooth');
    await waitFor(() => expect(access.request).toHaveBeenCalledTimes(1));
    await user.selectOptions(screen.getByLabelText('Connection'), 'lan');
    expect(access.request).toHaveBeenCalledTimes(1);
    access.request.mockRejectedValueOnce(new PrinterError('permission_denied'));
    await user.selectOptions(screen.getByLabelText('Connection'), 'bluetooth');
    expect(await screen.findByRole('alert')).toHaveTextContent('Nearby devices');
  });

  it('keeps Save disabled while the Nearby devices prompt is still open', async () => {
    const s = await setupSale();
    const user = userEvent.setup();
    let answer: () => void = () => {};
    access.request.mockImplementationOnce(() => new Promise<void>((r) => (answer = r)));
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={fakePrint()}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.selectOptions(screen.getByLabelText('Connection'), 'bluetooth');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save printer' })).toBeDisabled());
    answer();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save printer' })).toBeEnabled());
  });

  it('Print last receipt again shows "No receipts yet" when there are no sales', async () => {
    const deps = testDeps();
    await seedDemo(deps);
    await savePrinterConfig(deps, {
      connection: { kind: 'lan', host: '192.168.1.50', port: 9100 },
      cut: 'full',
      kickDrawer: false,
    });
    const svc = fakePrint();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={deps}>
        <PrintProvider service={svc}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Print last receipt again' }));
    expect(await screen.findByText('No receipts yet')).toBeInTheDocument();
    expect(svc.printLast).not.toHaveBeenCalled();
  });

  it('shows the paper width from settings.receiptWidth read-only as 58 mm / 32 characters', async () => {
    const s = await setupSale(32);
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={fakePrint()}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    expect(await screen.findByText('58 mm (32 characters)')).toBeInTheDocument();
    expect(screen.getByText('Change in the back office')).toBeInTheDocument();
  });

  it('shows the paper width as 80 mm / 48 characters', async () => {
    const s = await setupSale(48);
    render(
      <DepsProvider deps={s.deps}>
        <PrintProvider service={fakePrint()}>
          <PrinterSettings />
        </PrintProvider>
      </DepsProvider>,
    );
    expect(await screen.findByText('80 mm (48 characters)')).toBeInTheDocument();
  });
});

describe('printErrorMessage', () => {
  it('gives plain English per code', () => {
    expect(printErrorMessage(new PrinterError('unreachable'))).toBe(
      'Cannot reach the printer. Check it is on and on the same Wi-Fi or cable.',
    );
    expect(printErrorMessage(new PrinterError('bluetooth_off'))).toBe('Turn Bluetooth on.');
  });

  it('appends the partial-print warning', () => {
    expect(printErrorMessage(new PrinterError('write_failed', true))).toMatch(/ The receipt may have partly printed\.$/);
  });

  it('falls back to a generic message for anything else', () => {
    expect(printErrorMessage(new Error('boom'))).toBe('Printing failed. Try again.');
  });
});
