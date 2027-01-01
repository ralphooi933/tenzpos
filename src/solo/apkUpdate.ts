// The free Android app is installed by hand, so nothing else would say that a newer one exists. Once a day it reads the public
// list of releases. The request holds nothing about the shop.
import { compareVersions } from '../shared/appVersion';

const REPO = 'ralphooi933/tenzpos';
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const PAGES = `https://github.com/${REPO}/releases/`;
const KEY = 'tenzpos-apk-check';
const DAY = 24 * 60 * 60_000;

export interface NewApk {
  version: string;
  /** The release page, where the file and its notes are. */
  url: string;
}
interface Kept {
  at: number;
  found: NewApk | null;
  /** "Later" was tapped then. */
  later?: number;
}

function read(): Kept | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null') as Kept | null;
  } catch {
    return null;
  }
}
const keep = (k: Kept): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(k));
  } catch {
    // Asked again next time.
  }
};
const within = (at: number | undefined, now: number): boolean => at !== undefined && now >= at && now - at < DAY;

/** A release that is newer and has an app file to install; null for anything else. */
export function readRelease(body: unknown, current: string): NewApk | null {
  const r = body as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown; assets?: { name?: unknown }[] } | null;
  const version = /^v?(\d+\.\d+\.\d+)$/.exec(String(r?.tag_name ?? ''))?.[1];
  const url = String(r?.html_url ?? '');
  if (!version || r?.draft || r?.prerelease || !url.startsWith(PAGES)) return null;
  if (!Array.isArray(r?.assets) || !r.assets.some((a) => String(a?.name).endsWith('.apk'))) return null;
  return compareVersions(version, current) > 0 ? { version, url } : null;
}

/** The newer app to tell the owner about, or null: none, no internet, or told less than a day ago to wait. */
export async function newApk(current: string, now = Date.now(), ask: typeof fetch = fetch): Promise<NewApk | null> {
  let kept = read();
  if (!within(kept?.at, now)) {
    try {
      const res = await ask(LATEST, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      // 404: nothing has been released yet.
      if (!res.ok && res.status !== 404) return null;
      kept = { ...kept, at: now, found: res.ok ? readRelease(await res.json(), current) : null };
      keep(kept);
    } catch {
      return null;
    }
  }
  const found = kept?.found ?? null;
  if (!found || within(kept?.later, now) || compareVersions(found.version, current) <= 0) return null;
  return found;
}

export function askLater(now = Date.now()): void {
  const kept = read();
  if (kept) keep({ ...kept, later: now });
}
