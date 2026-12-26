// Edge Function entry. Excluded from tsc (Deno global, npm: specifiers); logic lives in _shared/billing.
// Deploy with --no-verify-jwt: Stripe does not send a Supabase JWT, the Stripe signature is the auth.
import { createWebhookHandler } from '../_shared/billing/handlers.ts';
import { createStripeClient } from '../_shared/billing/stripe.ts';
import { pricesOf } from '../_shared/billing/validate.ts';
import { adminClient, billingEnv, env, todoDeps } from '../_shared/billing/wire.ts';
import { runTodos } from '../_shared/billing/todos.ts';

const admin = adminClient();

Deno.serve(
  createWebhookHandler({
    secret: env('STRIPE_WEBHOOK_SECRET'),
    prices: pricesOf(billingEnv()),
    now: () => Math.floor(Date.now() / 1000),
    livemode: /^(sk|rk)_live_/.test(env('STRIPE_SECRET_KEY')),
    stripe: createStripeClient({ secretKey: env('STRIPE_SECRET_KEY'), fetch }),
    async applyReversal(a) {
      const { data, error } = await admin.rpc('billing_apply_reversal', {
        p_event_id: a.eventId,
        p_kind: a.kind,
        p_customer: a.customerId,
        p_subscription: a.subscriptionId,
        p_invoice: a.invoiceId,
        p_period_end: a.periodEnd,
        p_charge: a.chargeId,
        p_amount: a.amount,
        p_ends: a.ends,
        p_order: a.orderId,
        p_created: a.created ? new Date(a.created * 1000).toISOString() : null,
        p_paid: a.paid ?? null,
      });
      if (error) throw new Error(`billing_reversal_failed:${error.code ?? 'unknown'}`);
      return data;
    },
    after: () => runTodos(todoDeps(admin)),
    async applyOrder(a) {
      const { data, error } = await admin.rpc('billing_order_event', {
        p_event_id: a.eventId,
        p_order: a.orderId,
        p_customer: a.customerId,
        p_amount: a.amount,
        p_state: a.state,
        p_created: new Date(a.created * 1000).toISOString(),
      });
      if (error) throw new Error(`billing_order_failed:${error.code ?? 'unknown'}`);
      return data;
    },
    async claimEvent(id, type) {
      const { data, error } = await admin.rpc('billing_claim_event', { p_id: id, p_type: type });
      const status = (data as { status?: string } | null)?.status;
      if (error || (status !== 'claimed' && status !== 'processed' && status !== 'processing')) throw new Error(`billing_claim_failed:${error?.code ?? 'bad_result'}`);
      return data;
    },
    async finishEvent(id, token) {
      const { data, error } = await admin.rpc('billing_finish_event', { p_id: id, p_token: token });
      if (error || data !== true) throw new Error(`billing_finish_failed:${error?.code ?? 'claim_lost'}`);
    },
    async releaseEvent(id, token) {
      await admin.rpc('billing_release_event', { p_id: id, p_token: token });
    },
    async applyEvent(a) {
      const { data, error } = await admin.rpc('billing_apply_event', {
        p_kind: a.kind,
        p_event_id: a.eventId,
        p_shop: a.shopId,
        p_customer: a.customerId,
        p_subscription: a.subscriptionId,
        p_created: new Date(a.created * 1000).toISOString(),
        p_op: a.opId,
        p_price: a.priceId,
        p_patch: a.patch,
      });
      if (error) throw new Error(`billing_apply_failed:${error.code ?? 'unknown'}`);
      return data;
    },
    log: (l) => console.log(l),
  }),
);
