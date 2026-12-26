import { describe, expect, it, vi } from 'vitest';
import { UpdateManager } from '../../../src/counter/update/manager';
import type { DownloadedBundle, LatestRelease, Updater } from '../../../src/counter/update/types';

const rel = (version = '1.1.0', minNativeBuild = 1): LatestRelease => ({ version, bundleUrl: 'u', sha256: 'h', minNativeBuild, apkUrl: null });

function fake() {
  let stored: DownloadedBundle | null = null;
  const updater: Updater = {
    nativeBuild: async () => 1,
    downloaded: async () => stored,
    download: vi.fn(async (r: LatestRelease) => {
      await Promise.resolve();
      stored = { id: 'b1', version: r.version, failed: false };
      return stored;
    }),
    apply: vi.fn(async () => {}),
    notifyReady: vi.fn(async () => {}),
  };
  return { updater, set: (b: DownloadedBundle | null) => (stored = b) };
}

function make(over: { updater?: Updater | null; fetchLatest?: () => Promise<LatestRelease | null>; safe?: boolean; now?: () => number } = {}) {
  const f = fake();
  const fetchLatest = vi.fn(over.fetchLatest ?? (async () => rel()));
  const safe = { v: over.safe ?? true };
  const m = new UpdateManager({
    updater: over.updater === undefined ? f.updater : over.updater,
    fetchLatest,
    readiness: () => ({ safe: safe.v }),
    currentVersion: '1.0.0',
    now: over.now,
  });
  return { m, f, fetchLatest, safe };
}

describe('UpdateManager', () => {
  it('throttles checks to one per 30 minutes unless forced', async () => {
    let t = 1_000;
    const { m, fetchLatest } = make({ now: () => t });
    await m.check();
    await m.check();
    expect(fetchLatest).toHaveBeenCalledTimes(1);
    t += 10 * 60_000;
    await m.check();
    expect(fetchLatest).toHaveBeenCalledTimes(1);
    await m.check(true);
    expect(fetchLatest).toHaveBeenCalledTimes(2);
    t += 31 * 60_000;
    await m.check();
    expect(fetchLatest).toHaveBeenCalledTimes(3);
  });

  it('runs one download for two concurrent checks', async () => {
    const { m, f } = make();
    await Promise.all([m.check(), m.check(true)]);
    expect(f.updater.download).toHaveBeenCalledTimes(1);
    expect(m.status().state).toBe('ready');
  });

  it('turns a fetch error into the error state without throwing, and retries next time', async () => {
    let fail = true;
    const { m, fetchLatest } = make({ fetchLatest: async () => (fail ? Promise.reject(new Error('offline')) : rel()) });
    await expect(m.check()).resolves.toBeUndefined();
    expect(m.status().state).toBe('error');
    fail = false;
    await m.check();
    expect(fetchLatest).toHaveBeenCalledTimes(2);
    expect(m.status().state).toBe('ready');
  });

  it('applies once when signed out while ready and safe', async () => {
    const { m, f } = make();
    m.setSignedIn(true);
    await m.check();
    m.setSignedIn(false);
    await vi.waitFor(() => expect(f.updater.apply).toHaveBeenCalledTimes(1));
    expect(f.updater.apply).toHaveBeenCalledWith('b1');
  });

  it('does not apply while unsafe or signed in', async () => {
    const { m, f, safe } = make({ safe: false });
    await m.check();
    m.setSignedIn(false);
    await m.maybeApply();
    expect(f.updater.apply).not.toHaveBeenCalled();
    safe.v = true;
    m.setSignedIn(true);
    await m.maybeApply();
    expect(f.updater.apply).not.toHaveBeenCalled();
  });

  it('onSyncFinished checks then applies when allowed', async () => {
    const { m, f } = make();
    await m.onSyncFinished();
    expect(f.updater.apply).toHaveBeenCalledTimes(1);
  });

  it('never re-downloads a failed bundle for the latest version', async () => {
    const { m, f } = make();
    f.set({ id: 'b0', version: '1.1.0', failed: true });
    await m.check();
    expect(f.updater.download).not.toHaveBeenCalled();
    expect(m.status().state).toBe('up-to-date');
  });

  it('reports native-needed when the build is too old', async () => {
    const { m, f } = make({ fetchLatest: async () => rel('1.1.0', 9) });
    await m.check();
    expect(m.status()).toMatchObject({ state: 'native-needed', version: '1.1.0' });
    expect(f.updater.download).not.toHaveBeenCalled();
  });

  it('retries straight away after a failed download', async () => {
    const { m, f } = make();
    vi.mocked(f.updater.download).mockRejectedValueOnce(new Error('network'));
    await m.onSyncFinished();
    expect(m.status().state).toBe('error');
    await m.onSyncFinished();
    expect(f.updater.download).toHaveBeenCalledTimes(2);
    expect(m.status().state).toBe('ready');
  });

  it('does not apply when someone signs in during the apply checks', async () => {
    const { m, f } = make();
    m.setSignedIn(true);
    await m.check();
    m.setSignedIn(false);
    const original = f.updater.downloaded;
    f.updater.downloaded = async () => {
      const b = await original();
      m.setSignedIn(true);
      return b;
    };
    await m.maybeApply();
    expect(f.updater.apply).not.toHaveBeenCalled();
  });

  it('does not apply a release withdrawn since the last check', async () => {
    for (const fresh of [null, rel('0.9.0')]) {
      let call = 0;
      const { m, f } = make({ fetchLatest: async () => (call++ === 0 ? rel() : fresh) });
      await m.check();
      await m.maybeApply();
      expect(f.updater.apply).not.toHaveBeenCalled();
    }
  });

  it('does not apply when the fresh fetch fails (offline)', async () => {
    let call = 0;
    const { m, f } = make({ fetchLatest: async () => (call++ === 0 ? rel() : Promise.reject(new Error('offline'))) });
    await m.check();
    await m.maybeApply();
    expect(f.updater.apply).not.toHaveBeenCalled();
  });

  it('applies when the fresh fetch still returns the same version', async () => {
    const { m, f, fetchLatest } = make();
    await m.check();
    await m.maybeApply();
    expect(fetchLatest).toHaveBeenCalledTimes(2);
    expect(f.updater.apply).toHaveBeenCalledTimes(1);
  });

  it('sees a synchronous sign-in before any later maybeApply', async () => {
    const { m, f } = make();
    await m.check();
    m.setSignedIn(true);
    await m.maybeApply();
    expect(f.updater.apply).not.toHaveBeenCalled();
  });

  it('is inert with a null updater', async () => {
    const { m, fetchLatest } = make({ updater: null });
    await m.check(true);
    await m.onSyncFinished();
    m.setSignedIn(false);
    expect(fetchLatest).not.toHaveBeenCalled();
    expect(m.status()).toEqual({ state: 'idle', lastCheckedAt: null });
  });
});
