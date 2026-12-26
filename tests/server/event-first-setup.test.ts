// Choosing Event at first setup on a server shop: the back office writes the edition BEFORE it claims the first owner
// (FirstRun.tsx), when the signed-in user is the shop's owner only through shop_members.
import { describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../src/shared/terms';
import { hashPin } from '../../src/shared/pinHash';
import { addAuthUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });

describe('first setup of a server shop', () => {
  it('can choose Event before the first owner exists', async () => {
    const user = await addAuthUser(server());
    await as(server(), user, (tx) => tx.query(`select create_shop_accepting('Stall', $1)`, [TERMS_VERSION]));
    const changed = await as(server(), user, async (tx) =>
      (await tx.query(`update settings set edition = 'event', updated_at = now() where id = 'settings' returning edition`)).rows);
    expect(changed).toEqual([{ edition: 'event' }]);
    const pin = JSON.stringify(await hashPin('123456', 100_000));
    await as(server(), user, (tx) => tx.query(`select claim_first_owner('s1', 'Me', $1::jsonb)`, [pin]));
  });
});
