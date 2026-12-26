import { describe, expect, it } from 'vitest';
import { GatewayError, selectAll, type Row } from '../../../src/backoffice/data/gateway';
import { createSupabaseGateway } from '../../../src/backoffice/data/supabaseGateway';
import { jsonResponse, stubTransport } from '../../counter/sync/stubClient';

interface Seen { url: URL; method: string; headers: Headers; body: string | null }

function setup(respond: (seen: Seen, n: number) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const { client } = stubTransport(async (url, init) => {
    const s: Seen = {
      url: new URL(url),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
    };
    seen.push(s);
    return respond(s, seen.length);
  });
  return { gw: createSupabaseGateway(client), seen };
}

describe('SupabaseGateway request shapes', () => {
  it('turns each filter, the order and the window into PostgREST query parameters', async () => {
    const { gw, seen } = setup(() => jsonResponse([{ id: 'a' }]));
    const rows = await gw.select('items', {
      filters: [
        { col: 'id', op: 'eq', value: 'x' },
        { col: 'kind', op: 'neq', value: 'k' },
        { col: 'id', op: 'in', value: ['a', 'b'] },
        { col: 'at', op: 'gte', value: '2026-01-01' },
        { col: 'at', op: 'lt', value: '2026-02-01' },
        { col: 'name', op: 'ilike', value: 'bun' },
        { col: 'photo_url', op: 'is_null' },
        { col: 'category_id', op: 'not_null' },
      ],
      order: [{ col: 'name' }, { col: 'at', desc: true }],
      limit: 50,
      offset: 100,
    });
    expect(rows).toEqual([{ id: 'a' }]);
    const u = seen[0]!.url;
    expect(u.pathname).toBe('/rest/v1/items');
    const p = u.searchParams;
    expect(p.getAll('id')).toEqual(['eq.x', 'in.(a,b)']);
    expect(p.get('kind')).toBe('neq.k');
    expect(p.getAll('at')).toEqual(['gte.2026-01-01', 'lt.2026-02-01']);
    expect(p.get('name')).toBe('ilike.*bun*');
    expect(p.get('photo_url')).toBe('is.null');
    expect(p.get('category_id')).toBe('not.is.null');
    expect(p.get('order')).toBe('name.asc,at.desc');
    expect(p.get('offset')).toBe('100');
    expect(p.get('limit')).toBe('50');
  });

  it('escapes percent, underscore and backslash in an ilike value', async () => {
    const { gw, seen } = setup(() => jsonResponse([]));
    await gw.select('items', { filters: [{ col: 'name', op: 'ilike', value: '50%_a\\b' }] });
    expect(seen[0]!.url.searchParams.get('name')).toBe('ilike.*50\\%\\_a\\\\b*');
  });

  it('upserts with merge-duplicates and on_conflict, and returns the rows', async () => {
    const { gw, seen } = setup(() => jsonResponse([{ id: 'a', name: 'A' }], 201));
    const rows = await gw.upsert('items', [{ id: 'a', name: 'A' }], 'id');
    expect(rows).toEqual([{ id: 'a', name: 'A' }]);
    const s = seen[0]!;
    expect(s.method).toBe('POST');
    expect(s.url.searchParams.get('on_conflict')).toBe('id');
    expect(s.headers.get('prefer')).toContain('resolution=merge-duplicates');
    expect(JSON.parse(s.body!)).toEqual([{ id: 'a', name: 'A' }]);
  });

  it('inserts, updates with filters and removes, counting the rows removed', async () => {
    const { gw, seen } = setup((s) => jsonResponse(s.method === 'DELETE' ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'a' }]));
    await gw.insert('items', [{ id: 'a' }]);
    await gw.update('items', { name: 'N' }, [{ col: 'id', op: 'eq', value: 'a' }]);
    const removed = await gw.remove('items', [{ col: 'id', op: 'in', value: ['a', 'b'] }]);
    expect(removed).toBe(2);
    expect(seen.map((s) => s.method)).toEqual(['POST', 'PATCH', 'DELETE']);
    expect(seen[1]!.url.searchParams.get('id')).toBe('eq.a');
    expect(seen[1]!.body).toBe(JSON.stringify({ name: 'N' }));
    expect(seen[2]!.url.searchParams.get('id')).toBe('in.(a,b)');
  });

  it('calls an rpc with its arguments and returns the result', async () => {
    const { gw, seen } = setup(() => jsonResponse({ role: 'owner', ownerExists: true }));
    const r = await gw.rpc('bo_whoami', { a: 1 });
    expect(r).toEqual({ role: 'owner', ownerExists: true });
    expect(seen[0]!.url.pathname).toBe('/rest/v1/rpc/bo_whoami');
    expect(JSON.parse(seen[0]!.body!)).toEqual({ a: 1 });
  });
});

