import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { savePrinterConfig } from '../../../src/counter/printing/config';
import type { PrintService } from '../../../src/counter/printing/service';
import { seedDemo } from '../../../src/counter/db/seed';
import { useApproval } from '../../../src/counter/ui/components/Approval';
import { Dialog } from '../../../src/counter/ui/components/Dialog';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { PrinterSettings } from '../../../src/counter/ui/screens/PrinterSettings';
import { testDeps } from '../helpers';

afterEach(cleanup);

const enterPin = async (user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, pin: string) => {
  for (const d of pin) await user.click(within(dialog).getByRole('button', { name: d }));
};

describe('the manager PIN box', () => {
  it('is asked for on the printer screen, and opens the drawer once a manager agrees', async () => {
    const deps = testDeps();
    await seedDemo(deps);
    await savePrinterConfig(deps, { connection: { kind: 'lan', host: '192.168.1.5', port: 9100 }, cut: 'full', kickDrawer: true } as Parameters<typeof savePrinterConfig>[1]);
    const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
    const openDrawer = vi.fn(async () => {});
    const user = userEvent.setup();
    render(
      <DepsProvider deps={deps}>
        <PrintProvider service={{ openDrawer } as unknown as PrintService}>
          <PrinterSettings staff={aina} />
        </PrintProvider>
      </DepsProvider>,
    );
    await user.click(await screen.findByRole('button', { name: 'Open cash drawer' }));
    const pin = await screen.findByRole('dialog', { name: 'Ask a manager to open the drawer' });
    expect(openDrawer).not.toHaveBeenCalled();
    await enterPin(user, pin, '111111');
    await vi.waitFor(() => expect(openDrawer).toHaveBeenCalledOnce());
  });

  it('lies above a dialog that comes after it in the page, and Escape closes only the PIN box', async () => {
    const onClose = vi.fn();
    function Page() {
      const approval = useApproval({ role: 'staff' });
      return (
        <>
          {approval.dialog}
          <Dialog title="Line" onClose={onClose}>
            <button type="button" onClick={() => approval.require('void_line', () => undefined, { pin: true })}>
              Remove
            </button>
          </Dialog>
        </>
      );
    }
    const user = userEvent.setup();
    render(
      <DepsProvider deps={testDeps()}>
        <Page />
      </DepsProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    const pin = await screen.findByRole('dialog', { name: 'Ask a manager' });
    expect(pin.parentElement).toHaveClass('z-[60]');
    expect(screen.getByRole('dialog', { name: 'Line' }).parentElement).toHaveClass('z-50');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Ask a manager' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
