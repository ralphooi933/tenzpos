import type { PGlite } from '@electric-sql/pglite';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../../supabase/functions/_shared/billing/catalog';
import { addShop, addUser, as, bootServer, resetServer } from './harness';

let db: PGlite;
beforeAll(async () => {
  db = await bootServer({ supabaseDefaults: true });
  await db.exec('alter role service_role bypassrls'); // as on Supabase
}, 120_000);
afterAll(async () => {
  await db.close();
});

let shop: string;
let owner: string;
let seq = 0;
beforeEach(async () => {
  await resetServer(db);
  await db.query(`update app.deployment_config set billing_mode = 'hosted', launch_date = null, purge_enabled = false`);
  shop = await addShop(db, 'Yearly shop');
  owner = await addUser(db, 'owner', 'B1', shop);
  await db.query(`insert into settings (id, shop_id, business_name, order_types) values ('settings', $1, 'Kopi Corner', '{takeaway,dine_in}')`, [shop]);
});

const DAY = 86_400_000;
const now = () => new Date();
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const ahead = (days: number) => new Date(Date.now() + days * DAY).toISOString();
/** Days from now, to the nearest one; a year counts as 365 also across 29 February. */
const daysUntil = (iso: Date | null) => {
  const d = Math.round((iso!.getTime() - Date.now()) / DAY);
  return d === 366 ? 365 : d === 731 ? 730 : d;
};

const q = async <T = any>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const one = async <T = any>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0]!;
const planRow = () => one(`select plan, plan_status as status, current_period_end as ends, next_plan, founding_until from shops where id = $1`, [shop]);
const planNow = async () => (await one<{ p: string }>(`select app.plan_now($1) as p`, [shop])).p;
const canSync = async () => (await one<{ c: boolean }>(`select app.shop_can_sync($1) as c`, [shop])).c;

/** Calls a function as the signed-in owner (or another user). */
const rpc = (fn: string, p?: unknown, user = owner) =>
  as(db, user, async (tx) =>
    (p === undefined
      ? await tx.query<{ r: any }>(`select public.${fn}() as r`)
      : await tx.query<{ r: any }>(`select public.${fn}($1) as r`, [p])).rows[0]!.r,
  );
/** Calls a billing function as the Edge Functions do. */
const svc = async (sql: string, params: unknown[] = []) => {
  await db.exec('set role service_role');
  try {
    return (await db.query<{ r: any }>(sql, params)).rows[0]!.r;
  } finally {
    await db.exec('reset role');
  }
};
const begin = (product: string, method: 'card' | 'bank' = 'bank', price = `price_${product}`, founding = '') =>
  svc(`select public.billing_begin($1, $2, $3, $4, $5) as r`, [shop, product, method, price, founding]);
const customer = () => svc(`select public.billing_bind_customer($1, $2) as r`, [shop, `cus_${shop}`]);
const orderEvent = (order: string, amount: number, at: string, state = 'paid') =>
  svc(`select public.billing_order_event($1, $2, $3, $4, $5, $6) as r`, [`evt_${++seq}`, order, `cus_${shop}`, amount, state, at]);
/** Buys by bank (or a one-time card payment) and pays. */
async function pay(product: string, at = now().toISOString()) {
  await customer();
  const b = await begin(product, product === 'event' ? 'card' : 'bank');
  expect(b.status).toBe('ok');
  expect(b.mode).toBe('payment');
  expect(await orderEvent(b.order_id, b.amount_sen, at)).toBe('applied');
  return b as { order_id: string; amount_sen: number; op_id: string };
}
/** A card subscription: the checkout, then its paid invoice. */
async function card(product: string, sub = `sub_${product}_${shop}`, at = now().toISOString(), ends = ahead(365)) {
  await customer();
  const b = await begin(product, 'card');
  expect(b).toMatchObject({ status: 'ok', mode: 'subscription' });
  const apply = (kind: string, patch: object, created = at) =>
    svc(`select public.billing_apply_event($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) as r`,
      [kind, `evt_${++seq}`, kind === 'invoice' ? null : shop, `cus_${shop}`, sub, created, b.op_id, `price_${product}`, JSON.stringify(patch)]);
  await apply('checkout', { family: CATALOG[product as 'pro'].family, plan_status: 'active' });
  const invoice = (id: string, plan: string, until: string, amount: number, created = at) =>
    apply('invoice', { family: CATALOG[plan as 'pro'].family, plan, plan_status: 'active', current_period_end: until, invoice_id: id, amount }, created);
  await invoice(`in_${sub}`, product, ends, CATALOG[product as 'pro'].amountSen);
  return { sub, apply, invoice };
}

const device = async (deviceId: string, role = 'device') => {
  const user = (await one<{ id: string }>(`insert into auth.users (id, email) values (gen_random_uuid(), $1 || '@t.local') returning id`, [`${deviceId}-${++seq}`])).id;
  // As the pairing function inserts it.
  await db.exec('set role service_role');
  try {
    await db.query(`insert into app_users (shop_id, user_id, role, device_id) values ($1, $2, $3, $4)`, [shop, user, role, deviceId]);
  } finally {
    await db.exec('reset role');
  }
  return user;
};


