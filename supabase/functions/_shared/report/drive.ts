// Delivery of the report workbook to Google Drive through an Apps Script web app (scripts/drive-report.gs).
// Free of Deno and Node: fetch is injected, so tests drive it with a fake. Errors carry a short reason
// only, never the web-app URL or the shared token.

import { toBase64 } from '../bytes.ts';

export class DriveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveError';
  }
}

export interface DriveUpload {
  url: string;
  token: string;
  fileName: string;
  bytes: Uint8Array;
  fetch: typeof fetch;
  /** Abort after this long. Default 30 s. */
  timeoutMs?: number;
}

/** The shop's name as a file name part: no path or control characters; 'TenzPOS' when nothing is left. */
const shopPart = (name: string): string => name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'TenzPOS';
const MYT_OFFSET_MS = 8 * 3_600_000;

/** The scheduled, updated and resent report of a day: updates overwrite the same name. */
export const driveFileName = (shop: string, date: string): string => `${shopPart(shop)} sales ${date}.xlsx`;

/** The on-demand tablet run: today so far, stamped with the Malaysia time (HH.mm). */
export function driveSoFarName(shop: string, date: string, now: Date): string {
  const t = new Date(now.getTime() + MYT_OFFSET_MS);
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  return `${shopPart(shop)} sales ${date} (so far ${hh}.${mm}).xlsx`;
}

/** Posts the file; returns the Drive file id. Anything but `{ ok: true, fileId }` throws a DriveError. */
export async function uploadToDrive(u: DriveUpload): Promise<{ fileId: string }> {
  let res: Response;
  try {
    // Apps Script answers a POST with a 302 to script.googleusercontent.com; fetch follows it by default.
    res = await u.fetch(u.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: u.token, fileName: u.fileName, base64: toBase64(u.bytes) }),
      signal: AbortSignal.timeout(u.timeoutMs ?? 30_000),
    });
  } catch {
    throw new DriveError('drive: could not reach the upload service');
  }
  if (res.status !== 200) throw new DriveError(`drive: upload service answered ${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new DriveError('drive: upload service sent an unreadable answer');
  }
  const b = (body ?? {}) as { ok?: unknown; fileId?: unknown; error?: unknown };
  if (b.ok === true && typeof b.fileId === 'string' && b.fileId !== '') return { fileId: b.fileId };
  throw new DriveError(b.error === 'unauthorized' ? 'drive: upload service refused the token' : 'drive: upload was not accepted');
}
