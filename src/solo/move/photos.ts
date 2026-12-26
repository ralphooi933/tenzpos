// Bill and receipt photos are not part of the move's pieces: they are sent after the tablet has switched, one at a time, so
// they are never all in memory, and sending can stop and carry on. The server says which it still lacks.
import type { PGlite } from '@electric-sql/pglite';
import { newId } from './ids';
import { MoveError, type MoveServer } from './server';

/** The photos still on the tablet: how many, and the size of their text as it is sent. */
export async function localPhotos(db: PGlite, shopId: string): Promise<{ ids: string[]; bytes: number }> {
  const rows = (await db.query<{ id: string; n: number }>(
    'select ap_photo_id as id, length(data) as n from ap_photo_data where shop_id = $1 order by ap_photo_id', [shopId],
  )).rows;
  return { ids: rows.map((r) => r.id), bytes: rows.reduce((sum, r) => sum + Number(r.n), 0) };
}

/** What the shop's records (everything but photos) come to, near enough to the server's own count. */
export async function localRecordBytes(db: PGlite, shopId: string): Promise<number> {
  const tables = (await db.query<{ tbl: string; cols: string[] }>('select tbl, cols from app.import_tables order by ord')).rows;
  let total = 0;
  for (const t of tables) {
    const cols = t.cols.map((c) => `"${c}"`).join(', ');
    const r = await db.query<{ n: number }>(
      `select coalesce(sum(octet_length(to_jsonb(q)::text)), 0) as n from (select ${cols} from public."${t.tbl}" where shop_id = $1) q`, [shopId],
    );
    total += Number(r.rows[0]!.n);
  }
  return total;
}

export interface PhotoProblem {
  /** How many the server has not said it has. */
  left: number;
  problem: string;
  /** The server was never reached, so `left` is every photo here: none is confirmed. */
  unconfirmed?: boolean;
}

/** The server's ids: of the photos it has no picture for, and of those it has. */
async function serverPhotos(server: MoveServer, shop: string): Promise<{ missing: Set<string>; have: Set<string> }> {
  const r = (await server.rpc('bo_import_photos', { p: { shop } })) as { missing: string[]; have: string[] };
  return { missing: new Set(r.missing), have: new Set(r.have) };
}

/**
 * Sends what the server lacks. Null when it has every photo of this tablet; otherwise how many it has not and why. Safe to
 * stop and to call again, also long after the move.
 */
export async function sendPhotos(a: {
  db: PGlite; shopId: string; newShopId: string; server: MoveServer; signal?: AbortSignal; onProgress?: (done: number, total: number) => void;
}): Promise<PhotoProblem | null> {
  const { db, shopId, newShopId, server, signal } = a;
  const all: Array<{ here: string; there: string }> = [];
  for (const here of (await localPhotos(db, shopId)).ids) all.push({ here, there: await newId(newShopId, here) });
  // Only what the server has said it has: its list, and each picture it has accepted. Never worked out from what was to be sent.
  let have: Set<string> | null = null;
  const unsent = () => all.filter((p) => !have?.has(p.there)).length;
  let sent = 0;
  let refusal = '';
  try {
    const first = await serverPhotos(server, newShopId);
    have = first.have;
    const todo = all.filter((p) => first.missing.has(p.there));
    for (const photo of todo) {
      if (signal?.aborted) throw new MoveError('Stopped. The photos already sent are kept on the server.');
      a.onProgress?.(sent, todo.length);
      const data = (await db.query<{ data: string }>('select data from ap_photo_data where shop_id = $1 and ap_photo_id = $2', [shopId, photo.here])).rows[0]!.data;
      try {
        await server.rpc('bo_import_photo', { p: { shop: newShopId, id: photo.there, data } });
        have.add(photo.there);
        sent += 1;
      } catch (e) {
        // Only this photo is refused: the ones after it can still go.
        if (!(e instanceof MoveError) || !/^rejected: (that file|no such photo)/.test(e.message)) throw e;
        refusal = e.message.replace(/^rejected: /, '');
      }
    }
    have = (await serverPhotos(server, newShopId)).have;
    const left = unsent();
    return left === 0 ? null : { left, problem: refusal ? `The server refused some photos: ${refusal}.` : 'The server still lacks some photos.' };
  } catch (e) {
    if (!(e instanceof MoveError)) throw e;
    return { left: unsent(), problem: e.message.replace(/^rejected: /, ''), ...(have ? {} : { unconfirmed: true }) };
  } finally {
    // The server moves them into file storage by itself later too: a failure here changes nothing.
    if (sent) await server.tidyPhotos?.().catch(() => undefined);
  }
}
