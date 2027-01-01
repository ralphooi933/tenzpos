import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appleDevice, shareFile } from '../../src/shared/apple';
import { deviceModeOffered } from '../../src/shared/mode';
import { browserProblem } from '../../src/solo/capability';
import { FirstChoice } from '../../src/solo/FirstChoice';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18 Safari/605.1.15';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('iPad and iPhone', () => {
  it('are told apart from a Mac and from Android', () => {
    expect(appleDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', maxTouchPoints: 5 })).toBe('iPhone');
    expect(appleDevice({ userAgent: MAC, maxTouchPoints: 5 })).toBe('iPad');
    expect(appleDevice({ userAgent: MAC, maxTouchPoints: 0 })).toBeNull();
    expect(appleDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile Safari/537.36', maxTouchPoints: 5 })).toBeNull();
    expect(deviceModeOffered(false, true)).toBe(true);
  });

  it('in Safari, shows how to add TenzPOS to the Home Screen and makes no shop there', async () => {
    const onChoose = vi.fn();
    render(<FirstChoice apple="iPad" addFirst onChoose={onChoose} />);
    expect(screen.queryByRole('button', { name: /Restore my shop/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /A shop or restaurant/ }));
    expect(screen.getByRole('region', { name: 'On this iPad (free)' })).toHaveTextContent('Add to Home Screen');
    expect(screen.queryByRole('button', { name: /\(free\)/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /On a server/ }));
    expect(onChoose).toHaveBeenCalledWith({ edition: 'full', run: 'server' });
  });

  it('from the icon, offers the free shop', async () => {
    const onChoose = vi.fn();
    render(<FirstChoice apple="iPhone" onChoose={onChoose} />);
    await userEvent.click(screen.getByRole('button', { name: /A shop or restaurant/ }));
    await userEvent.click(screen.getByRole('button', { name: /On this iPhone \(free\)/ }));
    expect(onChoose).toHaveBeenCalledWith({ edition: 'full', run: 'device' });
  });

  it('says to update an iPad that is too old', async () => {
    const env = { secure: true, compileWasm: () => undefined, openDatabase: async () => undefined, locks: false };
    expect(await browserProblem(env, 'iPad')).toMatch(/Software Update/);
  });
});

describe('sending a file from an iPad or iPhone', () => {
  const blob = new Blob(['x']);
  const nav = (share: () => Promise<void>, can = true) => ({ canShare: () => can, share }) as unknown as Navigator;
  const named = (name: string) => Object.assign(new Error(name), { name });

  it('tells sent, cancelled and not possible apart', async () => {
    expect(await shareFile('a.csv', blob, nav(async () => undefined))).toBe(true);
    expect(await shareFile('a.csv', blob, nav(() => Promise.reject(named('AbortError'))))).toBe(false);
    expect(await shareFile('a.csv', blob, nav(async () => undefined, false))).toBeNull();
  });

  it('asks for a new tap when the first one is too old', async () => {
    const share = vi.fn().mockRejectedValueOnce(named('NotAllowedError')).mockResolvedValue(undefined);
    const sent = shareFile('shop.tenzpos', blob, nav(share));
    await userEvent.click(await screen.findByRole('button', { name: 'Save or send it' }));
    expect(await sent).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('lets the person cancel that question', async () => {
    const sent = shareFile('shop.tenzpos', blob, nav(() => Promise.reject(named('NotAllowedError'))));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await sent).toBe(false);
  });
});
