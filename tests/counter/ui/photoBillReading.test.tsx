import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider } from '../../../src/counter/ui/SyncContext';
import { PhotoBill } from '../../../src/counter/ui/screens/PhotoBill';
import { TransientSyncError } from '../../../src/counter/sync/transport';
import { clearQueue, queued } from '../../../src/shared/billQueue';
import type { Read } from '../../../src/shared/readText';
import type { Staff } from '../../../src/counter/db/schema';
import { testDeps } from '../helpers';

afterEach(async () => {
  cleanup();
  await clearQueue();
});

const staff = { id: 'stf1', name: 'Ben', role: 'staff' } as Staff;
const file = new File(['x'], 'bill.jpg', { type: 'image/jpeg' });
const paper = 'TEPUNG JAYA SDN BHD\nTAX INVOICE\nInvoice No: INV-77\nFlour 25kg 180.00\nTOTAL PAYABLE RM 180.00';

function show(read: Read) {
  render(
    <DepsProvider deps={testDeps()}>
      <SyncProvider initial={{ ...NO_SYNC, transport: { rpc: vi.fn(async () => { throw new TransientSyncError('offline', { cause: new TypeError('fetch') }); }) } }} makeClient={() => { throw new Error('no'); }}>
        <PhotoBill staff={staff} read={read} prepare={async () => ({ mime: 'image/jpeg', data: '/9j/AAAA', quality: 'good', problem: '' })} />
      </SyncProvider>
    </DepsProvider>,
  );
  return userEvent.setup();
}

const supplier = () => screen.getByLabelText('Supplier') as HTMLInputElement;
const total = () => screen.getByLabelText('Total (RM)') as HTMLInputElement;
const save = () => screen.getByRole('button', { name: /Save the bill/ });

describe('a bill read from its photo at the counter', () => {
  it('fills only empty fields, marks them, and saves only once each was checked', async () => {
    const user = show(async () => ({ text: paper, confidence: 90 }));
    await user.type(supplier(), 'My own name');
    await user.upload(screen.getByLabelText('Photo of page 1'), file);
    expect(await screen.findByText('1 page added.', { exact: false })).toBeInTheDocument();
    expect(supplier().value).toBe('My own name');
    expect(total().value).toBe('180.00');
    await user.click(save());
    expect(screen.getByText('Check what was read from the photo, then save.')).toBeInTheDocument();
    expect(await queued()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'The total is right' }));
    await user.clear(screen.getByLabelText('Invoice number'));
    await user.type(screen.getByLabelText('Invoice number'), 'INV-78');
    await user.click(save());
    expect(await screen.findByText(/Saved on this tablet/)).toBeInTheDocument();
    expect((await queued())[0]!.p).toMatchObject({ supplier_name: 'My own name', number: 'INV-78', total_sen: 18000 });
    expect((await queued())[1]!.p).not.toHaveProperty('text');
  });

  it('asks for a retake when the reader finds almost nothing, and still lets the page be kept', async () => {
    const user = show(async () => ({ text: '~ x', confidence: 20 }));
    await user.upload(screen.getByLabelText('Photo of page 1'), file);
    expect(await screen.findByText("We can't read this, please retake.")).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Keep it anyway/ }));
    await user.click(save());
    expect(await screen.findByText(/Saved on this tablet/)).toBeInTheDocument();
    expect((await queued())[1]!.p).toMatchObject({ quality: 'unclear', problem: "We can't read this, please retake." });
  });

  it('never waits on a reader that fails or hangs', async () => {
    const user = show(async () => { throw new Error('no reader'); });
    await user.upload(screen.getByLabelText('Photo of page 1'), file);
    expect(await screen.findByText('1 page added.', { exact: false })).toBeInTheDocument();
    cleanup();
    const again = show(() => new Promise(() => undefined));
    await again.upload(screen.getByLabelText('Photo of page 1'), file);
    await again.click(await screen.findByRole('button', { name: 'Do not wait' }));
    expect(await screen.findByText('1 page added.', { exact: false })).toBeInTheDocument();
  });
});