const grow = async () => {
  for (const d of ['A', 'B', 'C', 'D', 'E', 'F']) await device(d);
};
const edition = (e: string) => db.query(`update settings set edition = $1 where shop_id = $2`, [e, shop]);
const addOutlet = (n: string) => rpc('bo_save_outlet', { name: n, code: n.toUpperCase().slice(0, 3) });
const renewals = () => svc(`select public.billing_renewals_due() as r`);
const sent = (order: string, inv = 'in_r') => svc(`select to_jsonb(public.billing_invoice_sent($1, $2, 'https://invoice.stripe.com/i/x')) as r`, [order, inv]);
const setNext = (product: string | null, family = 'hosting') => svc(`select to_jsonb(public.billing_set_next($1, $2, $3)) as r`, [shop, family, product]);
const todos = () => svc(`select public.billing_todos() as r`) as Promise<Array<Record<string, any>>>;
const shift = (days: number) =>
  db.query(`update billing_orders set paid_at = paid_at - make_interval(days => $2), upgrade_until = upgrade_until - make_interval(days => $2) where shop_id = $1`, [shop, days]);
const project = () => db.query(`select app.billing_project($1)`, [shop]);
const segments = () =>
  q<{ product: string; days: number }>(`select product, round(extract(epoch from ends - starts) / 86400)::int as days from app.billing_segments($1, 'hosting') order by starts`, [shop]);
/** Events about one subscription that came out of the checkout `op`. */
const events = (sub: string, op: string, price = 'price_starter') => (kind: string, patch: object, at = now().toISOString()) =>
  svc(`select public.billing_apply_event($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) as r`,
    [kind, `evt_${++seq}`, kind === 'invoice' ? null : shop, `cus_${shop}`, sub, at, op, price, JSON.stringify(patch)]);
const paidInvoice = (id: string, plan: string, from: string, until: string, amount: number) =>
  ({ family: 'hosting', plan, plan_status: 'active', period_start: from, current_period_end: until, invoice_id: id, amount });
const reverse = (order: string, kind: string, amount: number, ends: boolean, at: string, paid: number) =>
  svc(`select public.billing_apply_reversal($1, $2, $3, null, null, null, $4, $5, $6, $7, $8, $9) as r`,
    [`evt_${++seq}`, kind, `cus_${shop}`, `ch_${order}`, amount, ends, order, at, paid]);

describe('Event passes', () => {
  it('B1: at most 90 days ahead, and unused time becomes plan time by its value, not day for day', async () => {
    await edition('event');
    for (let i = 0; i < 3; i++) await pay('event');
    expect((await begin('event', 'card')).status).toBe('too_far_ahead');
    await pay('pro');
    // A year of Pro and RM60 of Pro: 365 + 60 / 708 * 365.
    expect(daysUntil((await planRow()).ends)).toBe(Math.round(365 + (6000 / 70800) * 365));
    expect(await planNow()).toBe('pro');
  });

  it('B14: by card the same value is credited, and the next card year follows it', async () => {
    await edition('event');
    for (let i = 0; i < 3; i++) await pay('event');
    const c = await card('starter');
    const days = Math.round(365 + (6000 / 34800) * 365);
    expect(daysUntil((await planRow()).ends)).toBe(days);
    // Stripe charges again a year after the first charge: nothing already paid for is overlapped.
    await c.invoice('in_next', 'starter', ahead(730), 34_800, ahead(365));
    expect(daysUntil((await planRow()).ends)).toBeGreaterThanOrEqual(days + 364);
  });

  it('a pass paid through an older page while a year runs goes into the year by value', async () => {
    await edition('event');
    await customer();
    const old = await begin('event', 'card');
    await db.query(`delete from billing_checkout_ops`);
    await pay('pro');
    await orderEvent(old.order_id, old.amount_sen, now().toISOString());
    expect(daysUntil((await planRow()).ends)).toBe(Math.round(365 + (2000 / 70800) * 365));
    expect(await planNow()).toBe('pro');
  });

  it('B7: the fit is checked for the pass; a pass paid by a full shop counts and gives only the Event version', async () => {
    await edition('event');
    await addOutlet('Two');
    await expect(begin('event', 'card')).rejects.toThrow(/Event pass allows 1 outlet/);
    await db.query(`update outlets set active = false where shop_id = $1 and name = 'Two'`, [shop]);
    await customer();
    const b = await begin('event', 'card');
    await edition('full'); // switched back while the payment page was open
    await orderEvent(b.order_id, b.amount_sen, now().toISOString());
    expect(await planNow()).toBe('event');
    expect(await one(`select edition from settings where shop_id = $1`, [shop])).toEqual({ edition: 'event' });
    await expect(as(db, owner, (tx) => tx.query(`update settings set edition = 'full' where shop_id = $1`, [shop]))).rejects.toThrow(/Event version/);
    // Deleting the settings and making them again does not get round it.
    await as(db, owner, (tx) => tx.query(`delete from settings where shop_id = $1`, [shop]));
    await as(db, owner, (tx) => tx.query(`insert into settings (id, shop_id, business_name, order_types, edition) values ('settings', $1, 'K', '{takeaway}', 'full')`, [shop]));
    expect((await q(`select edition from settings where shop_id = $1`, [shop])).every((x: any) => x.edition === 'event')).toBe(true);
    expect(await canSync()).toBe(true);
  });
});

