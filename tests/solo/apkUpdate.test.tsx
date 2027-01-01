// The free Android app tells its owner about a newer one, and never says anything that is not a real, newer release.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApkNotice } from '../../src/solo/ApkNotice';
import { askLater, newApk, readRelease } from '../../src/solo/apkUpdate';

const native = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/counter/native/platform', async (load) => ({ ...(await load<object>()), isNative: () => native.on }));

const release = (tag: string, o: object = {}) => ({
  tag_name: tag,
  html_url: `https://github.com/ralphooi933/tenzpos/releases/tag/${tag}`,
  assets: [{ name: 'tenzpos.apk' }],
  ...o,
});
const DAY = 86_400_000;
const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  native.on = true;
});
afterEach(() => vi.restoreAllMocks());

describe('reading the release list', () => {
  it('accepts only a newer, finished release with an app file on our own page', () => {
    expect(readRelease(release('v0.2.0'), '0.1.0')?.version).toBe('0.2.0');
    expect(readRelease(release('v0.1.0'), '0.1.0')).toBeNull();
    expect(readRelease(release('v0.2.0', { prerelease: true }), '0.1.0')).toBeNull();
    expect(readRelease(release('v0.2.0', { assets: [] }), '0.1.0')).toBeNull();
    expect(readRelease(release('v0.2.0', { html_url: 'https://elsewhere.test/releases/' }), '0.1.0')).toBeNull();
    for (const junk of [null, {}, [], 'x', release('newest')]) expect(readRelease(junk, '0.1.0')).toBeNull();
  });

  it('asks once a day, is quiet without internet, and waits a day after Later', async () => {
    const now = Date.now();
    const down = vi.fn(async () => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    expect(await newApk('0.1.0', now, down)).toBeNull();
    const ask = answer(release('v0.2.0'));
    expect((await newApk('0.1.0', now, ask))?.version).toBe('0.2.0');
    expect((await newApk('0.1.0', now + 1000, ask))?.version).toBe('0.2.0');
    expect(ask).toHaveBeenCalledTimes(1);
    askLater(now + 1000);
    expect(await newApk('0.1.0', now + 2000, ask)).toBeNull();
    // Installed since: nothing more to say, even from what was remembered.
    expect(await newApk('0.2.0', now + 2000, ask)).toBeNull();
    expect((await newApk('0.1.0', now + 2 * DAY, ask))?.version).toBe('0.2.0');
    localStorage.clear();
    expect(await newApk('0.1.0', now, answer({}, 404))).toBeNull();
  });
});

describe('the message', () => {
  const found = async () => ({ version: '0.2.0', url: 'https://github.com/ralphooi933/tenzpos/releases/tag/v0.2.0' });

  it('says to back up first and not to remove the old app', async () => {
    const onBackup = vi.fn();
    render(<ApkNotice onBackup={onBackup} check={found} />);
    await screen.findByText('A new TenzPOS is ready (0.2.0)');
    expect(screen.getByText(/Do not remove the old app/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Get the new version' })).toHaveAttribute('href', expect.stringContaining('/releases/'));
    await userEvent.click(screen.getByRole('button', { name: 'Make a backup' }));
    expect(onBackup).toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByText(/A new TenzPOS/)).toBeNull();
  });

  it('is not shown on a computer, which updates by itself', async () => {
    native.on = false;
    const check = vi.fn(found);
    render(<ApkNotice onBackup={() => undefined} check={check} />);
    await Promise.resolve();
    expect(check).not.toHaveBeenCalled();
  });
});
