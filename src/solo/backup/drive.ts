// The few Google Drive calls a backup needs, over plain fetch. Only the drive.file scope is ever asked for, so the app sees
// only the files it made: a visible "TenzPOS Backups" folder and the backups in it.
import { BackupError, concat } from './format';

export const FOLDER_NAME = 'TenzPOS Backups';
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
/** Google wants multiples of 256 KB. Small enough to pause quickly when a customer arrives. */
export const CHUNK = 1024 * 1024;
const RETRIES = 5;
const FIELDS = 'id,name,size,createdTime,appProperties';

/** Where access tokens come from (Android's Google account service). */
export interface TokenSource {
  /** False: the next get() needs a tap, because only a sign-in window can renew it (a browser). Unset: it renews itself. */
  readonly ready?: boolean;
  /** `interactive` may show Google's sign-in and consent screens; without it, a missing grant throws. */
  get(interactive: boolean): Promise<string>;
  /** The token was refused: forget it, so the next get() makes a new one. */
  invalidate(token: string): Promise<void>;
}

export type DriveProblem = 'sign-in' | 'offline' | 'full' | 'other';

const MESSAGES: Record<DriveProblem, string> = {
  'sign-in': 'Google Drive needs you to connect again. Open Settings, Backup, tap Change beside the place and choose Google Drive.',
  offline: 'The internet is not working, so the backup could not reach Google Drive. It will be tried again.',
  full: 'Your Google Drive is full. Delete some files in Google Drive, then tap Back up now.',
  other: 'Google Drive did not accept the backup. It will be tried again.',
};

export class DriveError extends Error {
  constructor(readonly problem: DriveProblem, detail?: string) {
    super(MESSAGES[problem], detail ? { cause: detail } : undefined);
    this.name = 'DriveError';
  }
}

export interface DriveFile {
  id: string;
  name: string;
  size: number;
  createdAt: string;
  shopId: string;
  shopName: string;
  /** Which line of backups it belongs to; empty until a shop has been restored (see service.ts). */
  line: string;
}

interface RawFile {
  id: string;
  name: string;
  size?: string;
  createdTime?: string;
  appProperties?: Record<string, string>;
}

const toFile = (f: RawFile): DriveFile => ({
  id: f.id,
  name: f.name,
  size: Number(f.size ?? 0),
  createdAt: f.appProperties?.createdAt ?? f.createdTime ?? '',
  shopId: f.appProperties?.shopId ?? '',
  shopName: f.appProperties?.shopName ?? '',
  line: f.appProperties?.line ?? '',
});

/** Cut to `max` bytes of UTF-8 between characters, so no emoji is left half. */
const cut = (text: string, max: number): string => {
  let out = '';
  let bytes = 0;
  for (const c of text) {
    bytes += new TextEncoder().encode(c).length;
    if (bytes > max) break;
    out += c;
  }
  return out;
};

/** Far above a large shop's backup (under 100 MB). More than this is not one, and would only fill the memory. */
export const MAX_DOWNLOAD = 1024 * 1024 * 1024;

export interface DriveOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxBytes?: number;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const backoff = (i: number) => 1000 * 2 ** i;
const gone = (s: number) => s === 404 || s === 410;
const transient = (s: number) => s === 408 || s === 429 || s >= 500;

export interface UploadMeta {
  name: string;
  shopId: string;
  shopName: string;
  createdAt: string;
  line?: string;
}

export class DriveClient {
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxBytes: number;

  constructor(readonly tokens: TokenSource, opts: DriveOptions = {}) {
    this.fetch = opts.fetch ?? ((...a) => fetch(...a));
    this.sleep = opts.sleep ?? wait;
    this.maxBytes = opts.maxBytes ?? MAX_DOWNLOAD;
  }