describe('B7: limits while a smaller plan is bought, and after', () => {
  it('holds the smaller limits from the moment the payment page is open', async () => {
    await customer();
    const b = await begin('starter', 'bank');
    await device('A');
    await device('B');
    await expect(device('C')).rejects.toThrow(/allows 2 devices/);
    await expect(addOutlet('Two')).rejects.toThrow(/allows 1 outlet/);
    await orderEvent(b.order_id, b.amount_sen, now().toISOString());
    expect((await rpc('bo_billing_status')).over).toBeNull();
  });

  it('a payment from an older page counts; the shop keeps what it has and is told what to switch off', async () => {
    await customer();
    const b = await begin('starter', 'bank');
    await db.query(`delete from billing_checkout_ops`);
    await grow();
    await addOutlet('Two');
    await orderEvent(b.order_id, b.amount_sen, now().toISOString());
    expect(await planNow()).toBe('starter');
    expect((await rpc('bo_billing_status')).over).toEqual({ outlets: 1, devices: 4, qr: false, kitchen: false, fullVersion: false });
    expect((await one(`select * from app.plan_usage($1)`, [shop]))).toMatchObject({ outlets: 2, devices: 6 });
    expect(await canSync()).toBe(true);
    await expect(device('G')).rejects.toThrow(/allows 2 devices/);
  });

  it('a paid later Starter year keeps the Starter limits after "Keep Pro", which can be paid up to Pro', async () => {
    await pay('pro', ago(345));
    await setNext('starter');
    const due = await renewals();
    await orderEvent(due[0].orderId, 34_800, now().toISOString());
    await setNext(null);
    await device('A');
    await device('B');
    await expect(device('C')).rejects.toThrow(/allows 2 devices/);
    expect(await rpc('bo_billing_status')).toMatchObject({ laterPlan: 'starter' });
    const up = await pay('pro');
    expect(up.amount_sen).toBe(36_000); // the difference for the whole later year; the running one is Pro already
    expect((await segments()).map((s) => s.product)).toEqual(['pro', 'pro']);
    await device('C');
  });
});

describe('refunds', () => {
  it('B3: a failed partial refund does not cancel a full one, in any order', async () => {
    const t = (n: number) => ago(1 - n / 100);
    const steps = [
      (o: string) => reverse(o, 'refund', 1000, false, t(1), 70_800),
      (o: string) => reverse(o, 'refund_failed', 1000, false, t(2), 70_800),
      (o: string) => reverse(o, 'refund', 70_800, true, t(3), 70_800),
    ];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]]) {
      await db.query(`delete from billing_reversals`);
      await db.query(`delete from billing_orders`);
      await db.query(`delete from billing_checkout_ops`);
      const b = await pay('pro', ago(2));
      for (const i of order) await steps[i]!(b.order_id);
      expect(await canSync(), String(order)).toBe(false);
    }
  });

  it('B3: two partial refunds that together reach the price take the payment back; one that fails gives it back', async () => {
    const b = await pay('pro', ago(2));
    await reverse(b.order_id, 'refund', 30_000, false, ago(0.5), 70_800);
    expect(await canSync()).toBe(true);
    await reverse(b.order_id, 'refund', 70_800, false, ago(0.4), 70_800);
    expect(await canSync()).toBe(false);
    await reverse(b.order_id, 'refund_failed', 40_800, false, ago(0.3), 70_800);
    expect(await canSync()).toBe(true);
  });
});

