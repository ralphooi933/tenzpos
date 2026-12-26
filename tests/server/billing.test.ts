import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addShop, addUser, as, bootServer, resetServer } from './harness';

let db: PGlite;
beforeAll(async () => {
  db = await bootServer({ supabaseDefaults: true });
}, 120_000);
afterAll(async () => {
  await db.close();
});

const T0 = '2026-12-08T10:00:00Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();

let shop: string;
beforeEach(async () => {
  await resetServer(db);
  shop = await addShop(db, 'Billing shop');
});

let seq = 0;
interface A { shop?: string | null; customer?: string | null; sub?: string | null; created?: string | null; patch?: object; op?: string | null; price?: string | null; id?: string }
const apply = async (kind: string, o: A = {}) =>
  (
    await db.query<{ r: string }>(`select public.billing_apply_event($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) as r`, [
      kind,
      o.id ?? `evt_${++seq}`,
      o.shop === undefined ? null : o.shop,
      o.customer === undefined ? 'cus_1' : o.customer,
      o.sub === undefined ? 'sub_1' : o.sub,
      o.created === undefined ? at(0) : o.created,
      o.op === undefined ? null : o.op,
      o.price === undefined ? null : o.price,
      JSON.stringify(o.patch ?? {}),
    ])
  ).rows[0]!.r;
const row = async (id = shop) =>
  (await db.query<Record<string, unknown>>(`select plan, plan_status, stripe_customer_id as cus, stripe_subscription_id as sub from shops where id = $1`, [id])).rows[0]!;

const begin = async (price: string, id = shop) => (await db.query<{ r: Record<string, string | null> }>(`select public.billing_begin_checkout($1, $2) as r`, [id, price])).rows[0]!.r;
const save = async (op: string, session = 'cs_1', id = shop) => (await db.query<{ r: boolean }>(`select public.billing_save_checkout_session($1, $2, $3, 'https://c/' || $3) as r`, [id, op, session])).rows[0]!.r;
/** A shop with a bound, active subscription made through a real operation. */
async function subscribe(id = shop, price = 'price_m', sub = 'sub_1', created = at(0)): Promise<string> {
  const b = await begin(price, id);
  await save(b.op_id!, `cs_${sub}`, id);
  expect(await apply('checkout', { shop: id, sub, created, op: b.op_id, price, patch: { plan: 'starter', plan_status: 'active' } })).toBe('applied');
  return b.op_id!;
}

