import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';

/*
 * shops.plan, plan_status, trial_ends_at, current_period_end and the stripe_* columns cannot be changed by an
 * authenticated or anon caller: no UPDATE privilege, no write policy, and a trigger as a second line.
 */
const server = sharedServer({ supabaseDefaults: true });
let db: PGlite;
let owner: string;
beforeEach(async () => {
  db = server();
  owner = await addUser(db, 'owner');
});

const BILLING = ['plan', 'plan_status', 'trial_ends_at', 'current_period_end', 'stripe_customer_id', 'stripe_subscription_id'];

describe('billing columns on shops', () => {
  it('have no UPDATE (or INSERT) privilege for anon or authenticated', async () => {
    for (const role of ['anon', 'authenticated']) {
      const r = await db.query<{ column_name: string; privilege_type: string }>(
        `select column_name, privilege_type from information_schema.column_privileges
          where table_schema = 'public' and table_name = 'shops' and grantee = $1 and privilege_type in ('UPDATE', 'INSERT')`,
        [role],
      );
      expect(r.rows, role).toEqual([]);
    }
    expect((await db.query(`select 1 from information_schema.table_privileges where table_name = 'shops' and table_schema = 'public' and grantee in ('anon', 'authenticated') and privilege_type in ('UPDATE', 'INSERT', 'DELETE')`)).rows).toEqual([]);
  });

  it('an owner updating their shop\'s plan by table update fails', async () => {
    await expect(as(db, owner, (tx) => tx.query(`update shops set plan = 'selfhost' where id = $1`, [DEFAULT_SHOP]))).rejects.toThrow(/permission denied/);
    for (const col of BILLING) {
      const v = col.endsWith('_at') || col.endsWith('_end') ? `now()` : col === 'plan' ? `'starter'` : col === 'plan_status' ? `'active'` : `'x'`;
      await expect(as(db, owner, (tx) => tx.query(`update shops set ${col} = ${v} where id = $1`, [DEFAULT_SHOP])), col).rejects.toThrow(/permission denied/);
    }
    await expect(as(db, null, (tx) => tx.query(`update shops set plan = 'starter'`))).rejects.toThrow(/permission denied/);
    expect((await db.query<{ plan: string }>(`select plan from shops where id = $1`, [DEFAULT_SHOP])).rows[0]!.plan).toBe('trial');
  });

  it('stay protected by a trigger even if an UPDATE grant and policy were added by mistake', async () => {
    await db.exec(`grant update on shops to authenticated; create policy tmp_update on shops for update to authenticated using (true)`);
    try {
      await expect(as(db, owner, (tx) => tx.query(`update shops set plan = 'selfhost' where id = $1`, [DEFAULT_SHOP]))).rejects.toThrow(/billing fields/);
      expect((await db.query<{ plan: string }>(`select plan from shops where id = $1`, [DEFAULT_SHOP])).rows[0]!.plan).toBe('trial');
    } finally {
      await db.exec(`revoke update on shops from authenticated; drop policy tmp_update on shops`);
    }
  });

  it('members can read their shop (read-only)', async () => {
    const r = await as(db, owner, (tx) => tx.query<{ plan: string }>(`select plan from shops`));
    expect(r.rows).toEqual([{ plan: 'trial' }]);
  });

  it('create_shop makes a selfhost shop only when app.deployment_config says so', async () => {
    const u = await addAuthUser(db);
    const mk = async (name: string) => {
      const id = await as(db, u, async (tx) => (await tx.query<{ r: string }>(`select create_shop($1) as r`, [name])).rows[0]!.r);
      return (await db.query<{ plan: string }>(`select plan from shops where id = $1`, [id])).rows[0]!.plan;
    };
    expect(await mk('Hosted')).toBe('trial');
    await db.exec(`update app.deployment_config set billing_mode = 'selfhost'`);
    try {
      expect(await mk('Self')).toBe('selfhost');
    } finally {
      await db.exec(`update app.deployment_config set billing_mode = 'hosted'`);
    }
  });
});
