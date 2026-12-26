// @vitest-environment jsdom
// A bill's waiting photos stay on the device until the server has each one.
import 'fake-indexeddb/auto';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DepsProvider } from '../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider } from '../../src/counter/ui/SyncContext';
import { PhotoBill } from '../../src/counter/ui/screens/PhotoBill';
import type { Staff } from '../../src/counter/db/schema';
import { clearQueue, queued, queueSends, sendQueued, type QueuedSend } from '../../src/shared/billQueue';
import { testDeps } from '../counter/helpers';

afterEach(async () => {
  cleanup();
  await clearQueue();
});

const bill = (): QueuedSend[] => [
  { id: 'b', fn: 'bill_counter_draft', p: {}, bill: 'b', label: 'Bill', createdAt: 1 },
  { id: 'p1', fn: 'bill_counter_photo', p: { data: 'one' }, bill: 'b', label: 'Bill, page 1', createdAt: 2 },
  { id: 'p2', fn: 'bill_counter_photo', p: { data: 'two' }, bill: 'b', label: 'Bill, page 2', createdAt: 3 },
];
const staff = { id: 'stf1', name: 'Ben', role: 'staff' } as Staff;
const photo = { mime: 'image/jpeg' as const, data: '/9j/AAAA', quality: 'good' as const, problem: '' };

describe('photos of a bill that was accepted', () => {
  it('stay on the device when the connection is lost after the bill and before its photos', async () => {
    await queueSends(bill());
    const r = await sendQueued(async (fn) => {
      if (fn === 'bill_counter_photo') throw new Error('offline');
      return { status: 'ok' };
    }, () => null);
    expect((await queued()).map((s) => s.id)).toEqual(['p1', 'p2']);
    expect(r.waiting).toBe(2);
  });

  it('are still stored while the first photo is being sent (the app may be closed)', async () => {
    await queueSends(bill());
    let during: string[] = [];
    await sendQueued(async (fn) => {
      if (fn === 'bill_counter_photo' && !during.length) during = (await queued()).map((s) => s.id).concat('seen');
      return { status: 'ok' };
    }, () => null);
    expect(during).toEqual(['p1', 'p2', 'seen']);
  });

  it.each(['limit', 'full'])('stay with their reason when the server answers "%s"', async (status) => {
    await queueSends(bill());
    const r = await sendQueued(async (fn) => ({ status: fn === 'bill_counter_photo' ? status : 'ok' }), () => null);
    expect(r.problems.map((s) => s.id)).toEqual(['p1', 'p2']);
  });

  it('are not reported as sent on the counter screen when they were not', async () => {
    const user = userEvent.setup();
    render(
      <DepsProvider deps={testDeps()}>
        <SyncProvider initial={{ ...NO_SYNC, transport: { rpc: async (name) => {
          if (name === 'bill_counter_info') return { available: true, used: 0, limit: 1000 };
          if (name === 'bill_counter_photo') throw new Error('offline');
          return { status: 'ok' };
        } } }} makeClient={() => { throw new Error('no'); }}>
          <PhotoBill staff={staff} prepare={async () => photo} read={async () => null} />
        </SyncProvider>
      </DepsProvider>,
    );
    await user.type(screen.getByLabelText('Total (RM)'), '42.00');
    await user.upload(screen.getByLabelText('Photo of page 1'), new File(['x'], 'b.jpg', { type: 'image/jpeg' }));
    await screen.findByText(/1 page added/);
    await user.click(screen.getByRole('button', { name: /Save the bill/ }));
    await waitFor(() => expect(screen.getByText(/^Sent\.|^Saved on this tablet/)).toBeInTheDocument());
    expect(screen.queryByText(/^Sent\./)).toBeNull();
  });
});
