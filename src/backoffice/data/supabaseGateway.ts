import type { SupabaseClient } from '@supabase/supabase-js';
import {
  escapeLike,
  GatewayError,
  rejectedReason,
  type Filter,
  type Gateway,
  type Row,
  type SelectOpts,
} from './gateway';
import { selectColumns } from './columns';

interface Pg {
  code?: string;
  message?: string;
}

interface Result<T> {
  data: T | null;
  error: Pg | null;
  status?: number;
}

/** The part of a PostgREST builder this gateway uses; every method returns the builder. */
interface Builder extends PromiseLike<Result<Row[]>> {
  eq(col: string, v: unknown): Builder;
  neq(col: string, v: unknown): Builder;
  in(col: string, v: unknown[]): Builder;
  gte(col: string, v: unknown): Builder;
  lt(col: string, v: unknown): Builder;
  ilike(col: string, pattern: string): Builder;
  is(col: string, v: null): Builder;
  not(col: string, op: string, v: unknown): Builder;
  order(col: string, opts: { ascending: boolean }): Builder;
  range(from: number, to: number): Builder;
  limit(n: number): Builder;
  select(cols?: string): Builder;
}

function mapError(error: Pg, status: number | undefined): GatewayError {
  const message = error.message ?? 'Unknown error';
  const code = error.code;
  const reason = rejectedReason(message);
  if (code === 'P0001' && reason !== null) return new GatewayError('rejected', reason, code);
  if (code?.startsWith('23')) return new GatewayError('constraint', message, code);
  if (status === 401 || code === 'PGRST301' || code === 'PGRST303' || /jwt/i.test(message)) {
    return new GatewayError('auth', message, code);
  }
  if (status === undefined || status === 0 || status >= 500 || !code) {
    return new GatewayError('network', message, code);
  }
  return new GatewayError('other', message, code);
}

/** Runs a supabase-js call and turns every failure into a GatewayError. */
async function run<T>(call: () => PromiseLike<Result<T>>): Promise<T | null> {
  let res: Result<T>;
  try {
    res = await call();
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw new GatewayError('network', e instanceof Error ? `${e.name}: ${e.message}` : String(e));
  }
  if (res.error) throw mapError(res.error, res.status);
  return res.data;
}

/** Maps a failed Edge Function call: an HTTP reply keeps its status and message, a failed fetch is a network error. */
async function invokeError(error: unknown): Promise<GatewayError> {
  const e = error as { message?: unknown; context?: unknown };
  const fallback = typeof e.message === 'string' ? e.message : 'Unknown error';
  if (!(e.context instanceof Response)) return new GatewayError('network', fallback);
  const status = e.context.status;
  let text = fallback;
  try {
    const body = (await e.context.json()) as { error?: unknown };
    if (typeof body.error === 'string') text = body.error;
  } catch {
    // Not JSON: keep the generic message.
  }
  if (status === 401 || status === 403) return new GatewayError('auth', text);
  if (status >= 500) return new GatewayError('network', text);
  return new GatewayError('other', text);
}

function applyFilters(builder: Builder, filters: Filter[] | undefined): Builder {
  let q = builder;
  for (const f of filters ?? []) {
    switch (f.op) {
      case 'eq': q = q.eq(f.col, f.value); break;
      case 'neq': q = q.neq(f.col, f.value); break;
      case 'in': q = q.in(f.col, Array.isArray(f.value) ? f.value : []); break;
      case 'gte': q = q.gte(f.col, f.value); break;
      case 'lt': q = q.lt(f.col, f.value); break;
      // PostgREST turns `*` into the SQL wildcard; the user's own wildcards are escaped.
      case 'ilike': q = q.ilike(f.col, `*${escapeLike(String(f.value ?? ''))}*`); break;
      case 'is_null': q = q.is(f.col, null); break;
      case 'not_null': q = q.not(f.col, 'is', null); break;
    }
  }
  return q;
}

