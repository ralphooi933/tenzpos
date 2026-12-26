// Pairing limits: what one caller can and cannot do to everybody else.
import { describe, expect, it } from 'vitest';
import { createPairingHandler, type PairingDeps } from '../../supabase/functions/_shared/pairing/handlers.ts';
import { sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
const one = async <T>(sql: string, params: unknown[] = []) => (await server().query<{ r: T }>(sql, params)).rows[0]!.r;
const redeem = (ip: string) => one<{ status: string }>(`select public.device_pair_redeem('nothing', $1) as r`, [ip]);

describe('pairing limits', () => {
  it('counts one IPv6 line as one address, and an IPv4 address by itself', async () => {
    for (const [ip, key] of [
      ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
      ['2001:DB8:1:2:ffff::9', '2001:db8:1:2::/64'],
      ['::ffff:203.0.113.9', '::ffff:203.0.113.9'],
      ['203.0.113.9', '203.0.113.9'],
      ['nonsense', 'nonsense'],
    ]) expect(await one(`select app.caller_key($1) as r`, [ip])).toBe(key);
  });

  it('once the server is over its limit, wrong codes are slowed and not refused outright', async () => {
    for (let i = 0; i < 300; i++) expect((await redeem('')).status).toBe('bad');
    expect((await redeem('')).status).toBe('slow');
    expect((await redeem('203.0.113.9')).status).toBe('slow');
  });

  const deps = (over: Partial<PairingDeps>): PairingDeps =>
    ({ redeem: async () => ({ status: 'bad' }), ...over }) as unknown as PairingDeps;
  const post = (d: PairingDeps, headers: Record<string, string> = {}) =>
    createPairingHandler(d)(new Request('https://x', { method: 'POST', headers, body: JSON.stringify({ action: 'redeem', code: 'ABCD-EFGH' }) }));

  it('the function waits before answering a slow one, and reads the address a proxy added', async () => {
    const waits: number[] = [];
    const ips: string[] = [];
    const d = deps({ redeem: async (_h, ip) => (ips.push(ip), { status: 'slow' }), sleep: async (ms) => void waits.push(ms) });
    expect((await post(d, { 'x-forwarded-for': '1.1.1.1, 2.2.2.2' })).status).toBe(429);
    await post(d);
    expect(ips).toEqual(['2.2.2.2', '']);
    expect(waits).toEqual([3000, 3000]);
  });

  it('gives the code back when the tablet login could not be finished', async () => {
    const released: string[] = [];
    const res = await post(deps({
      redeem: async () => ({ status: 'ok', userId: 'u', deviceId: 'T1', shopName: 'S' }),
      setPassword: async () => { throw new Error('auth down'); },
      release: async (h) => void released.push(h),
    }));
    expect(res.status).toBe(500);
    expect(released).toHaveLength(1);
  });

  it('a released code can be redeemed again', async () => {
    const db = server();
    await db.query(`insert into auth.users (id, email) values ('00000000-0000-4000-8000-0000000000aa', 't@x')`);
    await db.query(`insert into app_users (user_id, shop_id, role, device_id) values ('00000000-0000-4000-8000-0000000000aa', (select id from shops limit 1), 'device', 'T9')`);
    await db.query(`insert into app.device_pairings (shop_id, device_id, kind, user_id, code_hash, expires_at, created_by)
      values ((select id from shops limit 1), 'T9', 'device', '00000000-0000-4000-8000-0000000000aa', 'h', now() + interval '5 minutes', '00000000-0000-4000-8000-0000000000aa')`);
    const go = () => one<{ status: string }>(`select public.device_pair_redeem('h', '') as r`);
    expect((await go()).status).toBe('ok');
    expect((await go()).status).toBe('bad');
    await db.query(`select public.device_pair_release('h')`);
    expect((await go()).status).toBe('ok');
  });
});