describe('one way to pay', () => {
  it('B4: a payment through an older card page is bound and counts; a second subscription is stopped and told', async () => {
    await customer();
    const first = await begin('starter', 'card');
    await db.query(`update billing_checkout_ops set created_at = now() - interval '23 hours 30 minutes'`);
    const second = await begin('starter', 'card');
    expect(second.op_id).not.toBe(first.op_id);
    const a = events('sub_old', first.op_id);
    expect(await a('checkout', { family: 'hosting', plan_status: 'active' })).toBe('applied');
    await a('invoice', paidInvoice('in_old', 'starter', now().toISOString(), ahead(365), 34_800));
    expect(await planNow()).toBe('starter');
    const b = events('sub_new', second.op_id);
    await b('checkout', { family: 'hosting', plan_status: 'active' });
    await b('invoice', paidInvoice('in_new', 'starter', now().toISOString(), ahead(365), 34_800));
    expect(daysUntil((await planRow()).ends)).toBe(730);
    expect(await todos()).toEqual([{ kind: 'stop', id: 'sub_new' }]);
    expect((await rpc('bo_billing_status')).secondSubscription).toBe(true);
    await svc(`select to_jsonb(public.billing_todo_done('stop', 'sub_new')) as r`);
    expect(await todos()).toEqual([]);
  });

  it('B5: starting a card withdraws the waiting invoice; both paid, both count', async () => {
    await pay('starter', ago(340));
    const due = await renewals();
    await sent(due[0].orderId);
    const b = await begin('starter', 'card');
    expect(await renewals()).toEqual([]); // none while the card page is open
    const ev = events('sub_1', b.op_id);
    await ev('checkout', { family: 'hosting', plan_status: 'active' });
    expect(await todos()).toEqual([{ kind: 'void', id: due[0].orderId, invoiceId: 'in_r' }]);
    // The invoice was paid all the same: the card's first charge moves, and its year follows.
    await orderEvent(due[0].orderId, 34_800, now().toISOString());
    expect((await todos()).map((t) => t.kind)).toEqual(['trial']);
    const end = new Date(b.trial_end).getTime();
    await ev('invoice', paidInvoice('in_c', 'starter', b.trial_end, new Date(end + 365 * DAY).toISOString(), 34_800), b.trial_end);
    expect(daysUntil((await planRow()).ends)).toBe(25 + 730);
  });

  it('B5: no bank payment is offered beside a card that renews', async () => {
    await card('starter');
    expect((await begin('starter', 'bank')).status).toBe('already_subscribed');
  });

  it('B9: an upgrade during a card trial is its own payment, and the card renews at the new price', async () => {
    await pay('starter', ago(100));
    const b = await begin('starter', 'card');
    const ev = events('sub_t', b.op_id);
    await ev('checkout', { family: 'hosting', plan_status: 'active' });
    await ev('invoice', paidInvoice('in_zero', 'starter', now().toISOString(), b.trial_end, 0));
    const up = await begin('pro', 'card');
    expect(up).toMatchObject({ status: 'ok', mode: 'payment' });
    expect(up.amount_sen).toBeGreaterThan(20_000);
    expect(await planNow()).toBe('starter');
    await orderEvent(up.order_id, up.amount_sen, now().toISOString());
    expect(await planNow()).toBe('pro');
    expect(await todos()).toContainEqual({ kind: 'price', id: 'sub_t', product: 'pro', founding: false });
  });

  it('B10: a failed card can be replaced by bank (stopped at once), and an ending one too, with an invoice sent', async () => {
    const c = await card('starter', 'sub_x', ago(368), ago(3));
    await c.apply('invoice', { family: 'hosting', plan_status: 'past_due' }, ago(3));
    // By card as well (R2): the failed card is stopped first.
    expect(await begin('starter', 'card')).toMatchObject({ status: 'ok', mode: 'subscription', cancel: { subscription_id: 'sub_x', now: true } });
    await svc('select to_jsonb(public.billing_drop_checkouts($1)) as r', [shop]);
    expect(await begin('starter', 'bank')).toMatchObject({ status: 'ok', mode: 'payment', cancel: { subscription_id: 'sub_x', now: true } });
    await svc(`select to_jsonb(public.billing_subscription_stopped('sub_x')) as r`);
    expect((await planRow()).status).toBe('canceled');
  });

  it('B10: the daily run sends an invoice when the card subscription is ending', async () => {
    const c = await card('starter', 'sub_x', ago(350), ahead(15));
    await c.apply('subscription', { family: 'hosting', plan_status: 'active', cancel_at_period_end: true });
    expect(await renewals()).toHaveLength(1);
    expect(await begin('starter', 'bank')).toMatchObject({ status: 'ok', mode: 'payment', cancel: { now: false } });
  });
});

describe('renewal invoices', () => {
  it('B6: after an invoice is withdrawn another is sent, also after opening a page, a downgrade or "Keep my shop"', async () => {
    await pay('starter', ago(345));
    let due = await renewals();
    await sent(due[0].orderId, 'in_1');
    const page = await begin('starter', 'bank');
    expect(page.void_invoices).toEqual(['in_1']);
    await orderEvent(page.order_id, 0, now().toISOString(), 'closed'); // the page was left
    due = await renewals();
    expect(due).toHaveLength(1);
    await sent(due[0].orderId, 'in_2');
    await rpc('bo_request_shop_deletion', 'Yearly shop');
    await rpc('bo_cancel_shop_deletion');
    expect(await renewals()).toHaveLength(1);
  });

  it('B6: after choosing the downgrade there is a Starter invoice and a way to pay', async () => {
    await pay('pro', ago(345));
    const due = await renewals();
    await sent(due[0].orderId);
    expect((await begin('starter', 'bank')).status).toBe('downgrade');
    await setNext('starter');
    expect(await renewals()).toMatchObject([{ product: 'starter', amountSen: 34_800 }]);
    expect(await begin('starter', 'bank')).toMatchObject({ status: 'ok', mode: 'payment', amount_sen: 34_800 });
  });

  it('B11: no invoice for a year already paid', async () => {
    await pay('starter', ago(345));
    const first = await renewals(); // could not be sent
    await pay('starter');
    expect(await renewals()).toEqual([]);
    expect(await svc(`select public.billing_renewal_needed($1) as r`, [first[0].orderId])).toBe(false);
  });
});

describe('B8: one family does not change the other', () => {
  it('a bookkeeping upgrade keeps the hosting downgrade', async () => {
    await pay('pro', ago(200));
    await pay('books', ago(200));
    await setNext('starter');
    await pay('books_plus');
    expect((await planRow()).next_plan).toBe('starter');
  });
});

describe('B15, B16: the status says what is true', () => {
  it('a paid bank year with a card set up and cancelled is Active, and Cancelled once it is over', async () => {
    await pay('starter', ago(10));
    const b = await begin('starter', 'card');
    const ev = events('sub_t', b.op_id);
    await ev('checkout', { family: 'hosting', plan_status: 'active' });
    await ev('subscription', { family: 'hosting', plan_status: 'canceled' });
    expect((await planRow()).status).toBe('active');
    await shift(400);
    await renewals();
    expect((await planRow()).status).toBe('canceled');
  });

  it('the daily run leaves a closed shop as closing left it', async () => {
    await pay('pro');
    await pay('books');
    await db.query(`insert into app.shop_deletions (shop_id, requested_by, purge_after) values ($1, $2, now() - interval '1 day')`, [shop, owner]);
    await svc(`select public.close_shop($1) as r`, [shop]);
    const before = await planRow();
    await renewals();
    await project();
    expect(await planRow()).toEqual(before);
    expect(before.status).toBe('canceled');
  });
});

