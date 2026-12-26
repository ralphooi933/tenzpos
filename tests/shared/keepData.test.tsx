import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeepDataWarning } from '../../src/solo/KeepData';
import { askToKeep, isKept } from '../../src/solo/persist';

afterEach(cleanup);

/** A browser that refuses until `allow()`. */
function storage() {
  let kept = false;
  let allowed = false;
  return {
    allow: () => void (allowed = true),
    persisted: vi.fn(async () => kept),
    persist: vi.fn(async () => (kept = allowed)),
  };
}
const as = (s: ReturnType<typeof storage>) => s as unknown as StorageManager;

describe('keeping the shop’s data', () => {
  it('warns plainly and stays while the browser refuses, and goes once it agrees', async () => {
    const user = userEvent.setup();
    const s = storage();
    const onBackup = vi.fn();
    render(<KeepDataWarning storage={as(s)} onBackup={onBackup} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your browser may delete your shop’s data if your computer runs low on space. Turn on backup.',
    );
    await user.click(screen.getByRole('button', { name: 'Turn on backup' }));
    expect(onBackup).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Ask the browser again' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    s.allow();
    await user.click(screen.getByRole('button', { name: 'Ask the browser again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('copes with a browser that cannot say', async () => {
    expect(await isKept(undefined)).toBeNull();
    expect(await askToKeep({ persist: () => Promise.reject(new Error('no')) } as unknown as StorageManager)).toBeNull();
    render(<KeepDataWarning storage={undefined} />);
    // jsdom has no storage manager at all, the worst case.
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});
