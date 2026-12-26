// Attack: the shop has moved and tablet T1 sells on the server. Then the backup made for the move (step 2 of the move makes
// one) is restored on a second tablet, and "Move this shop to a server" is used there too.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { MOVE_KEY, pairTablet, upload } from '../../../src/solo/move/move';
import { addAuthUser } from '../../server/harness';
import { call, fakeServer, otherShopsServer, populatedSolo, setup, type FakeServer, type Solo } from '../move-kit';

let server: PGlite;
let solo: Solo;
let link: FakeServer;

beforeAll(async () => {
  setup();
  server = await otherShopsServer();
  solo = await populatedSolo();
  link = await fakeServer(server);
  // The device-pair function, as supabase/functions/_shared/pairing/handlers.ts runs it.
  link.pairCode = async (shopId, deviceId) => {
    const started = (await call(server, link.userId, 'bo_pair_start', { p_shop: shopId, p_device_id: deviceId, p_kind: 'device' })) as { id: string; userId: string | null };
    const login = started.userId ?? (await addAuthUser(server));
    const code = crypto.randomUUID();
    await server.query('select public.device_pair_bind($1, $2, $3)', [started.id, login, code]);
    return code;
  };
}, 180_000);
afterAll(async () => {
  await server?.close();
});

const redeem: typeof fetch = async (_url, init) => {
  const { code } = JSON.parse(String(init?.body)) as { code: string };
  const raw = code.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const r = (await server.query<{ r: { status: string; userId: string; deviceId: string } }>(`select public.device_pair_redeem($1, '1.1.1.1') as r`, [raw])).rows[0]!.r;
  if (r.status !== 'ok') return new Response(JSON.stringify({ error: 'bad code' }), { status: 400 });
  return new Response(JSON.stringify({ email: r.userId, password: 'x', deviceId: r.deviceId, shopName: 's' }), { status: 200 });
};

const args = () => ({ deps: solo.deps, db: solo.db, shop: solo.shop, server: link, acceptedTerms: true });

describe('the same shop moved from two tablets', () => {
  it('does not throw the working tablet out, or call an old copy the same shop', async () => {
    const first = await upload(args());
    expect(first).toMatchObject({ ok: true });
    if (!first.ok) return;
    const a = await pairTablet(link, first.shopId, redeem);
    const works = async () => call(server, a.email, 'sync_bootstrap').then((): true | string => true, (e: Error): true | string => e.message);
    expect(await works()).toBe(true);
    // A day of trading on the server.
    await server.query(`insert into cash_movements (id, shop_id, device_id, shift_id, kind, sen, reason, staff_id, outlet_id, created_at)
      select 'later', shop_id, 'T1', id, 'cash_in', 500, 'Float', opened_by, outlet_id, now() from shifts where shop_id = $1 limit 1`, [first.shopId]);

    // The second tablet: the same data, and (as in a restored backup) no memory of a move.
    await solo.deps.db.meta.delete(MOVE_KEY);
    const second = await upload(args());
    console.log('M1: second tablet told:', JSON.stringify({ ok: second.ok }), 'same shop:', second.ok && second.shopId === first.shopId);
    let after: true | string = true;
    if (second.ok) {
      await pairTablet(link, second.shopId, redeem);
      after = await works();
    }
    console.log('M1: first tablet now:', after);
    expect(after).toBe(true);
    expect(second.ok).toBe(false);
  });
});