const failed = { family: 'hosting', plan_status: 'past_due' };
const refund = (order: string, amount: number, at = now().toISOString()) => reverse(order, 'refund', amount, true, at, amount);

describe('replacing a failed card', () => {
  it('R2: an Event pass bought instead of a failed Starter card stops that card, as a bank payment does', async () => {
    const c = await card('starter', 'sub_x', ago(375), ago(10));
    await c.apply('invoice', failed, ago(10));
    await edition('event');
    const b = await begin('event', 'card'); // the only button the screen has for the pass
    expect(b.status).toBe('ok');
    expect(b.cancel).toEqual({ subscription_id: 'sub_x', now: true, known: ['in_sub_x'] });
  });
});

describe('prices change later', () => {
  const raise = () => db.query(`update app.billing_products set amount_sen = case product when 'pro' then 118800 else amount_sen end where product = 'pro'`);
  const back = () => db.query(`update app.billing_products set amount_sen = 70800 where product = 'pro'`);
  it('R3: an upgrade already paid keeps the time it bought when the list price goes up', async () => {
    await pay('starter');
    await pay('pro');
    const real = async () => (await segments()).filter((s) => s.days > 0);
    expect(await real()).toEqual([{ product: 'pro', days: 365 }]);
    try {
      await raise();
      expect(await real()).toEqual([{ product: 'pro', days: 365 }]);
    } finally { await back(); }
  });
  it('R3: a founding shop that pays the founding difference gets Pro for the whole of its year', async () => {
    await db.query(`update app.deployment_config set launch_date = current_date - 30`);
    await pay('starter');
    try {
      await raise();
      const up = await pay('pro');
      expect(up.amount_sen).toBeGreaterThan(35_900);
      expect(up.amount_sen).toBeLessThanOrEqual(36_100);
      expect((await segments()).filter((s) => s.days > 0)).toEqual([{ product: 'pro', days: 365 }]);
    } finally { await back(); }
  });
});

describe('money given back beside a card', () => {
  /** A bank year, a card set up to follow it, and the renewal invoice paid all the same. */
  async function both() {
    await pay('starter', ago(340));
    const due = await renewals();
    await sent(due[0].orderId);
    const b = await begin('starter', 'card');
    const ev = events('sub_1', b.op_id);
    await ev('checkout', { family: 'hosting', plan_status: 'active' });
    await orderEvent(due[0].orderId, 34_800, now().toISOString());
    return { order: due[0].orderId as string, trialEnd: b.trial_end as string };
  }
  it('R4: when that second bank year is refunded, the card is charged at the end of what is still paid', async () => {
    const { order, trialEnd } = await both();
    for (const t of await todos()) await svc(`select to_jsonb(public.billing_todo_done($1, $2)) as r`, [t.kind, t.id]); // moved a year on at Stripe
    await refund(order, 34_800);
    expect(daysUntil((await planRow()).ends)).toBe(25);
    const t = (await todos()).find((x) => x.kind === 'trial');
    expect(t, 'the first charge stays a year too late').toBeTruthy();
    expect(Math.abs(new Date(t!.until).getTime() - new Date(trialEnd).getTime())).toBeLessThan(DAY);
  });
  it('R4: and once that time is over the shop still has some way to pay', async () => {
    const { order } = await both();
    await refund(order, 34_800);
    await shift(40); // 15 days after the end
    await project();
    expect(await canSync()).toBe(false);
    const ways = [(await begin('starter', 'bank')).status, (await begin('starter', 'card')).status];
    expect(ways).toContain('ok');
  });
  it('R5: an upgrade refunded in full does not leave the card renewing at the Pro price', async () => {
    await pay('starter', ago(100));
    const b = await begin('starter', 'card');
    await events('sub_t', b.op_id)('checkout', { family: 'hosting', plan_status: 'active' });
    const up = await begin('pro', 'card');
    await orderEvent(up.order_id, up.amount_sen, now().toISOString());
    expect(await todos()).toContainEqual({ kind: 'price', id: 'sub_t', product: 'pro', founding: false });
    await refund(up.order_id, up.amount_sen);
    expect(await planNow()).toBe('starter');
    expect((await todos()).filter((t) => t.kind === 'price' && t.product === 'pro')).toEqual([]);
  });
});

describe('work still owed to Stripe', () => {
  it('R6: a downgrade chosen after an upgrade is not undone by an older "renew at Pro" that is retried', async () => {
    await pay('starter', ago(100));
    const b = await begin('starter', 'card');
    await events('sub_t', b.op_id)('checkout', { family: 'hosting', plan_status: 'active' });
    const up = await begin('pro', 'card');
    await orderEvent(up.order_id, up.amount_sen, now().toISOString()); // Stripe was down: the price is still to be changed
    expect((await begin('starter', 'card')).status).toBe('downgrade');
    await setNext('starter');
    expect((await todos()).filter((t) => t.kind === 'price')).toEqual([]);
  });
  it('R7: the card waits for a bank year also when that payment is reported before the card checkout', async () => {
    await pay('starter', ago(340));
    const due = await renewals();
    await sent(due[0].orderId);
    const b = await begin('starter', 'card');
    // The invoice is being paid while the card page is filled in; its event comes first.
    await orderEvent(due[0].orderId, 34_800, now().toISOString());
    await events('sub_1', b.op_id)('checkout', { family: 'hosting', plan_status: 'active' });
    expect(daysUntil((await planRow()).ends)).toBe(390);
    expect((await todos()).map((t) => t.kind)).toContain('trial');
  });
});

