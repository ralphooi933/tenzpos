// The daily shop-purge run, free of Deno so vitest drives it. Only the scheduler may call it.
//   1. A shop whose 30 days are over is CLOSED: the database removes logins and personal details, keeping the business
//      records, and then its Stripe customer is deleted (which ends any subscription). Never the other way round: the
//      customer goes only once the database part can no longer fail.
//   2. A closed shop whose 7 years are over is purged (photos and every row), only while the operator has purging on.
// In both, the database first says that the step is still due, and goes last, so a failed run leaves the shop listed.
// Each run also retries stopping the renewal of every shop waiting to be deleted.
import { sameSecret } from '../bytes.ts';

export interface PurgeDeps {
  cronSecret: string;
  /** public.shops_due_for_close() */
  closeDue(): Promise<Array<{ shopId: string; stripeCustomerId: string | null }>>;
  /** public.claim_shop_close(): false when the owner kept the shop. From true there is no way back. */
  claimClose(shopId: string): Promise<boolean>;
  /** public.close_shop() */
  close(shopId: string): Promise<void>;
  /** public.shop_customer_deleted() */
  customerDeleted?(shopId: string): Promise<void>;
  /** public.shops_due_for_purge() */
  due(): Promise<Array<{ shopId: string; stripeCustomerId: string | null }>>;
  removePhotos(shopId: string): Promise<void>;
  deleteCustomer(customerId: string): Promise<void>;
  /** public.claim_shop_purge(): false when it is not due. */
  claim?(shopId: string): Promise<boolean>;
  /** public.shops_renewals_to_stop(), and what stops them. */
  renewals?(): Promise<Array<{ shopId: string; stripeCustomerId: string | null; stripeSubscriptionId: string | null }>>;
  stopRenewal?(shop: { shopId: string; stripeCustomerId: string | null; stripeSubscriptionId: string | null }): Promise<void>;
  /** public.purge_shop() */
  purge(shopId: string): Promise<void>;
  log?: (line: string) => void;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function createPurgeHandler(deps: PurgeDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
    const secret = req.headers.get('x-cron-secret');
    if (deps.cronSecret === '' || secret === null || !(await sameSecret(secret, deps.cronSecret))) return json(401, { error: 'unauthorized' });
    let closed = 0;
    let purged = 0;
    let failed = 0;
    const step = async (label: string, shopId: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (e) {
        failed++;
        deps.log?.(`shop-purge ${label} ${shopId}: ${(e as Error).message}`);
      }
    };
    // First the retries: a shop that asked to be deleted must stop being charged, however long the deletion waits.
    for (const shop of deps.stopRenewal ? ((await deps.renewals?.()) ?? []) : []) {
      await step('renewal', shop.shopId, () => deps.stopRenewal!(shop));
    }
    for (const shop of await deps.closeDue()) {
      await step('close', shop.shopId, async () => {
        // Nothing outside the database is removed without the database's say-so.
        if (!(await deps.claimClose(shop.shopId))) return;
        await deps.close(shop.shopId);
        if (shop.stripeCustomerId) {
          await deps.deleteCustomer(shop.stripeCustomerId);
          await deps.customerDeleted?.(shop.shopId);
        }
        closed++;
      });
    }
    for (const shop of await deps.due()) {
      await step('purge', shop.shopId, async () => {
        if (!(await deps.claim?.(shop.shopId))) return;
        await deps.removePhotos(shop.shopId);
        if (shop.stripeCustomerId) await deps.deleteCustomer(shop.stripeCustomerId);
        await deps.purge(shop.shopId);
        purged++;
      });
    }
    return json(200, { closed, purged, failed });
  };
}
