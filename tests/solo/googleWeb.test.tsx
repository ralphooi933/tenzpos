// Google Drive on a computer: the sign-in window, its answer, and one tap when the pass has run out.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL, readAnswer, type Answer } from '../../src/solo/backup/googleAnswer';
import { SCOPE, webGoogle } from '../../src/solo/backup/googleWeb';
import type { BackupService } from '../../src/solo/backup/service';
import { emptyState } from '../../src/solo/backup/service';
import { BackupHealth } from '../../src/solo/backup/ui/BackupHealth';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const pass = (o: Partial<Answer> = {}): Answer => ({ state: 's', token: 't1', expiresIn: 3600, scope: SCOPE, ...o });

describe('the pass', () => {
  it('reads what comes back, and nothing without a state', () => {
    expect(readAnswer('#state=s&access_token=t&expires_in=3599&scope=a%20b')).toEqual({ state: 's', token: 't', expiresIn: 3599, scope: 'a b' });
    expect(readAnswer('#state=s&error=access_denied')).toEqual({ state: 's', error: 'access_denied' });
    expect(readAnswer('#access_token=t')).toBeNull();
    expect(readAnswer('')).toBeNull();
  });

  it('is used until its last minute, then needs a tap', async () => {
    vi.useFakeTimers();
    const ask = vi.fn(async () => pass());
    const g = webGoogle('id', ask);
    expect(g.ready).toBe(false);
    await expect(g.get(false)).rejects.toMatchObject({ problem: 'sign-in' });
    expect(await g.get(true)).toBe('t1');
    expect(await g.get(false)).toBe('t1');
    expect(ask).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3590_000);
    expect(g.ready).toBe(false);
    await expect(g.get(false)).rejects.toThrow();
    await g.get(true);
    await g.invalidate('t1');
    expect(g.ready).toBe(false);
  });

  it('says so plainly when access was refused or the box was not ticked', async () => {
    await expect(webGoogle('id', async () => ({ state: 's', error: 'access_denied' })).get(true)).rejects.toThrow(/was not connected/);
    await expect(webGoogle('id', async () => pass({ scope: 'openid' })).get(true)).rejects.toThrow(/tick the box/);
  });

  it('asks Google for this app’s own files only, and takes only the answer to its own question', async () => {
    let url = '';
    vi.spyOn(window, 'open').mockImplementation((u) => ((url = String(u)), { closed: false }) as unknown as Window);
    const g = webGoogle('my-client');
    const got = g.get(true);
    const q = new URL(url);
    expect(q.origin).toBe('https://accounts.google.com');
    expect(q.searchParams.get('scope')).toBe(SCOPE);
    expect(q.searchParams.get('redirect_uri')).toBe(`${window.location.origin}/google.html`);
    const other = new BroadcastChannel(CHANNEL);
    other.postMessage(pass({ state: 'someone-else', token: 'bad' }));
    other.postMessage(pass({ state: q.searchParams.get('state')!, token: 'mine' }));
    expect(await got).toBe('mine');
    other.close();
  });

  it('says what to do when the browser blocks the window', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    await expect(webGoogle('id').get(true)).rejects.toThrow(/Allow pop-ups/);
  });
});

it('offers one tap when a backup is due and the pass has run out', async () => {
  const now = new Date();
  const openDrive = vi.fn(async () => true);
  const service = {
    deps: { now: () => now },
    platform: { files: { canAutoSave: false }, google: { ready: false } },
    unlocked: true,
    activity: null,
    tapNeeded: true,
    openDrive,
    subscribe: () => () => undefined,
    state: async () => ({ ...emptyState(now.toISOString()), method: 'drive', key: {}, lastGoodAt: now.toISOString() }),
  } as unknown as BackupService;
  render(<BackupHealth service={service} onSetup={() => undefined} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Tap here to back up to Google Drive' }));
  expect(openDrive).toHaveBeenCalled();
});