describe('variants that should hold', () => {
  it('B1/B3: an Event pass or the year refunded after conversion leaves only what was paid for', async () => {
    await edition('event');
    const e1 = await pay('event'); await pay('event');
    const p = await pay('pro');
    await refund(e1.order_id, 2000);
    expect(daysUntil((await planRow()).ends)).toBe(Math.round(365 + (2000 / 70800) * 365));
    await refund(p.order_id, 70_800);
    expect(await planNow()).toBe('event');
    expect(daysUntil((await planRow()).ends)).toBe(30);
  });
  it('B3: the year refunded after an upgrade leaves the value of the upgrade, not a year', async () => {
    const s = await pay('starter');
    const u = await pay('pro');
    await refund(s.order_id, 34_800);
    expect(daysUntil((await planRow()).ends)).toBe(Math.round((u.amount_sen / 70800) * 365));
    await refund(u.order_id, u.amount_sen);
    expect(await canSync()).toBe(false);
  });
  it('B3: a lost dispute ends the time, also when it is reported before the payment, and twice', async () => {
    await customer();
    const b = await begin('starter', 'bank');
    await reverse(b.order_id, 'dispute', 34_800, true, now().toISOString(), 34_800);
    await orderEvent(b.order_id, 34_800, ago(1));
    await reverse(b.order_id, 'dispute', 34_800, true, now().toISOString(), 34_800);
    expect((await segments())).toEqual([]);
  });
  it('B8: a bookkeeping upgrade leaves the hosting downgrade', async () => {
    await pay('pro', ago(340));
    await pay('books');
    await setNext('starter');
    await pay('books_plus');
    expect((await planRow()).next_plan).toBe('starter');
    expect((await renewals())[0]).toMatchObject({ product: 'starter', amountSen: 34_800 });
  });
  it('B11: a payment for the same year through another page takes the unsent invoice off the list', async () => {
    await pay('starter', ago(345));
    expect(await renewals()).toHaveLength(1);
    await pay('starter');
    expect(await renewals()).toEqual([]);
  });
  it('B16: a bank year stays active when the card beside it fails or is cancelled', async () => {
    await pay('starter', ago(100));
    const b = await begin('starter', 'card');
    const ev = events('sub_t', b.op_id);
    await ev('checkout', { family: 'hosting', plan_status: 'active' });
    await ev('subscription', failed);
    expect((await planRow()).status).toBe('active');
    await ev('subscription', { family: 'hosting', plan_status: 'canceled' });
    expect((await planRow()).status).toBe('active');
  });
  it('B15: late events and the daily run leave a closed shop as it was', async () => {
    const c = await card('pro', 'sub_x', ago(10), ahead(355));
    await db.query(`insert into app.shop_deletions (shop_id, requested_by, purge_after) values ($1, $2, now() - interval '1 day')`, [shop, owner]);
    await svc(`select public.close_shop($1) as r`, [shop]);
    const left = await planRow();
    await renewals();
    await c.invoice('in_late', 'pro', ahead(720), 70_800);
    await c.apply('subscription', { family: 'hosting', plan_status: 'canceled' });
    expect(await planRow()).toEqual(left);
    expect(await canSync()).toBe(false);
  });
  it('a manager, a tablet and another shop\'s owner get nothing from Billing', async () => {
    const manager = await addUser(db, 'owner', 'M1', shop);
    await db.query(`update shop_members set role = 'manager' where user_id = $1`, [manager]);
    const tablet = await device('T1');
    for (const u of [manager, tablet]) await expect(rpc('bo_billing_status', undefined, u)).rejects.toThrow(/rejected/);
    const other = await addShop(db, 'Second');
    const b2 = await addUser(db, 'owner', 'B2', other);
    await pay('pro');
    expect((await rpc('bo_billing_status', undefined, b2)).plan).toBe('trial');
    await expect(as(db, owner, (tx) => tx.query(`select public.billing_todos()`))).rejects.toThrow(/permission denied/);
  });
});

it('closing cannot fail on a unique value it writes itself (a person already called "Former staff 2")', async () => {
  await db.query(`insert into staff (id, shop_id, name, role, pin) values ('a', $1, 'Aina', 'staff', '{}'), ('b', $1, 'Former staff 1', 'staff', '{}')`, [shop]);
  await db.query(`insert into app.shop_deletions (shop_id, requested_by, purge_after) values ($1, $2, now() - interval '1 day')`, [shop, owner]);
  await svc(`select public.close_shop($1) as r`, [shop]);
  expect((await q(`select name from staff where shop_id = $1 order by id`, [shop])).map((x: any) => x.name)).toEqual(['Former staff 1', 'Former staff 2']);
});

describe('the prices a payment was sold at', () => {
  const list = (starter: number, pro: number) =>
    db.query(`update app.billing_products set amount_sen = case product when 'starter' then $1 when 'pro' then $2 else amount_sen end`, [starter, pro]);
  it('R3: a card upgrade is worked out from the prices on its own invoice, also after prices changed', async () => {
    const until = ahead(265);
    const c = await card('starter', 'sub_up', ago(100), until);
    try {
      await list(50_000, 118_800);
      await c.apply('invoice', { ...paidInvoice('in_diff', 'pro', ago(0), until, Math.round((36_000 * 265) / 365)), list: 70_800, from: 34_800 }, now().toISOString());
      expect(await segments()).toEqual([{ product: 'starter', days: 100 }, { product: 'pro', days: 265 }]);
    } finally { await list(34_800, 70_800); }
  });
  it('every order and invoice keeps them', async () => {
    await pay('starter');
    await pay('pro');
    expect(await q('select product, list_sen::int as list, from_sen::int as "from" from billing_orders order by created_at'))
      .toEqual([{ product: 'starter', list: 34_800, from: null }, { product: 'pro', list: 70_800, from: 34_800 }]);
  });
});

