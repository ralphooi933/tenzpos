import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirstChoice } from '../../src/solo/FirstChoice';
import { onlyCopy, SOLO_LOCK } from '../../src/solo/onlyCopy';

/** Web Locks as far as onlyCopy uses it: one holder per name. */
function fakeLocks(): LockManager {
  const held = new Set<string>();
  return {
    request: async (name: string, _o: unknown, run: (lock: object | null) => unknown) => {
      if (held.has(name)) return run(null);
      held.add(name);
      return run({ name });
    },
  } as unknown as LockManager;
}

afterEach(cleanup);

describe('one tab at a time', () => {
  it('gives the shop to the first tab only', async () => {
    const locks = fakeLocks();
    const spy = vi.spyOn(locks, 'request');
    expect(await onlyCopy(locks)).toBe(true);
    expect(await onlyCopy(locks)).toBe(false);
    expect(spy).toHaveBeenCalledWith(SOLO_LOCK, { ifAvailable: true }, expect.any(Function));
  });
});

describe('the first screen on a computer', () => {
  it('offers this computer', async () => {
    render(<FirstChoice computer onChoose={() => undefined} />);
    (await import('@testing-library/user-event')).default.click(screen.getByRole('button', { name: /A shop or restaurant/ }));
    expect(await screen.findByRole('button', { name: /On this computer \(free\)/ })).toBeInTheDocument();
  });

  it('explains a browser that cannot, and still offers a server', async () => {
    render(<FirstChoice computer problem="This browser is too old." onChoose={() => undefined} />);
    (await import('@testing-library/user-event')).default.click(screen.getByRole('button', { name: /A shop or restaurant/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This browser is too old.');
    expect(screen.queryByRole('button', { name: /\(free\)/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /On a server/ })).toBeInTheDocument();
  });
});
