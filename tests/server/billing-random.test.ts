// Many payments, refunds, failed refunds, disputes, upgrades, downgrades and Event passes, delivered shuffled and repeated:
// they always end in the same state, and the time the shop has is worth exactly the money it has paid.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addShop, bootServer } from './harness';

let db: PGlite;
beforeAll(async () => {
  db = await bootServer({ supabaseDefaults: true });
  await db.query(`update app.deployment_config set billing_mode = 'hosted', launch_date = null`);
}, 120_000);
afterAll(async () => {
  await db.close();
});

const DAY = 86_400_000;
const PRICE = { event: 2_000, starter: 34_800, pro: 70_800 } as const;
type Product = keyof typeof PRICE;
const q = async <T = any>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

/** A seeded generator, so a failure can be run again. */
function random(seed: number) {
  let s = seed;
  return () => ((s = (s * 48271) % 2147483647) / 2147483647);
}

interface Shop { id: string; cus: string; sub: string; n: number }
let shops = 0;
async function newShop(): Promise<Shop> {
  const n = ++shops;
  const id = await addShop(db, `Random ${n}`);
  await db.query(`update shops set stripe_customer_id = $2 where id = $1`, [id, `cus_r${n}`]);
  await db.query(`insert into billing_subscriptions (subscription_id, shop_id, customer_id, bound, family) values ($2, $1, $3, true, 'hosting')`, [id, `sub_r${n}`, `cus_r${n}`]);
  return { id, cus: `cus_r${n}`, sub: `sub_r${n}`, n };
}

/** One Stripe event, to be delivered to any copy of the shop. */
type Delivery = (shop: Shop) => Promise<unknown>;

