// Invitations, removing people, one trial per account and the members permission, over the real migrations.
import { describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import { addMember } from './deletion-kit';

const server = sharedServer({ supabaseDefaults: true });

const rpc = <T = unknown>(user: string, sql: string, params: unknown[] = []) =>
  as(server(), user, async (tx) => (await tx.query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r);
const rows = async (sql: string, params: unknown[] = []) => (await server().query(sql, params)).rows;
const select = (user: string, sql: string) => as(server(), user, async (tx) => (await tx.query(sql)).rows);
const newShop = (user: string, name: string) => rpc<string>(user, 'create_shop_accepting($1, $2)', [name, TERMS_VERSION]);

describe('invitations', () => {
  it('shows the shop and who asked, joins only on a yes, and can be declined', async () => {
    const owner = await addUser(server(), 'owner');
    await rpc(owner, 'invite_member($1, $2, $3)', [DEFAULT_SHOP, 'new@person.test', 'manager']);
    const person = await addAuthUser(server(), 'new@person.test');
    expect(await rpc(person, 'my_invites()')).toEqual([
      { shopId: DEFAULT_SHOP, shopName: 'Test shop', role: 'manager', invitedBy: `${owner}@test.local` },
    ]);
    expect(await rows('select 1 from shop_members where user_id = $1', [person])).toHaveLength(0);
    await rpc(person, 'decline_invite($1)', [DEFAULT_SHOP]);
    expect(await rpc(person, 'my_invites()')).toEqual([]);
    await rpc(owner, 'invite_member($1, $2, $3)', [DEFAULT_SHOP, 'new@person.test', 'manager']);
    await rpc(person, 'accept_invite($1)', [DEFAULT_SHOP]);
    expect(await rows('select role from shop_members where user_id = $1', [person])).toEqual([{ role: 'manager' }]);
  });

  it('cannot be taken by someone else, unconfirmed, after withdrawal or after seven days', async () => {
    const owner = await addUser(server(), 'owner');
    const person = await addAuthUser(server(), 'new@person.test');
    const stranger = await addAuthUser(server(), 'other@person.test');
    const invite = () => rpc(owner, 'invite_member($1, $2, $3)', [DEFAULT_SHOP, 'new@person.test', 'manager']);
    await invite();
    await expect(rpc(stranger, 'accept_invite($1)', [DEFAULT_SHOP])).rejects.toThrow('no invitation');
    await server().query('update auth.users set email_confirmed_at = null where id = $1', [person]);
    await expect(rpc(person, 'accept_invite($1)', [DEFAULT_SHOP])).rejects.toThrow('no invitation');
    await server().query('update auth.users set email_confirmed_at = now() where id = $1', [person]);
    await server().query(`update shop_invites set created_at = now() - interval '8 days'`);
    expect(await rpc(person, 'my_invites()')).toEqual([]);
    await expect(rpc(person, 'accept_invite($1)', [DEFAULT_SHOP])).rejects.toThrow('no invitation');
    await invite();
    const manager = await addUser(server(), 'manager');
    await expect(rpc(manager, 'withdraw_invite($1, $2)', [DEFAULT_SHOP, 'new@person.test'])).rejects.toThrow('not owner');
    await rpc(owner, 'withdraw_invite($1, $2)', [DEFAULT_SHOP, ' New@Person.test ']);
    await expect(rpc(person, 'accept_invite($1)', [DEFAULT_SHOP])).rejects.toThrow('no invitation');
    expect(await rows(`select 1 from audit_log where action = 'invite.delete'`)).not.toHaveLength(0);
  });

  it('is limited per inviting account', async () => {
    const owner = await addUser(server(), 'owner');
    for (let i = 0; i < 20; i++) await rpc(owner, 'invite_member($1, $2, $3)', [DEFAULT_SHOP, `p${i}@x.test`, 'staff']);
    await expect(rpc(owner, 'invite_member($1, $2, $3)', [DEFAULT_SHOP, 'one@more.test', 'staff'])).rejects.toThrow('too many invitations');
  });
});

describe('removing people', () => {
  it('an owner removes a co-owner, whose open session loses the shop at once; never the last owner', async () => {
    const owner = await addUser(server(), 'owner');
    const other = await addUser(server(), 'owner');
    await rpc(other, 'invite_member($1, $2, $3)', [DEFAULT_SHOP, 'alt@x.test', 'owner']);
    expect(await select(other, 'select 1 from shops')).toHaveLength(1);
    await rpc(owner, 'remove_member($1, $2)', [DEFAULT_SHOP, other]);
    expect(await select(other, 'select 1 from shops')).toHaveLength(0);
    expect(await select(other, 'select 1 from staff')).toHaveLength(0);
    await expect(rpc(other, 'bo_request_shop_deletion($1)', ['Test shop'])).rejects.toThrow(/rejected/);
    // What they made for later goes with them.
    expect(await rows('select 1 from shop_invites')).toHaveLength(0);
    expect(await rows(`select 1 from audit_log where action = 'member.delete'`)).not.toHaveLength(0);
    await expect(rpc(owner, 'remove_member($1, $2)', [DEFAULT_SHOP, owner])).rejects.toThrow('a shop needs an owner');
  });

  it('is for owners of that shop only', async () => {
    const owner = await addUser(server(), 'owner');
    const manager = await addUser(server(), 'manager');
    const elsewhere = await addShop(server(), 'Elsewhere');
    const stranger = await addUser(server(), 'owner', undefined, elsewhere);
    for (const who of [manager, stranger]) await expect(rpc(who, 'remove_member($1, $2)', [DEFAULT_SHOP, owner])).rejects.toThrow('not owner');
    await expect(rpc(owner, 'remove_member($1, $2)', [DEFAULT_SHOP, stranger])).rejects.toThrow('not a member');
    await rpc(owner, 'remove_member($1, $2)', [DEFAULT_SHOP, manager]);
    expect(await rows('select 1 from shop_members where user_id = $1', [manager])).toHaveLength(0);
  });
});

describe('one free trial per account', () => {
  const state = async (id: string) =>
    (await rows(`select trial_ends_at is not null as trial, app.shop_can_sync(id) as writable from shops where id = $1`, [id]))[0];

  it('gives the first shop a trial and no other, and the later shop can be read but not written', async () => {
    const user = await addAuthUser(server());
    const first = await newShop(user, 'First');
    const second = await newShop(user, 'Second');
    expect(await state(first)).toEqual({ trial: true, writable: true });
    expect(await state(second)).toEqual({ trial: false, writable: false });
    // Set up as usual, then read-only.
    await rpc(user, 'set_active_shop($1)', [second]);
    expect(await select(user, `select 1 from settings`)).toHaveLength(1);
    expect(await select(user, `select 1 from shop_roles`)).toHaveLength(3);
    await expect(select(user, `insert into categories (id, name) values ('c9', 'x')`)).rejects.toThrow('shop_read_only');
    await expect(rpc(user, 'claim_first_owner($1, $2, $3)', ['s1', 'Me', {}])).rejects.toThrow();
  });

  it('deleting the first shop does not give the trial back', async () => {
    const user = await addAuthUser(server());
    const first = await newShop(user, 'First');
    await server().query('delete from shop_members where shop_id = $1', [first]);
    await server().query('update shops set created_by = null where id = $1', [first]);
    expect(await state(await newShop(user, 'Again'))).toEqual({ trial: false, writable: false });
  });

  it('a paid invoice opens the later shop', async () => {
    const user = await addAuthUser(server());
    await newShop(user, 'First');
    const second = await newShop(user, 'Second');
    await server().query(`update shops set plan = 'starter', plan_status = 'active', current_period_end = now() + interval '30 days' where id = $1`, [second]);
    expect((await state(second)) as object).toMatchObject({ writable: true });
  });
});

describe('the members permission', () => {
  it('a role without it reads no member, ledger or customer name; the Manager role has it', async () => {
    const owner = await addUser(server(), 'owner');
    const manager = await addUser(server(), 'manager');
    await addMember(server(), DEFAULT_SHOP, 'm1', '+60123456789');
    expect(await select(manager, 'select name from members')).toHaveLength(1);
    await server().query(`insert into shop_roles (shop_id, id, name, permissions) values ($1, 'rep', 'Reports only', '{reports}')`, [DEFAULT_SHOP]);
    await rpc(owner, 'bo_set_member_role($1, $2, $3)', [DEFAULT_SHOP, manager, 'rep']);
    expect(await select(manager, 'select name, phone from members')).toEqual([]);
    expect(await select(manager, `update members set notes = 'x' returning id`)).toEqual([]);
    await expect(
      select(manager, `insert into members (id, phone, name, joined_on) values ('m9', '+60129999999', 'Z', '2026-01-01')`),
    ).rejects.toThrow(/row-level security/);
    expect((await rows(`select permissions @> '{members}' as has from shop_roles where preset = 'manager' and shop_id = $1`, [DEFAULT_SHOP]))[0]).toEqual({ has: true });
  });
});
