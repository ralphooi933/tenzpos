// The operator's two go-live commands: find what testing left, and clear it.
import { describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
const rows = async (sql: string) => (await server().query<Record<string, unknown>>(sql)).rows;

describe('going live', () => {
  it('lists test shops, accounts and payment records, and clears them', async () => {
    const user = await addAuthUser(server(), 'test@owner.test');
    await as(server(), user, (tx) => tx.query(`select create_shop_accepting('Test run', $1)`, [TERMS_VERSION]));
    await server().query(`insert into billing_events (event_id, type) values ('evt_1', 'x')`);
    expect((await rows(`select what from app.go_live_leftovers()`)).map((r) => r.what)).toEqual(
      expect.arrayContaining(['shop', 'account', 'Stripe event record']),
    );
    await expect(rows(`select app.go_live_clear('yes')`)).rejects.toThrow('type the words');
    await rows(`select app.go_live_clear('DELETE ALL TEST SHOPS')`);
    expect(await rows(`select 1 from shops`)).toEqual([]);
    expect(await rows(`select purge_enabled from app.deployment_config`)).toEqual([{ purge_enabled: false }]);
    // Accounts made for the shops went with them; the triggers are back on.
    expect(await rows(`select 1 from pg_trigger where tgenabled = 'D' and not tgisinternal and tgname <> 'ad_shop_roles_guard'`)).toEqual([]);
  });

  it('is not something the API can call', async () => {
    const user = await addAuthUser(server());
    await expect(as(server(), user, (tx) => tx.query(`select app.go_live_clear('DELETE ALL TEST SHOPS')`))).rejects.toThrow(/permission denied/);
  });
});
