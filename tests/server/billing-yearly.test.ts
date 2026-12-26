// Hosted billing is yearly: Starter, Pro, the bookkeeping add-on and the Event pass. What is paid for follows from the
// payments alone, and the server holds each plan to its limits.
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

const QR = { enabled: true, auto_accept: false, max_lines: 5, max_qty: 10, max_pending: 3 };

describe('what is sold', () => {
  it('the database and the shared catalog hold the same prices', async () => {
    const rows = await q<{ product: string; family: string; amount_sen: string }>(`select product, family, amount_sen from app.billing_products`);
    expect(Object.fromEntries(rows.map((r) => [r.product, [r.family, Number(r.amount_sen)]]))).toEqual(
      Object.fromEntries(Object.entries(CATALOG).map(([k, v]) => [k, [v.family, v.amountSen]])),
    );
  });

  it('a yearly bank payment pays for one year, and paying twice for two', async () => {
    const first = await pay('starter');
    expect(await planRow()).toMatchObject({ plan: 'starter', status: 'active' });
    expect(daysUntil((await planRow()).ends)).toBe(365);
    // The same event again changes nothing.
    expect(await orderEvent(first.order_id, first.amount_sen, now().toISOString())).toBe('stale');
    expect(daysUntil((await planRow()).ends)).toBe(365);
    // A second year is offered only in the last 60 days; money that arrives all the same is added on.
    expect((await begin('starter')).status).toBe('already_paid');
    const again = (await one<{ id: string }>(
      `insert into billing_orders (shop_id, product, action, amount_sen) values ($1, 'starter', 'buy', 34800) returning id`, [shop])).id;
    await orderEvent(again, 34800, now().toISOString());
    expect(daysUntil((await planRow()).ends)).toBe(730);
  });

  it('a payment short of the price, or for another customer, is ignored; a payment days late counts from when it is made', async () => {
    await customer();
    const b = await begin('pro');
    expect(await orderEvent(b.order_id, b.amount_sen - 1, now().toISOString())).toBe('ignored');
    expect(await svc(`select public.billing_order_event('e_x', $1, 'cus_other', 99999999, 'paid', now()) as r`, [b.order_id])).toBe('ignored');
    expect(await planNow()).toBe('trial');
    // The link was offered days ago, and closed here meanwhile: the money still counts.
    expect(await orderEvent(b.order_id, 0, ago(2), 'closed')).toBe('applied');
    expect(await orderEvent(b.order_id, b.amount_sen, now().toISOString())).toBe('applied');
    expect(await planNow()).toBe('pro');
  });
});

describe('card subscriptions', () => {
  it('invoice before checkout, or after, ends the same', async () => {
    await customer();
    const b = await begin('pro', 'card');
    const call = (kind: string, patch: object) =>
      svc(`select public.billing_apply_event($1, $2, $3, $4, 'sub_1', now(), $5, 'price_pro', $6::jsonb) as r`,
        [kind, `evt_${++seq}`, kind === 'invoice' ? null : shop, `cus_${shop}`, b.op_id, JSON.stringify(patch)]);
    await call('invoice', { family: 'hosting', plan: 'pro', plan_status: 'active', current_period_end: ahead(365), invoice_id: 'in_1', amount: 70800 });
    expect(await planNow()).toBe('trial');
    await call('subscription', { family: 'hosting', plan_status: 'active' });
    expect(await planRow()).toMatchObject({ plan: 'pro', status: 'active' });
    expect(daysUntil((await planRow()).ends)).toBe(365);
  });

  it('paid by bank first: the card is first charged when that time ends', async () => {
    await pay('starter');
    await db.query(`update billing_orders set paid_at = now() - interval '320 days' where shop_id = $1`, [shop]);
    const b = await begin('starter', 'card');
    expect(b).toMatchObject({ status: 'ok', mode: 'subscription' });
    expect(daysUntil(new Date(b.trial_end))).toBe(45);
  });
});

