// Helpers for the m1 attack files: one server with a trading "victim" shop, and an importer who can send any file.
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { TERMS_VERSION } from '../../../src/shared/terms';
import { addAuthUser, as, bootServer } from '../harness';

export type Row = Record<string, unknown>;
export interface Result {
  ok: boolean;
  problem?: string;
  table?: string;
  differences?: Array<{ key: string; tablet: unknown; server: unknown }>;
  summary?: Record<string, unknown>;
}
export const PIN = { saltB64: 'c2FsdA==', hashB64: 'aGFzaA==', iterations: 1000 };
export const boss = (more: Row = {}): Row => ({ id: randomUUID(), name: 'Boss', role: 'owner', pin: PIN, active: true, ...more });
export const hash = (s: string) => s.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a');

export function kit(db: PGlite) {
  const call = async (user: string | null, name: string, args: Row = {}): Promise<any> => {
    const names = Object.keys(args);
    const values = names.map((n) => (typeof args[n] === 'object' && args[n] !== null ? JSON.stringify(args[n]) : args[n]));
    return as(db, user, async (tx) =>
      (await tx.query<{ r: unknown }>(`select public.${name}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`, values)).rows[0]!.r);
  };
  const newOwner = async (name = 'Target') => {
    const user = await addAuthUser(db);
    const shop = (await call(user, 'create_shop_accepting', { p_name: name, p_terms_version: TERMS_VERSION })) as string;
    return { user, shop };
  };
  const start = async (user: string, shop: string, source: string = randomUUID()): Promise<string> =>
    (await call(user, 'bo_import_start', { p: { shop, source } })).jobId;
  // A refused piece is an answer (so the try stays counted); it is thrown here as the app's own client does.
  const send = async (user: string, job: string, table: string, rows: unknown, seq = 0) => {
    const r = await call(user, 'bo_import_chunk', { p: { job, table, seq, hash: hash(`${table}${seq}`), rows } });
    if (!r.ok) throw new Error(`rejected: ${r.problem}`);
    return r;
  };
  /** Uploads in pieces of 1000 and gives back how to commit. */
  const upload = async (user: string, shop: string, tables: Record<string, Row[]>) => {
    const job = await start(user, shop);
    const chunks: Array<{ table: string; seq: number; hash: string }> = [];
    for (const [table, rows] of Object.entries(tables)) {
      for (let i = 0; i * 1000 < rows.length; i++) {
        await send(user, job, table, rows.slice(i * 1000, i * 1000 + 1000), i);
        chunks.push({ table, seq: i, hash: hash(`${table}${i}`) });
      }
    }
    return { job, args: (expected: unknown) => ({ p: { job, chunks, expected, fingerprint: hash('f') } }) };
  };
  const run = async (user: string, shop: string, tables: Record<string, Row[]>): Promise<Result> => {
    const u = await upload(user, shop, tables);
    const first = (await call(user, 'bo_import_commit', u.args({}))) as Result;
    if (first.ok || !first.differences) return first;
    return call(user, 'bo_import_commit', u.args(Object.fromEntries(first.differences.map((d) => [d.key, d.server]))));
  };
  /** One hash per table with a shop_id, over the rows of one shop. */
  const picture = async (shop: string, leave: string[] = []): Promise<Record<string, string>> => {
    const t = await db.query<{ t: string }>(`select format('%I.%I', n.nspname, c.relname) as t from pg_class c
      join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attname = 'shop_id'
      where n.nspname in ('public', 'app') and c.relkind = 'r' order by 1`);
    const out: Record<string, string> = {};
    for (const { t: name } of t.rows) {
      if (leave.includes(name)) continue;
      out[name] = (await db.query<{ h: string }>(`select count(*) || ':' || coalesce(md5(string_agg(to_jsonb(q)::text, ',' order by to_jsonb(q)::text)), '') as h
        from ${name} q where shop_id = $1`, [shop])).rows[0]!.h;
    }
    out.shops = (await db.query<{ h: string }>('select to_jsonb(s)::text as h from shops s where id = $1', [shop])).rows[0]!.h;
    return out;
  };
  return { db, call, newOwner, start, send, upload, run, picture };
}

export const boot = async () => kit(await bootServer({ emptyDatabase: true }));
export type Kit = ReturnType<typeof kit>;