describe('billing_apply_event', () => {
  it('checkout binds customer and subscription and sets plan, status in one update, only through an operation (findings 2, 7)', async () => {
    await subscribe();
    // Bound and active; the plan itself changes only with a paid invoice.
    expect(await row()).toMatchObject({ plan: 'trial', plan_status: 'active', cus: 'cus_1', sub: 'sub_1' });
    expect(await apply('invoice', { created: at(1), patch: { plan: 'starter', plan_status: 'active', current_period_end: '2027-12-08T10:00:00Z', invoice_id: 'in_1' } })).toBe('applied');
    expect(await row()).toMatchObject({ plan: 'starter', plan_status: 'active' });
  });

  it('refuses to bind any subscription without a matching operation of that shop (finding 2)', async () => {
    expect(await apply('checkout', { shop, op: null, price: 'price_m', patch: { plan_status: 'active' } })).toBe('ignored');
    expect(await apply('checkout', { shop, op: '99999999-9999-4999-8999-999999999999', price: 'price_m', patch: { plan_status: 'active' } })).toBe('ignored');
    const other = await addShop(db);
    const theirs = (await begin('price_m', other)).op_id!;
    expect(await apply('checkout', { shop, op: theirs, price: 'price_m', patch: { plan_status: 'active' } })).toBe('ignored'); // another shop's op
    const mine = (await begin('price_m')).op_id!;
    expect(await apply('checkout', { shop, op: mine, price: 'price_y', patch: { plan_status: 'active' } })).toBe('ignored'); // wrong price
    expect(await row()).toMatchObject({ plan: 'trial', cus: null, sub: null });
  });

  it('ignores events with no customer, subscription, event id or a valid created (findings 1, 5)', async () => {
    const op = (await begin('price_m')).op_id;
    const ok = { shop, op, price: 'price_m', patch: { plan_status: 'active' } };
    expect(await apply('checkout', { ...ok, customer: null })).toBe('ignored');
    expect(await apply('checkout', { ...ok, sub: null })).toBe('ignored');
    expect(await apply('checkout', { ...ok, id: '' })).toBe('ignored');
    expect(await apply('checkout', { ...ok, created: null })).toBe('ignored');
    expect(await apply('checkout', { ...ok, created: '1970-01-01T00:00:00Z' })).toBe('ignored');
    expect(await row()).toMatchObject({ plan: 'trial', sub: null });
  });

  it('a live shop keeps its subscription: another customer or a stranger subscription is ignored, a paid-twice one never takes over', async () => {
    await subscribe();
    const op2 = (await db.query<{ op_id: string }>(`insert into billing_checkout_ops (shop_id, price_id) values ($1, 'price_y') returning op_id`, [shop])).rows[0]!.op_id;
    // The shop paid twice: the second one is recorded (its payments add time), the first stays the shop's subscription.
    expect(await apply('subscription', { shop, sub: 'sub_2', op: op2, created: at(1), patch: { plan_status: 'active' } })).toBe('applied');
    expect(await apply('subscription', { shop, customer: 'cus_evil', created: at(1), patch: { plan_status: 'canceled' } })).toBe('ignored');
    expect(await apply('subscription', { sub: 'sub_3', created: at(1), patch: { plan_status: 'canceled' } })).toBe('ignored');
    expect(await row()).toMatchObject({ plan_status: 'active', sub: 'sub_1' });
  });

  it('after cancellation only a subscription from one of the shop\'s operations may replace it (findings 2, 4)', async () => {
    await subscribe();
    expect(await apply('subscription', { created: at(1), patch: { plan_status: 'canceled' } })).toBe('applied');
    // a stranger subscription on the same customer cannot rebind a cancelled shop
    expect(await apply('subscription', { sub: 'sub_x', created: at(2), patch: { plan: 'pro', plan_status: 'active' } })).toBe('ignored');
    expect(await apply('subscription', { sub: 'sub_x', op: '99999999-9999-4999-8999-999999999999', created: at(2), patch: { plan_status: 'active' } })).toBe('ignored');
    expect((await row()).sub).toBe('sub_1');
    // a real new operation can
    await subscribe(shop, 'price_y', 'sub_2', at(3));
    expect(await row()).toMatchObject({ plan_status: 'active', sub: 'sub_2' });
    // and the old subscription's late deletion no longer matches
    expect(await apply('subscription', { sub: 'sub_1', created: at(4), patch: { plan_status: 'canceled' } })).toBe('stale');
    expect((await row()).plan_status).toBe('active');
  });

  it('invoice events must match the shop subscription, resolve by customer, and never bind (finding 5)', async () => {
    await subscribe();
    expect(await apply('invoice', { sub: 'sub_other', created: at(1), patch: { plan_status: 'past_due' } })).toBe('ignored');
    const bystander = await addShop(db);
    expect(await apply('invoice', { shop: bystander, created: at(1), patch: { plan_status: 'past_due' } })).toBe('applied');
    expect(await row(bystander)).toMatchObject({ plan_status: 'trialing' });
    expect(await row()).toMatchObject({ plan_status: 'past_due' });
    expect(await apply('invoice', { customer: 'cus_new', sub: 'sub_new', created: at(3) })).toBe('unknown_shop');
  });

  it('orders status by (created, event id): older is stale, equal timestamps compare by event id (finding 5)', async () => {
    await subscribe(shop, 'price_m', 'sub_1', at(0));
    await apply('subscription', { id: 'evt_b', created: at(10), patch: { plan_status: 'past_due' } });
    expect(await apply('subscription', { id: 'evt_z', created: at(5), patch: { plan_status: 'active' } })).toBe('stale');
    // same second, both past_due: a smaller event id is older
    expect(await apply('subscription', { id: 'evt_a', created: at(10), patch: { plan_status: 'past_due' } })).toBe('stale');
    expect(await row()).toMatchObject({ plan_status: 'past_due' });
    expect(await apply('subscription', { id: 'evt_c', created: at(11), patch: { plan_status: 'active' } })).toBe('applied');
    expect((await row()).plan_status).toBe('active');
  });

  it('a cancellation is final: no later or delayed event revives the subscription', async () => {
    await subscribe(shop, 'price_m', 'sub_1', at(0));
    await apply('subscription', { created: at(10), patch: { plan_status: 'canceled' } });
    await apply('invoice', { created: at(5), patch: { plan_status: 'active' } });
    await apply('subscription', { created: at(20), patch: { plan_status: 'active' } });
    expect(await row()).toMatchObject({ plan_status: 'canceled' });
  });

  it('one Stripe customer per shop: the unique index is real (finding 6 of round 1)', async () => {
    await subscribe();
    const other = await addShop(db);
    const op = (await begin('price_m', other)).op_id;
    expect(await apply('checkout', { shop: other, customer: 'cus_1', sub: 'sub_x', op, price: 'price_m', created: at(1), patch: { plan_status: 'active' } })).toBe('ignored');
    expect((await row(other)).cus).toBeNull();
    await expect(db.query(`update shops set stripe_customer_id = 'cus_1' where id = $1`, [other])).rejects.toThrow(/shops_stripe_customer_id_uq|unique/);
  });

  it('refuses selfhost shops and unknown shops', async () => {
    await db.query(`update shops set plan = 'selfhost' where id = $1`, [shop]);
    expect(await apply('checkout', { shop })).toBe('ignored');
    expect(await apply('checkout', { shop: '99999999-9999-4999-8999-999999999999' })).toBe('unknown_shop');
  });
});