export function createSupabaseGateway(client: SupabaseClient): Gateway {
  // Listened for from the start: the client sends it once, just after it has checked the link's token with the server.
  let recovery = false;
  client.auth.onAuthStateChange?.((event) => {
    if (event === 'PASSWORD_RECOVERY') recovery = true;
  });
  const from = (table: string) => client.from(table) as unknown as {
    select(cols: string): Builder;
    insert(rows: Row[]): Builder;
    upsert(rows: Row[], opts: { onConflict: string }): Builder;
    update(patch: Row): Builder;
    delete(): Builder;
  };

  return {
    async select(table, opts: SelectOpts = {}) {
      const data = await run(() => {
        let q = applyFilters(from(table).select(selectColumns(table)), opts.filters);
        for (const o of opts.order ?? []) q = q.order(o.col, { ascending: !o.desc });
        if (opts.offset !== undefined) q = q.range(opts.offset, opts.offset + (opts.limit ?? 1000) - 1);
        else if (opts.limit !== undefined) q = q.limit(opts.limit);
        return q;
      });
      return data ?? [];
    },

    async insert(table, rows) {
      return (await run(() => from(table).insert(rows).select(selectColumns(table)))) ?? [];
    },

    async upsert(table, rows, onConflict) {
      return (await run(() => from(table).upsert(rows, { onConflict }).select(selectColumns(table)))) ?? [];
    },

    async update(table, patch, filters) {
      return (await run(() => applyFilters(from(table).update(patch), filters).select(selectColumns(table)))) ?? [];
    },

    async remove(table, filters) {
      return ((await run(() => applyFilters(from(table).delete(), filters).select(selectColumns(table)))) ?? []).length;
    },

    async rpc<T>(name: string, args: Record<string, unknown> = {}) {
      const data = await run<T>(
        () => client.rpc(name, args) as unknown as PromiseLike<Result<T>>,
      );
      return data as T;
    },

    async invoke<T>(name: string, body: unknown) {
      let res: { data: T | null; error: unknown };
      try {
        res = (await client.functions.invoke(name, { body: body as Record<string, unknown> })) as {
          data: T | null;
          error: unknown;
        };
      } catch (e) {
        throw new GatewayError('network', e instanceof Error ? e.message : String(e));
      }
      if (res.error) throw await invokeError(res.error);
      return res.data as T;
    },

    auth: {
      async signIn(email, password) {
        let res;
        try {
          res = await client.auth.signInWithPassword({ email, password });
        } catch (e) {
          throw new GatewayError('network', e instanceof Error ? e.message : String(e));
        }
        if (res.error) {
          const status = res.error.status;
          throw new GatewayError(status !== undefined && status >= 500 ? 'network' : 'auth', res.error.message);
        }
      },
      async signOut() {
        await client.auth.signOut();
      },
      async userId() {
        const { data } = await client.auth.getSession();
        return data.session?.user.id ?? null;
      },
      async resetPassword(email, redirectTo) {
        let res;
        try {
          res = await client.auth.resetPasswordForEmail(email, { redirectTo });
        } catch (e) {
          throw new GatewayError('network', e instanceof Error ? e.message : String(e));
        }
        // Status 0 or none: the request never got an answer.
        if (res.error) throw new GatewayError(res.error.status ? 'auth' : 'network', res.error.message);
      },
      async recovered() {
        await client.auth.getSession(); // waits until the client has read the address
        // The event is sent on the next turn after that.
        for (let i = 0; i < 2; i++) await new Promise((done) => setTimeout(done, 0));
        return recovery;
      },
      async email() {
        const { data } = await client.auth.getSession();
        return data.session?.user.email ?? null;
      },
      async updatePassword(password) {
        let res;
        try {
          res = await client.auth.updateUser({ password });
        } catch (e) {
          throw new GatewayError('network', e instanceof Error ? e.message : String(e));
        }
        if (res.error) throw new GatewayError(res.error.status ? 'auth' : 'network', res.error.message);
      },
      async metadata() {
        const { data } = await client.auth.getSession();
        return (data.session?.user.user_metadata as Record<string, unknown> | undefined) ?? null;
      },
    },
  };
}
