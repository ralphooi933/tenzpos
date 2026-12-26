import { isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js';

/** One call to a server RPC; `args` are its named parameters (the push RPCs take one, `p`). */
export interface SyncTransport {
  rpc(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** Calls an Edge Function as this device (photos kept as files). Absent in Solo, which has none. */
  invoke?(name: string, body: Record<string, unknown>): Promise<unknown>;
}

/**
 * Retry later: network, 5xx, timeouts, deadlocks, an expired JWT. A failed fetch (no network) has
 * a TypeError as its cause.
 */
export class TransientSyncError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TransientSyncError';
  }
}

/**
 * HTTP 402 / `sync_suspended`: the shop's subscription lapsed past grace. Not a rejection: the action stays
 * queued (nothing is lost) and sync retries later, so the tablet keeps selling and sends everything once paid.
 */
export class SuspendedSyncError extends Error {
  constructor() {
    super('sync_suspended');
    this.name = 'SuspendedSyncError';
  }
}

/** Permanent: the server raised 'rejected: <reason>'. */
export class RejectedSyncError extends Error {
  reason: string;
  constructor(reason: string) {
    super(`rejected: ${reason}`);
    this.name = 'RejectedSyncError';
    this.reason = reason;
  }
}

/** signed_out: no session. revoked: the owner revoked it. not_provisioned: the login exists but was never added in the back office. */
export type AuthSyncKind = 'signed_out' | 'revoked' | 'not_provisioned';

/** Sync can't go on until someone signs the device in again. */
export class AuthSyncError extends Error {
  kind: AuthSyncKind;
  constructor(kind: AuthSyncKind) {
    super(kind === 'revoked' ? 'device revoked' : kind === 'not_provisioned' ? 'not a device' : 'signed out');
    this.name = 'AuthSyncError';
    this.kind = kind;
  }
}

const REJECTED = 'rejected: ';

/**
 * The server error contract: a message starting 'rejected: ' is permanent, except a device that
 * is revoked or not provisioned, which needs a sign-in. Everything else is transient.
 */
export function classifySyncError(
  message: string,
  info: { code?: string | null; status?: number | null } = {},
): TransientSyncError | RejectedSyncError | AuthSyncError | SuspendedSyncError {
  // The structured signal only: HTTP 402, or the server's PT402 error code. Message text is never searched.
  if (info.status === 402 || info.code === 'PT402') return new SuspendedSyncError();
  if (message.startsWith(REJECTED)) {
    const reason = message.slice(REJECTED.length);
    if (reason === 'device revoked') return new AuthSyncError('revoked');
    if (reason === 'not a device') return new AuthSyncError('not_provisioned');
    return new RejectedSyncError(reason);
  }
  return new TransientSyncError(message);
}

const isSyncError = (e: unknown): e is TransientSyncError | RejectedSyncError | AuthSyncError | SuspendedSyncError =>
  e instanceof TransientSyncError || e instanceof RejectedSyncError || e instanceof AuthSyncError || e instanceof SuspendedSyncError;

/** True when the error says the request never reached the server (fetch failed: offline). */
export const isNetworkFailure = (e: unknown): boolean =>
  e instanceof TransientSyncError && e.cause instanceof TypeError;

export interface SupabaseTransportOptions {
  /** Each RPC is aborted after this long; an abort is transient. Default 15 s. */
  timeoutMs?: number;
}

export function createSupabaseTransport(client: SupabaseClient, opts: SupabaseTransportOptions = {}): SyncTransport {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  return {
    async invoke(name, body) {
      const { data, error } = await client.functions.invoke(name, { body, signal: AbortSignal.timeout(60_000) });
      if (error) {
        // Whatever went wrong, it is tried again later; a refusal by the database comes back inside `data`.
        if ((error as { context?: { status?: number } }).context?.status === 402) throw new SuspendedSyncError();
        throw new TransientSyncError(error.message);
      }
      return data;
    },
    async rpc(name, args) {
      try {
        const { data: auth, error: authError } = await client.auth.getSession();
        // A refresh that failed for want of network is not a sign-out.
        if (authError && isAuthRetryableFetchError(authError)) throw new TransientSyncError(authError.message);
        if (!auth.session) throw new AuthSyncError('signed_out');
        const { data, error, status } = await client.rpc(name, args).abortSignal(AbortSignal.timeout(name === 'bill_counter_photo' ? Math.max(timeoutMs, 90_000) : timeoutMs));
        if (error) {
          const message = error.message ?? '';
          if (status === 402) throw new SuspendedSyncError();
          // postgrest-js reports a fetch that threw as status 0, message '<error name>: <message>'.
          if (status === 0 && message.startsWith('TypeError: ')) {
            throw new TransientSyncError(message, { cause: new TypeError(message.slice('TypeError: '.length)) });
          }
          throw classifySyncError(message, { code: error.code, status });
        }
        return data;
      } catch (e) {
        if (isSyncError(e)) throw e;
        throw new TransientSyncError(e instanceof Error ? e.message : String(e), { cause: e });
      }
    },
  };
}
