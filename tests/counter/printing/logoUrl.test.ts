import { describe, expect, it } from 'vitest';
import { logoPublicUrl } from '../../../src/counter/printing/logoUrl';
import { testDeps } from '../helpers';

const SHOP = '00000000-0000-4000-8000-000000000001';

describe('logoPublicUrl', () => {
  it('builds the URL from the tablet\'s own server, and only for an object path', async () => {
    const deps = testDeps();
    await deps.db.meta.put({ key: 'syncConfig', value: { url: 'https://abc.supabase.co/', anonKey: 'k' } } as never);
    expect(await logoPublicUrl(deps, `${SHOP}/logo-1.png`)).toBe(`https://abc.supabase.co/storage/v1/object/public/product-photos/${SHOP}/logo-1.png`);
    for (const bad of ['https://evil.example/logo.png', `${SHOP}/a.jpg`, `${SHOP}/../x.png`, '', null, undefined]) {
      expect(await logoPublicUrl(deps, bad as string | null)).toBeNull();
    }
  });
  it('is null when the tablet is not bound to a server', async () => {
    expect(await logoPublicUrl(testDeps(), `${SHOP}/logo.png`)).toBeNull();
  });
});
