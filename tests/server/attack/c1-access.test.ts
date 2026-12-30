import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import * as fx from '../fixtures';
import { addAuthUser, addUser, as, DEFAULT_SHOP, sharedServer } from '../harness';

/* Attack, server area: roles, the shop header, delete history. Every test states the correct behaviour. */
const server = sharedServer({ supabaseDefaults: true });
let db: PGlite;
let owner: string, t1: string;
beforeEach(async () => {
  db = server();
  ({ owner, t1 } = await fx.seedPushServer(db));
});
const sql = (user: string | null, q: string, args: unknown[] = []) => as(db, user, async (tx) => (await tx.query<fx.Json>(q, args)).rows);
const errorOf = (p: Promise<unknown>): Promise<string> => p.then((r) => `ACCEPTED ${JSON.stringify(r)}`, (e: Error) => e.message);
async function manager(perms: string[] | null) {
  const u = await addUser(db, 'manager');
  if (perms) {
    const id = `r-${randomUUID().slice(0, 8)}`;
    await db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
    await db.query(`update shop_members set role_id = $1 where user_id = $2`, [id, u]);
  }
  return u;
}

describe('delete history', () => {
  it('deleting old history after a stock count raises no late-movement alerts for its own carry-forward rows', async () => {
    await db.exec(`
      insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
        values ('old1', 'T1', 'v1', 'baked_in', 7, '2026-11-01T03:00:00Z', 'stf1'), ('old2', 'T1', 'v1c', 'baked_in', 3, '2026-11-01T03:00:00Z', 'stf1');
      insert into stock_takes (take_no, outlet_id) select 1, id from outlets;
      insert into stock_take_lines (stocktake_id, line_no, variant_id, counted_qty, expected_qty, counted_at)
        select t.id, x.n, x.v, x.q, x.q, '2026-12-01T03:00:00Z' from stock_takes t, (values (1, 'v1', 7), (2, 'v1c', 3)) x(n, v, q);
      update app_users set revoked_at = now();
      delete from owner_flags;`);
    const p = fx.purgeProof({ request_id: 'pg1', before_date: '2026-11-20', confirm: 'DELETE HISTORY BEFORE 2026-11-20', staff_id: 'own1' });
    expect((await sql(owner, `select bo_delete_history($1::jsonb) r`, [JSON.stringify(p)]))[0]!.r).toMatchObject({ status: 'ok' });
    expect((await db.query<{ kind: string }>(`select kind from owner_flags`)).rows).toEqual([]);
  });
  it('the proof is for one request, one date and the owner only', async () => {
    const good = fx.purgeProof({ request_id: 'pg1', before_date: '2026-11-20', confirm: 'DELETE HISTORY BEFORE 2026-11-20', staff_id: 'own1' });
    const run = (u: string, p: fx.Json) => errorOf(sql(u, `select bo_delete_history($1::jsonb) r`, [JSON.stringify(p)]));
    expect(await run(owner, { ...good, request_id: 'pg2' })).toMatch(/wrong owner PIN/);
    expect(await run(owner, { ...good, before_date: '2026-11-21', confirm: 'DELETE HISTORY BEFORE 2026-11-21' })).toMatch(/wrong owner PIN/);
    expect(await run(owner, { ...good, proof: null })).toMatch(/wrong owner PIN/);
    expect(await run(await manager(null), good)).toMatch(/only the owner/);
    expect(await run(t1, good)).toMatch(/not owner/);
  });
});

describe('roles', () => {
  it('a manager limited to staff cannot strip an unrestricted manager', async () => {
    const boss = await manager(null);
    const small = await manager(['staff']);
    await db.query(`insert into shop_roles (id, shop_id, name, permissions) values ('empty', $1, 'Empty', '{}')`, [DEFAULT_SHOP]);
    expect(await errorOf(sql(small, `select bo_set_member_role($1, $2, 'empty')`, [DEFAULT_SHOP, boss]))).toMatch(/^rejected/);
  });
  it('other routes to owner', async () => {
    const m = await manager(null);
    await db.query(`insert into staff (id, name, role, pin) values ('own2', 'Two', 'owner', '{}')`);
    for (const q of [
      `insert into staff (id, name, role, pin) values ('x', 'X', 'owner', '{}')`,
      `insert into staff (id, name, role, pin) values ('stf1', 'X', 'owner', '{}') on conflict (id) do update set role = 'owner'`,
      `update staff set role = 'owner' where id = 'stf1'`,
      `update staff set id = 'own9' where id = 'own2'`,
      `select claim_first_owner('x', 'X', '{"saltB64":"YQ==","hashB64":"YQ==","iterations":100000}')`,
      `update shop_members set role = 'owner'`,
      `insert into shop_members (shop_id, user_id, role) select active_shop_id, user_id, 'owner' from user_prefs`,
      `insert into shop_invites (shop_id, email, role) values ('${DEFAULT_SHOP}', 'a@b.co', 'owner')`,
      `select set_config('app.role_assign', 'on', true), app.can_invite(null, null, null)`,
    ]) expect([q, await errorOf(sql(m, q))]).toEqual([q, expect.not.stringMatching(/^ACCEPTED/)]);
    // Even with the server's own setting on, an owner stays the owner's to make.
    await expect(as(db, m, async (tx) => {
      await tx.query(`select set_config('app.role_assign', 'on', true)`);
      await tx.query(`update staff set role = 'owner' where id = 'stf1'`);
    })).rejects.toThrow(/only the shop owner/);
  });
  it('a stranger gets nothing from an invitation for someone else, and a swapped inviter does not help', async () => {
    const small = await manager(['staff']);
    const u = await addAuthUser(db, 'friend@x.test');
    await db.query(`update auth.users set email_confirmed_at = now() where id = $1`, [u]);
    await sql(owner, `select invite_member($1, 'friend@x.test', 'manager')`, [DEFAULT_SHOP]);
    await sql(small, `select invite_member($1, 'friend@x.test', 'staff')`, [DEFAULT_SHOP]);
    await sql(u, `select accept_invite($1)`, [DEFAULT_SHOP]);
    expect((await fx.one<{ r: string }>(db, `select role r from shop_members where user_id = $1`, [u])).r).toBe('staff');
    expect(await sql(u, `select * from staff`)).toEqual([]);
  });
});

describe('the shop header', () => {
  const withHeader = (user: string | null, h: string, q: string) => as(db, user, async (tx) => {
    await tx.query(`select set_config('request.headers', $1, true)`, [h]);
    return (await tx.query<fx.Json>(q)).rows;
  });
  it('odd headers refuse or do nothing, and never open another shop', async () => {
    const id = randomUUID();
    const q = `select shop_id from staff`;
    for (const v of [id, '', ' ', `${DEFAULT_SHOP}, ${id}`, `${DEFAULT_SHOP}' or true--`, 'null'])
      expect([v, await errorOf(withHeader(owner, JSON.stringify({ 'x-shop-id': v }), q))]).toEqual([v, expect.stringMatching(/shop_changed/)]);
    for (const h of ['{}', '', JSON.stringify({ 'user-agent': 'x-shop-id' }), JSON.stringify({ 'x-shop-id': DEFAULT_SHOP })])
      expect(await errorOf(withHeader(owner, h, q))).toContain(DEFAULT_SHOP);
    expect(await errorOf(withHeader(null, JSON.stringify({ 'x-shop-id': DEFAULT_SHOP }), q))).not.toContain(DEFAULT_SHOP);
  });
});