describe('billing_claim_event tokens', () => {
  const claim = async (id = 'evt_1', stale = 300) => (await db.query<{ r: { status: string; token?: string } }>(`select public.billing_claim_event($1, 'x', $2) as r`, [id, stale])).rows[0]!.r;
  const finish = async (id: string, token: string | undefined) => (await db.query<{ r: boolean }>(`select public.billing_finish_event($1, $2) as r`, [id, token ?? '00000000-0000-4000-8000-000000000000'])).rows[0]!.r;
  const release = async (id: string, token: string | undefined) => (await db.query<{ r: boolean }>(`select public.billing_release_event($1, $2) as r`, [id, token ?? '00000000-0000-4000-8000-000000000000'])).rows[0]!.r;

  it('processing blocks a concurrent delivery until finished; processed is a true duplicate', async () => {
    const a = await claim();
    expect(a.status).toBe('claimed');
    expect((await claim()).status).toBe('processing');
    expect(await finish('evt_1', a.token)).toBe(true);
    expect((await claim()).status).toBe('processed');
  });

  it('release with the right token lets the retry through; a wrong token releases nothing', async () => {
    const a = await claim();
    expect(await release('evt_1', undefined)).toBe(false);
    expect((await claim()).status).toBe('processing');
    expect(await release('evt_1', a.token)).toBe(true);
    expect((await claim()).status).toBe('claimed');
  });

  it('a stale worker cannot finish or release a reclaimed claim (finding 3)', async () => {
    const old = await claim();
    await db.query(`update billing_events set claimed_at = now() - interval '10 minutes'`);
    const fresh = await claim();
    expect(fresh.status).toBe('claimed');
    expect(fresh.token).not.toBe(old.token);
    expect(await release('evt_1', old.token)).toBe(false);
    expect(await finish('evt_1', old.token)).toBe(false);
    expect((await claim()).status).toBe('processing'); // the row survived
    expect(await finish('evt_1', fresh.token)).toBe(true);
  });

  it('release never removes a processed event', async () => {
    const a = await claim();
    await finish('evt_1', a.token);
    expect(await release('evt_1', a.token)).toBe(false);
    expect((await claim()).status).toBe('processed');
  });
});

describe('billing_checkout_ops', () => {
  it('same plan resumes the in-flight op with the same op_id, then reuses the open session (finding 1)', async () => {
    const a = await begin('price_m');
    expect(a.status).toBe('ok');
    expect((await begin('price_m')).op_id).toBe(a.op_id);
    expect(await save(a.op_id!)).toBe(true);
    expect(await begin('price_m')).toEqual({ status: 'open', session_url: 'https://c/cs_1' });
  });

  it('a different plan while in flight is busy; while open it must be switched (expire first), then a new op starts', async () => {
    const a = await begin('price_m');
    expect((await begin('price_y')).status).toBe('busy');
    await save(a.op_id!);
    expect(await begin('price_y')).toEqual({ status: 'switch', op_id: a.op_id, session_id: 'cs_1' });
    // still the only live op until it is closed
    expect((await db.query(`select count(*)::int as n from billing_checkout_ops where shop_id = $1 and status in ('in_flight','open')`, [shop])).rows[0]).toEqual({ n: 1 });
    expect((await db.query<{ r: boolean }>(`select public.billing_close_checkout_op($1, $2) as r`, [shop, a.op_id])).rows[0]!.r).toBe(true);
    const b = await begin('price_y');
    expect(b.status).toBe('ok');
    expect(b.op_id).not.toBe(a.op_id);
  });

  it('the partial unique index allows only one non-final op per shop, and unique (shop_id, op_id)', async () => {
    await begin('price_m');
    await expect(db.query(`insert into billing_checkout_ops (shop_id, price_id) values ($1, 'price_y')`, [shop])).rejects.toThrow(/billing_checkout_ops_one_live_uq|unique/);
    await db.query(`update billing_checkout_ops set status = 'expired'`);
    await db.query(`insert into billing_checkout_ops (shop_id, price_id) values ($1, 'price_y')`, [shop]); // fine once the first is final
    const dup = (await db.query<{ op_id: string }>(`select op_id from billing_checkout_ops limit 1`)).rows[0]!.op_id;
    await expect(db.query(`insert into billing_checkout_ops (shop_id, op_id, price_id, status) values ($1, $2, 'p', 'expired')`, [shop, dup])).rejects.toThrow(/unique/);
  });

  it('operations older than 23 h expire and a fresh one starts', async () => {
    const a = await begin('price_m');
    await db.query(`update billing_checkout_ops set created_at = now() - interval '24 hours'`);
    const b = await begin('price_m');
    expect(b.op_id).not.toBe(a.op_id);
  });

  it('refuses a shop that already has a live subscription, and unknown shops; completing marks the op completed', async () => {
    const op = await subscribe();
    expect((await begin('price_m')).status).toBe('already_subscribed');
    expect((await begin('price_m', '99999999-9999-4999-8999-999999999999')).status).toBe('no_shop');
    expect((await db.query(`select status from billing_checkout_ops where op_id = $1`, [op])).rows[0]).toEqual({ status: 'completed' });
  });

  it('save only works once, on an in-flight op of that shop', async () => {
    const a = await begin('price_m');
    expect(await save(a.op_id!)).toBe(true);
    expect(await save(a.op_id!)).toBe(false);
    expect(await save('99999999-9999-4999-8999-999999999999')).toBe(false);
  });

  it('binds a customer once and returns the winner', async () => {
    const q = async (c: string) => (await db.query<{ r: string }>(`select public.billing_bind_customer($1, $2) as r`, [shop, c])).rows[0]!.r;
    expect(await q('cus_a')).toBe('cus_a');
    expect(await q('cus_b')).toBe('cus_a');
  });
});

