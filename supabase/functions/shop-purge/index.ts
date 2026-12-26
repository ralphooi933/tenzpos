// Edge Function entry. Excluded from tsc (Deno global, npm: specifiers); logic lives in _shared/purge.
// Deploy with --no-verify-jwt: only the scheduler calls it, with the x-cron-secret header.
import { createClient } from '@supabase/supabase-js';
import { createStripeClient } from '../_shared/billing/stripe.ts';
import { stopRenewing } from '../_shared/billing/handlers.ts';
import { createPurgeHandler } from '../_shared/purge/handler.ts';

const env = (name: string): string => Deno.env.get(name) ?? '';
const admin = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const stripeKey = env('STRIPE_SECRET_KEY');

/** Product photos and bill photos are stored as <shop id>/<file>. */
async function removePhotos(shopId: string): Promise<void> {
  for (const name of ['product-photos', 'bill-photos']) {
    const bucket = admin.storage.from(name);
    for (;;) {
      const { data, error } = await bucket.list(shopId, { limit: 100 });
      if (error) throw new Error('could not list photos');
      if (!data || data.length === 0) break;
      const removed = await bucket.remove(data.map((f) => `${shopId}/${f.name}`));
      if (removed.error || !removed.data?.length) throw new Error('could not remove photos');
    }
  }
}

Deno.serve(
  createPurgeHandler({
    cronSecret: env('CRON_SECRET'),
    async closeDue() {
      const { data, error } = await admin.rpc('shops_due_for_close');
      if (error) throw new Error(`shops_due_for_close failed: ${error.message}`);
      return data ?? [];
    },
    async claimClose(shopId) {
      const { data, error } = await admin.rpc('claim_shop_close', { p_shop: shopId });
      if (error) throw new Error(`claim_shop_close failed: ${error.message}`);
      return data === true;
    },
    async close(shopId) {
      const { error } = await admin.rpc('close_shop', { p_shop: shopId });
      if (error) throw new Error(`close_shop failed: ${error.message}`);
    },
    async customerDeleted(shopId) {
      const { error } = await admin.rpc('shop_customer_deleted', { p_shop: shopId });
      if (error) throw new Error(`shop_customer_deleted failed: ${error.message}`);
    },
    async due() {
      const { data, error } = await admin.rpc('shops_due_for_purge');
      if (error) throw new Error(`shops_due_for_purge failed: ${error.message}`);
      return data ?? [];
    },
    removePhotos,
    async claim(shopId) {
      const { data, error } = await admin.rpc('claim_shop_purge', { p_shop: shopId });
      if (error) throw new Error(`claim_shop_purge failed: ${error.message}`);
      return data === true;
    },
    async renewals() {
      const { data, error } = await admin.rpc('shops_renewals_to_stop');
      if (error) throw new Error(`shops_renewals_to_stop failed: ${error.message}`);
      return data ?? [];
    },
    async stopRenewal(shop) {
      if (!stripeKey) throw new Error('STRIPE_SECRET_KEY is not set');
      await stopRenewing(createStripeClient({ secretKey: stripeKey, fetch }), shop.stripeCustomerId, shop.stripeSubscriptionId);
      const { error } = await admin.rpc('shop_renewal_stopped', { p_shop: shop.shopId });
      if (error) throw new Error(`shop_renewal_stopped failed: ${error.message}`);
    },
    async deleteCustomer(id) {
      // A hosted server always has the key; without it the shop waits rather than leave the customer behind.
      if (!stripeKey) throw new Error('STRIPE_SECRET_KEY is not set');
      await createStripeClient({ secretKey: stripeKey, fetch }).deleteCustomer(id);
    },
    async purge(shopId) {
      const { error } = await admin.rpc('purge_shop', { p_shop: shopId });
      if (error) throw new Error(`purge_shop failed: ${error.message}`);
    },
    log: (l) => console.log(l),
  }),
);
