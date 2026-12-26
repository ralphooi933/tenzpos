import { useCallback, useEffect, useState } from 'react';
import { CATALOG, PHOTOS, PLAN_LIMITS, ringgit, TRIAL_DAYS, type PayMethod, type Product } from '../../../../supabase/functions/_shared/billing/catalog';
import {
  billingState, billingStatus, dropCheckout, goTo, isStripeUrl, openBillingPortal, startBooksTrial, startCheckout, type BillingAnswer, type BillingStatus,
  type CardProblem,
} from '../../services/billing';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';

const PLAN_LABEL = { trial: 'Free trial', event: 'Event pass', starter: 'Starter', pro: 'Pro', selfhost: 'Self-hosted' } as const;
const STATUS_LABEL = { trialing: 'Trialing', active: 'Active', past_due: 'Payment failed', canceled: 'Cancelled' } as const;
const DONE = {
  upgraded: 'Upgrade requested. If there is a difference to pay it is charged to your card, and the plan changes when it is paid.',
  downgrade: 'Done. The change starts at your renewal; until then you keep what you paid for.',
  kept: 'Done. Your plan stays as it is at the renewal.',
  dropped: 'Done. The unfinished payment page is closed and nothing was charged.',
} as const;
const DAY = 86_400_000;
const CARD_PROBLEM: Record<CardProblem, string> = {
  failed: 'card payment failed. You can pay by bank or with another card below: the old card is stopped first, so it is not charged again.',
  stopped: 'card is not paying for any time now. Pay below: the old card is stopped first.',
  ending: 'card is set to end and will not be charged again. You can pay the next year by bank in the last 60 days, or switch the card back on under Manage billing.',
};

const dateOf = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'n/a';

const card = 'rounded-2xl border border-line bg-surface p-4';

/** What to switch off when the shop has more than its plan allows. */
function overLines(over: NonNullable<BillingStatus['over']>): string[] {
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
  return [
    over.outlets > 0 ? `Switch off ${n(over.outlets, 'outlet')}.` : '',
    over.devices > 0 ? `Remove ${n(over.devices, 'device')}.` : '',
    over.qr ? 'Switch off QR ordering (it is not answering customers on this plan).' : '',
    over.kitchen ? 'Remove the kitchen screen (it is not showing orders on this plan).' : '',
    over.fullVersion ? 'Change the shop to the Event version in Settings, after settling open table bills and deposits.' : '',
  ].filter(Boolean);
}