describe('changing plan in the middle of a year', () => {
  it('an upgrade paid after the next year was bought covers only the time it was priced for', async () => {
    await pay('starter', ago(345));
    const up = await begin('pro');
    expect(up.amount_sen).toBeLessThan(3000); // 20 days of the difference
    // Meanwhile the renewal is paid, then the upgrade that was still open.
    await q(`insert into billing_orders (shop_id, product, action, amount_sen, for_end) values ($1, 'starter', 'buy', 34800, now())`, [shop]);
    const renewal = await one<{ id: string }>(`select id from billing_orders where for_end is not null`);
    expect(await orderEvent(renewal.id, 34800, ago(0.02))).toBe('applied');
    expect(await orderEvent(up.order_id, up.amount_sen, ago(0.01))).toBe('applied');
    expect(await planNow()).toBe('pro');
    const seg = await q<{ product: string }>(`select product from app.billing_segments($1, 'hosting') order by starts`, [shop]);
    expect(seg.map((x) => x.product)).toEqual(['starter', 'pro', 'starter']); // what was lived before the upgrade stays Starter
  });

  it('an upgrade costs the difference for the time that is left, and adds no time', async () => {
    await pay('starter');
    await db.query(`update billing_orders set paid_at = now() - interval '182.5 days' where shop_id = $1`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    const before = (await planRow()).ends.getTime();
    const b = await pay('pro');
    expect(b.amount_sen).toBeGreaterThanOrEqual(17_995);
    expect(b.amount_sen).toBeLessThanOrEqual(18_005); // (708 - 348) / 2
    expect(await planRow()).toMatchObject({ plan: 'pro' });
    expect((await planRow()).ends.getTime()).toBe(before);
  });

  it('on a card the change is made at Stripe, and counts when the difference is paid', async () => {
    const c = await card('starter');
    const b = await begin('pro', 'card');
    expect(b).toMatchObject({ status: 'upgrade_card', subscription_id: c.sub });
    expect(await planNow()).toBe('starter');
    await c.invoice('in_prorate', 'pro', (await planRow()).ends.toISOString(), 18_000, ahead(0));
    expect(await planNow()).toBe('pro');
  });

  it('a downgrade waits for the renewal, and is refused while the shop uses more than Starter allows', async () => {
    await pay('pro');
    await device('T1');
    await device('T2');
    await device('T3');
    await expect(begin('starter')).rejects.toThrow(/Starter allows 1 outlet and 2 devices, and this shop uses 1 and 3/);
    await db.query(`update app_users set revoked_at = now() where shop_id = $1 and device_id = 'T3'`, [shop]);
    expect((await begin('starter')).status).toBe('downgrade');
    await svc(`select to_jsonb(public.billing_set_next($1, 'hosting', 'starter')) as r`, [shop]);
    // Still Pro, but nothing may be added that Starter would not allow.
    expect(await planRow()).toMatchObject({ plan: 'pro', next_plan: 'starter' });
    await expect(device('T4')).rejects.toThrow(/allows 2 devices/);
    expect((await begin('pro')).status).toBe('keep');
    // The renewal invoice asks for Starter; once paid the next year is Starter.
    await db.query(`update billing_orders set paid_at = now() - interval '350 days' where shop_id = $1`, [shop]);
    const due = await svc(`select public.billing_renewals_due() as r`);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ product: 'starter', amountSen: 34_800, shopId: shop });
    // Listed again until the invoice is made, then not.
    expect(await svc(`select public.billing_renewals_due() as r`)).toHaveLength(1);
    await svc(`select to_jsonb(public.billing_invoice_sent($1, 'in_r', 'https://invoice.stripe.com/i/x')) as r`, [due[0].orderId]);
    expect(await svc(`select public.billing_renewals_due() as r`)).toEqual([]);
    expect((await rpc('bo_billing_status')).invoices).toMatchObject([{ product: 'starter', amountSen: 34_800 }]);
    await orderEvent(due[0].orderId, 34_800, now().toISOString());
    expect(await planNow()).toBe('pro'); // the paid Pro year is not over
    await db.query(`update billing_orders set paid_at = paid_at - interval '20 days' where shop_id = $1`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect(await planRow()).toMatchObject({ plan: 'starter', next_plan: null });
  });
});

