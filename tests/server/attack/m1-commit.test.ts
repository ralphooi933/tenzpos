// Attack: what a hostile or broken file can leave behind.
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { boot, boss, hash, type Kit, type Row } from './m1-kit';

let k: Kit;
beforeAll(async () => {
  k = await boot();
});
const noDashes = (id: string) => id.replace(/-/g, '');

describe('a commit that fails', () => {
  it('leaves every row of the target shop as it was (Codex P1: held up)', async () => {
    const cat = randomUUID();
    const files: Array<[string, Record<string, Row[]>]> = [
      ['totals differ', { staff: [boss()] }],
      ['bad last table', { staff: [boss()], categories: [{ id: cat, name: 'c', sort_order: 0, active: true }], audit_log: [{ id: randomUUID(), at: 'never', action: 'x', entity: 'y' }] }],
      ['bad number', { staff: [boss()], categories: [{ id: cat, name: 'c', sort_order: 99999999999, active: true }] }],
      ['no owner', { categories: [{ id: cat, name: 'c', sort_order: 0, active: true }] }],
      ['two default outlets', { staff: [boss()], outlets: [1, 2].map((n) => ({ id: randomUUID(), name: `O${n}`, code: `O${n}`, address: '', phone: '', active: true, is_default: true, sort_order: n, created_at: '2026-01-01', updated_at: '2026-01-01' })) }],
      ['no default outlet', { staff: [boss()], outlets: [{ id: randomUUID(), name: 'O', code: 'O', address: '', phone: '', active: true, is_default: false, sort_order: 0, created_at: '2026-01-01', updated_at: '2026-01-01' }] }],
    ];
    for (const [name, tables] of files) {
      const { user, shop } = await k.newOwner();
      // Something the owner set before the move, to see that it survives.
      await k.db.query(`update settings set business_name = 'Before' where shop_id = $1`, [shop]);
      const u = await k.upload(user, shop, tables);
      const before = await k.picture(shop);
      const r = await k.call(user, 'bo_import_commit', u.args({}));
      expect(r.ok, name).toBe(false);
      expect(await k.picture(shop), name).toEqual(before);
      expect((await k.db.query('select 1 from app.import_writing')).rows, name).toEqual([]);
      // The triggers work again for the next writer.
      await k.db.query(`update settings set phone = '1' where shop_id = $1`, [shop]);
      expect((await k.picture(shop))['public.change_log'], name).not.toBe(before['public.change_log']);
    }
  });
});

describe('ids chosen by the file', () => {
  it('gives every row a new id, also when the file writes its ids without dashes', async () => {
    const { user, shop } = await k.newOwner();
    const chosen = randomUUID();
    const r = await k.run(user, shop, { staff: [boss()], suppliers: [{ id: noDashes(chosen), name: 'S', contact_person: '', phone: '', email: '', address: '', notes: '', active: true }] });
    console.log('undashed id:', JSON.stringify({ ok: r.ok, problem: r.problem }));
    const ids = (await k.db.query<{ id: string }>('select id from suppliers where shop_id = $1', [shop])).rows.map((x) => x.id);
    expect(ids).not.toContain(chosen);
  });

  it('answers the same about an id another shop has as about one nobody has', async () => {
    const victim = await k.newOwner('Victim');
    const theirs = (await k.db.query<{ id: string }>(`insert into suppliers (shop_id, name) values ($1, 'Secret supplier') returning id`, [victim.shop])).rows[0]!.id;
    const file = (id: string) => ({ staff: [boss()], suppliers: [{ id: noDashes(id), name: 'S', contact_person: '', phone: '', email: '', address: '', notes: '', active: true }] });
    const a = await k.newOwner();
    const b = await k.newOwner();
    const asked = await k.run(a.user, a.shop, file(theirs));
    const control = await k.run(b.user, b.shop, file(randomUUID()));
    console.log('theirs:', JSON.stringify({ ok: asked.ok, problem: asked.problem }), 'nobody:', JSON.stringify({ ok: control.ok, problem: control.problem }));
    expect({ ok: asked.ok, problem: asked.problem }).toEqual({ ok: control.ok, problem: control.problem });
  });
});