describe('the page and a payment page left open', () => {
  it('R1: the status says why a card is not charging', async () => {
    const c = await card('starter', 'sub_c', ago(10), ahead(355));
    const problem = async () => (await rpc('bo_billing_status')).cardProblem;
    expect(await problem()).toBeNull();
    await c.apply('subscription', { family: 'hosting', cancel_at_period_end: true }, ago(5));
    expect(await problem()).toBe('ending');
    await c.apply('invoice', failed, ago(3));
    expect(await problem()).toBe('failed');
  });
  it('R4: a card that pays for nothing after a refund is said to be stopped, and is replaced by any payment', async () => {
    const s = await pay('starter', ago(10));
    const b = await begin('starter', 'card');
    await events('sub_w', b.op_id)('checkout', { family: 'hosting', plan_status: 'active' });
    await refund(s.order_id, 34_800);
    expect((await rpc('bo_billing_status')).cardProblem).toBe('stopped');
    expect((await begin('starter', 'card')).cancel).toEqual({ subscription_id: 'sub_w', now: true });
  });
  it('R8: the refusal says why, and dropping the page lifts the limit', async () => {
    await customer();
    const b = await begin('starter', 'card');
    await device('A');
    await device('B');
    await expect(device('C')).rejects.toThrow(/payment page for a smaller plan is unfinished/);
    expect((await rpc('bo_billing_status')).openPayment).toBe(true);
    await svc('select to_jsonb(public.billing_drop_checkouts($1)) as r', [shop]);
    expect((await rpc('bo_billing_status')).openPayment).toBe(false);
    await device('C');
    expect(b.status).toBe('ok');
    await expect(as(db, owner, (tx) => tx.query('select public.billing_drop_checkouts($1)', [shop]))).rejects.toThrow(/permission denied/);
  });
});

const HOUR = 3_600_000;
const doTodos = async () => {
  for (const t of await todos()) await svc(`select to_jsonb(public.billing_todo_done($1, $2)) as r`, [t.kind, t.id]);
};
/** A card set up to follow time paid by bank, its first charge already moved there at Stripe. */
async function waitingCard(sub = 'sub_1') {
  const b = await begin('starter', 'card');
  expect(b.status).toBe('ok');
  await events(sub, b.op_id)('checkout', { family: 'hosting', plan_status: 'active' });
  await doTodos();
}
/** No charge is named, and the card is stopped and said to be. */
async function stopped(sub = 'sub_1') {
  expect((await todos()).filter((t) => t.kind === 'trial')).toEqual([]);
  expect(await todos()).toContainEqual({ kind: 'stop', id: sub });
  expect((await rpc('bo_billing_status')).cardProblem).toBe('stopped');
  expect((await begin('starter', 'bank')).cancel).toMatchObject({ subscription_id: sub, now: true });
}

describe('F1: money given back never makes a card be charged', () => {
  it('second year refunded, the first one long over: the card is stopped, not charged within the hour', async () => {
    await pay('starter', ago(395));
    const second = await pay('starter', ago(40));
    expect(daysUntil((await planRow()).ends)).toBe(335);
    await waitingCard();
    await refund(second.order_id, 34_800);
    await stopped();
  });
  it('an Event pass of last year makes no difference', async () => {
    await edition('event');
    await pay('event', ago(300));
    const year = await pay('starter', ago(40));
    await waitingCard();
    await refund(year.order_id, 34_800);
    await stopped();
  });
  it('the only year refunded stops the card too', async () => {
    const y = await pay('starter', ago(40));
    await waitingCard();
    await refund(y.order_id, 34_800);
    await stopped();
  });
  it('a first charge still to be named is forgotten when nothing is left paid', async () => {
    const y = await pay('starter', ago(40));
    const b = await begin('starter', 'card');
    await events('sub_1', b.op_id)('checkout', { family: 'hosting', plan_status: 'active' });
    await refund(y.order_id, 34_800);
    await stopped();
  });
  it('a refund that then fails moves the card back to the end of the paid time, ahead', async () => {
    const y = await pay('starter', ago(40));
    await waitingCard();
    await refund(y.order_id, 34_800);
    await reverse(y.order_id, 'refund_failed', 34_800, false, ahead(1 / 24), 34_800);
    const t = (await todos()).find((x) => x.kind === 'trial');
    expect(new Date(t!.until).getTime() - Date.now()).toBeGreaterThan(300 * DAY);
    expect((await todos()).filter((x) => x.kind === 'stop')).toEqual([]);
  });
  it('a PARTIAL refund changes no charge date, also with a failed first card charge', async () => {
    const y = await pay('starter', ago(375));
    await customer();
    await db.query(`insert into billing_subscriptions (subscription_id, shop_id, customer_id, family, bound, status, status_at, plan)
      values ('sub_f', $1, $2, 'hosting', true, 'past_due', now() - interval '5 days', 'starter')`, [shop, `cus_${shop}`]);
    await reverse(y.order_id, 'refund', 1_000, false, now().toISOString(), 34_800);
    expect((await todos()).filter((x) => x.kind === 'trial' || x.kind === 'stop')).toEqual([]);
  });
});