describe('lapse, trial and refunds', () => {
  it('a year that ends leaves 7 days of grace, then read-only; nothing is removed', async () => {
    await pay('pro');
    await device('T1');
    await db.query(`update billing_orders set paid_at = now() - interval '371 days' where shop_id = $1`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect(await canSync()).toBe(true);
    await db.query(`update billing_orders set paid_at = now() - interval '373 days' where shop_id = $1`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect(await canSync()).toBe(false);
    expect((await one(`select count(*)::int as n from app_users where shop_id = $1`, [shop])).n).toBe(1);
    // Paying later starts the year from that day.
    await db.query(`delete from billing_checkout_ops`);
    await pay('pro');
    expect(await canSync()).toBe(true);
    expect(daysUntil((await planRow()).ends)).toBe(365);
  });

  it('the free trial has Pro limits and QR ordering; a shop may choose Starter only within its limits', async () => {
    for (const d of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']) await device(d);
    await expect(device('T7')).rejects.toThrow(/allows 6 devices/);
    await expect(begin('starter')).rejects.toThrow(/Starter allows/);
    await rpc('bo_qr_save_settings', QR);
  });

  it('refunding all of the only payment makes the shop read-only at once, whichever event comes first', async () => {
    const reverse = (order: string, id: string) =>
      svc(`select public.billing_apply_reversal($1, 'refund', $2, null, null, null, 'ch_1', 70800, true, $3) as r`, [id, `cus_${shop}`, order]);
    const b = await pay('pro');
    expect(await reverse(b.order_id, 'r1')).toBe('applied');
    expect(await reverse(b.order_id, 'r1')).toBe('stale');
    expect(await canSync()).toBe(false);
    // Refunded before the payment event arrives: the same.
    await db.query(`delete from billing_orders`);
    await db.query(`update shops set current_period_end = null, trial_ends_at = null, plan_status = 'trialing', plan = 'trial' where id = $1`, [shop]);
    await db.query(`delete from billing_checkout_ops`);
    const c = await begin('pro');
    await reverse(c.order_id, 'r2');
    await orderEvent(c.order_id, c.amount_sen, ago(1));
    expect(await canSync()).toBe(false);
  });
});

describe('a refund that fails', () => {
  it('gives the time back, whichever of the two events comes first', async () => {
    const reverse = (order: string, kind: string, ends: boolean, id: string) =>
      svc(`select public.billing_apply_reversal($1, $2, $3, null, null, null, 'ch_9', 70800, $4, $5) as r`, [id, kind, `cus_${shop}`, ends, order]);
    const b = await pay('pro');
    await reverse(b.order_id, 'refund', true, 'f1');
    expect(await canSync()).toBe(false);
    await reverse(b.order_id, 'refund_failed', false, 'f2');
    expect(await canSync()).toBe(true);
    // Refunded again after the failure, and this one goes through; if that one fails too, the time comes back.
    await reverse(b.order_id, 'refund', true, 'f3');
    expect(await canSync()).toBe(false);
    await reverse(b.order_id, 'refund_failed', false, 'f4');
    expect(await canSync()).toBe(true);
  });
});

it('only the owner sees the plan, the prices and the invoice links', async () => {
  const manager = await addUser(db, 'manager', 'B2', shop);
  await expect(rpc('bo_billing_status', undefined, manager)).rejects.toThrow();
  expect(await rpc('bo_billing_status')).toMatchObject({ plan: expect.any(String) });
});

describe('founding price', () => {
  it('a shop that first pays in the year after launch keeps its price for 2 years', async () => {
    await db.query(`update app.deployment_config set launch_date = current_date - 350`);
    await pay('starter');
    expect(daysUntil((await planRow()).founding_until)).toBe(730);
    await db.query(`update app.billing_products set amount_sen = 39900 where product = 'starter'`);
    try {
      await db.query(`update billing_orders set paid_at = paid_at - interval '340 days' where shop_id = $1`, [shop]);
      const due = await svc(`select public.billing_renewals_due() as r`);
      expect(due[0]).toMatchObject({ amountSen: 34_800 });
      const other = await addShop(db);
      expect(Number((await one(`select app.billing_amount($1, 'starter') as a`, [other])).a)).toBe(39_900);
    } finally {
      await db.query(`update app.billing_products set amount_sen = 34800 where product = 'starter'`);
    }
  });

  it('no launch date, or a payment a year or more after it, gives no founding price', async () => {
    await pay('starter');
    expect((await planRow()).founding_until).toBeNull();
    await db.query(`update app.deployment_config set launch_date = current_date - 400`);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect((await planRow()).founding_until).toBeNull();
  });

  it('a founding shop subscribes by card at the founding Stripe price', async () => {
    await db.query(`update shops set founding_until = now() + interval '1 year' where id = $1`, [shop]);
    await customer();
    expect(await begin('pro', 'card', 'price_new', 'price_old')).toMatchObject({ price: 'price_old' });
  });
});

describe('limits', () => {
  it('Starter: 1 outlet and 2 devices, no QR ordering, no kitchen screen, also for direct calls', async () => {
    await pay('starter');
    await device('T1');
    const second = await device('T2');
    await expect(device('T3')).rejects.toThrow(/allows 2 devices/);
    await expect(rpc('bo_save_outlet', { code: 'B2', name: 'Branch' })).rejects.toThrow(/allows 1 outlet/);
    await expect(rpc('bo_qr_save_settings', QR)).rejects.toThrow(/part of Pro/);
    await expect(as(db, owner, (tx) => tx.query(`select bo_provision_kitchen('k@test.local', 'K1')`))).rejects.toThrow();
    await expect(as(db, owner, (tx) => tx.query(`select bo_pair_start($1, 'T3', 'device')`, [shop]))).rejects.toThrow(/allows 2 devices/);
    // A device that is revoked frees its place; bringing it back needs one.
    await db.query(`update app_users set revoked_at = now() where user_id = $1`, [second]);
    await device('T3');
    await expect(as(db, owner, (tx) => tx.query(`update app_users set revoked_at = null where user_id = $1`, [second]))).rejects.toThrow();
    await expect(db.transaction(async (tx) => {
      await tx.exec('set local role service_role');
      await tx.query(`update app_users set revoked_at = null where user_id = $1`, [second]);
    })).rejects.toThrow(/allows 2 devices/);
  });

  it('Pro: 3 outlets, 6 devices, QR ordering', async () => {
    await pay('pro');
    await rpc('bo_save_outlet', { code: 'B2', name: 'Two' });
    await rpc('bo_save_outlet', { code: 'B3', name: 'Three' });
    await expect(rpc('bo_save_outlet', { code: 'B4', name: 'Four' })).rejects.toThrow(/allows 3 outlet/);
    await rpc('bo_qr_save_settings', QR);
    expect(await rpc('bo_billing_status')).toMatchObject({ plan: 'pro', maxOutlets: 3, maxDevices: 6, outlets: 3, devices: 0 });
  });

  it('a shop over the limit keeps everything it has and can add nothing', async () => {
    for (const d of ['T1', 'T2', 'T3']) await device(d);
    await pay('pro');
    await db.query(`update billing_orders set product = 'starter' where shop_id = $1`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect(await planNow()).toBe('starter');
    expect((await one(`select count(*)::int as n from app_users where shop_id = $1 and revoked_at is null`, [shop])).n).toBe(3);
    // A counted device still writes (its row may be touched), and the shop still syncs.
    await db.query(`update app_users set device_id = device_id where shop_id = $1`, [shop]);
    expect(await canSync()).toBe(true);
    await expect(device('T4')).rejects.toThrow(/allows 2 devices/);
  });

  it('self-hosted and Solo servers have no limits', async () => {
    await db.query(`update app.deployment_config set billing_mode = 'selfhost'`);
    for (let i = 1; i <= 8; i++) await device(`T${i}`);
    for (const c of ['B2', 'B3', 'B4', 'B5']) await rpc('bo_save_outlet', { code: c, name: c });
    await rpc('bo_qr_save_settings', QR);
  });
});

describe('the Event pass', () => {
  it('is for Event shops, adds 30 days each time, and leaves reading afterwards', async () => {
    await customer();
    expect((await begin('event', 'card')).status).toBe('need_event_shop');
    await db.query(`update settings set edition = 'event' where shop_id = $1`, [shop]);
    const b = await pay('event');
    expect(b.amount_sen).toBe(2_000);
    expect(daysUntil((await planRow()).ends)).toBe(30);
    await pay('event');
    expect(await planRow()).toMatchObject({ plan: 'event', status: 'active' });
    expect(daysUntil((await planRow()).ends)).toBe(60);
    await expect(rpc('bo_qr_save_settings', QR)).rejects.toThrow();
    // Nothing is renewed by itself.
    expect(await svc(`select public.billing_renewals_due() as r`)).toEqual([]);
    await db.query(`update billing_orders set paid_at = paid_at - interval '80 days' where shop_id = $1`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect(await canSync()).toBe(false);
    expect(await rpc('bo_billing_status')).toMatchObject({ plan: 'event' });
  });
});

describe('the bookkeeping add-on', () => {
  const books = async () => (await one<{ a: boolean }>(`select app.books_available($1) as a`, [shop])).a;
  const photos = async () => (await one<{ l: number | null }>(`select app.ap_photo_limit($1) as l`, [shop])).l;

  it('sits on top of Starter or Pro, with its photo limit, and ends without removing anything', async () => {
    await customer();
    expect((await begin('books')).status).toBe('need_hosting');
    await pay('starter');
    await pay('books');
    expect(await books()).toBe(true);
    expect(await photos()).toBe(1000);
    const up = await pay('books_plus');
    expect(up.amount_sen).toBeLessThanOrEqual(24_000);
    expect(await photos()).toBe(5000);
    await db.query(`update billing_orders set paid_at = paid_at - interval '380 days' where shop_id = $1 and product like 'books%'`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect(await books()).toBe(false);
    expect((await one(`select count(*)::int as n from app.books_entitlements where shop_id = $1`, [shop])).n).toBe(1);
  });

  it('a free trial of 14 days, once', async () => {
    expect((await rpc('bo_billing_status')).books).toMatchObject({ trialOpen: true, on: false });
    await rpc('bo_books_trial');
    expect(await books()).toBe(true);
    expect(await photos()).toBe(100);
    await expect(rpc('bo_books_trial')).rejects.toThrow(/not available|has been used/);
  });

  it('never overwrites what the operator switched on by hand', async () => {
    await db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [shop]);
    await pay('starter');
    await pay('books');
    await db.query(`update billing_orders set paid_at = paid_at - interval '380 days' where shop_id = $1`, [shop]);
    await db.query(`select app.billing_project($1)`, [shop]);
    expect(await books()).toBe(true);
  });
});
