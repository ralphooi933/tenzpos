import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SHOP_CHANGED } from '../../../src/backoffice/data/gateway';
import { createSupabaseGateway } from '../../../src/backoffice/data/supabaseGateway';

/** A client that records the headers each request was given. */
function fake() {
  const sent: Array<[string, Record<string, string>]> = [];
  const request = (name: string, error: unknown = null) => {
    const headers: Record<string, string> = {};
    sent.push([name, headers]);
    const b = {
      select: () => b,
      setHeader: (k: string, v: string) => ((headers[k] = v), b),
      then: (ok: (r: unknown) => unknown) => ok({ data: [], error, status: error ? 400 : 200 }),
    };
    return b;
  };
  const client = {
    auth: {},
    from: (t: string) => request(t),
    rpc: (n: string) => request(n, n === 'refused' ? { code: 'P0001', message: 'rejected: shop_changed' } : null),
    functions: {
      invoke: async (n: string, o: { headers?: Record<string, string> }) => (sent.push([n, o.headers ?? {}]), { data: {}, error: null }),
    },
  };
  return { sent, gw: createSupabaseGateway(client as unknown as SupabaseClient) };
}

describe('the shop header', () => {
  it('goes with data calls and functions, not with calls about the account, and a refusal is announced', async () => {
    const { gw, sent } = fake();
    await gw.select('items');
    gw.shop!.set('shop-a');
    let told = 0;
    gw.shop!.onChanged(() => told++);
    await gw.select('items');
    await gw.rpc('bo_dashboard');
    await gw.rpc('bo_whoami');
    await gw.invoke('bill-files', {});
    await expect(gw.rpc('refused')).rejects.toThrow(SHOP_CHANGED);
    const header = { 'x-shop-id': 'shop-a' };
    expect(sent.map((s) => s[1])).toEqual([{}, header, header, {}, header, header]);
    expect(told).toBe(1);
  });
});
