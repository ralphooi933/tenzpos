// Who the shared mail account may write to, how often, and each shop's own alert, over the real migrations.
import { beforeEach, describe, expect, it } from 'vitest';
import { confirmRecipient, runShops } from '../../supabase/functions/_shared/report/handler.ts';
import { runScheduled, runTest, sha256Hex, type RunDeps } from '../../supabase/functions/_shared/report/run.ts';
import { fullDay } from '../report/fixture.ts';
import { makeWorld } from '../report/fakeRun.ts';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
const one = async <T = unknown>(sql: string, params: unknown[] = []) => (await server().query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r;
let own: string;
let owner: string;
beforeEach(async () => {
  owner = await addUser(server(), 'owner');
  own = `${owner}@test.local`;
  await server().query(`insert into report_settings (id, shop_id, emails) values ('report', $1, $2)
    on conflict (shop_id) do update set emails = excluded.emails`, [DEFAULT_SHOP, [own, 'Out@side.test']]);
});

describe('report recipients', () => {
  const recipients = () => one<Record<string, string[]>>(`public.report_recipients($1)`, [DEFAULT_SHOP]);

  it('are the shop\'s own people until an outside address says yes', async () => {
    expect(await recipients()).toEqual({ own: [own], confirmed: [], unconfirmed: ['Out@side.test'] });
    expect(await one(`public.report_confirm_claim($1, 'out@side.test', 'h1')`, [DEFAULT_SHOP])).toBe(true);
    // Not again the same day, and never for an address the shop does not list.
    expect(await one(`public.report_confirm_claim($1, 'out@side.test', 'h2')`, [DEFAULT_SHOP])).toBe(false);
    expect(await one(`public.report_confirm_claim($1, 'x@y.test', 'h3')`, [DEFAULT_SHOP])).toBe(false);
    expect(await one(`public.report_confirm('h2')`)).toBeNull();
    expect(await one(`public.report_confirm('h1')`)).toBe('Test shop');
    expect(await recipients()).toEqual({ own: [own], confirmed: ['Out@side.test'], unconfirmed: [] });
    const seen = await as(server(), owner, async (tx) => (await tx.query<{ r: unknown }>(`select bo_report_recipients() as r`)).rows[0]!.r);
    expect(seen).toEqual(expect.arrayContaining([{ email: own, status: 'own' }, { email: 'Out@side.test', status: 'confirmed' }]));
  });

  it('are limited per shop and for the whole server', async () => {
    for (let i = 0; i < 5; i++) expect(await one(`public.report_test_claim($1)`, [DEFAULT_SHOP])).toBe(true);
    expect(await one(`public.report_test_claim($1)`, [DEFAULT_SHOP])).toBe(false);
    let allowed = 5;
    for (let s = 0; s < 6; s++) {
      const shop = await addShop(server(), `S${s}`);
      for (let i = 0; i < 5; i++) if (await one(`public.report_test_claim($1)`, [shop])) allowed++;
    }
    expect(allowed).toBe(30);
  });

  it('each shop has its own alert', async () => {
    const other = await addShop(server(), 'Other');
    const claim = (shop: string) => one(`public.report_alert_claim($1::uuid, now())`, [shop]);
    expect(await claim(DEFAULT_SHOP)).toBe(true);
    expect(await claim(DEFAULT_SHOP)).toBe(false);
    expect(await claim(other)).toBe(true);
  });
});

describe('the run', () => {
  const NOW = '2026-11-27T14:00:00Z';
  const withPeople = (r: { own: string[]; confirmed: string[]; unconfirmed: string[] }) => {
    const { world, deps } = makeWorld({ now: NOW, emails: [...r.own, ...r.confirmed, ...r.unconfirmed] });
    const asked: string[] = [];
    const d: RunDeps = {
      ...deps,
      appUrl: 'https://app.test/',
      recipients: async () => r,
      rpc: async (name, args) => (name === 'report_confirm_claim' ? (asked.push(String(args.p_token_hash)), true) : deps.rpc(name, args)),
    };
    world.snapshots.set('2026-11-27', { ...fullDay, date: '2026-11-27', summary: { ...fullDay.summary, date: '2026-11-27' } });
    return { world, d, asked };
  };

  it('asks an outside address to confirm and sends it no figures', async () => {
    const { world, d, asked } = withPeople({ own: ['me@shop.test'], confirmed: [], unconfirmed: ['them@else.test'] });
    await runScheduled(d);
    const [ask, report] = world.sends as unknown as Array<{ to: string[]; subject: string; text: string; attachments: unknown[] }>;
    expect(ask!.to).toEqual(['them@else.test']);
    expect(ask!.attachments).toEqual([]);
    const token = /confirm=([0-9a-f-]+)/.exec(ask!.text)![1]!;
    expect(await sha256Hex(token)).toBe(asked[0]);
    expect(report!.to).toEqual(['me@shop.test']);
  });

  it('a test goes to the shop\'s own people only', async () => {
    const { world, d } = withPeople({ own: ['me@shop.test'], confirmed: ['yes@else.test'], unconfirmed: [] });
    await runTest(d, '00000000-0000-4000-8000-000000000001');
    expect((world.sends[0] as unknown as { to: string[] }).to).toEqual(['me@shop.test']);
    const none = withPeople({ own: [], confirmed: ['yes@else.test'], unconfirmed: [] });
    await expect(runTest(none.d, '00000000-0000-4000-8000-000000000002')).rejects.toThrow(/rejected/);
    expect(none.world.sends).toEqual([]);
  });

  it('the confirmation link works without a sign-in', async () => {
    const post = (body: unknown) => new Request('https://x', { method: 'POST', body: JSON.stringify(body) });
    const token = 'a'.repeat(72);
    const ok = await confirmRecipient(post({ mode: 'confirm', token }), async (h) => (h === (await sha256Hex(token)) ? 'Kopi' : null));
    expect(await ok!.json()).toEqual({ shopName: 'Kopi' });
    expect((await confirmRecipient(post({ mode: 'confirm', token: 'b'.repeat(72) }), async () => null))!.status).toBe(400);
    expect(await confirmRecipient(post({ mode: 'scheduled' }), async () => null)).toBeNull();
  });

  it('stops starting shops after its time, and the next run starts elsewhere', async () => {
    const run = async (start: number) => {
      let t = start;
      const done: string[] = [];
      const { left } = await runShops(['a', 'b', 'c'], () => new Date(t), async (s) => void (done.push(s), (t += 35_000)));
      return { done, left };
    };
    expect(await run(0)).toEqual({ done: ['a', 'b'], left: 1 });
    expect(await run(900_000)).toEqual({ done: ['b', 'c'], left: 1 });
  });
});
