// The daily shop-purge function: photos and the Stripe customer first, the database last, so a failure is retried.
import { describe, expect, it } from 'vitest';
import { createPurgeHandler, type PurgeDeps } from '../../supabase/functions/_shared/purge/handler.ts';

function setup(over: Partial<PurgeDeps> = {}) {
  const done: string[] = [];
  const deps: PurgeDeps = {
    cronSecret: 's3cret',
    closeDue: async () => [],
    claimClose: async () => true,
    close: async (id) => void done.push(`close:${id}`),
    due: async () => [{ shopId: 'a', stripeCustomerId: 'cus_a' }, { shopId: 'b', stripeCustomerId: null }],
    claim: async () => true,
    removePhotos: async (id) => void done.push(`photos:${id}`),
    deleteCustomer: async (id) => void done.push(`stripe:${id}`),
    purge: async (id) => void done.push(`rows:${id}`),
    ...over,
  };
  const call = async (secret: string | null = 's3cret') => {
    const res = await createPurgeHandler(deps)(new Request('https://x', { method: 'POST', headers: secret === null ? {} : { 'x-cron-secret': secret } }));
    return { status: res.status, body: await res.json() };
  };
  return { done, call };
}

describe('shop-purge', () => {
  it('removes photos, then the Stripe customer, then the rows, shop by shop', async () => {
    const { done, call } = setup();
    expect(await call()).toEqual({ status: 200, body: { closed: 0, purged: 2, failed: 0 } });
    expect(done).toEqual(['photos:a', 'stripe:cus_a', 'rows:a', 'photos:b', 'rows:b']);
  });

  it('keeps a shop for the next run when a step fails, and still does the others', async () => {
    const { done, call } = setup({ deleteCustomer: async () => { throw new Error('stripe down'); } });
    expect(await call()).toEqual({ status: 200, body: { closed: 0, purged: 1, failed: 1 } });
    expect(done).toEqual(['photos:a', 'photos:b', 'rows:b']);
  });

  it('removes nothing of a shop its owner kept while the run was busy', async () => {
    const { done, call } = setup({ claim: async (id) => id !== 'a' });
    expect(await call()).toEqual({ status: 200, body: { closed: 0, purged: 1, failed: 0 } });
    expect(done).toEqual(['photos:b', 'rows:b']);
  });

  it('retries stopping the renewal of every shop waiting to be deleted', async () => {
    const stopped: string[] = [];
    const shop = (shopId: string) => ({ shopId, stripeCustomerId: `cus_${shopId}`, stripeSubscriptionId: null });
    const { call } = setup({
      due: async () => [],
      renewals: async () => [shop('x'), shop('y')],
      stopRenewal: async (s) => {
        if (s.shopId === 'x') throw new Error('stripe down');
        stopped.push(s.shopId);
      },
    });
    expect(await call()).toEqual({ status: 200, body: { closed: 0, purged: 0, failed: 1 } });
    expect(stopped).toEqual(['y']);
  });

  it('closes a shop whose 30 days are over: the database first, then the Stripe customer', async () => {
    const { done, call } = setup({ due: async () => [], closeDue: async () => [{ shopId: 'c', stripeCustomerId: 'cus_c' }, { shopId: 'd', stripeCustomerId: null }], claimClose: async (id) => id !== 'd' });
    expect(await call()).toEqual({ status: 200, body: { closed: 1, purged: 0, failed: 0 } });
    expect(done).toEqual(['close:c', 'stripe:cus_c']);
  });

  it('keeps the Stripe customer when the database part fails, and records it once it is gone', async () => {
    const shop = { shopId: 'c', stripeCustomerId: 'cus_c' };
    const failing = setup({ due: async () => [], closeDue: async () => [shop], close: async () => { throw new Error('nope'); } });
    expect(await failing.call()).toEqual({ status: 200, body: { closed: 0, purged: 0, failed: 1 } });
    expect(failing.done).toEqual([]);
    const gone: string[] = [];
    const ok = setup({ due: async () => [], closeDue: async () => [shop], customerDeleted: async (id) => void gone.push(id) });
    await ok.call();
    expect(gone).toEqual(['c']);
  });

  it('answers only the scheduler', async () => {
    const { done, call } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call('wrong')).status).toBe(401);
    expect(done).toEqual([]);
    expect((await setup({ cronSecret: '' }).call('')).status).toBe(401);
  });
});