/** Makes a history on a first shop (its events delivered in the order they happen) and returns the events. */
async function history(seed: number): Promise<{ first: Shop; orders: Delivery[]; events: Delivery[]; money: number }> {
  const rnd = random(seed);
  const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]!;
  const first = await newShop();
  const events: Delivery[] = [];
  const orders: Delivery[] = []; // the checkout makes an order before Stripe can say anything about it
  const paid: Array<{ key: string; order: boolean; amount: number; refunded: boolean; end?: string }> = [];
  let at = Date.now() - 600 * DAY;
  let k = 0;
  const iso = (t: number) => new Date(t).toISOString();
  const uid = new Map<string, string>(); // the same order, per shop
  const orderId = (shop: Shop, key: string) => {
    const name = `${shop.n}:${key}`;
    if (!uid.has(name)) uid.set(name, randomUUID());
    return uid.get(name)!;
  };
  const send = async (d: Delivery) => {
    events.push(d);
    await d(first);
  };
  const bank = async (product: Product, amount: number, action: 'buy' | 'upgrade' = 'buy', until: string | null = null) => {
    const key = `o${++k}`;
    const when = iso(at);
    const order: Delivery = (s) =>
      db.query(`insert into billing_orders (id, shop_id, product, action, amount_sen, upgrade_until) values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
        [orderId(s, key), s.id, product, action, amount, until]);
    orders.push(order);
    await order(first);
    const make: Delivery = async (s) => {
      const id = orderId(s, key);
      await db.query(`select public.billing_order_event($1, $2, $3, $4, 'paid', $5)`, [`e_${s.n}_${key}`, id, s.cus, amount, when]);
    };
    paid.push({ key, order: true, amount, refunded: false });
    await send(make);
  };
  const card = async (product: 'starter' | 'pro', amount: number, start: number, end: number) => {
    const key = `i${++k}`;
    const when = iso(at);
    const patch = { family: 'hosting', plan: product, plan_status: 'active', period_start: iso(start), current_period_end: iso(end), invoice_id: key, amount };
    paid.push({ key, order: false, amount, refunded: false, end: iso(end) });
    await send((s) => db.query(`select public.billing_apply_event('invoice', $1, null, $2, $3, $4, null, null, $5::jsonb)`,
      [`e_${s.n}_${key}`, s.cus, s.sub, when, JSON.stringify({ ...patch, invoice_id: `${key}_${s.n}` })]));
  };
  const reverse = (p: (typeof paid)[number], kind: string, amount: number, ends: boolean) => {
    const key = `r${++k}`;
    const when = iso(at + k); // Stripe's own time of the event
    return send((s) => db.query(`select public.billing_apply_reversal($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`, [
      `e_${s.n}_${key}`, kind, s.cus, p.order ? null : s.sub, p.order ? null : `${p.key}_${s.n}`, p.order ? null : p.end, `ch_${p.key}_${s.n}`,
      amount, ends, p.order ? orderId(s, p.key) : null, when, p.amount,
    ]));
  };

  await bank('starter', PRICE.starter);
  // The first payment is always a Starter year, never refunded, so there is always something left.
  paid[0]!.refunded = true;
  const steps = 6 + Math.floor(rnd() * 8);
  for (let i = 0; i < steps; i++) {
    at += (2 + Math.floor(rnd() * 60)) * DAY + i * 1000;
    const action = pick(['starter', 'pro', 'card', 'event', 'event', 'upgrade', 'cardUpgrade', 'refund', 'partial', 'failed', 'dispute']);
    if (action === 'starter' || action === 'pro') await bank(action, PRICE[action]);
    else if (action === 'event') await bank('event', PRICE.event);
    else if (action === 'card') {
      const product = pick(['starter', 'pro'] as const);
      await card(product, PRICE[product], at, at + 365 * DAY);
    } else if (action === 'upgrade') {
      const [u] = await q<{ a: string | null; until: Date | null }>(
        `select app.billing_upgrade_price($1, 'pro', $2) as a, (select max(ends) from app.billing_segments($1, 'hosting')) as until`, [first.id, iso(at)]);
      if (u!.a) await bank('pro', Number(u!.a), 'upgrade', u!.until!.toISOString());
    } else if (action === 'cardUpgrade') {
      const last = [...paid].reverse().find((p) => !p.order && p.amount === PRICE.starter && Date.parse(p.end!) > at + 30 * DAY);
      if (last) {
        const end = Date.parse(last.end!);
        await card('pro', Math.round(((PRICE.pro - PRICE.starter) * (end - at)) / (365 * DAY)), at, end);
      }
    } else {
      const open = paid.filter((p) => !p.refunded);
      if (open.length === 0) continue;
      const p = pick(open);
      const some = Math.max(1, Math.floor(p.amount / 3));
      if (action === 'refund') {
        await reverse(p, 'refund', p.amount, true);
        p.refunded = true;
      } else if (action === 'dispute') {
        await reverse(p, 'dispute', p.amount, true);
        p.refunded = true;
      } else if (action === 'partial') {
        await reverse(p, 'refund', some, false);
        await reverse(p, 'refund_failed', some, false); // the partial one bounced: nothing is left refunded
      } else {
        await reverse(p, 'refund', p.amount, true);
        await reverse(p, 'refund_failed', p.amount, false); // a whole refund that did not go through
      }
      // Each charge is refunded at most once here, so that the cumulative amounts stay what Stripe would say.
      if (action === 'partial' || action === 'failed') p.refunded = true;
    }
  }
  const voided = new Set(
    (await q<{ k: string }>(`select id::text as k from billing_orders where shop_id = $1 and voided union all select invoice_id from billing_invoices where shop_id = $1 and voided`, [first.id])).map((r) => r.k),
  );
  const money = paid.reduce((n, p) => n + (voided.has(p.order ? orderId(first, p.key) : `${p.key}_${first.n}`) ? 0 : p.amount), 0);
  return { first, orders, events, money };
}

async function state(shop: Shop) {
  const segments = await q(`select product, round(extract(epoch from starts) / 60) as s, round(extract(epoch from ends) / 60) as e
    from app.billing_segments($1, 'hosting') order by 2, 3`, [shop.id]);
  const row = (await q(`select plan, plan_status, round(extract(epoch from current_period_end) / 60) as ends from shops where id = $1`, [shop.id]))[0];
  return { segments, row };
}

/**
 * Two things that hold in every billing state the history can be left in (the paid time running, just over or long over;
 * the card working, set to end or failed): a shop that is read-only can buy by card and by bank, any plan and the Event
 * pass; and after money is given back no card is ever told to charge now or in the past. All of it is rolled back.
 */
async function invariants(shop: Shop) {
  let readOnly = 0;
  for (const days of [0, 20, 400, 1200]) {
    for (const [status, ending] of [['active', false], ['active', true], ['past_due', false]] as const) {
      const at = `${days} days on, card ${status}${ending ? ', set to end' : ''}`;
      await db.query('begin');
      try {
        await db.query(`update billing_orders set paid_at = paid_at - make_interval(days => $2), upgrade_until = upgrade_until - make_interval(days => $2) where shop_id = $1`, [shop.id, days]);
        await db.query(`update billing_invoices set paid_at = paid_at - make_interval(days => $2), period_start = period_start - make_interval(days => $2),
          period_end = period_end - make_interval(days => $2) where shop_id = $1`, [shop.id, days]);
        await db.query(`update billing_subscriptions set status = $2, ending = $3, status_at = now() - make_interval(days => $4) where subscription_id = $1`,
          [shop.sub, status, ending, days]);
        await db.query(`update shops set stripe_subscription_id = $2 where id = $1`, [shop.id, shop.sub]);
        await db.query(`delete from settings where shop_id = $1`, [shop.id]);
        await db.query(`insert into settings (id, shop_id, business_name, order_types, edition) values ('settings', $1, 'R', '{takeaway}', 'event')`, [shop.id]);
        await db.query(`select app.billing_project($1)`, [shop.id]);
        const [now] = await q<{ can: boolean }>(`select app.shop_can_sync($1) as can`, [shop.id]);
        if (!now!.can) {
          readOnly++;
          for (const [product, method] of [['starter', 'card'], ['starter', 'bank'], ['pro', 'card'], ['pro', 'bank'], ['event', 'card']] as const) {
            await db.query('savepoint way');
            const [b] = await q<{ r: { status: string } }>(`select public.billing_begin($1, $2, $3, 'price_x', '') as r`, [shop.id, product, method]);
            await db.query('rollback to savepoint way');
            expect(b!.r.status, `${at}: read-only, and ${product} by ${method} is refused`).toBe('ok');
          }
        }
        // A card that waits to be charged, then every payment given back one by one.
        await db.query(`insert into billing_subscriptions (subscription_id, shop_id, customer_id, bound, family, status, status_at)
          values ($2, $1, $3, true, 'hosting', 'active', now())`, [shop.id, `wait_${shop.n}`, shop.cus]);
        const taken = await q<{ order_id: string | null; invoice: string | null; amount: string }>(
          `select id::text as order_id, null as invoice, amount_sen as amount from billing_orders where shop_id = $1 and paid_at is not null and not voided
           union all select null, invoice_id, amount from billing_invoices where shop_id = $1 and paid_at is not null and not voided`, [shop.id]);
        for (const [i, p] of taken.entries()) {
          await db.query(`select public.billing_apply_reversal($1, 'refund', $2, $3, $4, null, $5, $6, true, $7, now(), $6)`,
            [`inv_${shop.n}_${days}_${i}`, shop.cus, p.order_id ? null : shop.sub, p.invoice, `chx_${i}`, p.amount, p.order_id]);
          const [r] = await q<{ todos: Array<{ kind: string; id: string; until?: string }>; over: boolean }>(
            `select public.billing_todos() as todos, coalesce((app.billing_now($1, 'hosting')).ends <= now(), true) as over`, [shop.id]);
          for (const t of r!.todos.filter((x) => x.kind === 'trial')) {
            expect(Date.parse(t.until!), `${at}: a charge dated now or in the past`).toBeGreaterThan(Date.now());
          }
          if (r!.over) expect(r!.todos.map((t) => `${t.kind} ${t.id}`), `${at}: no paid time, card not stopped`).toContain(`stop wait_${shop.n}`);
        }
      } finally {
        await db.query('rollback');
      }
    }
  }
  expect(readOnly, 'no read-only state was reached').toBeGreaterThan(0);
}

/** What the time is worth, in sen. */
async function worth(shop: Shop): Promise<number> {
  const rows = await q<{ product: Product; secs: string }>(`select product, extract(epoch from ends - starts) as secs from app.billing_segments($1, 'hosting')`, [shop.id]);
  return rows.reduce((n, r) => n + (Number(r.secs) / ((r.product === 'event' ? 30 : 365) * 86_400)) * PRICE[r.product], 0);
}

describe('any order, any number of times', () => {
  it.each([11, 23, 37, 41, 59, 61, 73, 97])('history %i ends the same and is worth what was paid', async (seed) => {
    const { first, orders, events, money } = await history(seed);
    await db.query(`select app.billing_project($1)`, [first.id]);
    const want = await state(first);
    // A calendar year is 365 or 366 days, and an upgrade paid a moment late leaves under RM5 unused.
    const got = await worth(first);
    expect(Math.abs(got - money), `worth ${got} for ${money} paid`).toBeLessThan(money * 0.004 + 600);
    const rnd = random(seed * 7);
    for (let round = 0; round < 3; round++) {
      const again = await newShop();
      const list = [...events, ...events.filter(() => rnd() < 0.5)];
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [list[i], list[j]] = [list[j]!, list[i]!];
      }
      for (const d of [...orders, ...list]) await d(again);
      await db.query(`select app.billing_project($1)`, [again.id]);
      expect(await state(again)).toEqual(want);
    }
    await invariants(first);
  }, 90_000);
});

it('at unchanged prices, time is worth what was paid through passes, years, cards, upgrades and refunds, with no overlap', async () => {
  const shop = (await newShop()).id;
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const one = async (sql: string, params: unknown[] = []) => (await q(sql, params))[0]!;
  let x = 20261225;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const price: Record<string, number> = { event: 2000 / 30, starter: 34800 / 365, pro: 70800 / 365 };
  const bad: string[] = [];
  for (let run = 0; run < 60; run++) {
    for (const t of ['billing_orders', 'billing_invoices', 'billing_subscriptions']) await db.query(`delete from ${t} where shop_id = $1`, [shop]);
    let t = -700; let slack = 600; let sub = 0; const log: string[] = [];
    const orders: Array<[string, string]> = [];
    for (let i = 0; i < 6; i++) {
      t += 1 + rnd() * 110;
      const at = ago(-t);
      const r = rnd();
      if (r < 0.3) {
        const up = await one(`select app.billing_upgrade_price($1, 'pro', $2)::int as p, (app.billing_now($1, 'hosting')).ends as e`, [shop, at]);
        if (up.p === null) continue;
        orders.push(['billing_orders', (await one(`insert into billing_orders (shop_id, product, action, amount_sen, paid_at, upgrade_until) values ($1, 'pro', 'upgrade', $2, $3, $4) returning id`, [shop, up.p, at, up.e])).id]);
        slack += 700; log.push(`up@${t.toFixed(0)}=${up.p}`);
      } else if (r < 0.5) {
        const p = rnd() < 0.5 ? 'starter' : 'pro'; const s = `sub_f${run}_${++sub}`;
        await db.query(`insert into billing_subscriptions (subscription_id, shop_id, customer_id, plan, bound) values ($1, $2, 'c', $3, true)`, [s, shop, p]);
        await db.query(`insert into billing_invoices (invoice_id, subscription_id, shop_id, product, paid_at, amount, period_start, period_end) values ($1, $1, $2, $3, $4, $5, $4::timestamptz, $4::timestamptz + interval '365 days')`, [s, shop, p, at, PRICE[p as Product]]);
        orders.push(['billing_invoices', s]); log.push(`card ${p}@${t.toFixed(0)}`);
      } else {
        const p: Product = r < 0.7 ? 'event' : r < 0.85 ? 'starter' : 'pro';
        orders.push(['billing_orders', (await one(`insert into billing_orders (shop_id, product, action, amount_sen, paid_at) values ($1, $2, 'buy', $3, $4) returning id`, [shop, p, PRICE[p], at])).id]);
        log.push(`${p}@${t.toFixed(0)}`);
      }
    }
    for (let k = 0; k < 2; k++) {
      if (k === 1) {
        const [tbl, id] = orders[Math.floor(rnd() * orders.length)]!;
        await db.query(`update ${tbl} set voided = true where ${tbl === 'billing_orders' ? 'id::text' : 'invoice_id'} = $1`, [id]); log.push(`void ${orders.findIndex((o) => o[1] === id)}`);
      }
      const paid = Number((await one(`select (select coalesce(sum(amount_sen), 0) from billing_orders where shop_id = $1 and not voided) + (select coalesce(sum(amount), 0) from billing_invoices where shop_id = $1 and not voided) as s`, [shop])).s);
      const seg = await q(`select product, extract(epoch from starts)::float8 as s, extract(epoch from ends)::float8 as e from app.billing_segments($1, 'hosting') order by starts`, [shop]);
      const worth = seg.reduce((n: number, g: any) => n + ((g.e - g.s) / 86400) * price[g.product]!, 0);
      const overlap = seg.some((g: any, i: number) => i > 0 && g.s < seg[i - 1].e - 1);
      if (Math.abs(worth - paid) > slack || overlap) bad.push(`${log.join(', ')}: paid ${paid}, time worth ${worth.toFixed(0)}${overlap ? ', OVERLAP' : ''} ${seg.map((g: any) => `${g.product}:${((g.e - g.s) / 86400).toFixed(0)}`).join(' ')}`);
    }
  }
  expect(bad).toEqual([]);
}, 120_000);

// The same rule when the price list rises and falls between payments. What is expected is worked out here, on its own: a
// year is a year of its plan at the price it was sold at, an upgrade costs the difference of that day's prices for the
// Starter time left, and an Event pass is worth its ringgit at the price of the plan it goes into.
interface Stretch { plan: Product; s: number; e: number; price: number }
const YEAR = 365 * DAY;

async function listPrices(event: number, starter: number, pro: number) {
  await db.query(`update app.billing_products set amount_sen = case product when 'event' then $1 when 'starter' then $2 when 'pro' then $3 else amount_sen end`,
    [event, starter, pro]);
}

describe('prices that rise and fall', () => {
  let upgradesSeen = 0;
  afterAll(() => listPrices(PRICE.event, PRICE.starter, PRICE.pro));

  it.each([5, 17, 29, 43, 67, 83])('history %i is what an independent calculation says, whatever the list says later', async (seed) => {
    const rnd = random(seed);
    const between = (lo: number, hi: number) => Math.round((lo + rnd() * (hi - lo)) / 100) * 100;
    const shop = await newShop();
    const now = Date.now();
    let at = now - 900 * DAY;
    let model: Stretch[] = [];
    const end = () => Math.max(0, ...model.map((m) => m.e));
    const from = (span: number, plan: Product, price: number) => {
      const s = end() > at - 7 * DAY ? end() : at;
      model.push({ plan, s, e: s + span, price });
    };
    for (let i = 0; i < 9; i++) {
      at += Math.round(5 + rnd() * 90) * DAY;
      const event = between(1_000, 4_000);
      const starter = between(20_000, 50_000);
      const pro = starter + between(10_000, 60_000);
      await listPrices(event, starter, pro);
      const order = (product: Product, action: 'buy' | 'upgrade', amount: number, until: number | null = null) =>
        db.query(`insert into billing_orders (shop_id, product, action, amount_sen, paid_at, upgrade_until) values ($1, $2, $3, $4, $5, $6)`,
          [shop.id, product, action, amount, new Date(at).toISOString(), until === null ? null : new Date(until).toISOString()]);
      const left = model.filter((m) => m.plan === 'starter' && m.e > at);
      const r = rnd();
      if (left.length > 0 && r < 0.55) {
        const owed = Math.max(100, Math.round(left.reduce((n, m) => n + ((pro - starter) * (m.e - Math.max(m.s, at))) / YEAR, 0)));
        const [u] = await q<{ a: string }>(`select app.billing_upgrade_price($1, 'pro', $2) as a`, [shop.id, new Date(at).toISOString()]);
        expect(Math.abs(Number(u!.a) - owed), 'the upgrade quoted').toBeLessThanOrEqual(1);
        await order('pro', 'upgrade', Number(u!.a), end());
        upgradesSeen++;
        model = model.flatMap((m) => {
          if (!left.includes(m)) return [m];
          const cut = Math.max(m.s, at);
          return [...(m.s < cut ? [{ ...m, e: cut }] : []), { plan: 'pro' as const, s: cut, e: m.e, price: pro }];
        });
      } else if (r < 0.7) {
        await order('event', 'buy', event);
        const running = model.filter((m) => m.plan !== 'event' && m.e > at).sort((x, y) => y.e - x.e)[0];
        if (running) model.push({ plan: running.plan, s: end(), e: end() + (event / running.price) * YEAR, price: running.price });
        else {
          from(30 * DAY, 'event', event);
        }
      } else {
        const plan = rnd() < 0.8 ? ('starter' as const) : ('pro' as const);
        const price = plan === 'starter' ? starter : pro;
        await order(plan, 'buy', price);
        // Event time not used yet goes into the new plan by its value.
        let credit = 0;
        model = model.flatMap((m) => {
          if (m.plan !== 'event' || m.e <= at) return [m];
          const cut = Math.max(m.s, at);
          credit += (m.price * (m.e - cut)) / (30 * DAY);
          return cut > m.s ? [{ ...m, e: cut }] : [];
        });
        from(YEAR, plan, price);
        if (credit > 0) model.push({ plan, s: end(), e: end() + (credit / price) * YEAR, price });
      }
    }
    await listPrices(between(1_000, 4_000), between(90_000, 99_000), between(200_000, 300_000));
    const got = await q<{ product: Product; s: string; e: string }>(
      `select product, extract(epoch from starts) as s, extract(epoch from ends) as e from app.billing_segments($1, 'hosting') order by starts`, [shop.id]);
    const days = (rows: Array<{ plan: Product; ms: number }>, plan: Product) => rows.filter((x) => x.plan === plan).reduce((n, x) => n + x.ms, 0) / DAY;
    const real = got.map((g) => ({ plan: g.product, ms: (Number(g.e) - Number(g.s)) * 1000 }));
    const want = model.map((m) => ({ plan: m.plan, ms: m.e - m.s }));
    // A calendar year can be a day longer than the 365 days counted here.
    for (const plan of ['event', 'starter', 'pro'] as const) {
      expect(Math.abs(days(real, plan) - days(want, plan)), `${plan} days ${days(real, plan)} not ${days(want, plan)}`).toBeLessThan(5);
    }
    expect(Math.abs(Math.max(...got.map((g) => Number(g.e) * 1000)) - end()) / DAY).toBeLessThan(5);
  }, 60_000);

  it('those histories did upgrade', () => expect(upgradesSeen).toBeGreaterThan(3));
});
