import { describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });

interface Team {
  members: Array<{ userId: string; email: string; role: string }>;
  invites: Array<{ email: string; role: string }>;
}

const listMembers = (db: PGlite, user: string | null, shop: string) =>
  as(db, user, async (tx) => (await tx.query<{ r: Team }>('select list_members($1) as r', [shop])).rows[0]!.r);

describe('list_members (back office Team screen)', () => {
  it('shows an owner the members with their emails and the pending invites', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    const manager = await addUser(db, 'manager');
    await addUser(db, 'staff');
    await as(db, owner, (tx) => tx.query(`select invite_member($1, ' New@Person.test ', 'manager')`, [DEFAULT_SHOP]));
    const t = await listMembers(db, owner, DEFAULT_SHOP);
    expect(t.members.map((m) => m.role).sort()).toEqual(['manager', 'owner', 'staff']);
    expect(t.members.find((m) => m.userId === manager)!.email).toBe(`${manager}@test.local`);
    expect(t.invites).toEqual([expect.objectContaining({ email: 'new@person.test', role: 'manager' })]);
  });

  it('lets a manager read it too', async () => {
    const db = server();
    await addUser(db, 'owner');
    const manager = await addUser(db, 'manager');
    expect((await listMembers(db, manager, DEFAULT_SHOP)).members).toHaveLength(2);
  });

  it('masks emails (a***@domain) for a manager, full for an owner', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    const manager = await addUser(db, 'manager');
    await as(db, owner, (tx) => tx.query(`select invite_member($1, 'newperson@example.test', 'staff')`, [DEFAULT_SHOP]));
    const t = await listMembers(db, manager, DEFAULT_SHOP);
    for (const m of t.members) expect(m.email).toMatch(/^[0-9a-f]\*\*\*@test\.local$/);
    expect(t.invites[0]!.email).toBe('n***@example.test');
    expect((await listMembers(db, owner, DEFAULT_SHOP)).invites[0]!.email).toBe('newperson@example.test');
  });

  it('has a hardened search_path', async () => {
    const db = server();
    const r = await db.query<{ cfg: string[] }>(`select proconfig as cfg from pg_proc where proname = 'list_members'`);
    expect(r.rows[0]!.cfg[0]).toMatch(/^search_path=(""|pg_catalog, public, pg_temp)$/);
  });

  it('refuses staff, tablets and the owner of another shop', async () => {
    const db = server();
    await addUser(db, 'owner');
    const staff = await addUser(db, 'staff');
    const tablet = await addUser(db, 'device', 'T1');
    const other = await addShop(db, 'Other');
    const stranger = await addUser(db, 'owner', undefined, other);
    for (const who of [staff, tablet, stranger]) {
      await expect(listMembers(db, who, DEFAULT_SHOP)).rejects.toThrow(/rejected: not owner/);
    }
  });

  it('bo_whoami returns the role in the active shop', async () => {
    const db = server();
    const who = async (u: string) => (await as(db, u, async (tx) => (await tx.query<{ r: { role: string } }>('select bo_whoami() as r')).rows[0]!.r)).role;
    expect(await who(await addUser(db, 'owner'))).toBe('owner');
    expect(await who(await addUser(db, 'manager'))).toBe('manager');
    expect(await who(await addUser(db, 'device', 'T9'))).toBe('device');
    const solo = await addShop(db, 'Solo');
    expect(await who(await addUser(db, 'staff', undefined, solo))).toBe('staff');
    expect(await who(await addUser(db, 'owner', undefined, solo))).toBe('owner');
  });

  it('is not callable by anon', async () => {
    const db = server();
    await expect(
      as(db, null, (tx) => tx.query('select list_members($1)', [DEFAULT_SHOP])),
    ).rejects.toThrow();
  });
});