describe('billing functions: hardening (finding 6)', () => {
  const sigs = [
    `public.billing_claim_event('e', 't')`,
    `public.billing_finish_event('e', gen_random_uuid())`,
    `public.billing_release_event('e', gen_random_uuid())`,
    `public.billing_apply_event('checkout', 'e', null, 'c', 's', now(), null, null, '{}'::jsonb)`,
    `public.billing_begin_checkout(gen_random_uuid(), 'p')`,
    `public.billing_save_checkout_session(gen_random_uuid(), gen_random_uuid(), 's', 'u')`,
    `public.billing_close_checkout_op(gen_random_uuid(), gen_random_uuid())`,
    `public.billing_bind_customer(gen_random_uuid(), 'c')`,
    `public.billing_order_event('e', gen_random_uuid(), 'c', 1, 'paid', now())`,
    `public.billing_apply_reversal('e', 'refund', 'c', null, null, null, null, 1, true)`,
    `public.billing_begin(gen_random_uuid(), 'pro', 'card', 'p')`,
    `public.billing_set_next(gen_random_uuid(), 'hosting', null)`,
    `public.billing_renewals_due()`,
    `public.billing_invoice_sent(gen_random_uuid(), 'i', 'u')`,
  ];

  it('anon and authenticated cannot call any of them or read the tables; service_role can', async () => {
    const owner = await addUser(db, 'owner');
    for (const c of sigs) {
      await expect(as(db, null, (tx) => tx.query(`select ${c}`))).rejects.toThrow(/permission denied/);
      await expect(as(db, owner, (tx) => tx.query(`select ${c}`))).rejects.toThrow(/permission denied/);
    }
    for (const t of ['billing_events', 'billing_checkout_ops']) {
      await expect(as(db, owner, (tx) => tx.query(`select * from ${t}`))).rejects.toThrow(/permission denied/);
    }
    await db.exec('set role service_role');
    try {
      await db.query(`select public.billing_claim_event('svc', 't')`);
    } finally {
      await db.exec('reset role');
    }
  });

  it('every billing function is security definer with an empty search_path and no PUBLIC execute', async () => {
    const r = await db.query<{ proname: string; prosecdef: boolean; cfg: string[] | null; pub: boolean }>(
      `select proname, prosecdef, proconfig as cfg,
              has_function_privilege('public', oid, 'execute') as pub
         from pg_proc where pronamespace = 'public'::regnamespace and proname like 'billing\\_%'`,
    );
    expect(r.rows).toHaveLength(19);
    for (const f of r.rows) {
      expect(f.prosecdef).toBe(true);
      expect(f.cfg).toEqual(['search_path=""']);
      expect(f.pub).toBe(false);
    }
  });

  it('the migration source schema-qualifies its objects and grants with public.fn(argtypes)', () => {
    const sql = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261208009000_billing.sql'), 'utf8');
    const body = sql.slice(sql.indexOf('create or replace function'));
    expect(body).not.toMatch(/\b(from|into|update|join)\s+(shops|billing_events|billing_checkout_ops)\b/);
    expect(body).not.toMatch(/(?<![.\w])gen_random_uuid\(\)|(?<![.\w])now\(\)/);
    expect(sql).not.toMatch(/pg_temp/);
    expect(sql).toMatch(/revoke all on function %s from public/);
    expect(sql).not.toMatch(/\n\s+'billing_/); // every signature in the grant list is public.-qualified
  });
});
