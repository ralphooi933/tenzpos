import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider } from '../../../src/counter/ui/SyncContext';
import { PhotoBill } from '../../../src/counter/ui/screens/PhotoBill';
import { RejectedSyncError, TransientSyncError } from '../../../src/counter/sync/transport';
import { clearQueue, queued } from '../../../src/shared/billQueue';
import type { Staff } from '../../../src/counter/db/schema';
import { testDeps } from '../helpers';

afterEach(async () => {
  cleanup();
  await clearQueue();
});

const staff = { id: 'stf1', name: 'Ben', role: 'staff' } as Staff;
const file = new File(['x'], 'bill.jpg', { type: 'image/jpeg' });

function show(rpc: (name: string, args: Record<string, unknown>) => Promise<unknown>) {
  const spy = vi.fn(rpc);
  const view = render(
    <DepsProvider deps={testDeps()}>
      <SyncProvider initial={{ ...NO_SYNC, transport: { rpc: spy } }} makeClient={() => { throw new Error('no'); }}>
        <PhotoBill staff={staff} prepare={async () => ({ mime: 'image/jpeg', data: '/9j/AAAA', quality: 'good', problem: '' })} />
      </SyncProvider>
    </DepsProvider>,
  );
  return { spy, view };
}

async function fill(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('Supplier'), 'Kedai Telur');
  await user.type(screen.getByLabelText('Total (RM)'), '42.00');
  await user.upload(screen.getByLabelText('Photo of page 1'), file);
  expect(await screen.findByText('1 page added.', { exact: false })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /Save the bill/ }));
}

const info = { available: true, used: 900, limit: 1000 };

describe('photographing a bill at the counter', () => {
  it('keeps the bill and its photo without a connection and sends them once it is back, the draft first', async () => {
    const user = userEvent.setup();
    let online = false;
    const { spy } = show(async (name) => {
      if (!online) throw new TransientSyncError('offline', { cause: new TypeError('fetch') });
      return name === 'bill_counter_info' ? info : { status: 'ok' };
    });
    await fill(user);
    expect(await screen.findByText(/Saved on this tablet/)).toBeInTheDocument();
    expect((await queued()).map((q) => q.fn)).toEqual(['bill_counter_draft', 'bill_counter_photo']);
    online = true;
    spy.mockClear();
    await user.click(screen.getByRole('button', { name: 'Send now' }));
    expect(await screen.findByText(/You have used 900 of 1000 photos/)).toBeInTheDocument();
    expect(await queued()).toEqual([]);
    const sent = spy.mock.calls.filter(([n]) => n !== 'bill_counter_info');
    expect(sent.map(([n]) => n)).toEqual(['bill_counter_draft', 'bill_counter_photo']);
    expect(sent[0]![1]).toMatchObject({ p: { staff_id: 'stf1', supplier_name: 'Kedai Telur', total_sen: 4200 } });
  });

  it('keeps what the server refused until the person removes it', async () => {
    const user = userEvent.setup();
    show(async (name) => {
      if (name === 'bill_counter_info') return info;
      throw new RejectedSyncError('no permission (purchasing)');
    });
    await fill(user);
    expect(await screen.findByText(/Kedai Telur: not accepted: no permission/)).toBeInTheDocument();
    // The photo waits behind its refused draft.
    expect(await queued()).toHaveLength(2);
  });
});
