// On the hosted service no shop is made without accepting the current terms, however the database is called.
import { describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });

/** The server without the test harness's own shortcut, as an API call meets it. */
async function hosted() {
  const db = server();
  await db.query(`select set_config('app.test_no_terms', 'off', false)`);
  const user = await addAuthUser(db, `new-${Math.random()}@example.test`);
  const call = (sql: string, params: unknown[] = []) => as(db, user, async (tx) => (await tx.query<{ r: string }>(`select ${sql} as r`, params)).rows[0]!.r);
  const shops = async () => (await db.query<{ n: number }>(`select count(*)::int as n from shop_members where user_id = $1`, [user])).rows[0]!.n;
  return { db, user, call, shops };
}

describe('creating a shop on the hosted service', () => {
  it('refuses the call without terms', async () => {
    const { call, shops } = await hosted();
    await expect(call(`create_shop('Direct')`)).rejects.toThrow('terms not accepted');
    expect(await shops()).toBe(0);
  });

  it('refuses a missing, malformed or out-of-date version, and records the current one', async () => {
    const { db, user, call, shops } = await hosted();
    for (const v of [null, '', 'yes', '2020-01-01']) {
      await expect(call(`create_shop_accepting('Kedai', $1)`, [v])).rejects.toThrow('terms not accepted');
    }
    expect(await shops()).toBe(0);
    const id = await call(`create_shop_accepting('Kedai', $1)`, [TERMS_VERSION]);
    const s = (await db.query(`select terms_version, terms_accepted_by, terms_accepted_at is not null as at from shops where id = $1`, [id])).rows[0];
    expect(s).toEqual({ terms_version: TERMS_VERSION, terms_accepted_by: user, at: true });
  });

  it('cannot be tricked by setting the flag, and the flag does not outlive the accepting call', async () => {
    const { db, user, call } = await hosted();
    // A caller can set any app.* setting in its own transaction; the value must be one only the server can know.
    await expect(
      as(db, user, async (tx) => {
        await tx.query(`select set_config('app.terms_ok', $1, true)`, [user]);
        await tx.query(`select create_shop('Sneaky')`);
      }),
    ).rejects.toThrow('terms not accepted');
    await expect(
      as(db, user, async (tx) => {
        await tx.query(`select create_shop_accepting('One', $1)`, [TERMS_VERSION]);
        await tx.query(`select create_shop('Two')`);
      }),
    ).rejects.toThrow('terms not accepted');
    expect(await call(`create_shop_accepting('One', $1)`, [TERMS_VERSION])).toBeTruthy();
  });

  it('a self-hosted server needs no terms', async () => {
    const { db, call, shops } = await hosted();
    await db.query(`update app.deployment_config set billing_mode = 'selfhost'`);
    await call(`create_shop('Home')`);
    expect(await shops()).toBe(1);
    await db.query(`update app.deployment_config set billing_mode = 'hosted'`);
  });

  it('the server and the app name the same terms version', async () => {
    const db = server();
    expect((await db.query<{ v: string }>(`select app.terms_version() as v`)).rows[0]!.v).toBe(TERMS_VERSION);
  });
});
