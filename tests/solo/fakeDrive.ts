// A stand-in for the few Google Drive endpoints the backup uses, kept in memory. No network.
export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  createdTime: string;
  appProperties?: Record<string, string>;
  data: Uint8Array;
  trashed: boolean;
}

export type Fault = 'network' | 'server' | 'unauthorized' | 'full' | 'expired';

export function fakeDrive(pageSize = 100) {
  const files: FakeFile[] = [];
  const sessions = new Map<string, { meta: Partial<FakeFile>; total: number; data: number[] }>();
  const log: string[] = [];
  /** Each entry breaks the next request whose "METHOD kind" matches. */
  const faults: { on: string; fault: Fault }[] = [];
  let n = 0;
  let token = 1;
  /** Whose Drive it is. */
  const account = { id: 'the-owner' };
  const invalidated: string[] = [];
  const tokens = {
    get: async () => `token-${token}`,
    invalidate: async (t: string) => {
      invalidated.push(t);
      token++;
    },
  };

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
  const out = (f: FakeFile) => ({ id: f.id, name: f.name, size: String(f.data.length), createdTime: f.createdTime, appProperties: f.appProperties });

  const fetchFake = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = (init.headers ?? {}) as Record<string, string>;
    const kind = url.host === 'upload.example' ? 'chunk' : url.pathname.startsWith('/upload') ? 'session' : 'api';
    log.push(`${method} ${kind} ${headers['Content-Range'] ?? ''}`.trim());
    const at = faults.findIndex((f) => f.on === `${method} ${kind}`);
    if (at >= 0) {
      const [{ fault }] = faults.splice(at, 1) as [{ on: string; fault: Fault }];
      if (fault === 'network') throw new TypeError('Failed to fetch');
      if (fault === 'server') return new Response('', { status: 503 });
      if (fault === 'unauthorized') return new Response('', { status: 401 });
      if (fault === 'expired') return new Response('', { status: 404 });
      return new Response('{"error":{"errors":[{"reason":"storageQuotaExceeded"}]}}', { status: 403 });
    }
    if (kind === 'session') {
      const id = `up-${++n}`;
      sessions.set(id, { meta: JSON.parse(String(init.body)) as Partial<FakeFile>, total: Number(headers['X-Upload-Content-Length']), data: [] });
      return json({}, 200, { Location: `https://upload.example/${id}` });
    }
    if (kind === 'chunk') {
      const s = sessions.get(url.pathname.slice(1))!;
      const range = /bytes (\d+)-(\d+)\//.exec(headers['Content-Range'] ?? '');
      if (range) {
        const from = Number(range[1]);
        const body = init.body as Uint8Array;
        for (let i = 0; i < body.length; i++) s.data[from + i] = body[i]!;
      }
      if (s.data.length < s.total) {
        return new Response(null, { status: 308, headers: s.data.length ? { Range: `bytes=0-${s.data.length - 1}` } : {} });
      }
      const file: FakeFile = {
        id: `f-${++n}`, name: s.meta.name!, mimeType: 'application/octet-stream', createdTime: new Date().toISOString(),
        appProperties: s.meta.appProperties, data: Uint8Array.from(s.data), trashed: false,
      };
      files.push(file);
      return json(out(file), 201);
    }
    if (url.pathname.endsWith('/about')) return json({ user: { permissionId: account.id } });
    const id = url.pathname.split('/files/')[1];
    if (id) {
      const f = files.find((x) => x.id === id)!;
      if (method === 'PATCH') {
        f.trashed = true;
        return json({});
      }
      return new Response(f.data.slice(), { status: 200 });
    }
    if (method === 'POST') {
      const body = JSON.parse(String(init.body)) as { name: string; mimeType: string };
      const folder: FakeFile = { id: `d-${++n}`, ...body, createdTime: '', data: new Uint8Array(), trashed: false };
      files.push(folder);
      return json({ id: folder.id });
    }
    const q = url.searchParams.get('q')!;
    const found = files.filter((f) => !f.trashed && (q.includes('mimeType') ? f.mimeType.endsWith('folder') : f.appProperties?.tenzpos === 'backup'));
    const from = Number(url.searchParams.get('pageToken') ?? 0);
    const next = from + pageSize < found.length ? String(from + pageSize) : undefined;
    return json({ files: found.slice(from, from + pageSize).map(out), nextPageToken: next });
  }) as typeof fetch;

  return { fetch: fetchFake, tokens, account, files, log, faults, invalidated, backups: () => files.filter((f) => f.appProperties && !f.trashed) };
}
