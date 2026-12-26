// The daily billing-renew run, free of Deno so vitest drives it. Only the scheduler may call it. A shop that pays by bank
// cannot be charged by itself, so it gets an invoice with a payment link before its year ends.
import { CATALOG, type Product } from './catalog.ts';
import { json } from './handlers.ts';
import type { StripeClient } from './stripe.ts';

export interface Renewal {
  orderId: string;
  customerId: string;
  product: Product;
  amountSen: number;
  endsAt: string;
}

export interface RenewDeps {
  cronSecret: string;
  bankMethods: string[];
  stripe: Pick<StripeClient, 'createRenewalInvoice'>;
  /** public.billing_renewals_due() */
  due(): Promise<Renewal[]>;
  /** public.billing_invoice_sent() */
  sent(orderId: string, invoiceId: string, url: string): Promise<void>;
  now(): number;
  /** public.billing_renewal_needed(): asked again just before an invoice is sent. */
  needed?(orderId: string): Promise<boolean>;
  /** runTodos: invoices to withdraw, second subscriptions to stop and the like. */
  todos?(): Promise<unknown>;
  log?: (line: string) => void;
}

export function createRenewHandler(deps: RenewDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
    if (deps.cronSecret === '' || req.headers.get('x-cron-secret') !== deps.cronSecret) return json(401, { error: 'unauthorized' });
    let sent = 0;
    let failed = 0;
    await deps.todos?.().catch((e) => deps.log?.(`billing-renew todos: ${(e as Error).message}`));
    for (const r of await deps.due()) {
      try {
        if (deps.needed && !(await deps.needed(r.orderId))) continue;
        // Due when the paid time ends, and never sooner than three days from now.
        const dueDate = Math.max(Math.floor(Date.parse(r.endsAt) / 1000), deps.now() + 3 * 86_400);
        const invoice = await deps.stripe.createRenewalInvoice({
          customerId: r.customerId, orderId: r.orderId, amountSen: r.amountSen, name: CATALOG[r.product].name,
          methods: deps.bankMethods, dueDate,
        });
        await deps.sent(r.orderId, invoice.id, invoice.url);
        sent++;
      } catch (e) {
        failed++;
        deps.log?.(`billing-renew ${r.orderId}: ${(e as Error).message}`);
      }
    }
    return json(200, { sent, failed });
  };
}
