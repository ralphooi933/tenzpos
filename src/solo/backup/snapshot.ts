// The shop, packed: the counter's data and a copy of the on-device server's files, compressed.
import type { PGlite } from '@electric-sql/pglite';
import type { PosDb } from '../../counter/db/schema';
import { decodeCounter, dumpCounter, encodeCounter, type CounterDump } from './counterData';
import { BackupError, concat, gunzip, gzip, readU32, u32 } from './format';

export interface ShopInfo {
  shopName: string;
  shopId: string;
  schema: string;
  pgMajor: number;
}

export async function engineMajor(db: PGlite): Promise<number> {
  const r = await db.query<{ v: string }>(`select current_setting('server_version_num') as v`);
  return Math.floor(Number(r.rows[0]!.v) / 10_000);
}

export async function shopInfo(db: PGlite): Promise<ShopInfo> {
  const shop = (await db.query<{ id: string; name: string }>('select s.id, s.name from solo.shop l join public.shops s on s.id = l.shop_id')).rows[0];
  if (!shop) throw new Error('There is no shop on this tablet yet');
  const schema = (await db.query<{ name: string }>('select name from solo.schema_migrations order by name desc limit 1')).rows[0]!.name;
  return { shopName: shop.name, shopId: shop.id, schema, pgMajor: await engineMajor(db) };
}

export interface Parts {
  counter: CounterDump;
  /** The database's files (a tar). */
  server: Uint8Array<ArrayBuffer>;
}

/**
 * The counter is read FIRST, then the server. A sale the counter still has queued is then either already on the server (sending it
 * again changes nothing) or will be sent after a restore. The other order could lose one.
 */
const SEGMENT = 16 * 1024 * 1024;
const PAGE = 8192;

/**
 * Blanks the part of the database's log that was never written in this round: old bytes left from before, which the engine does
 * not read, yet more than half of a small shop's backup. `end` is where the log ended after the copy was made ("0/2A3B4C8").
 * The files and their sizes stay as they are. Returns the same bytes.
 */
export function blankUnusedLog(tar: Uint8Array<ArrayBuffer>, end: string): Uint8Array<ArrayBuffer> {
  const [hi, lo] = end.split('/').map((h) => Number.parseInt(h, 16)) as [number, number];
  if (!Number.isInteger(hi) || !Number.isInteger(lo)) return tar;
  const text = (from: number, length: number): string => new TextDecoder().decode(tar.subarray(from, from + length)).replace(/\0.*$/s, '');
  const last = hi * 256 + Math.floor(lo / SEGMENT);
  for (let at = 0; at + 512 <= tar.length; ) {
    const size = Number.parseInt(text(at + 124, 12).trim() || '0', 8) || 0;
    const log = /(?:^|\/)pg_wal\/[0-9A-F]{8}([0-9A-F]{8})([0-9A-F]{8})$/.exec(text(at, 100));
    if (log && size === SEGMENT) {
      const segment = Number.parseInt(log[1]!, 16) * 256 + Number.parseInt(log[2]!, 16);
      // The page the log ends in is kept whole.
      const used = segment < last ? SEGMENT : segment > last ? 0 : Math.ceil(((lo % SEGMENT) + 1) / PAGE) * PAGE;
      tar.fill(0, at + 512 + used, at + 512 + size);
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return tar;
}

export async function takeSnapshot(counterDb: PosDb, server: PGlite): Promise<Parts> {
  const counter = await dumpCounter(counterDb);
  await server.exec('checkpoint');
  const tar = await server.dumpDataDir('none');
  // Read after the copy, so nothing in the copy can lie beyond it.
  const end = (await server.query<{ lsn: string }>('select pg_current_wal_insert_lsn()::text as lsn')).rows[0]!.lsn;
  return { counter, server: blankUnusedLog(new Uint8Array(await tar.arrayBuffer()), end) };
}

export async function pack(p: Parts): Promise<Uint8Array<ArrayBuffer>> {
  const counter = new TextEncoder().encode(encodeCounter(p.counter));
  return gzip(concat([u32(counter.length), counter, p.server]));
}

export async function unpack(payload: Uint8Array): Promise<Parts> {
  try {
    const all = await gunzip(payload);
    const n = readU32(all, 0);
    const counter = decodeCounter(new TextDecoder().decode(all.subarray(4, 4 + n)));
    return { counter, server: all.slice(4 + n) };
  } catch (e) {
    throw e instanceof BackupError ? e : new BackupError('damaged');
  }
}
