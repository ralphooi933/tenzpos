// Limits on moving a shop in (20261225621000), beside the attack's own tests in tests/server/attack/m1-*.
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { boot, boss, type Kit, type Row } from './attack/m1-kit';
import { as } from './harness';

let k: Kit;
beforeAll(async () => {
  k = await boot();
}, 120_000);

const day = '2026-01-01T00:00:00Z';
const config = (set: string) => k.db.query(`update app.deployment_config set ${set}`);
const categories = (n: number, size = 10): Row[] => Array.from({ length: n }, () => ({ id: randomUUID(), name: 'x'.repeat(size), sort_order: 0, active: true }));
// Given a trial of its own, which a further shop of one account does not get, so that these limits are tested alone.
const shopFor = async (user: string, name: string): Promise<string> => {
  const shop = (await k.call(user, 'create_shop_accepting', { p_name: name, p_terms_version: TERMS_VERSION })) as string;
  await k.db.query(`update shops set trial_ends_at = now() + interval '7 days' where id = $1`, [shop]);
  return shop;
};

/** A tablet has switched to the moved shop and reported in: only then is the copy a move. */
const switched = (shop: string) =>
  k.db.query(`insert into device_status (shop_id, device_id, reported_at, pending_actions, problems) values ($1, 'T1', now(), 0, 0)`, [shop]);

describe('refused commits', () => {
  it('cost a wait from the second one on, and a success clears it', async () => {
    const { user, shop } = await k.newOwner();
    const u = await k.upload(user, shop, { staff: [boss()] });
    const first = await k.call(user, 'bo_import_commit', u.args({}));
    expect(first.differences).toBeTruthy();
    const second = await k.call(user, 'bo_import_commit', u.args({}));
    expect(second.differences).toBeTruthy();
    const right = Object.fromEntries(second.differences.map((d: { key: string; server: unknown }) => [d.key, d.server]));
    expect(await k.call(user, 'bo_import_commit', u.args(right))).toMatchObject({ ok: false, problem: expect.stringMatching(/wait 1 min/) });
    await k.db.query(`update app.import_refusals set at = now() - interval '2 minutes' where user_id = $1`, [user]);
    expect(await k.call(user, 'bo_import_commit', u.args(right))).toMatchObject({ ok: true });
    expect((await k.db.query('select 1 from app.import_refusals where user_id = $1', [user])).rows).toEqual([]);
  });

  it('are answered "busy" when every slot is taken', async () => {
    const { user, shop } = await k.newOwner();
    const u = await k.upload(user, shop, { staff: [boss()] });
    await config('import_slots = 0');
    try {
      expect(await k.call(user, 'bo_import_commit', u.args({}))).toMatchObject({ ok: false, problem: 'the server is busy, try again in a minute' });
    } finally {
      await config('import_slots = 2');
    }
  });
});

describe('what one account may bring in', () => {
  it('counts finished moves, also after their shop is removed, and stops at the limit', async () => {
    const { user, shop } = await k.newOwner();
    expect(await k.run(user, shop, { staff: [boss()], categories: categories(5) })).toMatchObject({ ok: true });
    await switched(shop);
    await config('import_trial_count = 2');
    try {
      const second = await shopFor(user, 'Two');
      expect(await k.run(user, second, { staff: [boss()] })).toMatchObject({ ok: true });
      await switched(second);
      await k.db.query('delete from app.import_jobs where shop_id = $1', [shop]);
      await expect(k.start(user, await shopFor(user, 'Three'))).rejects.toThrow('as much as a free trial can');
      // A paid account has a larger allowance.
      const left = async () => Number((await as(k.db, user, (tx) => tx.query<{ r: { leftBytes: number } }>('select public.bo_import_limits() as r'))).rows[0]!.r.leftBytes);
      const trial = await left();
      await k.db.query(`update shops set plan = 'starter', plan_status = 'active' where id = $1`, [second]);
      expect(await left()).toBeGreaterThan(trial);
      await expect(k.start(user, await shopFor(user, 'Four'))).resolves.toBeTruthy();
    } finally {
      await config('import_trial_count = 3');
    }
  });

  it('counts bytes over time, not only what is waiting', async () => {
    const { user, shop } = await k.newOwner();
    await config('import_trial_bytes = 30000');
    try {
      expect(await k.run(user, shop, { staff: [boss()], categories: categories(100, 150) })).toMatchObject({ ok: true });
      const second = await shopFor(user, 'Two');
      const job = await k.start(user, second);
      await expect(k.send(user, job, 'categories', categories(100, 150))).rejects.toThrow('as much as a free trial can');
      await expect(k.send(user, job, 'categories', categories(1))).resolves.toBeTruthy();
    } finally {
      await config('import_trial_bytes = 629145600');
    }
  });
});

