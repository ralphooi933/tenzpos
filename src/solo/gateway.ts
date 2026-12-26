// The Gateway over an on-device PGlite server (Solo mode; the demo adds its own sign-in on top).
import type { PGlite, Transaction } from '@electric-sql/pglite';
import {
  escapeLike,
  GatewayError,
  rejectedReason,
  type Filter,
  type Gateway,
  type Row,
  type SelectOpts,
} from '../backoffice/data/gateway';
import { READABLE_COLUMNS } from '../backoffice/data/columns';
import { NotSavedError } from './saved';


/** One transaction as an API caller: role authenticated with the JWT subject set (anon when null). */
async function as<T>(db: PGlite, userId: string | null, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec(userId === null ? 'set local role anon' : 'set local role authenticated');
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId ?? '']);
    const result = await fn(tx);
    await tx.exec('reset role');
    return result;
  });
}

const IDENT = /^[a-z_][a-z0-9_]*$/;

/** The columns the API roles may read (see data/columns.ts). */
function readCols(table: string): string {
  const c = READABLE_COLUMNS[table];
  return c ? c.join(', ') : '*';
}
/** A returning clause giving the row as JSON without touching a column the API roles cannot read. */
function returningJson(table: string): string {
  const c = READABLE_COLUMNS[table];
  return c ? `(select to_jsonb(q) from (select ${c.join(', ')}) q) as r` : `to_jsonb(${table}.*) as r`;
}

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Bad identifier: ${name}`);
  return name;
}

interface PgError {
  code?: string;
  message?: string;
}

/** Maps a Postgres error the way PostgREST plus SupabaseGateway map it. */
function mapPgError(e: unknown): GatewayError {
  if (e instanceof GatewayError) return e;
  // Not a Postgres error: the storage refused. 'other' keeps a counter's record queued to be sent again.
  if (e instanceof NotSavedError) return new GatewayError('other', e.message);
  const { code, message = String(e) } = e as PgError;
  const reason = rejectedReason(message);
  if (code === 'P0001' && reason !== null) return new GatewayError('rejected', reason, code);
  if (code?.startsWith('23')) return new GatewayError('constraint', message, code);
  return new GatewayError('other', message, code);
}

/** Builds ` where ...` and appends the parameters it needs to `params`. */
function whereSql(filters: Filter[] | undefined, params: unknown[]): string {
  const parts: string[] = [];
  const bind = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };
  for (const f of filters ?? []) {
    const col = ident(f.col);
    switch (f.op) {
      case 'eq': parts.push(`${col} = ${bind(f.value)}`); break;
      case 'neq': parts.push(`${col} <> ${bind(f.value)}`); break;
      case 'gte': parts.push(`${col} >= ${bind(f.value)}`); break;
      case 'lt': parts.push(`${col} < ${bind(f.value)}`); break;
      case 'ilike': parts.push(`${col} ilike ${bind(`%${escapeLike(String(f.value ?? ''))}%`)}`); break;
      case 'is_null': parts.push(`${col} is null`); break;
      case 'not_null': parts.push(`${col} is not null`); break;
      case 'in': {
        const list = Array.isArray(f.value) ? f.value : [];
        parts.push(list.length === 0 ? 'false' : `${col} in (${list.map(bind).join(', ')})`);
        break;
      }
    }
  }
  return parts.length === 0 ? '' : ` where ${parts.join(' and ')}`;
}

/**
 * Every call is SQL in one transaction as the signed-in user (or anon when nobody is signed in), under the real
 * migrations, constraints and RLS. There are no passwords here: who is signed in is `session.userId`, which only the
 * app's own code sets (after a PIN check).
 */
export function localGateway(
  db: PGlite,
  session: { userId: string | null },
  invoke?: Gateway['invoke'],
): Gateway {
  const exec = async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> => {
    try {
      return await as(db, session.userId, fn);
    } catch (e) {
      throw mapPgError(e);
    }
  };
  const rows = async (tx: Transaction, sql: string, params: unknown[]): Promise<Row[]> =>
    (await tx.query<{ r: Row }>(sql, params)).rows.map((x) => x.r);

  return {
    select(table, opts: SelectOpts = {}) {
      const t = ident(table);
      const params: unknown[] = [];
      let inner = `select ${readCols(t)} from ${t}${whereSql(opts.filters, params)}`;
      if (opts.order?.length) {
        inner += ` order by ${opts.order.map((o) => `${ident(o.col)}${o.desc ? ' desc' : ''}`).join(', ')}`;
      }
      if (opts.limit !== undefined) inner += ` limit ${Math.max(0, Math.floor(opts.limit))}`;
      if (opts.offset !== undefined) inner += ` offset ${Math.max(0, Math.floor(opts.offset))}`;
      return exec((tx) => rows(tx, `select to_jsonb(q) as r from (${inner}) q`, params));
    },

    insert(table, input) {
      const t = ident(table);
      return exec(async (tx) => {
        const out: Row[] = [];
        for (const row of input) {
          const cols = Object.keys(row).map(ident);
          const sql =
            cols.length === 0
              ? `insert into ${t} default values returning ${returningJson(t)}`
              : `insert into ${t} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})
                 returning ${returningJson(t)}`;
          out.push(...(await rows(tx, sql, Object.values(row))));
        }
        return out;
      });
    },

    upsert(table, input, onConflict) {
      const t = ident(table);
      const keys = onConflict.split(',').map((c) => ident(c.trim()));
      return exec(async (tx) => {
        const out: Row[] = [];
        for (const row of input) {
          const cols = Object.keys(row).map(ident);
          const set = cols.filter((c) => !keys.includes(c));
          const action =
            set.length === 0
              ? `do update set ${keys[0]} = excluded.${keys[0]}`
              : `do update set ${set.map((c) => `${c} = excluded.${c}`).join(', ')}`;
          const sql = `insert into ${t} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})
                       on conflict (${keys.join(', ')}) ${action} returning ${returningJson(t)}`;
          out.push(...(await rows(tx, sql, Object.values(row))));
        }
        return out;
      });
    },

    update(table, patch, filters) {
      const t = ident(table);
      const cols = Object.keys(patch).map(ident);
      const params: unknown[] = Object.values(patch);
      const sets = cols.map((c, i) => `${c} = $${i + 1}`).join(', ');
      const where = whereSql(filters, params);
      return exec((tx) =>
        rows(
          tx,
          cols.length === 0
            ? `select to_jsonb(q) as r from (select ${readCols(t)} from ${t}${where}) q`
            : `update ${t} set ${sets}${where} returning ${returningJson(t)}`,
          params,
        ),
      );
    },

    remove(table, filters) {
      const t = ident(table);
      const params: unknown[] = [];
      const where = whereSql(filters, params);
      return exec(async (tx) => (await rows(tx, `delete from ${t}${where} returning ${returningJson(t)}`, params)).length);
    },

    async rpc<T>(name: string, args: Record<string, unknown> = {}) {
      const fn = ident(name);
      const keys = Object.keys(args).map(ident);
      const params = keys.map((k) => args[k]);
      const call = `${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`;
      return exec(async (tx) => {
        const meta = await tx.query<{ set: boolean }>(
          `select bool_or(proretset) as set from pg_proc where proname = $1 and pronamespace = 'public'::regnamespace`,
          [fn],
        );
        if (meta.rows[0]?.set) {
          return (await rows(tx, `select to_jsonb(q) as r from ${call} q`, params)) as T;
        }
        const r = await tx.query<{ r: unknown }>(`select ${call} as r`, params);
        const v = r.rows[0]?.r;
        // A void function comes back as an empty value; PostgREST returns null for it.
        return (v === '' || v === undefined ? null : v) as T;
      });
    },

    // Edge Functions run in Deno, not PGlite; a test that needs one passes a stub.
    invoke: invoke ?? (async () => {
      throw new GatewayError('other', 'This needs an online shop; it is not available on a single tablet');
    }),

    auth: {
      async signIn() {
        throw new GatewayError('auth', 'This tablet has no email sign-in');
      },
      async signOut() {
        session.userId = null;
      },
      async userId() {
        return session.userId;
      },
    },
  };
}
