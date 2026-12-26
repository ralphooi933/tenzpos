// Deno-side wiring shared by the three entry files. Excluded from tsc (it takes the Deno env as a parameter,
// but imports supabase-js through the function's import map).
import { createClient } from '@supabase/supabase-js';
import { createStripeClient } from './stripe.ts';
import type { OwnerDeps } from './handlers.ts';
import type { TodoDeps } from './todos.ts';
import type { BillingEnv } from './validate.ts';

export const env = (name: string): string => Deno.env.get(name) ?? '';

export function adminClient() {
  return createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
}

export function billingEnv(): BillingEnv {
  const prices = (prefix: string) => ({
    starter: env(`${prefix}_STARTER`),
    pro: env(`${prefix}_PRO`),
    books: env(`${prefix}_BOOKS`),
    books_plus: env(`${prefix}_BOOKS_PLUS`),
  });
  return {
    billingMode: env('BILLING_MODE'),
    price: prices('STRIPE_PRICE'),
    foundingPrice: prices('STRIPE_FOUNDING_PRICE'),
    oldPrices: env('STRIPE_OLD_PRICES'),
    bankMethods: env('STRIPE_BANK_METHODS'),
    appUrl: env('APP_URL'),
  };
}

export function todoDeps(admin: ReturnType<typeof adminClient>): TodoDeps {
  const e = billingEnv();
  return {
    stripe: createStripeClient({ secretKey: env('STRIPE_SECRET_KEY'), fetch }),
    price: e.price,
    foundingPrice: e.foundingPrice,
    async list() {
      const { data, error } = await admin.rpc('billing_todos');
      if (error) throw new Error(`billing_todos failed: ${error.message}`);
      return data ?? [];
    },
    async done(kind, id) {
      const { error } = await admin.rpc('billing_todo_done', { p_kind: kind, p_id: id });
      if (error) throw new Error(`billing_todo_done failed: ${error.message}`);
    },
    log: (l) => console.log(l),
  };
}

export function ownerDeps(): OwnerDeps {
  const admin = adminClient();
  return {
    env: billingEnv(),
    stripe: createStripeClient({ secretKey: env('STRIPE_SECRET_KEY'), fetch }),
    async authenticate(token) {
      const { data, error } = await admin.auth.getUser(token);
      return error || !data.user ? null : { id: data.user.id, email: data.user.email };
    },
    async getRole(shopId, userId) {
      const { data, error } = await admin.from('shop_members').select('role').eq('shop_id', shopId).eq('user_id', userId).maybeSingle();
      if (error) throw new Error(`billing_role_lookup_failed:${error.code ?? 'unknown'}`);
      return (data?.role as string | undefined) ?? null;
    },
    async getShop(shopId) {
      const { data, error } = await admin.from('shops').select('id, name, stripe_customer_id, stripe_subscription_id').eq('id', shopId).maybeSingle();
      if (error) throw new Error(`billing_shop_lookup_failed:${error.code ?? 'unknown'}`);
      return data;
    },
    async begin(shopId, product, method, price, foundingPrice) {
      const { data, error } = await admin.rpc('billing_begin', {
        p_shop: shopId, p_product: product, p_method: method, p_price: price, p_founding_price: foundingPrice,
      });
      // The database's refusals are written for the owner to read.
      if (error) throw new Error(error.message.startsWith('rejected: ') ? error.message : `billing_begin_failed:${error.code ?? 'unknown'}`);
      return data;
    },
    async setNext(shopId, family, product) {
      const { error } = await admin.rpc('billing_set_next', { p_shop: shopId, p_family: family, p_product: product });
      if (error) throw new Error(error.message.startsWith('rejected: ') ? error.message : `billing_set_next_failed:${error.code ?? 'unknown'}`);
    },
    async dropCheckouts(shopId) {
      const { error } = await admin.rpc('billing_drop_checkouts', { p_shop: shopId });
      if (error) throw new Error(`billing_drop_checkouts_failed:${error.code ?? 'unknown'}`);
    },
    async bindCustomer(shopId, customerId) {
      const { data, error } = await admin.rpc('billing_bind_customer', { p_shop: shopId, p_customer: customerId });
      if (error || typeof data !== 'string') throw new Error(`billing_bind_customer_failed:${error?.code ?? 'unknown'}`);
      return data;
    },
    async saveCheckoutSession(shopId, opId, sessionId, url) {
      const { data, error } = await admin.rpc('billing_save_checkout_session', { p_shop: shopId, p_op: opId, p_session: sessionId, p_url: url });
      if (error || data !== true) throw new Error(`billing_save_session_failed:${error?.code ?? 'not_saved'}`);
    },
    async closeCheckoutOp(shopId, opId) {
      const { error } = await admin.rpc('billing_close_checkout_op', { p_shop: shopId, p_op: opId });
      if (error) throw new Error(`billing_close_op_failed:${error.code ?? 'unknown'}`);
    },
    async subscriptionStopped(subscriptionId) {
      const { error } = await admin.rpc('billing_subscription_stopped', { p_subscription: subscriptionId });
      if (error) throw new Error(`billing_subscription_record_failed:${error.code ?? 'unknown'}`);
    },
    async renewalStopped(shopId) {
      const { error } = await admin.rpc('shop_renewal_stopped', { p_shop: shopId });
      if (error) throw new Error(`billing_renewal_record_failed:${error.code ?? 'unknown'}`);
    },
    log: (l) => console.log(l),
  };
}
