// Reads the on-device shop for a move: exactly the tables and columns in app.import_tables (the same migration the server
// runs), in pieces the server accepts. Nothing is written to the tablet's data.
import type { PGlite } from '@electric-sql/pglite';
import { sha256Hex } from './ids';

export type Row = Record<string, unknown>;

export interface Chunk {
  table: string;
  seq: number;
  hash: string;
  rows: Row[];
}

export const CHUNK_ROWS = 500;
export const CHUNK_BYTES = 1024 * 1024;

/** Turns a picture kept on the tablet into an address on the new server. Returns other values unchanged. */
export type MovePicture = (table: string, column: string, value: string) => Promise<string>;

export interface ShopData {
  chunks: Chunk[];
  /** One hash over everything: two copies of an unchanged shop have the same one. */
  fingerprint: string;
}

interface Table {
  tbl: string;
  cols: string[];
  images: string[];
}

export async function readShop(db: PGlite, shopId: string, picture: MovePicture): Promise<ShopData> {
  const tables = (await db.query<Table>('select tbl, cols, images from app.import_tables order by ord')).rows;
  const keys = new Map(
    (await db.query<{ staff_id: string; key: string }>(
      `select staff_id, translate(encode(key, 'base64'), E'\\n', '') as key from staff_approval_keys where shop_id = $1`, [shopId],
    )).rows.map((r) => [r.staff_id, r.key]),
  );
  const chunks: Chunk[] = [];
  for (const t of tables) {
    const cols = t.cols.map((c) => `"${c}"`).join(', ');
    const rows = (await db.query<{ r: Row }>(
      `select to_jsonb(q) as r from (select ${cols} from public."${t.tbl}" where shop_id = $1) q order by to_jsonb(q)::text`, [shopId],
    )).rows.map((x) => x.r);
    let piece: Row[] = [];
    let size = 0;
    let seq = 0;
    const cut = async () => {
      if (!piece.length) return;
      chunks.push({ table: t.tbl, seq: seq++, hash: await sha256Hex(JSON.stringify(piece)), rows: piece });
      piece = [];
      size = 0;
    };
    for (const row of rows) {
      for (const c of t.images) {
        const v = row[c];
        if (typeof v === 'string' && v !== '') row[c] = await picture(t.tbl, c, v);
      }
      // A staff PIN travels as it does when it is set: the server takes the approval key off the row and keeps it to itself.
      const key = t.tbl === 'staff' ? keys.get(row.id as string) : undefined;
      if (key) row.pin = { ...(row.pin as Row), proofKeyB64: key };
      const bytes = JSON.stringify(row).length;
      if (piece.length >= CHUNK_ROWS || (piece.length && size + bytes > CHUNK_BYTES)) await cut();
      piece.push(row);
      size += bytes;
    }
    await cut();
  }
  return { chunks, fingerprint: await sha256Hex(chunks.map((c) => `${c.table}/${c.seq}/${c.hash}`).join('\n')) };
}

export type Summary = Record<string, number | string>;

/** What the tablet's shop adds up to, by the same function the server uses. */
export async function localSummary(db: PGlite, shopId: string): Promise<Summary> {
  return (await db.query<{ s: Summary }>('select app.import_summary($1, false) as s', [shopId])).rows[0]!.s;
}
