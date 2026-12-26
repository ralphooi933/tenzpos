import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { saleOpen, UpdateNotice } from '../../src/pwa/UpdateNotice';
import { applyUpdate, removeServiceWorker, resetUpdates, startUpdates, updateState } from '../../src/pwa/updates';

/** A service worker that answers like sw.js: its own version, and the one it serves. */
function fakeWorker(serving: string, version = 'v2') {
  const sent: string[] = [];
  const state = { serving };
  return {
    sent,
    scriptURL: 'https://pos.example/sw.js',
    addEventListener: () => undefined,
    postMessage(m: { type: string }, [port]: MessagePort[]) {
      sent.push(m.type);
      if (m.type === 'APPLY') state.serving = version;
      port!.postMessage({ version, serving: state.serving });
    },
  };
}

function container(reg: object, controlled = true) {
  const registration = { addEventListener: () => undefined, update: async () => undefined, unregister: vi.fn(async () => true), ...reg };
  return {
    registration,
    controller: controlled ? {} : null,
    register: vi.fn(async () => registration),
    getRegistrations: async () => [registration],
    addEventListener: (_t: string, run: () => void) => setTimeout(run, 0),
  };
}

afterEach(() => {
  cleanup();
  resetUpdates();
  sessionStorage.clear();
});

const start = async (c: ReturnType<typeof container>) => startUpdates(c as unknown as ServiceWorkerContainer);

describe('noticing an update', () => {
  it('says nothing when the newest version is in use', async () => {
    await start(container({ active: fakeWorker('v2') }));
    expect(updateState()).toEqual({ available: false, offlineReady: true });
  });

  it('offers a waiting version, and one that activated while the app was closed', async () => {
    await start(container({ active: fakeWorker('v1', 'v1'), waiting: fakeWorker('v1') }));
    expect(updateState().available).toBe(true);
    resetUpdates();
    await start(container({ active: fakeWorker('v1') }));
    expect(updateState().available).toBe(true);
  });

  it('does not call a first install an update', async () => {
    await start(container({ waiting: fakeWorker('v2') }, false));
    expect(updateState().available).toBe(false);
  });

  it('tells the waiting worker to take over, only when asked, then reloads', async () => {
    const waiting = fakeWorker('v1');
    const c = container({ active: fakeWorker('v1', 'v1'), waiting });
    await start(c);
    expect(waiting.sent).toEqual([]);
    const reload = vi.fn();
    await applyUpdate(reload, c as unknown as ServiceWorkerContainer);
    expect(waiting.sent).toEqual(['APPLY']);
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe('Update now', () => {
  it('waits while a sale is open', async () => {
    const user = userEvent.setup();
    await start(container({ active: fakeWorker('v1') }));
    const apply = vi.fn(async () => undefined);
    render(<UpdateNotice apply={apply} />);
    sessionStorage.setItem('cartDraft', '{"lines":[{}]}');
    await user.click(screen.getByRole('button', { name: 'Update now' }));
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Finish or clear the open sale first');
    sessionStorage.clear();
    await user.click(screen.getByRole('button', { name: 'Update now' }));
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
  });

  it('counts an open box or a cart line as a sale', () => {
    expect(saleOpen()).toBe(false);
    const box = document.createElement('div');
    box.setAttribute('role', 'dialog');
    document.body.append(box);
    expect(saleOpen()).toBe(true);
    box.remove();
  });
});

describe('a server shop', () => {
  it('removes the saved app and its files', async () => {
    const c = container({ active: fakeWorker('v1') });
    const caches = { keys: async () => ['tenzpos-app-v1', 'other'], delete: vi.fn(async () => true) };
    await removeServiceWorker(c as unknown as ServiceWorkerContainer, caches as unknown as CacheStorage);
    expect(c.registration.unregister).toHaveBeenCalled();
    expect(caches.delete).toHaveBeenCalledExactlyOnceWith('tenzpos-app-v1');
  });
});
