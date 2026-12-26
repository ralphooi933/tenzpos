import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { loadPrinterConfig, savePrinterConfig } from '../../../src/counter/printing/config';
import type { PrintService } from '../../../src/counter/printing/service';
import { PrinterError, type PrinterErrorCode } from '../../../src/counter/printing/types';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { PrinterSetup } from '../../../src/counter/ui/printerSetup';
import { printerHelp } from '../../../src/counter/ui/printerSetup/help';
import { PrinterSettings } from '../../../src/counter/ui/screens/PrinterSettings';
import { testDeps } from '../helpers';

const native = vi.hoisted(() => ({ list: vi.fn(), access: vi.fn(async () => {}), usbList: vi.fn(), usbAccess: vi.fn() }));
vi.mock('../../../src/counter/native/printers', () => ({
  listPairedPrinters: native.list,
  requestBluetoothAccess: native.access,
  listUsbPrinters: native.usbList,
  requestUsbAccess: native.usbAccess,
}));

beforeEach(() => {
  native.list.mockReset();
  native.usbList.mockReset();
  native.usbList.mockResolvedValue([{ vendorId: 1155, productId: 22304, name: 'Receipt printer', manufacturer: 'Acme', printer: true }]);
  native.usbAccess.mockReset();
  native.usbAccess.mockResolvedValue({ serialNumber: 'A1' });
  native.list.mockResolvedValue([{ address: 'AA:BB:CC:DD:EE:01', name: 'LP8801' }]);
});
import { seedDemo } from '../../../src/counter/db/seed';
afterEach(cleanup);

const fakePrint = (over: Partial<PrintService> = {}) =>
  ({
    printSetupTest: vi.fn(async () => {}),
    openDrawer: vi.fn(async () => {}),
    ...over,
  }) as unknown as PrintService & { printSetupTest: ReturnType<typeof vi.fn>; openDrawer: ReturnType<typeof vi.fn> };

function open(deps = testDeps(), svc = fakePrint(), onClose = vi.fn()) {
  const view = render(
    <DepsProvider deps={deps}>
      <PrintProvider service={svc}>
        <PrinterSetup onClose={onClose} />
      </PrintProvider>
    </DepsProvider>,
  );
  return { deps, svc, onClose, view, user: userEvent.setup() };
}

const click = (user: ReturnType<typeof userEvent.setup>, name: string | RegExp) => user.click(screen.getByRole('button', { name }));

