import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { loadPrintEntries } from '../../../src/counter/services/kitchen';
import type { PrintService } from '../../../src/counter/printing/service';
import { savePrinterConfig } from '../../../src/counter/printing/config';
import { PrinterError } from '../../../src/counter/printing/types';
import type { Deps } from '../../../src/counter/services/deps';
import { bindDevice } from '../../../src/counter/sync/pull';
import { AuthSyncError, TransientSyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { KitchenDisplay, type KdsState, type KdsTicket } from '../../../src/counter/ui/kitchen/KitchenDisplay';
import { KitchenRunner } from '../../../src/counter/ui/kitchen/KitchenRunner';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { NO_SYNC, SyncProvider } from '../../../src/counter/ui/SyncContext';
import { testDeps } from '../helpers';

afterEach(cleanup);

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const ticket = (id: string, over: Partial<KdsTicket> = {}): KdsTicket => ({
  id, stationId: 'hot', kind: 'new', number: `T1-K${id}`, orderType: 'dine_in', tableName: '5', fromTableName: null, queueNo: null,
  staffName: 'Mei', sentAt: ago(1), doneAt: null,
  lines: [{ id: `${id}a`, name: 'Nasi lemak', qty: 2, addons: ['Egg'], note: 'no sambal', doneAt: null }], ...over,
});
const stations = [{ id: 'hot', name: 'Hot kitchen', amberMin: 10, redMin: 20, active: true }, { id: 'bar', name: 'Drinks', amberMin: 3, redMin: 6, active: true }];

function fakeServer() {
  const state: Omit<KdsState, 'now'> = { outletName: 'Main', stations, open: [], recall: [] };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const control = { down: false };
  const transport: SyncTransport = {
    async rpc(name, args) {
      calls.push({ name, args });
      if (control.down) throw new TransientSyncError('offline');
      if (name === 'kitchen_state') return structuredClone({ ...state, now: new Date().toISOString() });
      return { status: 'ok' };
    },
  };
  return { state, calls, control, transport };
}

const show = (deps: Deps, transport: SyncTransport, node: React.ReactNode, print?: PrintService) =>
  render(
    <DepsProvider deps={deps}>
      <SyncProvider initial={{ ...NO_SYNC, transport }} makeClient={() => { throw new Error('no client'); }}>
        {print ? <PrintProvider service={print}>{node}</PrintProvider> : node}
      </SyncProvider>
    </DepsProvider>,
  );

describe('the kitchen display', () => {
  it('shows tickets with age colours, marks them done, filters by station and recalls', async () => {
    const s = fakeServer();
    s.state.open = [ticket('1', { sentAt: ago(12) }), ticket('2', { stationId: 'bar', sentAt: ago(7), kind: 'void', tableName: null, queueNo: 'T1-004' })];
    s.state.recall = [ticket('3', { doneAt: ago(0.2) }), ticket('4', { doneAt: ago(10), number: 'T1-K4' })];
    const user = userEvent.setup();
    show(testDeps(), s.transport, <KitchenDisplay />);

    const hot = await screen.findByRole('article', { name: /ticket T1-K1, Table 5/ });
    expect(hot.getAttribute('data-late')).toBe('amber');
    expect(within(hot).getByText('12 min')).toBeTruthy();
    expect(within(hot).getByText('* no sambal')).toBeTruthy();
    const bar = screen.getByRole('article', { name: /ticket T1-K2, Queue T1-004/ });
    expect(bar.getAttribute('data-late')).toBe('red');
    expect(within(bar).getAllByText('VOID').length).toBeGreaterThan(0);
    // Just done: still on the board with Undo; done long ago: gone.
    expect(screen.getByRole('article', { name: /ticket T1-K3/ })).toBeTruthy();
    expect(screen.queryByRole('article', { name: /ticket T1-K4/ })).toBeNull();

    await user.click(within(hot).getByRole('button', { name: 'Done' }));
    await user.click(within(hot).getByRole('button', { name: /2x Nasi lemak/ }));
    expect(s.calls.filter((c) => c.name === 'kitchen_mark').map((c) => c.args.p)).toEqual([
      { ticket_id: '1', done: true }, { ticket_id: '1', line_id: '1a', done: true },
    ]);

    await user.click(screen.getByRole('button', { name: 'Drinks' }));
    expect(screen.queryByRole('article', { name: /ticket T1-K1/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'All' }));

    await user.click(screen.getByRole('button', { name: 'Recall' }));
    const list = screen.getByRole('region', { name: 'Recall' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
  });

  it('says loudly when it is not connected, and never just looks empty', async () => {
    const s = fakeServer();
    s.control.down = true;
    show(testDeps(), s.transport, <KitchenDisplay />);
    expect((await screen.findByRole('alert')).textContent).toContain('Not connected');
    expect(screen.queryByText('No orders waiting')).toBeNull();
    s.control.down = false;
    await waitFor(() => expect(screen.getByText('No orders waiting')).toBeTruthy(), { timeout: 5000 });
    expect(screen.queryByRole('alert')).toBeNull();
  }, 10_000);

  it('is what a tablet becomes when a kitchen login signs in', async () => {
    const deps = testDeps();
    await deps.db.settings.put({ id: 'settings', deviceId: 'T1' } as never);
    const client = { auth: { signInWithPassword: async () => ({ error: null }), signOut: vi.fn(async () => ({ error: null })) } };
    const transport: SyncTransport = {
      rpc: async (name) => {
        if (name === 'sync_bootstrap') throw new AuthSyncError('not_provisioned');
        return {};
      },
    };
    const r = await bindDevice(deps, client as never, { url: 'u', anonKey: 'k', email: 'k@x', password: 'p' }, transport);
    expect(r.kitchen).toBe(true);
    expect((await deps.db.meta.get('kitchenMode'))?.value).toBe(true);
    expect(client.auth.signOut).not.toHaveBeenCalled();
  });
});

/** Enough of Web Audio to see what was played: `notes` is the pitch of every note started. */
function fakeAudio() {
  const notes: number[] = [];
  const contexts: FakeContext[] = [];
  class FakeContext {
    state = 'suspended';
    currentTime = 0;
    destination = {};
    onstatechange: (() => void) | null = null;
    constructor() {
      contexts.push(this);
    }
    set(state: string) {
      this.state = state;
      this.onstatechange?.();
    }
    async resume() {
      this.set('running');
    }
    async close() {
      this.state = 'closed';
    }
    createOscillator() {
      const osc = { type: 'sine', frequency: { value: 0 }, connect() {}, start: () => void notes.push(osc.frequency.value), stop() {} };
      return osc;
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
  }
  vi.stubGlobal('AudioContext', FakeContext);
  return { notes, context: () => contexts.at(-1)! };
}

describe('the kitchen display sounds', () => {
  const data = new Map<string, string>();
  beforeEach(() => {
    data.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  const prompt = () => screen.queryByRole('button', { name: 'Tap to turn on sound' });
  const NEXT_POLL = { timeout: 5000 };

  it('asks for a tap, plays a test chime, then sounds for new tickets only, and asks again if suspended', async () => {
    const audio = fakeAudio();
    const s = fakeServer();
    s.state.open = [ticket('1')];
    const user = userEvent.setup();
    show(testDeps(), s.transport, <KitchenDisplay />);
    await screen.findByRole('article', { name: /ticket T1-K1,/ });
    expect(audio.notes).toEqual([]);

    await user.click(prompt()!);
    await waitFor(() => expect(prompt()).toBeNull());
    expect(audio.notes).toEqual([880, 1175]);

    audio.notes.length = 0;
    s.state.open = [ticket('1'), ticket('2'), ticket('3')];
    await waitFor(() => expect(audio.notes).toEqual([880, 1175]), NEXT_POLL);

    act(() => audio.context().set('suspended'));
    expect(prompt()).toBeTruthy();
    await user.click(prompt()!);
    await waitFor(() => expect(prompt()).toBeNull());
  }, 15_000);

  it('chimes for a ticket that arrived during one missed poll, and once for several after a long outage', async () => {
    const audio = fakeAudio();
    const s = fakeServer();
    const user = userEvent.setup();
    show(testDeps(), s.transport, <KitchenDisplay />);
    await screen.findByText('No orders waiting');
    await user.click(prompt()!);
    await waitFor(() => expect(audio.notes).toHaveLength(2));
    audio.notes.length = 0;

    s.control.down = true;
    await screen.findByRole('alert', {}, NEXT_POLL);
    s.state.open = [ticket('1')];
    s.control.down = false;
    await waitFor(() => expect(audio.notes).toEqual([880, 1175]), NEXT_POLL);

    audio.notes.length = 0;
    s.control.down = true;
    await screen.findByRole('alert', {}, NEXT_POLL);
    s.state.open = [ticket('1'), ticket('2'), ticket('3'), ticket('4')];
    const failed = s.calls.length;
    await waitFor(() => expect(s.calls.length).toBeGreaterThan(failed + 1), { timeout: 10_000 });
    expect(audio.notes).toEqual([]);
    s.control.down = false;
    await waitFor(() => expect(audio.notes).toEqual([880, 1175]), NEXT_POLL);
  }, 40_000);

  it('has labelled settings that are kept, and no prompt when sound is off', async () => {
    const audio = fakeAudio();
    const user = userEvent.setup();
    show(testDeps(), fakeServer().transport, <KitchenDisplay />);
    await user.click(screen.getByRole('button', { name: 'Sound' }));
    const sound = screen.getByRole('checkbox', { name: 'Sound' }) as HTMLInputElement;
    const volume = screen.getByRole('combobox', { name: 'Volume' }) as HTMLSelectElement;
    const red = screen.getByRole('checkbox', { name: 'Chime when an order turns red' }) as HTMLInputElement;
    expect([sound.checked, volume.value, red.checked]).toEqual([true, 'medium', true]);

    await user.click(red);
    await user.selectOptions(volume, 'high');
    await user.click(sound);
    expect(prompt()).toBeNull();
    expect(JSON.parse(data.get('kitchenSound')!)).toEqual({ on: false, volume: 'high', overdue: false });
    expect(screen.getByRole('button', { name: 'Sound off' })).toBeTruthy();

    cleanup();
    audio.notes.length = 0;
    show(testDeps(), fakeServer().transport, <KitchenDisplay />);
    await screen.findByText('No orders waiting');
    expect(prompt()).toBeNull();
    expect(audio.notes).toEqual([]);
  });

  it('chimes once when a ticket turns red, unless the reminder is off', async () => {
    for (const overdue of [true, false]) {
      data.set('kitchenSound', JSON.stringify({ on: true, volume: 'low', overdue }));
      const audio = fakeAudio();
      const s = fakeServer();
      s.state.open = [ticket('1', { sentAt: ago(20 - 5 / 60) })];
      const user = userEvent.setup();
      show(testDeps(), s.transport, <KitchenDisplay />);
      const article = await screen.findByRole('article', { name: /ticket T1-K1,/ });
      await user.click(prompt()!);
      await waitFor(() => expect(audio.notes).toHaveLength(2));
      await waitFor(() => expect(article.getAttribute('data-late')).toBe('red'), { timeout: 10_000 });
      const polls = s.calls.length;
      await waitFor(() => expect(s.calls.length).toBeGreaterThan(polls + 1), { timeout: 8000 });
      expect(audio.notes.slice(2)).toEqual(overdue ? [523, 392] : []);
      cleanup();
    }
  }, 30_000);
});

describe('a failed kitchen print on the counter', () => {
  it('stays on screen until Print again works, marked as a reprint', async () => {
    const deps = testDeps();
    await savePrinterConfig(deps, { connection: { kind: 'lan', host: '192.168.1.50', port: 9100 }, cut: 'full', kickDrawer: false });
    let off = true;
    const printKitchen = vi.fn<PrintService['printKitchen']>(async () => {
      if (off) throw new PrinterError('unreachable');
    });
    await deps.db.meta.put({
      key: 'kp:1',
      value: {
        id: '1', stationId: 'hot', status: 'pending', reprint: false, remote: false, at: deps.now().toISOString(),
        slip: { kind: 'new', number: 'T1-K1', stationName: 'Hot kitchen', tableName: '5', fromTableName: null, queueNo: null, orderType: 'dine_in', staffName: 'Mei', sentAt: ago(0), lines: [] },
      },
    });
    const user = userEvent.setup();
    show(deps, fakeServer().transport, <KitchenRunner />, { printKitchen } as unknown as PrintService);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Kitchen ticket not printed');
    expect(alert.textContent).toContain('Table 5');
    off = false;
    await user.click(screen.getByRole('button', { name: 'Print again' }));
    await waitFor(async () => expect((await loadPrintEntries(deps))[0]!.status).toBe('printed'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(printKitchen.mock.calls.at(-1)![1]).toMatchObject({ reprint: true });
  });
});
