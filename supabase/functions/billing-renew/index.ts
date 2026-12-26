// Edge Function entry. Excluded from tsc (Deno global, npm: specifiers); logic lives in _shared/billing.
// Deploy with --no-verify-jwt: only the scheduler calls it, with the x-cron-secret header.
import { createRenewHandler } from '../_shared/billing/renew.ts';
import { createStripeClient } from '../_shared/billing/stripe.ts';
import { bankMethodsOf } from '../_shared/billing/validate.ts';
import { adminClient, billingEnv, env, todoDeps } from '../_shared/billing/wire.ts';
import { runTodos } from '../_shared/billing/todos.ts';

const admin = adminClient();

Deno.serve(
  createRenewHandler({
    cronSecret: env('CRON_SECRET'),
    bankMethods: bankMethodsOf(billingEnv()),
    stripe: createStripeClient({ secretKey: env('STRIPE_SECRET_KEY'), fetch }),
    todos: () => runTodos(todoDeps(admin)),
    async needed(orderId) {
      const { data, error } = await admin.rpc('billing_renewal_needed', { p_order: orderId });
      if (error) throw new Error(`billing_renewal_needed failed: ${error.message}`);
      return data === true;
    },
    async due() {
      const { data, error } = await admin.rpc('billing_renewals_due');
      if (error) throw new Error(`billing_renewals_due failed: ${error.message}`);
      return data ?? [];
    },
    async sent(orderId, invoiceId, url) {
      const { error } = await admin.rpc('billing_invoice_sent', { p_order: orderId, p_invoice: invoiceId, p_url: url });
      if (error) throw new Error(`billing_invoice_sent failed: ${error.message}`);
    },
    now: () => Math.floor(Date.now() / 1000),
    log: (l) => console.log(l),
  }),
);