describe('PrinterSetup', () => {
  it('goes from Bluetooth to a saved printer, answering by picture', async () => {
    const { deps, svc, user, onClose } = open();
    await user.click(await screen.findByRole('button', { name: /^Bluetooth/ }));
    await click(user, 'Show paired devices');
    await user.click(await screen.findByRole('button', { name: /LP8801/ }));
    await click(user, 'Next');
    await click(user, 'Print test page');
    expect(svc.printSetupTest).toHaveBeenCalledWith(expect.objectContaining({ cut: 'full', kickDrawer: false }));
    await click(user, 'Next');
    await click(user, /Both fit on one line/);
    await click(user, /hanging on/);
    await click(user, 'Try to open the drawer');
    expect(svc.openDrawer).toHaveBeenCalledOnce();
    await click(user, /The drawer opened/);
    await click(user, 'Next');
    expect(await loadPrinterConfig(deps)).toBeNull();
    await click(user, 'Save printer');
    expect(await screen.findByText('Printer saved.')).toBeInTheDocument();
    expect(await loadPrinterConfig(deps)).toEqual({
      connection: { kind: 'bluetooth', address: 'AA:BB:CC:DD:EE:01', name: 'LP8801' },
      cut: 'partial',
      kickDrawer: true,
      paperWidth: 48,
    });
    expect(await deps.db.meta.get('printerSetupDraft')).toBeUndefined();
    await click(user, 'Done');
    expect(onClose).toHaveBeenCalled();
  });

  it('every step can be skipped and gone back to', async () => {
    const { user } = open();
    await screen.findByRole('button', { name: /USB cable/ });
    for (let i = 0; i < 4; i++) await click(user, 'Skip this step');
    expect(screen.getByRole('heading', { name: 'Save this printer' })).toBeInTheDocument();
    expect(screen.getByText('Find your printer first.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save printer' })).toBeNull();
    await click(user, 'Back');
    expect(screen.getByRole('heading', { name: 'Does this look right?' })).toBeInTheDocument();
    await click(user, /1\. Connection/);
    expect(screen.getByRole('heading', { name: 'How is your printer connected?' })).toBeInTheDocument();
  });

  it('resumes where it was left, with what was typed', async () => {
    const first = open();
    await first.user.click(await screen.findByRole('button', { name: /Wi-Fi or network/ }));
    await first.user.type(screen.getByLabelText('Printer address'), '192.168.1.50');
    await click(first.user, 'Next');
    await click(first.user, 'Finish later');
    expect(first.onClose).toHaveBeenCalled();
    first.view.unmount();
    const again = open(first.deps);
    expect(await screen.findByRole('heading', { name: 'Print a test page' })).toBeInTheDocument();
    await click(again.user, 'Print test page');
    expect(again.svc.printSetupTest).toHaveBeenCalledWith(expect.objectContaining({ connection: { kind: 'lan', host: '192.168.1.50', port: 9100 } }));
  });

  it('starts from the saved printer when there is no unfinished setup', async () => {
    const deps = testDeps();
    await savePrinterConfig(deps, { connection: { kind: 'lan', host: '10.0.0.9', port: 9100 }, cut: 'none', kickDrawer: false });
    const { user } = open(deps);
    await user.click(await screen.findByRole('button', { name: /2\. Find it/ }));
    expect(screen.getByLabelText('Printer address')).toHaveValue('10.0.0.9');
  });

  it('a failed test says in plain words what to try, and the setup goes on', async () => {
    const svc = fakePrint({
      printSetupTest: vi.fn(async () => {
        throw new PrinterError('unreachable');
      }),
    });
    const { user } = open(testDeps(), svc);
    await user.click(await screen.findByRole('button', { name: /^Bluetooth/ }));
    await click(user, 'Show paired devices');
    await user.click(await screen.findByRole('button', { name: /LP8801/ }));
    await click(user, 'Next');
    await click(user, 'Print test page');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('cannot reach the printer');
    expect(alert).toHaveTextContent('paired');
    await click(user, 'Skip this step');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('goes from a USB cable to a saved printer, explaining the permission before asking', async () => {
    const { deps, svc, user } = open();
    await user.click(await screen.findByRole('button', { name: /USB cable/ }));
    expect(screen.getByText(/you may need an OTG adapter/)).toBeInTheDocument();
    await click(user, 'Find USB printers');
    await user.click(await screen.findByRole('button', { name: /Acme Receipt printer/ }));
    expect(screen.getByText(/Android asks whether TenzPOS may use this USB device/)).toBeInTheDocument();
    expect(native.usbAccess).not.toHaveBeenCalled();
    await click(user, 'Allow and use this printer');
    expect(await screen.findByText(/Chosen: Acme Receipt printer/)).toBeInTheDocument();
    await click(user, 'Next');
    await click(user, 'Print test page');
    const connection = { kind: 'usb', vendorId: 1155, productId: 22304, serialNumber: 'A1', name: 'Acme Receipt printer' };
    expect(svc.printSetupTest).toHaveBeenCalledWith(expect.objectContaining({ connection }));
    await click(user, 'Next');
    await click(user, /The drawer opened/);
    await click(user, 'Skip this step');
    await click(user, 'Save printer');
    expect(await screen.findByText('Printer saved.')).toBeInTheDocument();
    expect(await loadPrinterConfig(deps)).toMatchObject({ connection, kickDrawer: true });
  });

  it('takes a device that does not say it is a printer only with the owner\'s PIN', async () => {
    native.usbList.mockResolvedValue([{ vendorId: 1, productId: 2, name: 'Gadget', manufacturer: '', printer: false }]);
    const deps = testDeps();
    await seedDemo(deps);
    const { user } = open(deps);
    await user.click(await screen.findByRole('button', { name: /USB cable/ }));
    await click(user, 'Find USB printers');
    await user.click(await screen.findByRole('button', { name: /Gadget/ }));
    await click(user, 'Allow and use this printer');
    expect(screen.getByText(/It does not say it is a printer/)).toBeInTheDocument();
    expect(native.usbAccess).not.toHaveBeenCalled();
    for (const d of '111111') await user.click(screen.getByRole('button', { name: d }));
    expect(await screen.findByText(/Chosen: Gadget/)).toBeInTheDocument();
    expect(native.usbAccess).toHaveBeenCalledWith(expect.objectContaining({ vendor: true }));
  });

  it('a refused USB permission says what to do', async () => {
    native.usbAccess.mockRejectedValue(new PrinterError('permission_denied'));
    const { user } = open();
    await user.click(await screen.findByRole('button', { name: /USB cable/ }));
    await click(user, 'Find USB printers');
    await user.click(await screen.findByRole('button', { name: /Acme/ }));
    await click(user, 'Allow and use this printer');
    expect(await screen.findByRole('alert')).toHaveTextContent('not allowed to use the USB printer');
  });

  it('sets up an office printer: a paper size, no drawer questions', async () => {
    const { deps, svc, user } = open();
    await user.click(await screen.findByRole('button', { name: /Another printer/ }));
    expect(screen.getByText('This printer cannot open a cash drawer.')).toBeInTheDocument();
    await click(user, 'A5');
    await click(user, 'Next');
    await click(user, 'Print test page');
    expect(svc.printSetupTest).toHaveBeenCalledWith(expect.objectContaining({ connection: { kind: 'system', paper: 'a5' } }));
    await click(user, 'Next');
    expect(screen.getByRole('heading', { name: 'Does the page look right?' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try to open the drawer' })).toBeNull();
    await click(user, 'Next');
    expect(screen.getByText('No cash drawer: this printer cannot open one')).toBeInTheDocument();
    await click(user, 'Save printer');
    expect(await screen.findByText('Printer saved.')).toBeInTheDocument();
    expect(await loadPrinterConfig(deps)).toEqual({ connection: { kind: 'system', paper: 'a5' }, cut: 'none', kickDrawer: false, paperWidth: 48 });
  });

  it('says so when nothing is paired', async () => {
    native.list.mockResolvedValue([]);
    const { user } = open();
    await user.click(await screen.findByRole('button', { name: /^Bluetooth/ }));
    await click(user, 'Show paired devices');
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing is paired yet');
  });

  it('has help for every printer error', () => {
    const codes: PrinterErrorCode[] = ['not_configured', 'unreachable', 'timeout', 'write_failed', 'bluetooth_off', 'permission_denied', 'unsupported', 'no_drawer'];
    for (const code of codes) {
      const h = printerHelp(new PrinterError(code), 'lan');
      expect(h.title).not.toBe('Printing failed.');
      expect(h.tries.length).toBeGreaterThan(0);
    }
    expect(printerHelp(new Error('x'), null).title).toBe('Printing failed.');
  });
});

describe('PrinterSettings', () => {
  it('opens the guided setup and comes back', async () => {
    const user = userEvent.setup();
    render(
      <DepsProvider deps={testDeps()}>
        <PrinterSettings />
      </DepsProvider>,
    );
    await click(user, 'Set up step by step');
    expect(await screen.findByRole('heading', { name: 'Set up your printer' })).toBeInTheDocument();
    await click(user, 'Finish later');
    expect(screen.getByRole('button', { name: 'Save printer' })).toBeInTheDocument();
  });

  it('saves an office printer without any drawer controls', async () => {
    const deps = testDeps();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={deps}>
        <PrinterSettings />
      </DepsProvider>,
    );
    await user.selectOptions(screen.getByLabelText('Connection'), 'system');
    expect(screen.queryByRole('button', { name: 'Open cash drawer' })).toBeNull();
    expect(screen.queryByLabelText('Open cash drawer with sale receipts')).toBeNull();
    await click(user, 'Save printer');
    await vi.waitFor(async () => expect((await loadPrinterConfig(deps))?.connection).toEqual({ kind: 'system', paper: 'a4' }));
  });

  it('changes "Print in my language"', async () => {
    const deps = testDeps();
    const user = userEvent.setup();
    render(
      <DepsProvider deps={deps}>
        <PrinterSettings />
      </DepsProvider>,
    );
    await user.selectOptions(screen.getByLabelText(/Print in my language/), 'text');
    await vi.waitFor(async () => expect((await deps.db.meta.get('printLanguage'))?.value).toBe('text'));
  });
});
