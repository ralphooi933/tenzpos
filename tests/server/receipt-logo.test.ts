import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';

let db: PGlite;
let owner: string;
const server = sharedServer({ supabaseDefaults: true });
const setLogo = (v: string | null) => as(db, owner, (tx) => tx.query(`update settings set receipt_logo_url = $1`, [v]));
const stored = async () => (await db.query<{ v: string | null }>(`select receipt_logo_url as v from settings where shop_id = $1`, [DEFAULT_SHOP])).rows[0]!.v;

beforeEach(async () => {
  db = server();
  ({ owner } = await fx.seedPushServer(db));
  await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
});

describe('receipt logo', () => {
  it('accepts a PNG in the shop\'s own folder, and clears with null or blank', async () => {
    await setLogo(`${DEFAULT_SHOP}/logo-1.png`);
    expect(await stored()).toBe(`${DEFAULT_SHOP}/logo-1.png`);
    await setLogo('  ');
    expect(await stored()).toBeNull();
  });

  it('rejects an external URL, another shop\'s folder, a path that climbs out, and a non-PNG', async () => {
    const other = await addShop(db);
    for (const bad of [
      'https://evil.example/logo.png',
      `https://x.supabase.co/storage/v1/object/public/product-photos/${DEFAULT_SHOP}/a.png`,
      `${other}/logo.png`,
      `${DEFAULT_SHOP}/../${other}/logo.png`,
      `${DEFAULT_SHOP}/sub/logo.png`,
      `${DEFAULT_SHOP}/logo.jpg`,
      `${DEFAULT_SHOP}/logo.webp`,
      'data:image/png;base64,AAAA',
    ]) {
      await expect(setLogo(bad), bad).rejects.toThrow(/receipt logo/);
    }
    expect(await stored()).toBeNull();
  });
});