/** Plan, limits and payments for the active shop. Only an owner can pay or open the portal. */
export function Billing() {
  const deps = useBoDeps();
  const { whoami, shopId, billingOn, refresh } = useShop();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const returned = new URLSearchParams(window.location.search).get('billing');
  const isOwner = whoami?.shops.find((s) => s.id === shopId)?.role === 'owner';
  const load = useCallback(async () => {
    if (!billingOn || !shopId || !isOwner) return;
    try {
      setStatus(await billingStatus(deps));
    } catch (e) {
      setError(reasonOf(e));
    }
  }, [deps, billingOn, shopId, isOwner]);
  useEffect(() => void load(), [load]);
  // ?billing=success only says the person came back from Stripe: it proves nothing. Ask the server what the plan is now.
  useEffect(() => {
    if (returned === 'success') void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returned]);

  const heading = <h1 className="text-[26px] font-[750] tracking-tight">Billing</h1>;
  if (!billingOn) {
    return (
      <section>
        {heading}
        <p className="mt-2 text-ink-2">This server is self-hosted, so there is no subscription to manage and no limits.</p>
      </section>
    );
  }
  if (!whoami || !shopId) {
    return (
      <section>
        {heading}
        <p className="mt-2 text-ink-2">Loading...</p>
      </section>
    );
  }

  const state = billingState(whoami, deps.now(), billingOn);
  const hasCustomer = whoami.plan === 'starter' || whoami.plan === 'pro' || whoami.plan === 'event' || !!status?.books.card;

  async function run(fn: () => Promise<BillingAnswer | null>) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const answer = await fn();
      if (answer && 'url' in answer) return goTo(deps, answer.url);
      if (answer) setNote(DONE[answer.done]);
      await refresh();
      await load();
      setBusy(false);
    } catch (e) {
      setError(reasonOf(e));
      setBusy(false);
    }
  }
  const buy = (product: Product, method: PayMethod) => () => void run(() => startCheckout(deps, shopId, product, method));
  const price = (p: Product) => ringgit(status?.prices[p] ?? CATALOG[p].amountSen);
  const running = (until: string | null) => until !== null && new Date(until).getTime() > deps.now().getTime();
  const payable = (until: string | null) => until !== null && new Date(until).getTime() - deps.now().getTime() <= 60 * DAY;

  const problemOf = (product: Product) =>
    (CATALOG[product].family === 'books' ? status?.books.cardProblem : status?.cardProblem) ?? null;

  /** The two ways to pay: a card renews by itself, a bank payment does not. */
  const ways = (product: Product, verb: string) => (
    <div className="mt-3 flex flex-wrap gap-2">
      {/* While a card is only set to end, a second card subscription is refused; an upgrade's difference is not one. */}
      {problemOf(product) === 'ending' && verb !== 'Upgrade' ? null : (
        <Button variant="primary" disabled={busy} onClick={buy(product, 'card')}>{`${verb} by card`}</Button>
      )}
      <Button disabled={busy} onClick={buy(product, 'bank')}>{`${verb} by FPX bank transfer`}</Button>
    </div>
  );

  function actions(s: BillingStatus, product: 'starter' | 'pro' | 'books' | 'books_plus') {
    if (product === 'pro' && s.plan === 'pro' && s.laterPlan) {
      return (
        <>
          <p className="mt-2 text-sm font-medium">Your plan now. A Starter year is paid for after it. To stay on Pro for that time, pay the difference.</p>
          {ways('pro', 'Upgrade')}
        </>
      );
    }
    const books = CATALOG[product].family === 'books';
    const current = books ? s.books.product : s.plan === 'starter' || s.plan === 'pro' ? s.plan : null;
    const until = books ? s.books.paidUntil : s.paidUntil;
    const byCard = (books ? s.books.card : s.card) && !problemOf(product);
    const next = books ? s.books.nextProduct : s.nextPlan;
    const one = (label: string) => (
      <div className="mt-3">
        <Button disabled={busy} onClick={buy(product, 'card')}>{label}</Button>
      </div>
    );
    if (!current || (!running(until) && !byCard)) return ways(product, `Pay ${price(product)}`);
    if (current === product) {
      return (
        <>
          <p className="mt-2 text-sm font-medium">
            {next ? `Your plan now. From ${dateOf(until)} it changes to ${next === 'starter' ? 'Starter' : 'Bookkeeping'}.` : byCard ? `Your plan now. Renews by card on ${dateOf(until)}.` : `Your plan now, paid until ${dateOf(until)}.`}
          </p>
          {next ? one(`Keep ${books ? 'Bookkeeping Plus' : 'Pro'}`) : !byCard && payable(until) ? ways(product, 'Pay the next year') : null}
        </>
      );
    }
    if (CATALOG[product].amountSen < CATALOG[current].amountSen) {
      if (next === product) {
        return (
          <>
            <p className="mt-2 text-sm font-medium">Starts at your renewal.</p>
            {!byCard && payable(until) ? ways(product, 'Pay the next year') : null}
          </>
        );
      }
      return one(`Change to ${books ? 'Bookkeeping' : 'Starter'} at renewal`);
    }
    return (
      <>
        <p className="mt-2 text-sm text-ink-2">Upgrade now and pay only the difference for the time left until {dateOf(until)}.</p>
        {byCard ? one('Upgrade now') : ways(product, 'Upgrade')}
      </>
    );
  }

  const hostingPaid = !!status && (status.plan === 'starter' || status.plan === 'pro') && running(status.paidUntil);

  return (
    <section className="max-w-3xl">
      {heading}
      {returned === 'cancel' ? (
        <p role="status" className="mt-2 text-ink-2">Checkout was cancelled. You have not been charged.</p>
      ) : null}
      {returned === 'success' ? (
        <p role="status" className="mt-2 text-live">
          {state.subscribed
            ? 'Thank you. Your subscription is active.'
            : 'Thank you. Your payment is being confirmed; a bank payment can take a few days to show here.'}{' '}
          <button type="button" className="underline" onClick={() => void refresh().then(load)}>
            Refresh
          </button>
        </p>
      ) : null}
      {note ? <p role="status" className="mt-2 text-live">{note}</p> : null}
      <dl className={`mt-3 grid max-w-xl grid-cols-[auto_1fr] gap-x-6 gap-y-2 ${card}`}>
        <dt className="text-ink-2">Shop</dt>
        <dd>{whoami.shopName}</dd>
        <dt className="text-ink-2">Plan</dt>
        <dd>{whoami.plan ? PLAN_LABEL[whoami.plan] : 'n/a'}</dd>
        <dt className="text-ink-2">Status</dt>
        <dd>
          {whoami.planStatus ? STATUS_LABEL[whoami.planStatus] : 'n/a'}
          {whoami.cancelAtPeriodEnd ? ', will not renew' : null}
          {state.lapsed ? (
            <>
              {' '}
              <Badge tone="danger">Lapsed</Badge>
            </>
          ) : null}
        </dd>
        {state.trialDaysLeft !== null ? (
          <>
            <dt className="text-ink-2">Trial</dt>
            <dd>
              {state.trialDaysLeft} {state.trialDaysLeft === 1 ? 'day' : 'days'} left (ends {dateOf(whoami.trialEndsAt)})
            </dd>
          </>
        ) : null}
        <dt className="text-ink-2">{whoami.cancelAtPeriodEnd ? 'Ends on' : 'Current period ends'}</dt>
        <dd>{dateOf(whoami.currentPeriodEnd)}</dd>
        {status && status.maxDevices !== null ? (
          <>
            <dt className="text-ink-2">Devices</dt>
            <dd>{`${status.devices} of ${status.maxDevices} used`}</dd>
            <dt className="text-ink-2">Outlets</dt>
            <dd>{`${status.outlets} of ${status.maxOutlets} used`}</dd>
          </>
        ) : null}
        {status?.foundingUntil ? (
          <>
            <dt className="text-ink-2">Founding price</dt>
            <dd>Your price stays until {dateOf(status.foundingUntil)}</dd>
          </>
        ) : null}
      </dl>

      {!isOwner ? (
        <p className="mt-4 max-w-xl text-ink-2">Only the shop owner can subscribe or change the plan. Ask the owner to open this page.</p>
      ) : !status ? null : (
        <>
          {status.secondSubscription ? (
            <p role="alert" className={`mt-4 ${card}`}>
              A second card subscription was found for this shop. We have stopped its renewal. What it charged was added to your paid time.
            </p>
          ) : null}
          {([['Your', status.cardProblem], ['Your bookkeeping', status.books.cardProblem]] as const).map(([whose, problem]) =>
            problem ? <p key={whose} role="alert" className={`mt-4 ${card}`}>{`${whose} ${CARD_PROBLEM[problem]}`}</p> : null)}
          {status.openPayment ? (
            <div role="alert" className={`mt-4 ${card}`}>
              <p>{`A payment page for a smaller plan is unfinished, so until it is paid only ${status.maxDevices} devices and ${status.maxOutlets} outlet can be added.`}</p>
              <div className="mt-2">
                <Button disabled={busy} onClick={() => void run(() => dropCheckout(deps, shopId))}>Drop the unfinished payment</Button>
              </div>
            </div>
          ) : null}
          {status.over ? (
            <div role="alert" className={`mt-4 ${card}`}>
              <p className="font-semibold">Your shop has more than this plan allows. Nothing was deleted or stopped, but you cannot add more until you:</p>
              <ul className="mt-1 list-disc pl-5">
                {overLines(status.over).map((line) => <li key={line}>{line}</li>)}
              </ul>
            </div>
          ) : null}
          {status.invoices.filter((i) => isStripeUrl(i.url)).map((i) => (
            <p key={i.url} className={`mt-4 ${card}`}>
              {`Invoice to pay: ${CATALOG[i.product].name}, ${ringgit(i.amountSen)}. A bank payment does not renew by itself, so pay it before ${dateOf(i.endsAt)}. `}
              <a className="font-semibold underline" href={i.url}>Pay the invoice</a>
            </p>
          ))}

          {status.edition === 'event' && !hostingPaid ? (
            <div className={`mt-4 ${card}`}>
              <h2 className="text-lg font-bold">{`Event pass, ${price('event')} for 30 days`}</h2>
              <p className="text-sm text-ink-2">
                Hosting for an Event shop, paid once. It never renews by itself; buying again adds 30 days. Afterwards you can still read and export.
              </p>
              <div className="mt-3">
                <Button variant="primary" disabled={busy} onClick={buy('event', 'card')}>{`Buy 30 days for ${price('event')}`}</Button>
              </div>
            </div>
          ) : null}

          <h2 className="mt-6 text-lg font-bold">Yearly plans</h2>
          <p className="text-sm text-ink-2">A card renews by itself each year until you cancel. FPX does not: we email you an invoice with a payment link before the year ends.</p>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            {(['starter', 'pro'] as const).map((p) => (
              <div key={p} className={card}>
                <h3 className="font-bold">{`${PLAN_LABEL[p]}, ${price(p)} a year`}</h3>
                <p className="text-sm text-ink-2">
                  {`${PLAN_LIMITS[p].outlets} ${p === 'starter' ? 'outlet' : 'outlets'}, ${PLAN_LIMITS[p].devices} devices`}
                  {p === 'pro' ? ', QR ordering, kitchen display, priority email help' : ''}
                </p>
                {actions(status, p)}
              </div>
            ))}
          </div>

          <h2 className="mt-6 text-lg font-bold">Bookkeeping add-on</h2>
          <p className="text-sm text-ink-2">
            Added to Starter or Pro. When it ends you can still read and export your books; subscribing again fills in the gap.
          </p>
          {status.books.trialOpen ? (
            <div className="mt-2">
              <Button disabled={busy} onClick={() => void run(async () => (await startBooksTrial(deps), null))}>
                {`Try bookkeeping free for ${TRIAL_DAYS} days`}
              </Button>
            </div>
          ) : null}
          {status.books.trialUntil && running(status.books.trialUntil) && !status.books.product ? (
            <p className="mt-2 text-sm font-medium">Free trial until {dateOf(status.books.trialUntil)}.</p>
          ) : null}
          {hostingPaid ? (
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              {(['books', 'books_plus'] as const).map((p) => (
                <div key={p} className={card}>
                  <h3 className="font-bold">{`${p === 'books' ? 'Bookkeeping' : 'Bookkeeping Plus'}, ${price(p)} a year`}</h3>
                  <p className="text-sm text-ink-2">{`${PHOTOS[p].toLocaleString('en-MY')} photos of supplier bills a year`}</p>
                  {actions(status, p)}
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-sm text-ink-2">{`${price('books')} a year, or ${price('books_plus')} with more photos, once you are on Starter or Pro.`}</p>
          )}
        </>
      )}

      {isOwner && hasCustomer ? (
        <div className="mt-6">
          <Button disabled={busy} onClick={() => void run(() => openBillingPortal(deps, shopId))}>
            Manage billing
          </Button>
          <p className="mt-1 text-sm text-ink-2">Change the card, see receipts, or stop a card subscription.</p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className={`mt-3 max-w-xl ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </section>
  );
}
