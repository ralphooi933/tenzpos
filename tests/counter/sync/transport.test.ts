import { describe, expect, it } from 'vitest';
import {
  AuthSyncError,
  RejectedSyncError,
  TransientSyncError,
  isNetworkFailure,
} from '../../../src/counter/sync/transport';
import { STUB_URL, stubTransport } from './stubClient';

const URL = STUB_URL;
const transport = stubTransport;

const pgError = (status: number, message: string, code = 'P0001') =>
  new Response(JSON.stringify({ code, message, details: null, hint: null }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

describe('supabase transport', () => {
  it('returns the RPC result, sending the args as the body', async () => {
    let body: unknown;
    const { t, calls } = transport(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    await expect(t.rpc('sync_push_cash', { p: { action_id: 'a' } })).resolves.toEqual({ status: 'ok' });
    expect(calls).toEqual([`${URL}/rest/v1/rpc/sync_push_cash`]);
    expect(body).toEqual({ p: { action_id: 'a' } });
  });

  it('a 400 "rejected: over-refund" is a RejectedSyncError with its reason', async () => {
    const { t } = transport(async () => pgError(400, 'rejected: over-refund'));
    const e = await caught(t.rpc('sync_push_refund', { p: {} }));
    expect(e).toBeInstanceOf(RejectedSyncError);
    expect((e as RejectedSyncError).reason).toBe('over-refund');
  });

  it('a fetch failure is transient', async () => {
    const { t } = transport(async () => {
      throw new TypeError('Failed to fetch');
    });
    const e = await caught(t.rpc('sync_push_sale', { p: {} }));
    expect(e).toBeInstanceOf(TransientSyncError);
    expect((e as Error).cause).toBeInstanceOf(TypeError);
    expect(isNetworkFailure(e)).toBe(true);
  });

  it('a 503 is transient, not a network failure', async () => {
    const { t } = transport(async () => new Response('Service Unavailable', { status: 503 }));
    const e = await caught(t.rpc('sync_push_sale', { p: {} }));
    expect(e).toBeInstanceOf(TransientSyncError);
    expect(isNetworkFailure(e)).toBe(false);
  });

  it('a request that never answers is aborted after the timeout, as transient', async () => {
    let signal: AbortSignal | null | undefined;
    const { t } = transport(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal;
          // Like real fetch: it settles only when its signal aborts.
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        }),
      true,
      20,
    );
    const e = await caught(t.rpc('sync_pull', { p_after: 0, p_limit: 500 }));
    expect(signal?.aborted).toBe(true);
    expect(e).toBeInstanceOf(TransientSyncError);
    expect(isNetworkFailure(e)).toBe(false);
  });

  it('an expired JWT and a deadlock are transient', async () => {
    const jwt = transport(async () => pgError(401, 'JWT expired', 'PGRST303'));
    expect(await caught(jwt.t.rpc('sync_push_sale', { p: {} }))).toBeInstanceOf(TransientSyncError);
    const dead = transport(async () => pgError(500, 'deadlock detected', '40P01'));
    expect(await caught(dead.t.rpc('sync_push_sale', { p: {} }))).toBeInstanceOf(TransientSyncError);
  });

  it('"rejected: device revoked" is AuthSyncError revoked', async () => {
    const { t } = transport(async () => pgError(400, 'rejected: device revoked'));
    const e = await caught(t.rpc('sync_push_sale', { p: {} }));
    expect(e).toBeInstanceOf(AuthSyncError);
    expect((e as AuthSyncError).kind).toBe('revoked');
  });

  it('"rejected: not a device" is AuthSyncError not_provisioned, not revoked', async () => {
    const { t } = transport(async () => pgError(400, 'rejected: not a device'));
    const e = await caught(t.rpc('sync_push_sale', { p: {} }));
    expect(e).toBeInstanceOf(AuthSyncError);
    expect((e as AuthSyncError).kind).toBe('not_provisioned');
  });

  it('no session is AuthSyncError signed_out, without calling the RPC', async () => {
    const { t, calls } = transport(async () => new Response('{}', { status: 200 }), false);
    const e = await caught(t.rpc('sync_push_sale', { p: {} }));
    expect(e).toBeInstanceOf(AuthSyncError);
    expect((e as AuthSyncError).kind).toBe('signed_out');
    expect(calls.filter((u) => u.includes('/rest/'))).toEqual([]);
  });
});
