export interface LatestRelease {
  version: string;
  bundleUrl: string;
  sha256: string;
  minNativeBuild: number;
  apkUrl: string | null;
}
export interface DownloadedBundle {
  id: string;
  version: string;
  failed: boolean;
}
export interface UpdateState {
  currentVersion: string;
  nativeBuild: number;
  latest: LatestRelease | null;
  downloaded: DownloadedBundle | null;
  signedIn: boolean;
  safe: boolean;
}
export type UpdateDecision =
  | { kind: 'none' }
  | { kind: 'download'; release: LatestRelease }
  | { kind: 'ready'; version: string } // downloaded, waiting for a safe, locked moment
  | { kind: 'apply'; bundleId: string; version: string }
  | { kind: 'native-needed'; version: string; apkUrl: string | null };
export type UpdateStatus =
  | { state: 'idle' | 'checking'; lastCheckedAt: number | null }
  | { state: 'up-to-date'; lastCheckedAt: number }
  | { state: 'downloading' | 'ready'; version: string; lastCheckedAt: number }
  | { state: 'native-needed'; version: string; apkUrl: string | null; lastCheckedAt: number }
  | { state: 'error'; lastCheckedAt: number | null };
export interface Updater {
  nativeBuild(): Promise<number>;
  downloaded(): Promise<DownloadedBundle | null>;
  download(r: LatestRelease): Promise<DownloadedBundle>;
  apply(bundleId: string): Promise<void>;
  notifyReady(): Promise<void>;
}
