// @vitest-environment jsdom
// Mistakes and accidents in the apps' own screens that once went wrong.
import 'fake-indexeddb/auto';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DepsProvider } from '../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider } from '../../src/counter/ui/SyncContext';
import { PhotoBill } from '../../src/counter/ui/screens/PhotoBill';
import { RejectedSyncError } from '../../src/counter/sync/transport';
import { GatewayError } from '../../src/backoffice/data/gateway';
import { keepReceipt, sendReceipts } from '../../src/backoffice/ui/books/ReceiptPhoto';
import { BillPhotoPicker } from '../../src/shared/BillPhotoPicker';
import { clearQueue, dropSend, queued, queueSends, sendQueued } from '../../src/shared/billQueue';
import type { BoDeps } from '../../src/backoffice/deps';
import type { Staff } from '../../src/counter/db/schema';
import { articleForScreen, articlesFor, answersFor, bodyFor, type Reader } from '../../src/help/content';
import { matchAnswers, searchArticles } from '../../src/help/search';
import { HelpButton } from '../../src/help/HelpButton';
import { testDeps } from '../counter/helpers';

// What a browser does when the help file cannot be fetched: offline, or replaced by a newer deploy.
vi.mock('../../src/help/HelpPanel', () => {
  throw new TypeError('Failed to fetch dynamically imported module');
});

afterEach(async () => {
  cleanup();
  await clearQueue();
});

const photo = { mime: 'image/jpeg' as const, data: '/9j/AAAA', quality: 'good' as const, problem: '' };
const staff = { id: 'stf1', name: 'Ben', role: 'staff' } as Staff;

describe('help that cannot load (P2-5)', () => {
  it('says so and leaves the screen and what was typed alone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    render(<div><input aria-label="Bill" /><HelpButton screen="/x" reader={{ run: 'hosted', edition: 'full', role: 'owner' }} /></div>);
    await user.type(screen.getByLabelText('Bill'), 'half typed');
    await user.click(screen.getByRole('button', { name: 'Help for this page' }));
    expect(await screen.findByText('Help could not load. Try again.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Help could not load. Try again.')).toBeInTheDocument();
    expect(screen.getByLabelText('Bill')).toHaveValue('half typed');
  });
});