describe('SupabaseGateway error mapping', () => {
  const err = (status: number, code: string, message: string) => () => jsonResponse({ code, message }, status);

  it('maps a P0001 "rejected:" body to a rejected error with the reason', async () => {
    const { gw } = setup(err(400, 'P0001', 'rejected: not owner'));
    const e = await gw.rpc('x').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GatewayError);
    expect(e).toMatchObject({ kind: 'rejected', reason: 'not owner', code: 'P0001' });
  });

  it('maps a 23505 to a constraint error', async () => {
    const { gw } = setup(err(409, '23505', 'duplicate key value violates unique constraint'));
    const e = await gw.insert('items', [{ id: 'a' }]).catch((x: unknown) => x);
    expect(e).toMatchObject({ kind: 'constraint', code: '23505' });
  });

  it('maps a thrown TypeError (no network) to a network error', async () => {
    const { gw } = setup(() => {
      throw new TypeError('Failed to fetch');
    });
    const e = await gw.select('items').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GatewayError);
    expect(e).toMatchObject({ kind: 'network' });
  });

  it('maps a 5xx to network and a 401 to auth', async () => {
    const a = setup(err(503, '', 'upstream unavailable')).gw;
    expect(await a.select('items').catch((x: unknown) => x)).toMatchObject({ kind: 'network' });
    const b = setup(err(401, 'PGRST301', 'JWT expired')).gw;
    expect(await b.select('items').catch((x: unknown) => x)).toMatchObject({ kind: 'auth' });
  });
});

describe('selectAll', () => {
  it('pages by offset until a short page, so 1000, 1000, 5 gives 2005 rows in three requests', async () => {
    const page = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: i }));
    const { gw, seen } = setup((_s, n) => jsonResponse(n === 1 || n === 2 ? page(1000) : page(5)));
    const rows = await selectAll(gw, 'items', { order: [{ col: 'id' }] });
    expect(rows).toHaveLength(2005);
    expect(seen).toHaveLength(3);
    expect(seen.map((s) => s.url.searchParams.get('offset'))).toEqual(['0', '1000', '2000']);
    expect(seen.every((s) => s.url.searchParams.get('limit') === '1000')).toBe(true);
  });
});

describe('SupabaseGateway.invoke', () => {
  it('POSTs the JSON body to the named Edge Function and returns its JSON reply', async () => {
    const { gw, seen } = setup(() => jsonResponse({ sentTo: 2 }));
    const reply = await gw.invoke<{ sentTo: number }>('daily-report', { mode: 'test' });
    expect(reply).toEqual({ sentTo: 2 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url.pathname).toBe('/functions/v1/daily-report');
    expect(seen[0]!.method).toBe('POST');
    expect(JSON.parse(seen[0]!.body ?? 'null')).toEqual({ mode: 'test' });
  });

  it('maps a 401 from the function to auth, keeping the server message', async () => {
    const { gw } = setup(() => new Response(JSON.stringify({ error: 'Sign in again' }), { status: 401 }));
    const err = await gw.invoke('daily-report', { mode: 'test' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).kind).toBe('auth');
    expect((err as GatewayError).reason).toBe('Sign in again');
  });

  it('maps a plain server refusal to other with the server message', async () => {
    const { gw } = setup(() => new Response(JSON.stringify({ error: 'bad request' }), { status: 400 }));
    const err = (await gw.invoke('daily-report', { mode: 'resend' }).catch((e: unknown) => e)) as GatewayError;
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.kind).toBe('other');
    expect(err.reason).toBe('bad request');
  });

  it('maps a network failure to network', async () => {
    const { gw } = setup(() => {
      throw new TypeError('fetch failed');
    });
    const err = (await gw.invoke('daily-report', { mode: 'test' }).catch((e: unknown) => e)) as GatewayError;
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.kind).toBe('network');
  });
});