describe('F2: a card that does not cover the shop never blocks another way to pay', () => {
  it('failed card, asked to leave (its invoice is withdrawn), stayed, and switched the card back on', async () => {
    const c = await card('starter', 'sub_x', ago(375), ago(10));
    await c.apply('invoice', { family: 'hosting', plan_status: 'past_due' }, ago(10));
    // Leaving: the unpaid invoice is withdrawn and the renewal stopped. With nothing owed, Stripe says active again.
    await c.apply('subscription', { family: 'hosting', plan_status: 'active', cancel_at_period_end: true }, ago(4));
    expect((await rpc('bo_billing_status')).cardProblem).toBe('stopped');
    await c.apply('subscription', { family: 'hosting', plan_status: 'active', cancel_at_period_end: false }, ago(3));
    expect(await canSync()).toBe(false);
    expect((await rpc('bo_billing_status')).cardProblem).toBe('stopped');
    for (const [product, method] of [['starter', 'bank'], ['pro', 'bank'], ['starter', 'card']] as const) {
      const b = await begin(product, method);
      expect(b.status, `${product} by ${method}`).toBe('ok');
      // Stripe is told which invoices are already counted here, so that a paid one does not keep the old card alive.
      expect(b.cancel).toEqual({ subscription_id: 'sub_x', now: true, known: ['in_sub_x'] });
      await svc('select to_jsonb(public.billing_drop_checkouts($1)) as r', [shop]);
    }
    await edition('event');
    expect((await begin('event', 'card')).status).toBe('ok');
  });
  it('a day is left for Stripe to take a renewal', async () => {
    await card('starter', 'sub_d', ago(365), new Date(Date.now() - HOUR).toISOString());
    expect((await rpc('bo_billing_status')).cardProblem).toBeNull();
    expect((await begin('starter', 'card')).status).toBe('already_subscribed');
  });
});

const refundInvoice = (id: string, sub: string, amount: number, ends: boolean, paid: number) =>
  svc(`select public.billing_apply_reversal($1, 'refund', $2, $3, $4, null, $5, $6, $7, null, $8, $9) as r`,
    [`evt_${++seq}`, `cus_${shop}`, sub, id, `ch_${id}`, amount, ends, now().toISOString(), paid]);
describe('round 3: what was checked and holds', () => {
  it('a payment page dropped at the moment it is paid still counts, by bank and by card', async () => {
    await customer();
    const b = await begin('starter', 'bank');
    await svc('select to_jsonb(public.billing_drop_checkouts($1)) as r', [shop]);
    expect(await orderEvent(b.order_id, b.amount_sen, now().toISOString())).toBe('applied');
    expect(daysUntil((await planRow()).ends)).toBe(365);
    const k = await begin('starter', 'card');
    await svc('select to_jsonb(public.billing_drop_checkouts($1)) as r', [shop]);
    expect(await events('sub_d', k.op_id)('checkout', { family: 'hosting', plan_status: 'active' })).toBe('applied');
  });
  it('dropping and opening the page again does not get a big shop a Starter price', async () => {
    await customer();
    await begin('starter', 'card');
    await svc('select to_jsonb(public.billing_drop_checkouts($1)) as r', [shop]);
    await device('A'); await device('B'); await device('C');
    await expect(begin('starter', 'card')).rejects.toThrow(/allows 1 outlet and 2 devices/);
  });
  it('a card upgrade given back puts the renewal price back to Starter, and a price rise changes neither', async () => {
    const end = ahead(265); // Stripe's own period end, the same on both invoices
    const c = await card('starter', 'sub_u', ago(100), end);
    await c.invoice('in_up', 'pro', end, 26_137, now().toISOString());
    expect(await planNow()).toBe('pro');
    await db.query(`update app.billing_products set amount_sen = 118800 where product = 'pro'`);
    try {
      expect(daysUntil((await planRow()).ends)).toBe(265);
      expect((await segments()).filter((s) => s.product === 'pro').map((s) => s.days)).toEqual([265]);
      await refundInvoice('in_up', 'sub_u', 26_137, true, 26_137);
    } finally { await db.query(`update app.billing_products set amount_sen = 70800 where product = 'pro'`); }
    expect(await planNow()).toBe('starter');
    expect(await todos()).toContainEqual({ kind: 'price', id: 'sub_u', product: 'starter', founding: false });
  });
  it('a card year given back in full can be replaced, and the old card is named to be stopped', async () => {
    await card('starter', 'sub_r', ago(30), ahead(335));
    await refundInvoice('in_sub_r', 'sub_r', 34_800, true, 34_800);
    expect((await begin('starter', 'bank')).cancel).toEqual({ subscription_id: 'sub_r', now: true, known: ['in_sub_r'] });
  });
  it('nobody signed in may call the new or changed billing functions', async () => {
    const open = await q(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where (n.nspname = 'public' and p.proname like 'billing\\_%' or n.nspname = 'app' and p.proname in ('card_problem','card_wait','renewal_product','billing_stamp_prices','billing_amount','billing_segments','billing_now'))
        and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute') or p.proconfig is null)`);
    expect(open).toEqual([]);
  });
});