describe('the photo queue', () => {
  it('keeps a shop\'s receipt for that shop (P2-4)', async () => {
    let shop = 'A';
    let offline = true;
    const got: string[] = [];
    const deps = {
      gw: {
        rpc: async () => {
          if (offline) throw new GatewayError('other', 'offline');
          got.push(shop);
          return { status: 'ok' };
        },
      },
    } as unknown as BoDeps;
    await keepReceipt(deps, 'expense-of-A', photo, 'A');
    offline = false;
    shop = 'B'; // the owner switches shop, or someone else signs in on this browser
    await sendReceipts(deps, 'B');
    expect(got).toEqual([]);
    expect(await queued()).toHaveLength(1);
    shop = 'A';
    await sendReceipts(deps, 'A');
    expect(got).toEqual(['A']);
    expect(await queued()).toHaveLength(0);
  });

  it('does not send one with no shop noted as if it were the open shop\'s (P2-4)', async () => {
    await queueSends([{ id: 'x', fn: 'bo_money_write', p: {}, bill: 'x', label: 'Receipt', createdAt: 1 }]);
    const rpc = vi.fn(async () => ({ status: 'ok' }));
    await sendReceipts({ gw: { rpc } } as unknown as BoDeps, 'B');
    expect(rpc).not.toHaveBeenCalled();
    expect(await queued()).toHaveLength(1);
  });

  it('says a refused bill was not accepted, holds its photo back, and sends both on Try again (P2-6)', async () => {
    const user = userEvent.setup();
    let available = false;
    const calls: string[] = [];
    render(
      <DepsProvider deps={testDeps()}>
        <SyncProvider initial={{ ...NO_SYNC, transport: { rpc: async (name) => {
          if (name === 'bill_counter_info') return { available, used: 0, limit: 1000 };
          calls.push(name);
          if (!available) throw new RejectedSyncError('bookkeeping is not part of this shop\'s plan');
          return { status: 'ok' };
        } } }} makeClient={() => { throw new Error('no'); }}>
          <PhotoBill staff={staff} prepare={async () => photo} read={async () => null} />
        </SyncProvider>
      </DepsProvider>,
    );
    await screen.findByText(/Bookkeeping is not part of this shop's plan/);
    await user.type(screen.getByLabelText('Total (RM)'), '42.00');
    await user.upload(screen.getByLabelText('Photo of page 1'), new File(['x'], 'b.jpg', { type: 'image/jpeg' }));
    await screen.findByText(/1 page added/);
    await user.click(screen.getByRole('button', { name: /Save the bill/ }));
    expect(await screen.findByText(/^Not accepted: bookkeeping/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send now' }));
    expect(await screen.findByText(/waiting for its bill/)).toBeInTheDocument();
    expect(calls).toEqual(['bill_counter_draft']);
    available = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(async () => expect(await queued()).toHaveLength(0));
    expect(calls).toEqual(['bill_counter_draft', 'bill_counter_draft', 'bill_counter_photo']);
  });

  it('removing a refused bill removes its photos with it (P2-6)', async () => {
    const item = (id: string, fn: 'bill_counter_draft' | 'bill_counter_photo') => ({ id, fn, p: {}, bill: 'b', label: id, createdAt: 1 });
    await queueSends([item('b', 'bill_counter_draft'), item('p', 'bill_counter_photo')]);
    await dropSend('b');
    expect(await queued()).toEqual([]);
  });

  it('runs a second caller after the first instead of answering it with the first\'s run (P3-3)', async () => {
    const item = (id: string, fn: 'bill_counter_draft' | 'bo_ap_photo') => ({ id, fn, p: {}, bill: id, label: id, createdAt: 1 });
    await queueSends([item('c', 'bill_counter_draft'), item('o', 'bo_ap_photo')]);
    const sent: string[] = [];
    const send = async (fn: string) => { sent.push(fn); return { status: 'ok' }; };
    await Promise.all([
      sendQueued(send, () => null, (s) => s.fn === 'bill_counter_draft'),
      sendQueued(send, () => null, (s) => s.fn === 'bo_ap_photo'),
    ]);
    expect(sent).toEqual(['bill_counter_draft', 'bo_ap_photo']);
  });
});

describe('the photo buttons (P2-7)', () => {
  it('has one that opens the camera and one for a file', () => {
    render(<BillPhotoPicker label="Photo" onPhoto={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Take a photo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose a file' })).toBeInTheDocument();
    expect(screen.getByLabelText('Camera: Photo')).toHaveAttribute('capture', 'environment');
    expect(screen.getByLabelText('Photo')).not.toHaveAttribute('capture');
  });
});

describe('help at the PIN screen and on the bill screen', () => {
  const locked: Reader = { run: 'solo', edition: 'full', role: 'owner' }; // what CounterHelp makes of nobody signed in
  it('tells an owner who forgot the PIN what to do (P3-1)', () => {
    for (const run of ['solo', 'hosted'] as const) {
      const d = articlesFor({ ...locked, run }).find((a) => a.id === 'forgot-pin')!;
      expect(bodyFor(d.body, { ...locked, run }).endsWith('## The owner forgot their PIN')).toBe(false);
    }
  });
  it('knows about backup and restore (P3-1)', () => {
    for (const q of ['restore', 'google drive']) {
      expect(searchArticles(q, articlesFor(locked), locked).filter((d) => ['backup', 'restore'].includes(d.id))).not.toEqual([]);
    }
    expect(matchAnswers('google drive', answersFor(locked))).toBeDefined();
  });
  it('names the buttons of the bill screen (P3-2)', () => {
    const d = articleForScreen('counter:bill', { run: 'hosted', edition: 'full', role: 'cashier' })!;
    expect(d.body).toContain('**Save the bill**');
    expect(d.body).toContain('**Take a photo**');
    expect(d.body).not.toContain('Send now');
  });
});
