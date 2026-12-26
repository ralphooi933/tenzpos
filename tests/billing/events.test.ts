import { describe, expect, it } from 'vitest';
import { mapEvent, planFromPrice, statusFromStripe, type StripeEvent } from '../../supabase/functions/_shared/billing/events.ts';

const prices = { price_m: 'starter', price_y: 'pro' } as const;
const SHOP = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('statusFromStripe / planFromPrice', () => {
  it('maps statuses', () => {
    expect(statusFromStripe('active')).toBe('active');
    expect(statusFromStripe('trialing')).toBe('active');
    expect(statusFromStripe('past_due')).toBe('past_due');
    expect(statusFromStripe('unpaid')).toBe('past_due');
    expect(statusFromStripe('canceled')).toBe('canceled');
    expect(statusFromStripe('incomplete')).toBeNull();
  });
  it('maps prices, never matching an empty env', () => {
    expect(planFromPrice('price_m', prices)).toBe('starter');
    expect(planFromPrice('price_y', prices)).toBe('pro');
    expect(planFromPrice('price_x', prices)).toBeUndefined();
    expect(planFromPrice('', {})).toBeUndefined();
  });
});

describe('mapEvent', () => {
  const T = 1_800_000_000;
  const ev = (type: string, object: Record<string, unknown>): StripeEvent => ({ id: 'evt_1', type, created: T, data: { object } });

  it('checkout.session.completed carries ids and sets plan from validated metadata (finding 7)', () => {
    const m = mapEvent(ev('checkout.session.completed', { mode: 'subscription', client_reference_id: SHOP, metadata: { shop_id: SHOP, price_id: 'price_y' }, customer: 'cus_1', subscription: 'sub_1', payment_status: 'paid' }), prices);
    expect(m).toEqual({ kind: 'checkout', created: T, shopId: SHOP, customerId: 'cus_1', subscriptionId: 'sub_1', opId: null, priceId: 'price_y', patch: { family: 'hosting', plan_status: 'active' } });
  });
  it('checkout: unknown price id or unpaid never activates; disagreeing shop ids and one-off payments are ignored', () => {
    const base = { mode: 'subscription', client_reference_id: SHOP, customer: 'c', subscription: 's', payment_status: 'paid' };
    expect(mapEvent(ev('checkout.session.completed', { ...base, metadata: { price_id: 'price_evil' } }), prices)?.patch).toEqual({});
    expect(mapEvent(ev('checkout.session.completed', { ...base, metadata: {} }), prices)?.patch).toEqual({});
    expect(mapEvent(ev('checkout.session.completed', { ...base, payment_status: 'unpaid', metadata: { price_id: 'price_m' } }), prices)?.patch).toEqual({ family: 'hosting' });
    expect(mapEvent(ev('checkout.session.completed', { ...base, metadata: { shop_id: OTHER, price_id: 'price_m' } }), prices)).toBeNull();
    expect(mapEvent(ev('checkout.session.completed', { mode: 'payment' }), prices)).toBeNull();
  });
  it('checkout/subscription events with no customer or subscription map with nulls for the database to refuse (finding 4)', () => {
    expect(mapEvent(ev('checkout.session.completed', { mode: 'subscription', client_reference_id: SHOP, metadata: { price_id: 'price_m' }, payment_status: 'paid' }), prices)).toMatchObject({ customerId: null, subscriptionId: null });
    expect(mapEvent(ev('customer.subscription.updated', { status: 'active' }), prices)).toMatchObject({ customerId: null, subscriptionId: null });
  });
  it('subscription events carry created and the subscription id; plan comes from our price item, not items[0]', () => {
    const m = mapEvent(ev('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'active', current_period_end: T, metadata: { shop_id: SHOP }, items: { data: [{ price: { id: 'price_other' } }, { price: { id: 'price_y' } }] } }), prices)!;
    expect(m).toMatchObject({ kind: 'subscription', created: T, shopId: SHOP, subscriptionId: 'sub_1', customerId: 'cus_1' });
    // No current_period_end: a subscription event is not proof of payment.
    // Nor the plan: an upgrade not yet paid for must not show.
    expect(m.patch).toEqual({ family: 'hosting', plan_status: 'active' });
    const perItem = mapEvent(ev('customer.subscription.created', { id: 'sub_2', customer: 'cus_1', status: 'past_due', items: { data: [{ price: { id: 'price_m' }, current_period_end: T + 100 }] } }), prices)!;
    expect(perItem.shopId).toBeNull();
    expect(perItem.patch).toEqual({ family: 'hosting', plan_status: 'past_due' });
  });
  it('unknown price leaves plan alone; incomplete leaves status alone', () => {
    expect(mapEvent(ev('customer.subscription.updated', { id: 's', customer: 'c', status: 'incomplete', items: { data: [{ price: { id: 'price_other' } }] } }), prices)!.patch).toEqual({});
  });
  it('subscription.deleted cancels and keeps the plan', () => {
    const m = mapEvent(ev('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1', status: 'canceled', items: { data: [{ price: { id: 'price_m' } }] } }), prices)!;
    expect(m.patch).toEqual({ family: 'hosting', plan_status: 'canceled' });
  });
  it('invoice events never name a shop and carry their subscription id (finding 5)', () => {
    const rec = { id: 'price_m', recurring: { product: 'starter', method: 'card' } };
    const failed = mapEvent(ev('invoice.payment_failed', { customer: 'cus_1', subscription: 'sub_1', metadata: { shop_id: OTHER }, lines: { data: [{ price: rec }] } }), prices)!;
    expect(failed).toMatchObject({ kind: 'invoice', created: T, shopId: null, customerId: 'cus_1', subscriptionId: 'sub_1', patch: { plan_status: 'past_due' } });
    expect(mapEvent(ev('invoice.paid', { customer: 'cus_1', lines: { data: [{ price: rec }] } }), prices)!.subscriptionId).toBeNull();
  });
  it('invoice.paid picks the recurring line with our price, not lines.data[0]', () => {
    const paid = mapEvent(ev('invoice.paid', {
      customer: 'cus_1',
      parent: { subscription_details: { subscription: 'sub_1' } },
      lines: { data: [{ period: { end: 5 }, price: { id: 'price_proration' } }, { period: { end: T + 200 }, price: { id: 'price_y', recurring: { product: 'pro', method: 'card' } } }] },
    }), prices)!;
    expect(paid.subscriptionId).toBe('sub_1');
    expect(paid.patch).toEqual({ family: 'hosting', plan_status: 'active', plan: 'pro', current_period_end: new Date((T + 200) * 1000).toISOString() });
  });
  it('an invoice with no recognised recurring line maps to null: unknown price, one-off line, or no lines', () => {
    const inv = (lines: unknown[]) => ev('invoice.paid', { customer: 'c', subscription: 's', lines: { data: lines } });
    expect(mapEvent(inv([{ price: { id: 'price_other', recurring: {} } }]), prices)).toBeNull();
    expect(mapEvent(inv([{ price: { id: 'price_m', recurring: null } }]), prices)).toBeNull(); // our price id but a one-off line
    expect(mapEvent(inv([{ price: { id: 'price_m' } }]), prices)).toBeNull();
    expect(mapEvent(inv([]), prices)).toBeNull();
    expect(mapEvent(ev('invoice.payment_failed', { customer: 'c', subscription: 's' }), prices)).toBeNull();
  });
  it('a plan change invoice is paid to the furthest of its periods', () => {
    const line = (end: number) => ({ period: { end }, price: { id: 'price_m', recurring: {} } });
    const m = mapEvent(ev('invoice.paid', { customer: 'c', subscription: 's', lines: { data: [line(T), line(T + 500), line(T + 100)] } }), prices)!;
    expect(m.patch.current_period_end).toBe(new Date((T + 500) * 1000).toISOString());
  });
  it('newer API line shape: recurring when it belongs to a subscription item', () => {
    const m = mapEvent(ev('invoice.paid', { customer: 'c', subscription: 's', lines: { data: [{ parent: { subscription_item_details: {} }, pricing: { price_details: { price: 'price_m' } }, period: { end: T } }] } }), prices)!;
    expect(m.patch.plan).toBe('starter');
  });
  it('checkout and subscription events carry the op id and checkout price id from our metadata', () => {
    const OP = '44444444-4444-4444-8444-444444444444';
    expect(mapEvent(ev('checkout.session.completed', { mode: 'subscription', client_reference_id: SHOP, customer: 'c', subscription: 's', payment_status: 'paid', metadata: { price_id: 'price_m', op_id: OP } }), prices)).toMatchObject({ opId: OP, priceId: 'price_m' });
    expect(mapEvent(ev('customer.subscription.created', { id: 's', customer: 'c', status: 'active', metadata: { op_id: OP } }), prices)).toMatchObject({ opId: OP });
  });
  it('ignores other event types', () => {
    expect(mapEvent(ev('charge.succeeded', {}), prices)).toBeNull();
  });
});