describe('what a moved shop must look like', () => {
  const member = (id: string, points: number, credit = 0): Row => ({ id, phone: `+6012${Math.floor(1e6 + Math.random() * 8e6)}`, name: 'M', notes: '', points_balance: points,
    credit_balance_sen: credit, lifetime_spend_sen: 0, joined_on: '2026-01-01', marketing_consent: false, active: true, created_at: day, updated_at: day });
  const earned = (m: string, points: number): Row => ({ id: randomUUID(), member_id: m, request_id: randomUUID(), kind: 'earn', points, note: '', created_at: day });

  it('takes a small difference from the history, and says so', async () => {
    const { user, shop } = await k.newOwner();
    const id = randomUUID();
    const r = (await k.run(user, shop, { staff: [boss()], members: [member(id, 7, 500)], points_ledger: [earned(id, 5)] })) as { ok: boolean; warnings?: string[] };
    expect(r.ok).toBe(true);
    expect(r.warnings?.join()).toContain('points of 1 member');
    expect(r.warnings?.join()).toContain('store credit of 1 member');
    const again = (await k.db.query<{ w: string[] }>('select warnings as w from app.import_jobs where shop_id = $1', [shop])).rows[0]!.w;
    expect(again).toEqual(r.warnings);
  });

  it('refuses large credit with no history at all', async () => {
    const { user, shop } = await k.newOwner();
    const id = randomUUID();
    const r = await k.run(user, shop, { staff: [boss()], members: [member(id, 0, 1_000_001)] });
    expect(r).toMatchObject({ ok: false, problem: expect.stringContaining('no history behind') });
  });

  it('keeps its own settings, outlet and payment types when the file has none, and says so', async () => {
    const { user, shop } = await k.newOwner();
    const r = (await k.run(user, shop, { staff: [boss()] })) as { ok: boolean; warnings?: string[] };
    expect(r.ok).toBe(true);
    expect(r.warnings?.join()).toContain('had no payment types');
    const n = async (t: string) => (await k.db.query(`select 1 from ${t} where shop_id = $1`, [shop])).rows.length;
    for (const t of ['settings', 'outlets', 'payment_types']) expect(await n(t), t).toBeGreaterThan(0);
  });
});

describe('a shop that has already moved', () => {
  it('is claimed by one tablet; another must choose, and gets its own device id', async () => {
    const { user, shop } = await k.newOwner();
    expect(await k.run(user, shop, { staff: [boss()] })).toMatchObject({ ok: true });
    const a = 'tablet-a-0000000000';
    const b = 'tablet-b-0000000000';
    const moved = (key: string) => k.call(user, 'bo_import_moved', { p: { shop, key } });
    const claim = (key: string, replace = false) => k.call(user, 'bo_import_switched', { p: { shop, key, replace } });
    expect(await moved(a)).toEqual({ moved: false });
    expect(await claim(a)).toEqual({ deviceId: 'T1' });
    expect(await claim(a)).toEqual({ deviceId: 'T1' });
    expect(await moved(a)).toEqual({ moved: false });
    expect(await moved(b)).toMatchObject({ moved: true, at: expect.any(String) });
    await expect(claim(b)).rejects.toThrow('already moved');
    expect(await claim(b, true)).toEqual({ deviceId: 'T2' });
    // A lost answer: asking again gives the same.
    expect(await claim(b, true)).toEqual({ deviceId: 'T2' });
    const stranger = await k.newOwner('Other');
    await expect(k.call(stranger.user, 'bo_import_moved', { p: { shop, key: a } })).rejects.toThrow('not owner');
    await expect(k.call(stranger.user, 'bo_import_switched', { p: { shop, key: a, replace: true } })).rejects.toThrow('not owner');
  });
});