  private async send(url: string, init: RequestInit): Promise<{ res: Response; token: string }> {
    const token = await this.tokens.get(false);
    const res = await this.fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` } });
    return { res, token };
  }

  /** One call with a fresh token when refused, and retries while the connection or Google is having a bad moment. */
  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    let refreshed = false;
    for (let i = 0; ; i++) {
      let sent: { res: Response; token: string };
      try {
        sent = await this.send(url, init);
      } catch (e) {
        if (e instanceof DriveError) throw e;
        if (i >= RETRIES) throw new DriveError('offline', String(e));
        await this.sleep(backoff(i));
        continue;
      }
      const { res, token } = sent;
      if (res.ok) return res;
      if (res.status === 401) {
        if (refreshed) throw new DriveError('sign-in');
        refreshed = true;
        await this.tokens.invalidate(token);
        i--;
        continue;
      }
      const body = res.status === 403 ? await res.text() : '';
      if (/storageQuotaExceeded/.test(body)) throw new DriveError('full');
      if (transient(res.status) || /rateLimitExceeded|userRateLimitExceeded/i.test(body)) {
        if (i >= RETRIES) throw new DriveError('other', `${res.status}`);
        await this.sleep(backoff(i));
        continue;
      }
      if (res.status === 403) throw new DriveError('sign-in', body);
      throw new DriveError('other', `${res.status}`);
    }
  }

  private async search(q: string, fields: string): Promise<RawFile[]> {
    const out: RawFile[] = [];
    let page = '';
    do {
      const params = new URLSearchParams({ q, fields: `nextPageToken,files(${fields})`, pageSize: '100', spaces: 'drive' });
      if (page) params.set('pageToken', page);
      const body = (await (await this.call(`${API}/files?${params}`)).json()) as { files?: RawFile[]; nextPageToken?: string };
      out.push(...(body.files ?? []));
      page = body.nextPageToken ?? '';
    } while (page);
    return out;
  }

  /** Whose Drive this is: Google's own number for the account, never the email address. */
  async account(): Promise<string | null> {
    const body = (await (await this.call(`${API}/about?fields=user(permissionId)`)).json()) as { user?: { permissionId?: string } };
    return body.user?.permissionId ?? null;
  }

  async folder(): Promise<string> {
    const found = await this.search(`name = '${FOLDER_NAME}' and mimeType = '${FOLDER_TYPE}' and trashed = false`, 'id');
    if (found[0]) return found[0].id;
    const res = await this.call(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_TYPE }),
    });
    return ((await res.json()) as { id: string }).id;
  }

  /** Every backup this app made and can still see, newest first. */
  async list(): Promise<DriveFile[]> {
    const q = `appProperties has { key='tenzpos' and value='backup' } and trashed = false`;
    return (await this.search(q, FIELDS)).map(toFile).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** To Drive's bin, where Google keeps it 30 days, rather than deleted at once. */
  async trash(id: string): Promise<void> {
    await this.call(`${API}/files/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
  }

  async download(id: string): Promise<Uint8Array> {
    const res = await this.call(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    // Counted as it arrives: what a header says about the size is not believed.
    const reader = res.body!.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) return concat(parts);
      size += r.value.length;
      if (size > this.maxBytes) {
        await reader.cancel();
        throw new BackupError('too-big');
      }
      parts.push(r.value);
    }
  }

  private async session(folder: string, meta: UploadMeta, size: number): Promise<string> {
    const res = await this.call(`${UPLOAD}?uploadType=resumable&fields=${FIELDS}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'application/octet-stream',
        'X-Upload-Content-Length': String(size),
      },
      body: JSON.stringify({
        name: meta.name,
        parents: [folder],
        // Drive allows 124 bytes per property.
        appProperties: { tenzpos: 'backup', shopId: meta.shopId, shopName: cut(meta.shopName, 100), createdAt: meta.createdAt, ...(meta.line ? { line: meta.line } : {}) },
      }),
    });
    const url = res.headers.get('Location');
    if (!url) throw new DriveError('other', 'no upload address');
    return url;
  }

  /**
   * A resumable upload: sent in pieces, carried on from where Google got to after a bad connection. `pause` is awaited before
   * each piece. Resolves only when Google holds the whole file.
   */
  async upload(bytes: Uint8Array<ArrayBuffer>, meta: UploadMeta, pause: () => Promise<void> = async () => undefined): Promise<DriveFile> {
    const folder = await this.folder();
    const total = bytes.length;
    let url = await this.session(folder, meta, total);
    let offset = 0;
    let failures = 0;
    /** Ask Google how far it got instead of sending. */
    let ask = false;
    for (;;) {
      if (!ask) await pause();
      const end = Math.min(offset + CHUNK, total);
      let res: Response | null = null;
      let token = '';
      try {
        ({ res, token } = await this.send(url, {
          method: 'PUT',
          headers: { 'Content-Range': ask ? `bytes */${total}` : `bytes ${offset}-${end - 1}/${total}` },
          ...(ask ? {} : { body: bytes.subarray(offset, end) }),
        }));
      } catch (e) {
        if (e instanceof DriveError) throw e;
      }
      if (res && (res.status === 200 || res.status === 201)) {
        const file = toFile((await res.json()) as RawFile);
        if (file.size !== total) throw new DriveError('other', 'the stored size is wrong');
        return file;
      }
      if (res && res.status === 308) {
        const range = /bytes=0-(\d+)/.exec(res.headers.get('Range') ?? '');
        const next = range ? Number(range[1]) + 1 : ask ? 0 : end;
        if (next > offset) failures = 0;
        // Google answering without ever getting further must not go round for ever.
        else if (!ask && ++failures > RETRIES) throw new DriveError('other', 'the upload does not move');
        offset = next;
        ask = false;
        continue;
      }
      if (++failures > RETRIES) throw new DriveError(res ? 'other' : 'offline', res ? `${res.status}` : undefined);
      if (res?.status === 401) {
        await this.tokens.invalidate(token);
      } else if (res && gone(res.status)) {
        url = await this.session(folder, meta, total);
        offset = 0;
        ask = false;
      } else if (res && res.status === 403 && /storageQuotaExceeded/.test(await res.text())) {
        throw new DriveError('full');
      } else {
        await this.sleep(backoff(failures - 1));
        ask = true;
      }
    }
  }
}
