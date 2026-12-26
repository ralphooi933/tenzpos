# Hosted billing (Stripe)

Hosted plans are yearly, in MYR. Prices live in `supabase/functions/_shared/billing/catalog.ts` and `app.billing_products` (a test keeps them equal).

| Product | Price | What it is |
|---|---|---|
| Starter | RM348 a year | 1 outlet, 2 devices |
| Pro | RM708 a year | 3 outlets, 6 devices, QR ordering, kitchen display |
| Bookkeeping / Plus | RM228 / RM468 a year | 1,000 / 5,000 photos a year, only on Starter or Pro |
| Event pass | RM20 for 30 days | one-time, Event version only |

The free 14-day trial has the Pro limits. Solo and self-hosted servers (`BILLING_MODE=selfhost`, or `app.deployment_config.billing_mode = 'selfhost'`) have no limits.

## Two ways to pay

- **Card**: a Stripe subscription (Checkout, `mode=subscription`). It renews by itself. Its paid invoices are what counts.
- **Bank (FPX)**: cannot renew by itself. Each period is one payment (`billing_orders`, Checkout `mode=payment`); 30 days before the end the `billing-renew` function makes a Stripe invoice (`send_invoice`) and the Billing page shows its link. The Event pass and the difference for a mid-year upgrade are orders too.

DuitNow is not in Stripe's published list of Malaysian payment methods (checked December 2026), so it is not offered.

## Functions

| Function | Who calls it | What it does |
|---|---|---|
| `billing-checkout` | the shop owner | POST `{shop_id, product, method: 'card' or 'bank'}`; returns `{url}` of a Stripe page, or `{done}` for a change made at once (card upgrade, downgrade, keep) |
| `billing-portal` | the shop owner | the Stripe customer portal (cancel, change card); `cancel_at_period_end: true` for Delete my shop |
| `billing-webhook` | Stripe | verifies the signature and records payments, cancellations, refunds and disputes |
| `billing-renew` | the daily schedule (`x-cron-secret`) | sends renewal invoices to bank payers |

## Setting up Stripe

Follow [go-live-hosted.md step 13](go-live-hosted.md#step-13): the products, webhook events, portal settings and secrets are listed there.

Test cards: `4242 4242 4242 4242` succeeds; `4000 0000 0000 0341` attaches, then the renewal fails; `4000 0000 0000 9995` is declined. Forward events locally with `stripe listen --forward-to http://127.0.0.1:54321/functions/v1/billing-webhook`.

## How the state is worked out

- Only money adds paid time: a paid invoice, or a paid order. Subscription events move status and cancellation, never the plan or the end date.
- The time a shop has is computed from all payments in the order they were made (`app.billing_segments`), so late, repeated or out-of-order events give the same answer. A payment made before the end (or within the 7 days of grace) follows the old period; one made later starts that day. Paying twice adds the time twice.
- Every order and invoice keeps the yearly prices it was sold at (`list_sen`, and `from_sen` for the plan below it). Paid time is worked out from those, so changing `app.billing_products` changes new sales only.
- A card that failed, or that pays for nothing after a refund, is stopped (its open invoice with it) before any payment that replaces it. A card not charged yet is first charged when the paid time ends, also after a refund. The renewal price follows the plan the shop will be on at renewal, worked out when it is set at Stripe.
- An unfinished payment page for Starter or an Event pass holds their limits; the Billing page can drop it (`billing-checkout` with `{shop_id, drop: true}`).
- An upgrade by bank costs the difference for the share of the year left and adds no time. By card, Stripe changes the price and charges the difference; the plan changes when that invoice is paid. An upgrade raises only as much time as its money covers; during a card trial it is a one-time payment.
- Event time not used when a yearly plan is bought is credited by value (RM20 per 30 days) as days of that plan. Passes can be bought at most 90 days ahead.
- One live way to pay per shop and product family. A card withdraws a waiting invoice (and a paid one moves the card's first charge); a second subscription has its renewal stopped and the owner is told. Work still owed to Stripe is in `billing_todos()`, run by the webhook and again by `billing-renew`.
- A downgrade starts at the renewal. It is refused while the shop uses more than Starter allows. While it waits, nothing can be added beyond Starter.
- A payment is taken back once the successful refunds (refunds less those that failed) reach what was paid, or a dispute is lost, whatever order the events come in.
- A smaller plan that does not fit when its payment arrives still counts: nothing is removed, additions are blocked and Billing says what to switch off.
- Founding price: see go-live step 13.7.

## Limits

Enforced by database triggers on devices (`app_users`), outlets and QR settings, and in the kitchen and QR functions. They only refuse something new; no sale or sync is refused and nothing is removed. A shop over a limit (for example after moving from Solo) keeps what it has.

## Safety notes

- The webhook trusts nothing before the HMAC-SHA256 check of `Stripe-Signature`. Each event id is claimed in `billing_events`, so two deliveries cannot run at once and a processed one is acknowledged.
- A subscription counts only when it came out of one of the shop's own checkout operations. An order is paid only when the customer matches the shop and the amount is at least the order's.
- One live checkout per shop and family, keyed by the operation id (the Stripe Idempotency-Key).
- The `billing_*` functions are security definer with an empty search_path and executable by `service_role` only. Logs carry stable codes only.
