// The bill-files function, free of Deno so vitest drives it. It alone touches the private bill-photos bucket. The database
// decides everything: each call is first made there as the caller, with the same function and permission checks the app uses.
//   {fn, p}              a photo to keep, or a call whose answer holds file markers: answers what that function answers
//   {action:'tidy'}      the owner: moves this shop's pictures still inside the database into the bucket
//   {action:'sweep'}     the scheduler (x-cron-secret): the same for all shops, and files nobody accounts for
import { sameSecret, sha256Hex, toBase64 } from '../bytes.ts';

export interface BillFileDeps {
  cronSecret: string;
  authenticate(token: string): Promise<{ id: string } | null>;
  /** An RPC with the caller's own token. Throws with the database's message and code. */
  /** `shop` is the caller's x-shop-id, passed on so the database can refuse a window showing another shop. */
  asUser(token: string, name: string, args: Record<string, unknown>, shop?: string): Promise<unknown>;
  /** An RPC with the service role. */
  service(name: string, args: Record<string, unknown>): Promise<unknown>;
  put(path: string, bytes: Uint8Array, mime: string): Promise<void>;
  get(path: string): Promise<Uint8Array | null>;
  remove(paths: string[]): Promise<void>;
  log?: (line: string) => void;
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, apikey, x-client-info, x-cron-secret, x-shop-id',
  'access-control-allow-methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } });

/** The database refused: the app treats it as it treats a refused RPC. */
class Rejected extends Error {}

function fromBase64(data: unknown): Uint8Array | null {
  if (typeof data !== 'string' || data.length > 1_400_000 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

/** The type the bytes really are, never the one the device named. */
export function sniff(b: Uint8Array): 'image/jpeg' | 'image/webp' | 'application/pdf' | null {
  const has = (at: number, text: string) => [...text].every((c, i) => b[at + i] === c.charCodeAt(0));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (has(0, 'RIFF') && has(8, 'WEBP')) return 'image/webp';
  return has(0, '%PDF-') ? 'application/pdf' : null;
}

const isUpload = (fn: string, op: unknown) =>
  (fn === 'bo_ap_photo' && op === 'add') || fn === 'bill_counter_photo' || (fn === 'bo_money_write' && op === 'expense_photo');
const isRead = (fn: string, op: unknown) =>
  (fn === 'bo_ap_photo' && op === 'get') || (fn === 'bo_money' && op === 'photo') || (fn === 'bo_books_export' && op === 'photos');

interface Target { shop: string; id: string; mime: string; size: number; sha256: string | null; pending: boolean }

async function target(token: string, id: string, deps: BillFileDeps): Promise<Target> {
  const t = (await deps.asUser(token, 'bill_file_target', { p_id: id })) as Target | null;
  if (!t) throw new Rejected('no such photo');
  return t;
}

async function upload(token: string, fn: string, p: Record<string, unknown>, deps: BillFileDeps): Promise<unknown> {
  const bytes = fromBase64(p.data);
  const mime = bytes ? sniff(bytes) : null;
  if (!bytes || !mime) throw new Rejected('that file cannot be kept: use a photo or a PDF');
  if (mime !== p.mime) throw new Rejected('that file is not what it says it is');
  if (bytes.length > (mime === 'application/pdf' ? 1_000_000 : 500_000)) throw new Rejected('the file is too large');
  const hash = await sha256Hex(bytes);
  const { data: _data, ...rest } = p;
  const answer = (await deps.asUser(token, fn, { p: { ...rest, mime, file: { size: bytes.length, sha256: hash } } })) as
    { status?: string; id?: string };
  // Over the yearly number, or the like: nothing is stored.
  if (answer.status !== 'ok' || !answer.id) return answer;
  const t = await target(token, answer.id, deps);
  // Already stored by an earlier try: a kept file is never written again.
  if (!t.pending) return answer;
  // A repeat that brings other bytes than the row was made for.
  if (t.sha256 !== hash || t.size !== bytes.length) throw new Rejected('request id reused');
  const path = `${t.shop}/${t.id}`;
  await deps.put(path, bytes, mime);
  if (!(await deps.service('bill_file_stored', { p_shop: t.shop, p_id: t.id, p_sha: hash, p_size: bytes.length }))) {
    await deps.remove([path]);
    throw new Rejected('that photo was removed while it was being sent');
  }
  await tidy(t.shop, 3, deps).catch((e) => deps.log?.(`bill-files tidy: ${(e as Error).message}`));
  return answer;
}

/** The base64 of one marked file, or null when it has not arrived yet. */
async function fetched(token: string, marker: string, deps: BillFileDeps): Promise<string | null> {
  const t = await target(token, marker.slice('file:'.length), deps);
  if (t.pending) return null;
  const bytes = await deps.get(`${t.shop}/${t.id}`);
  if (!bytes) throw new Error(`missing file ${t.shop}/${t.id}`);
  if ((await sha256Hex(bytes)) !== t.sha256) throw new Error(`changed file ${t.shop}/${t.id}`);
  return toBase64(bytes);
}

const marked = (v: unknown): v is string => typeof v === 'string' && v.startsWith('file:');

async function read(token: string, fn: string, p: Record<string, unknown>, deps: BillFileDeps): Promise<unknown> {
  const answer = (await deps.asUser(token, fn, { p })) as { data?: unknown; rows?: Array<{ data?: unknown }> } | null;
  if (answer && marked(answer.data)) {
    const data = await fetched(token, answer.data, deps);
    if (data === null) throw new Rejected('that photo has not finished arriving yet');
    return { ...answer, data };
  }
  if (answer && Array.isArray(answer.rows)) {
    const rows: unknown[] = [];
    for (const row of answer.rows) {
      if (!marked(row.data)) rows.push(row);
      else {
        const data = await fetched(token, row.data, deps);
        // One still on its way is left out, not the whole download.
        if (data !== null) rows.push({ ...row, data });
      }
    }
    return { ...answer, rows };
  }
  return answer;
}

/** Moves pictures still in the database into the bucket, and deletes files whose row has gone. */
async function tidy(shop: string | null, limit: number, deps: BillFileDeps): Promise<{ moved: number; removed: number; tried: number }> {
  let moved = 0;
  const rows = (await deps.service('bill_files_inline', { p_shop: shop, p_limit: limit })) as
    Array<{ shop: string; id: string; data: string }>;
  for (const row of rows) {
    // One picture that cannot be moved stays where it is, readable as before, and never stops the rest.
    try {
      const bytes = fromBase64(row.data);
      const mime = bytes ? sniff(bytes) : null;
      if (!bytes || !mime) throw new Error('not a picture');
      const path = `${row.shop}/${row.id}`;
      await deps.put(path, bytes, mime);
      if (await deps.service('bill_file_moved', { p_shop: row.shop, p_id: row.id, p_sha: await sha256Hex(bytes) })) moved += 1;
      else await deps.remove([path]);
    } catch (e) {
      deps.log?.(`bill-files: ${row.shop}/${row.id} was left: ${(e as Error).message}`);
      await deps.service('bill_file_left', { p_shop: row.shop, p_id: row.id });
    }
  }
  const trash = (await deps.service('bill_files_trash', { p_shop: shop, p_limit: 100 })) as string[];
  if (trash.length) {
    await deps.remove(trash);
    await deps.service('bill_files_trash_done', { p_paths: trash });
  }
  return { moved, removed: trash.length, tried: rows.length };
}

async function sweep(req: Request, deps: BillFileDeps): Promise<Response> {
  const secret = req.headers.get('x-cron-secret');
  if (deps.cronSecret === '' || secret === null || !(await sameSecret(secret, deps.cronSecret))) return json(401, { error: 'unauthorized' });
  let moved = 0;
  let removed = 0;
  for (let round = 0; round < 20; round += 1) {
    const r = await tidy(null, 10, deps);
    moved += r.moved;
    removed += r.removed;
    if (!r.tried && !r.removed) break;
  }
  const orphans = (await deps.service('bill_files_orphans', { p_limit: 100 })) as string[];
  if (orphans.length) await deps.remove(orphans);
  return json(200, { moved, removed: removed + orphans.length });
}

export function createBillFileHandler(base: BillFileDeps) {
  return async (req: Request): Promise<Response> => {
    const shown = req.headers.get('x-shop-id');
    const deps: BillFileDeps = shown === null ? base : { ...base, asUser: (t, n, a) => base.asUser(t, n, a, shown) };
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
    // Larger than any picture: refused before it is read.
    if (Number(req.headers.get('content-length') ?? 0) > 2_000_000) return json(413, { error: 'too large' });
    try {
      const body = (await req.json().catch(() => null)) as { action?: unknown; fn?: unknown; p?: unknown } | null;
      if (!body || typeof body !== 'object') return json(400, { error: 'bad payload' });
      if (body.action === 'sweep') return await sweep(req, deps);
      const token = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
      if (!token || !(await deps.authenticate(token))) return json(401, { error: 'sign in required' });
      if (body.action === 'tidy') {
        const shop = (await deps.asUser(token, 'bill_file_shop', {})) as string;
        const r = await tidy(shop, 10, deps);
        const left = ((await deps.service('bill_files_inline', { p_shop: shop, p_limit: 1 })) as unknown[]).length;
        return json(200, { moved: r.moved, removed: r.removed, left });
      }
      const { fn, p } = body;
      if (typeof fn !== 'string' || !p || typeof p !== 'object') return json(400, { error: 'bad payload' });
      const args = p as Record<string, unknown>;
      if (isUpload(fn, args.op)) return json(200, await upload(token, fn, args, deps));
      if (isRead(fn, args.op)) return json(200, await read(token, fn, args, deps));
      return json(400, { error: 'bad payload' });
    } catch (e) {
      const { message = '', code } = e as { message?: string; code?: string };
      if (e instanceof Rejected) return json(200, { rejected: message });
      if (code === 'PT402') return json(402, { error: 'the subscription has lapsed' });
      const reason = /^rejected:\s*(.*)$/s.exec(message)?.[1];
      if (reason) return json(200, { rejected: reason });
      deps.log?.(`bill-files: ${message}`);
      return json(500, { error: 'the photo could not be handled' });
    }
  };
}
