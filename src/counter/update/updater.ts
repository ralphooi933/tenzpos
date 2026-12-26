import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import type { BundleInfo } from '@capgo/capacitor-updater';
import type { DownloadedBundle, LatestRelease, Updater } from './types';

const toDownloaded = (b: BundleInfo): DownloadedBundle => ({ id: b.id, version: b.version, failed: b.status === 'error' });

/** The native over-the-air updater, or null outside the Android app (browser, tests). */
export function createUpdater(): Updater | null {
  if (!Capacitor.isNativePlatform()) return null;
  return {
    nativeBuild: async () => Number((await App.getInfo()).build),
    downloaded: async () => {
      const { bundles } = await CapacitorUpdater.list();
      const live = bundles.filter((b) => b.id !== 'builtin' && b.status !== 'deleted');
      const newest = live.sort((a, b) => (a.downloaded < b.downloaded ? -1 : a.downloaded > b.downloaded ? 1 : 0)).at(-1);
      return newest ? toDownloaded(newest) : null;
    },
    download: async (r: LatestRelease) => toDownloaded(await CapacitorUpdater.download({ url: r.bundleUrl, version: r.version, checksum: r.sha256 })),
    apply: async (id) => {
      await CapacitorUpdater.set({ id });
    },
    notifyReady: async () => {
      await CapacitorUpdater.notifyAppReady();
    },
  };
}
