// What the database has decided about a shop's payments and Stripe has not done yet (public.billing_todos). The webhook does
// these after each event and the daily billing-renew run does them again, so a step that fails is retried. Each is safe to repeat.
import type { Plan } from './events.ts';
import type { StripeClient } from './stripe.ts';

export type Todo =
  | { kind: 'void'; id: string; invoiceId: string }
  | { kind: 'stop'; id: string }
  | { kind: 'price'; id: string; product: Plan; founding: boolean }
  | { kind: 'trial'; id: string; until: string };

export interface TodoDeps {
  stripe: Pick<StripeClient, 'voidInvoice' | 'voidOpenInvoices' | 'cancelAtPeriodEnd' | 'changeSubscriptionPrice' | 'setTrialEnd'>;
  /** The yearly price ids, as for checkout. */
  price: Record<Plan, string>;
  foundingPrice: Record<Plan, string>;
  /** public.billing_todos() */
  list(): Promise<Todo[]>;
  /** public.billing_todo_done() */
  done(kind: Todo['kind'], id: string): Promise<void>;
  log?: (line: string) => void;
}

/** Returns how many failed. */
export async function runTodos(deps: TodoDeps): Promise<number> {
  let failed = 0;
  for (const t of await deps.list()) {
    try {
      if (t.kind === 'void') await deps.stripe.voidInvoice(t.invoiceId);
      else if (t.kind === 'stop') {
        await deps.stripe.cancelAtPeriodEnd(t.id);
        await deps.stripe.voidOpenInvoices(t.id, 'subscription');
      }
      else if (t.kind === 'trial') await deps.stripe.setTrialEnd(t.id, t.until);
      else {
        const price = (t.founding && deps.foundingPrice[t.product]) || deps.price[t.product];
        if (!price) throw new Error('billing is not configured');
        await deps.stripe.changeSubscriptionPrice(t.id, price, 'at_renewal');
      }
      await deps.done(t.kind, t.id);
    } catch (e) {
      failed++;
      deps.log?.(`billing-todo ${t.kind} ${t.id}: ${(e as Error).message}`);
    }
  }
  return failed;
}