describe('a shop that normal use could never make', () => {
  it('is not left without settings, an outlet or a way to pay', async () => {
    const { user, shop } = await k.newOwner();
    const r = await k.run(user, shop, { staff: [boss()] });
    const n = (await k.db.query<Row>(`select (select count(*)::int from settings where shop_id = $1) as settings,
      (select count(*)::int from outlets where shop_id = $1) as outlets, (select count(*)::int from payment_types where shop_id = $1) as payment_types,
      (select count(*)::int from shop_roles where shop_id = $1) as shop_roles`, [shop])).rows[0]!;
    console.log('staff-only file:', r.ok, n);
    expect(r.ok && Object.values(n).some((x) => x === 0)).toBe(false);
  });

  it('does not take store credit and points that the history does not explain', async () => {
    const { user, shop } = await k.newOwner();
    const r = await k.run(user, shop, { staff: [boss()], members: [{ id: randomUUID(), phone: '+60123456789', name: 'Rich', notes: '', points_balance: 2147483647,
      credit_balance_sen: 2147483647, lifetime_spend_sen: 0, joined_on: '2026-01-01', marketing_consent: false, active: true, created_at: '2026-01-01', updated_at: '2026-01-01' }] });
    console.log('unexplained credit:', r.ok, r.problem);
    expect(r.ok).toBe(false);
  });
});

describe('things that held up', () => {
  it('writes for the shop being imported, not the one the owner is working in', async () => {
    const a = await k.newOwner('First');
    const { TERMS_VERSION } = await import('../../../src/shared/terms');
    const b = (await k.call(a.user, 'create_shop_accepting', { p_name: 'Second', p_terms_version: TERMS_VERSION })) as string;
    // A further shop has no trial of its own; it is given time, as if paid for.
    await k.db.query(`update shops set trial_ends_at = now() + interval '7 days' where id = $1`, [b]);
    await k.call(a.user, 'set_active_shop', { p_shop: a.shop });
    const before = await k.picture(a.shop);
    expect(await k.run(a.user, b, { staff: [boss()], categories: [{ id: randomUUID(), name: 'c', sort_order: 0, active: true }] })).toMatchObject({ ok: true });
    expect(await k.picture(a.shop)).toEqual(before);
  });

  it('ends the trigger skip with the import, in the same transaction', async () => {
    const { user, shop } = await k.newOwner();
    const u = await k.upload(user, shop, { staff: [boss()] });
    const first = await k.call(user, 'bo_import_commit', u.args({}));
    const expected = Object.fromEntries(first.differences.map((d: { key: string; server: unknown }) => [d.key, d.server]));
    await k.db.transaction(async (tx) => {
      await tx.exec('set local role authenticated');
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [user]);
      const r = (await tx.query<{ r: { ok: boolean } }>('select public.bo_import_commit($1::jsonb) as r', [JSON.stringify(u.args(expected).p)])).rows[0]!.r;
      expect(r.ok).toBe(true);
      await tx.exec('reset role');
      expect((await tx.query('select app.import_shop() as s')).rows).toEqual([{ s: null }]);
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [user]);
      const n = async () => Number((await tx.query<{ n: number }>('select count(*)::int as n from audit_log where shop_id = $1', [shop])).rows[0]!.n);
      const was = await n();
      await tx.query(`insert into staff (shop_id, id, name, role, pin) values ($1, $2, 'Late', 'owner', '{}')`, [shop, randomUUID()]);
      expect(await n()).toBeGreaterThan(was);
    });
  });

  it('keeps database messages to itself', async () => {
    const { user, shop } = await k.newOwner();
    const id = randomUUID();
    const r = await k.run(user, shop, { staff: [boss({ id, name: 'SECRET' }), boss({ id, name: 'SECRET' })] });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/SECRET|staff_pkey|Key \(/);
    expect(hash('f')).toHaveLength(64);
  });
});
