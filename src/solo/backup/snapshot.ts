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
export async function takeSnapshot(counterDb: PosDb, server: PGlite): Promise<Parts> {
  const counter = await dumpCounter(counterDb);
  await server.exec('checkpoint');
  const tar = await server.dumpDataDir('none');
  return { counter, server: new Uint8Array(await tar.arrayBuffer()) };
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
