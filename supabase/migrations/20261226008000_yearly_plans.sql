-- Hosted billing is yearly: Starter, Pro, the bookkeeping add-on (two sizes) and a 30-day Event pass.
--
-- What a shop has paid for is worked out from the payments themselves (app.billing_segments), so an event that arrives
-- twice, late or in the wrong order leads to the same result. Two ways to pay:
--   card    a Stripe subscription that renews by itself. Its paid invoices are rows of billing_invoices.
--   bank    FPX and the like cannot renew by themselves: one payment for one period, a row of billing_orders. A renewal
--           invoice is sent before the end (billing_renewals_due). The Event pass is one of these too.
-- Two families of product run side by side: 'hosting' (event, starter, pro) and 'books' (books, books_plus).

alter table app.deployment_config add column launch_date date null; -- the owner sets it: founding prices count from here

create table app.billing_products (
  product text primary key,
  family text not null check (family in ('hosting', 'books')),
  rank integer not null,
  amount_sen bigint not null check (amount_sen > 0),
  period interval not null,
  photos integer null
);
revoke all on app.billing_products from public, anon, authenticated, service_role;
-- Must equal CATALOG in supabase/functions/_shared/billing/catalog.ts (tests/server/billing-yearly.test.ts).
insert into app.billing_products (product, family, rank, amount_sen, period, photos) values
  ('event', 'hosting', 1, 2000, '30 days', null),
  ('starter', 'hosting', 2, 34800, '1 year', null),
  ('pro', 'hosting', 3, 70800, '1 year', null),
  ('books', 'books', 1, 22800, '1 year', 1000),
  ('books_plus', 'books', 2, 46800, '1 year', 5000);

alter table public.shops drop constraint shops_plan_check;
update public.shops set plan = 'starter' where plan in ('monthly', 'yearly');
alter table public.shops add constraint shops_plan_check check (plan in ('trial', 'event', 'starter', 'pro', 'selfhost'));
alter table public.shops
  add column next_plan text null check (next_plan in ('starter')),        -- a downgrade that starts at the renewal
  add column next_books text null check (next_books in ('books')),
  add column founding_until timestamptz null,
  add column founding_amounts jsonb null,
  add column books_trial_until timestamptz null;

alter table app.shop_deletions add column closed_at timestamptz null;     -- logins and personal details are gone
alter table app.shop_deletions add column retain_until timestamptz null;  -- the business records may go after this

-- Who switched bookkeeping on: the operator by hand (never touched by billing), or billing, up to a date.
alter table app.books_entitlements add column until timestamptz null, add column source text not null default 'operator'
  check (source in ('operator', 'billing'));
alter table app.ap_photo_limits add column source text not null default 'operator' check (source in ('operator', 'billing'));

create or replace function app.books_available(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select c.billing_mode from app.deployment_config c) = 'selfhost', false)
      or exists (select 1 from shops s where s.id = p_shop and s.plan = 'selfhost')
      or exists (select 1 from app.books_entitlements e where e.shop_id = p_shop and (e.until is null or e.until > now()))
$$;

-- ---------------------------------------------------------------------------
-- The payment records
-- ---------------------------------------------------------------------------
alter table public.billing_subscriptions drop constraint billing_subscriptions_plan_check;
update public.billing_subscriptions set plan = 'starter' where plan in ('monthly', 'yearly');
alter table public.billing_subscriptions add constraint billing_subscriptions_plan_check check (plan in ('starter', 'pro', 'books', 'books_plus'));
alter table public.billing_subscriptions
  add column family text not null default 'hosting' check (family in ('hosting', 'books')),
  add column bound boolean not null default false,  -- came out of one of the shop's own checkouts
  add column extra boolean not null default false;  -- a second one while another was running: its payments add time
update public.billing_subscriptions b set bound = true from public.shops s where s.stripe_subscription_id = b.subscription_id;

alter table public.billing_invoices
  add column product text null check (product in ('starter', 'pro', 'books', 'books_plus')),
  add column paid_at timestamptz null,
  add column amount bigint null,
  add column list_sen bigint null,  -- the prices the invoice was sold at, as on billing_orders
  add column from_sen bigint null;
update public.billing_invoices set product = 'starter', paid_at = period_end - interval '1 year';
alter table public.billing_invoices add column period_start timestamptz null; -- where Stripe's period for it begins

-- Still to be done at Stripe (public.billing_todos).
alter table public.billing_subscriptions
  add column stop_sent boolean not null default false,   -- a second subscription: its renewal has been switched off
  add column reprice boolean not null default false,    -- an upgrade paid in one go, or given back: set the renewal price again
  add column halted boolean not null default false,     -- money was given back and no paid time is left: the card is stopped
  add column want_trial_end timestamptz null;            -- paid by bank since: the first charge moves to here

alter table public.billing_reversals drop constraint billing_reversals_kind_check;
alter table public.billing_reversals add constraint billing_reversals_kind_check check (kind in ('refund', 'refund_failed', 'dispute'));
alter table public.billing_reversals add column happened_at timestamptz not null default now(); -- Stripe's time of the event
alter table public.billing_reversals add column paid bigint null;                               -- what that charge took

-- JSON columns are bounded like every other one.
create trigger aa_bounded_json before insert or update on public.shops
  for each row execute function app.bounded_json('founding_amounts');

create table public.billing_orders (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops (id) on delete cascade,
  product text not null check (product in ('event', 'starter', 'pro', 'books', 'books_plus')),
  action text not null check (action in ('buy', 'upgrade')),
  amount_sen bigint not null check (amount_sen > 0),
  list_sen bigint null,                    -- the yearly (or pass) price of the product when it was sold
  from_sen bigint null,                    -- the price then of the plan below it, which an upgrade turns into this one
  closed boolean not null default false,   -- no longer offered; money that still arrives counts all the same
  for_end timestamptz null,                -- a renewal invoice: the end it renews
  upgrade_until timestamptz null,          -- an upgrade: the end of the time its price was worked out for
  stripe_invoice_id text null,
  url text null,
  paid_at timestamptz null,
  voided boolean not null default false,
  withdrawn boolean not null default false, -- its invoice has been withdrawn at Stripe
  created_at timestamptz not null default now()
);
create index billing_orders_shop_idx on public.billing_orders (shop_id, created_at);
alter table public.billing_orders enable row level security;
revoke all on public.billing_orders from public, anon, authenticated, service_role;

alter table public.billing_checkout_ops add column family text not null default 'hosting', add column order_id uuid null,
  add column product text null check (product in ('event', 'starter', 'pro', 'books', 'books_plus'));
drop index public.billing_checkout_ops_one_live_uq;
create unique index billing_checkout_ops_one_live_uq on public.billing_checkout_ops (shop_id, family) where status in ('in_flight', 'open');

-- ---------------------------------------------------------------------------
-- What has been paid for
-- ---------------------------------------------------------------------------
-- The stretches of time a shop has paid for in one family, from the payments alone, taken in the order they were made. Every
-- sen counts once, for what it bought:
--   a year by bank follows the time already paid (or starts when paid, after a gap);
--   a year by card is Stripe's period, moved later by whatever of it was already paid for;
--   an upgrade turns time already paid into the dearer plan, and what finds no time to turn becomes time of that plan;
--   Event time still unused when a yearly plan is paid (or a pass paid while one runs) is credited by VALUE: RM20 for 30
--   days, turned into days of the yearly plan at its price. Never one day for one day.
create function app.billing_segments(p_shop uuid, p_family text) returns table (starts timestamptz, ends timestamptz, product text, source text)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  seg jsonb := '[]';
  nxt jsonb;
  x jsonb;
  v_end timestamptz;
  v_start timestamptz;
  v_to timestamptz;
  v_span interval;
  v_from timestamptz;
  v_credit numeric;
  v_raised numeric;
  v_new numeric;
  v_cost numeric;
  v_plan record;
  c_year constant numeric := 31536000;
begin
  for r in
    select q.*, pr.rank, pr.period as span from (
      select o.paid_at as at, o.id::text as key, case o.action when 'upgrade' then 'upgrade' else 'bank' end as kind, o.product as prod,
             o.amount_sen as amount, o.upgrade_until as until, null::timestamptz as since, null::text as sub,
             o.list_sen as list, o.from_sen as low
        from billing_orders o
       where o.shop_id = p_shop and o.paid_at is not null and not o.voided
      union all
      select i.paid_at, i.invoice_id,
             -- A charge for no later period than one already charged is the difference for a change of plan, not new time.
             case when exists (select 1 from billing_invoices j where j.subscription_id = i.subscription_id and j.invoice_id <> i.invoice_id
                                  and j.paid_at < i.paid_at and coalesce(j.amount, 1) > 0 and j.period_end >= i.period_end)
                  then 'upgrade' else 'card' end,
             coalesce(i.product, b.plan, 'starter'), i.amount, i.period_end,
             -- An old record without a start begins where the invoice before it ended.
             coalesce(i.period_start, (select max(j.period_end) from billing_invoices j
                                        where j.subscription_id = i.subscription_id and j.period_end < i.period_end)), i.subscription_id,
             i.list_sen, i.from_sen
        from billing_invoices i join billing_subscriptions b on b.subscription_id = i.subscription_id
       where i.shop_id = p_shop and b.bound and not i.voided and i.paid_at is not null
         and i.period_end is not null and coalesce(i.amount, 1) > 0) q
      join app.billing_products pr on pr.product = q.prod
     where pr.family = p_family
     order by 1, 2
  loop
    if r.kind = 'upgrade' then
      -- Only the time its price was worked out for: a year bought between choosing the upgrade and paying it is not included.
      nxt := '[]';
      v_raised := 0;
      for x in select value from jsonb_array_elements(seg) loop
        select bp.rank into v_plan from app.billing_products bp where bp.product = x ->> 'p';
        if x ->> 'p' <> 'event' and v_plan.rank < r.rank and (x ->> 'e')::timestamptz > r.at
           and (r.until is null or (x ->> 's')::timestamptz < r.until or x ->> 'sub' = r.sub) then
          -- Never more than was paid for: a card charge covers what is left of Stripe's own year, and time bought in between
          -- may have pushed that year back. What the money does not reach stays as it was.
          v_from := greatest((x ->> 's')::timestamptz, r.at);
          v_cost := greatest(r.list - r.low, 1) * extract(epoch from (x ->> 'e')::timestamptz - v_from) / c_year;
          v_to := (x ->> 'e')::timestamptz;
          if v_cost > coalesce(r.amount, 0) - v_raised + 100 then
            v_to := v_from + make_interval(secs => (c_year * greatest(coalesce(r.amount, 0) - v_raised, 0) / greatest(r.list - r.low, 1))::double precision);
            v_cost := greatest(coalesce(r.amount, 0) - v_raised, 0);
          end if;
          if v_to > v_from then
            v_raised := v_raised + v_cost;
            -- The part already lived stays what it was.
            if (x ->> 's')::timestamptz < v_from then
              nxt := nxt || jsonb_build_array(x || jsonb_build_object('e', v_from));
            end if;
            if v_to < (x ->> 'e')::timestamptz then
              nxt := nxt || jsonb_build_array(x || jsonb_build_object('s', v_from, 'e', v_to, 'p', r.prod, 'y', r.list));
              x := x || jsonb_build_object('s', v_to);
            else
              x := x || jsonb_build_object('s', v_from, 'p', r.prod, 'y', r.list);
            end if;
          end if;
        end if;
        nxt := nxt || jsonb_build_array(x);
      end loop;
      seg := nxt;
      -- Paid for time that is not there (refunded, over, or already raised): it becomes time of the plan itself.
      v_new := coalesce(r.amount, 0) - v_raised;
      if v_new > 500 or v_raised = 0 then
        select max((y ->> 'e')::timestamptz) into v_end from jsonb_array_elements(seg) y;
        v_start := greatest(coalesce(v_end, r.at), r.at);
        seg := seg || jsonb_build_object('s', v_start, 'e', v_start + make_interval(secs => (c_year * greatest(v_new, 0) / r.list)::double precision),
                                         'p', r.prod, 'src', case when r.sub is null then 'bank' else 'card' end, 'sub', r.sub, 'y', r.list);
      end if;
      continue;
    end if;

    -- Event time not yet used: a yearly plan takes over, and credits what was left by its value.
    v_credit := 0;
    if r.prod <> 'event' and p_family = 'hosting' then
      nxt := '[]';
      for x in select value from jsonb_array_elements(seg) loop
        if x ->> 'p' = 'event' and (x ->> 'e')::timestamptz > r.at then
          v_from := greatest((x ->> 's')::timestamptz, r.at);
          v_credit := v_credit + (x ->> 'v')::numeric * extract(epoch from (x ->> 'e')::timestamptz - v_from) / extract(epoch from interval '30 days');
          x := x || jsonb_build_object('e', v_from);
        end if;
        if (x ->> 'e')::timestamptz > (x ->> 's')::timestamptz then nxt := nxt || jsonb_build_array(x); end if;
      end loop;
      seg := nxt;
    end if;
    select max((y ->> 'e')::timestamptz) into v_end from jsonb_array_elements(seg) y;

    if r.prod = 'event' then
      -- A pass paid while a yearly plan runs (an older payment page): its value goes into that plan.
      select y ->> 'p' as p, (y ->> 'y')::bigint as price into v_plan
        from jsonb_array_elements(seg) y
       where y ->> 'p' <> 'event' and (y ->> 'e')::timestamptz > r.at
       order by (y ->> 'e')::timestamptz desc limit 1;
      if found then
        seg := seg || jsonb_build_object('s', v_end, 'e', v_end + make_interval(secs => (c_year * r.amount / v_plan.price)::double precision),
                                         'p', v_plan.p, 'src', 'bank', 'y', v_plan.price);
        continue;
      end if;
    end if;

    if r.kind = 'card' then
      v_from := least(coalesce(r.since, r.at), r.until);
      v_start := greatest(coalesce(v_end, v_from), v_from);
      v_span := r.until - v_from; -- the whole period paid for, after whatever is already paid
    else
      -- Paid before the end (or within the days of grace): the new time follows the old. Paid later: it starts now.
      v_start := case when v_end > r.at - interval '7 days' then v_end else r.at end;
      v_span := r.span;
    end if;
    v_to := v_start + v_span;
    seg := seg || jsonb_build_object('s', v_start, 'e', v_to, 'p', r.prod, 'src', case r.kind when 'card' then 'card' else 'bank' end,
                                     'sub', r.sub, 'v', r.amount, 'y', r.list);
    if v_credit > 0 then
      seg := seg || jsonb_build_object('s', v_to, 'e', v_to + make_interval(secs => (c_year * v_credit / coalesce(nullif(r.amount, 0), r.list))::double precision),
                                       'p', r.prod, 'src', 'bank', 'sub', r.sub, 'y', r.list);
    end if;
  end loop;
  return query select (y ->> 's')::timestamptz, (y ->> 'e')::timestamptz, y ->> 'p', y ->> 'src' from jsonb_array_elements(seg) y
    where (y ->> 'e')::timestamptz > (y ->> 's')::timestamptz;
end
$$;

-- The product that applies now, and the end of everything paid for. Both null when nothing has been paid.
create function app.billing_now(p_shop uuid, p_family text, out product text, out ends timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with s as (select g.*, p.rank from app.billing_segments(p_shop, p_family) g join app.billing_products p on p.product = g.product)
  select coalesce((select s.product from s where s.starts <= now() and s.ends > now() order by s.rank desc limit 1),
                  (select s.product from s order by s.ends desc, s.rank desc limit 1)),
         (select max(s.ends) from s)
$$;

-- What is wrong with a card subscription, null when it is charging as it should:
--   'failed'   its charge did not go through
--   'stopped'  it does not cover the shop: paid time is over (a charge that covered now would have moved its end), so
--              every way to pay is open again. A day is left for Stripe to take the next charge; none after money was
--              given back. A card just set up, with nothing paid and nothing given back, is not stopped.
--   'ending'   set not to renew
create function app.card_problem(p_subscription text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when b.status = 'past_due' then 'failed'
    when b.halted and coalesce(n.ends <= now(), true) or n.ends <= now() - interval '1 day' then 'stopped'
    when b.ending then 'ending' end
    from billing_subscriptions b cross join lateral app.billing_now(b.shop_id, b.family) n
   where b.subscription_id = p_subscription and not b.canceled
$$;

create function app.plan_now(p_shop uuid) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case when s.plan = 'selfhost' or (select c.billing_mode from app.deployment_config c) = 'selfhost' then 'selfhost'
              else coalesce((app.billing_now(s.id, 'hosting')).product, s.plan) end
    from shops s where s.id = p_shop
$$;

create function app.billing_amount(p_shop uuid, p_product text, p_at timestamptz default now()) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select (s.founding_amounts ->> p_product)::bigint from shops s where s.id = p_shop and s.founding_until > p_at),
    (select amount_sen from app.billing_products where product = p_product))
$$;

-- Every order, invoice and pass keeps the prices it was sold at: paid time is worked out from those, never from the price
-- list of the day it is worked out. What a caller does not say is filled in from the prices of this moment.
create function app.billing_stamp_prices() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v jsonb := to_jsonb(new);
  v_product text;
begin
  if tg_table_name = 'billing_invoices' and v ->> 'paid_at' is null then return new; end if;
  v_product := coalesce(new.product, (select b.plan from billing_subscriptions b where b.subscription_id = v ->> 'subscription_id'), 'starter');
  new.list_sen := coalesce(new.list_sen, case when v ->> 'action' = 'buy' then (v ->> 'amount_sen')::bigint end,
                           app.billing_amount(new.shop_id, v_product));
  new.from_sen := coalesce(new.from_sen, app.billing_amount(new.shop_id, case v_product when 'pro' then 'starter' when 'books_plus' then 'books' end));
  return new;
end
$$;
revoke all on function app.billing_stamp_prices() from public, anon, authenticated, service_role;
create trigger ab_prices before insert or update on public.billing_orders for each row execute function app.billing_stamp_prices();
create trigger ab_prices before insert or update on public.billing_invoices for each row execute function app.billing_stamp_prices();
update public.billing_invoices set list_sen = null where paid_at is not null; -- the ones from before

-- What it costs to turn the cheaper time still ahead into p_product: the difference in price, for that time. Null: none.
create function app.billing_upgrade_price(p_shop uuid, p_product text, p_at timestamptz default now()) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select greatest(100, round(sum((app.billing_amount(p_shop, p_product, p_at) - app.billing_amount(p_shop, g.product, p_at))
                                 * extract(epoch from g.ends - greatest(g.starts, p_at)) / 31536000))::bigint)
    from app.billing_products pr
    cross join app.billing_segments(p_shop, pr.family) g
    join app.billing_products q on q.product = g.product
   where pr.product = p_product and g.product <> 'event' and q.rank < pr.rank and g.ends > p_at
  having count(*) > 0
$$;

-- An Event pass gives the Event version. A shop in the middle of table bills or holding deposits is switched by a later run.
create function app.billing_event_version(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from settings where shop_id = p_shop and edition = 'full') then return; end if;
  begin
    update qr_settings set enabled = false where shop_id = p_shop and enabled; -- already not answering on this plan
    update settings set edition = 'event' where shop_id = p_shop;
  exception when others then
    null; -- tried again by the daily run; the Billing page says so meanwhile
  end;
end
$$;

-- A card that has not been charged yet is first charged when what is paid ends, wherever that is now: later after a bank
-- payment, earlier after a refund. Never now or in the past: with no paid time ahead there is nothing to move to (after
-- money given back such a card is stopped instead). A failed card is left alone, so that nothing tries it again.
create function app.card_wait(p_shop uuid, p_family text) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  update billing_subscriptions b set want_trial_end = case when n.ends > now() then n.ends end
    from app.billing_now(p_shop, p_family) n
   where b.shop_id = p_shop and b.family = p_family and b.bound and not b.extra and not b.canceled
     and coalesce(b.status, 'active') <> 'past_due'
     and not exists (select 1 from billing_invoices i where i.subscription_id = b.subscription_id and coalesce(i.amount, 1) > 0)
$$;

-- The plan the shop will be on when a card renews: the one chosen for then, else the one its paid time ends on.
create function app.renewal_product(p_shop uuid, p_family text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select case p_family when 'hosting' then s.next_plan else s.next_books end from shops s where s.id = p_shop),
    (select g.product from app.billing_segments(p_shop, p_family) g join app.billing_products p on p.product = g.product
      where g.product <> 'event' order by g.ends desc, p.rank desc limit 1))
$$;

-- Writes the shop's columns and its bookkeeping switch from the payments. Safe to run at any time.
create function app.billing_project(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s public.shops;
  h record;
  b record;
  v_sub public.billing_subscriptions;
  v_first timestamptz;
  v_launch date;
  v_status text;
  v_end timestamptz;
  v_plan text;
  v_books timestamptz;
  v_photos integer;
begin
  select * into s from shops where id = p_shop for update;
  if not found or s.plan = 'selfhost' then return; end if;
  -- A closed shop is what close_shop left.
  if exists (select 1 from app.shop_deletions d where d.shop_id = p_shop and d.closed_at is not null) then return; end if;

  -- Founding price: the first yearly payment of the shop falls in the first year after the launch.
  select c.launch_date into v_launch from app.deployment_config c;
  select min(x.at) into v_first from (
    select o.paid_at as at from billing_orders o where o.shop_id = p_shop and not o.voided and o.product <> 'event'
    union all
    select i.paid_at from billing_invoices i join billing_subscriptions bs on bs.subscription_id = i.subscription_id
     where i.shop_id = p_shop and bs.bound and not i.voided and coalesce(i.amount, 1) > 0) x;
  if v_first is null or v_launch is null
     or v_first < (v_launch::timestamp at time zone 'Asia/Kuala_Lumpur')
     or v_first >= ((v_launch + interval '1 year') at time zone 'Asia/Kuala_Lumpur') then
    update shops set founding_until = null, founding_amounts = null where id = p_shop and founding_until is not null;
  elsif s.founding_until is distinct from v_first + interval '2 years' then
    update shops set founding_until = v_first + interval '2 years',
           founding_amounts = coalesce(founding_amounts, (select jsonb_object_agg(product, amount_sen) from app.billing_products))
     where id = p_shop;
  end if;

  select * into v_sub from billing_subscriptions where subscription_id = s.stripe_subscription_id;
  select * into h from app.billing_now(p_shop, 'hosting');
  v_plan := coalesce(h.product, s.plan);
  v_end := h.ends;
  if v_end is null then
    -- Everything paid was given back: read-only at once. A shop that never paid is left as it is.
    if exists (select 1 from billing_invoices where shop_id = p_shop and voided and coalesce(product, 'starter') in ('starter', 'pro'))
       or exists (select 1 from billing_orders where shop_id = p_shop and voided and product in ('event', 'starter', 'pro')) then
      v_end := least(coalesce(s.current_period_end, now()), now() - interval '7 days 1 second');
    else
      v_end := s.current_period_end;
    end if;
  end if;
  v_status := case
    -- Time paid by bank that is still running is paid for, whatever has happened to a card.
    when exists (select 1 from app.billing_segments(p_shop, 'hosting') g where g.source = 'bank' and g.ends > now()) then 'active'
    when v_sub.subscription_id is not null and not v_sub.canceled then coalesce(v_sub.status, s.plan_status)
    when v_sub.canceled then 'canceled'
    when h.ends is not null then case when h.ends > now() - interval '7 days' then 'active' else 'canceled' end
    else s.plan_status end;
  if h.ends is not null and v_status = 'trialing' then v_status := 'active'; end if;

  update shops set plan = v_plan, plan_status = v_status, current_period_end = v_end,
         cancel_at_period_end = coalesce(v_sub.ending and not v_sub.canceled, false),
         next_plan = case when v_plan = next_plan then null else next_plan end
   where id = p_shop
     and (plan, plan_status, current_period_end, cancel_at_period_end, next_plan)
         is distinct from (v_plan, v_status, v_end, coalesce(v_sub.ending and not v_sub.canceled, false),
                           case when v_plan = next_plan then null else next_plan end);

  if v_plan = 'event' and h.ends > now() then perform app.billing_event_version(p_shop); end if;

  -- Bookkeeping. Paid time keeps the same 7 days of grace as hosting; a free trial ends on its day.
  select * into b from app.billing_now(p_shop, 'books');
  v_books := greatest(b.ends + interval '7 days', s.books_trial_until);
  if v_books is null and (exists (select 1 from billing_orders where shop_id = p_shop and voided and product in ('books', 'books_plus'))
       or exists (select 1 from billing_invoices where shop_id = p_shop and voided and product in ('books', 'books_plus'))) then
    v_books := now();
  end if;
  if v_books is null then return; end if;
  v_photos := case when b.ends + interval '7 days' > now() then (select photos from app.billing_products where product = b.product) else 100 end;
  insert into app.books_entitlements as e (shop_id, until, source) values (p_shop, v_books, 'billing')
    on conflict (shop_id) do update set until = excluded.until where e.source = 'billing';
  insert into app.ap_photo_limits as l (shop_id, per_year, source) values (p_shop, v_photos, 'billing')
    on conflict (shop_id) do update set per_year = excluded.per_year where l.source = 'billing';
  update shops set next_books = null where id = p_shop and next_books = b.product;
end
$$;

revoke all on function app.billing_segments(uuid, text), app.billing_now(uuid, text), app.plan_now(uuid), app.card_problem(text),
  app.billing_upgrade_price(uuid, text, timestamptz), app.billing_event_version(uuid),
  app.billing_amount(uuid, text, timestamptz), app.card_wait(uuid, text), app.renewal_product(uuid, text), app.billing_project(uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- One verified Stripe event about a subscription or its invoice. Same signature and answers as before:
-- 'applied' | 'stale' | 'ignored' | 'unknown_shop'.
-- ---------------------------------------------------------------------------
create or replace function public.billing_apply_event(
  p_kind text, p_event_id text, p_shop uuid, p_customer text, p_subscription text, p_created timestamptz,
  p_op uuid, p_price text, p_patch jsonb
) returns text language plpgsql security definer set search_path = ''
as $$
declare
  s public.shops;
  r public.billing_subscriptions;
  v_shop uuid := p_shop;
  v_status text := p_patch ->> 'plan_status';
  v_plan text := case when p_patch ->> 'plan' in ('starter', 'pro', 'books', 'books_plus') then p_patch ->> 'plan' end;
  v_family text := case when p_patch ->> 'family' in ('hosting', 'books') then p_patch ->> 'family' end;
  v_invoice text := p_patch ->> 'invoice_id';
  v_paid timestamptz;
  v_op public.billing_checkout_ops;
  v_news boolean := false;
  v_primary text;
begin
  if p_kind not in ('checkout', 'subscription', 'invoice') then return 'ignored'; end if;
  if coalesce(p_customer, '') = '' or coalesce(p_subscription, '') = '' or coalesce(p_event_id, '') = '' then return 'ignored'; end if;
  if p_created is null or p_created <= 'epoch'::timestamptz then return 'ignored'; end if;
  if p_kind = 'invoice' then v_shop := null; end if; -- invoices never choose a shop themselves
  if v_shop is null then
    select id into v_shop from public.shops where stripe_customer_id = p_customer;
  end if;
  if v_shop is null then return 'unknown_shop'; end if;

  select * into s from public.shops where id = v_shop for update;
  if not found then return 'unknown_shop'; end if;
  if s.plan = 'selfhost' then return 'ignored'; end if;
  if s.stripe_customer_id is not null and s.stripe_customer_id <> p_customer then return 'ignored'; end if;
  if s.stripe_customer_id is null and exists (select 1 from public.shops o where o.stripe_customer_id = p_customer) then return 'ignored'; end if;

  v_family := coalesce(v_family, case when v_plan in ('books', 'books_plus') then 'books' when v_plan is not null then 'hosting' end,
                       (select o.family from public.billing_checkout_ops o where o.shop_id = v_shop and o.op_id = p_op));
  insert into public.billing_subscriptions (subscription_id, shop_id, customer_id, family)
    values (p_subscription, v_shop, p_customer, coalesce(v_family, 'hosting'))
    on conflict (subscription_id) do nothing;
  select * into r from public.billing_subscriptions where subscription_id = p_subscription for update;
  if r.shop_id <> v_shop or r.customer_id <> p_customer then return 'ignored'; end if;
  if v_family is not null and not r.bound then r.family := v_family; end if;

  -- Money first: only a PAID invoice carries paid time. Nothing else may, whatever its patch says.
  if p_kind = 'invoice' and v_status = 'active' and p_patch ->> 'current_period_end' is not null then
    v_paid := (p_patch ->> 'current_period_end')::timestamptz;
    v_invoice := coalesce(v_invoice, 'event:' || p_event_id);
    insert into public.billing_invoices as i (invoice_id, subscription_id, shop_id, period_end, product, paid_at, amount, period_start, list_sen, from_sen)
      values (v_invoice, p_subscription, v_shop, v_paid, v_plan, p_created, (p_patch ->> 'amount')::bigint,
              (p_patch ->> 'period_start')::timestamptz, (p_patch ->> 'list')::bigint, (p_patch ->> 'from')::bigint)
      on conflict (invoice_id) do update set
        period_start = coalesce(i.period_start, excluded.period_start),
        subscription_id = coalesce(i.subscription_id, excluded.subscription_id), product = coalesce(i.product, excluded.product),
        paid_at = least(i.paid_at, excluded.paid_at), amount = coalesce(i.amount, excluded.amount),
        period_end = greatest(i.period_end, excluded.period_end),
        list_sen = coalesce(i.list_sen, excluded.list_sen), from_sen = coalesce(i.from_sen, excluded.from_sen)
      where i.shop_id = v_shop
        and (i.paid_at is null or excluded.paid_at < i.paid_at or i.product is null and excluded.product is not null);
    if found then v_news := true; end if;
    if r.paid_until is null or v_paid > r.paid_until then r.paid_until := v_paid; end if;
  end if;
  if v_status = 'canceled' then
    if not r.canceled then r.canceled := true; r.status_at := p_created; v_news := true; end if;
  elsif v_status in ('active', 'past_due') and not r.canceled and (r.status_at is null
      -- Same second: 'active' beats 'past_due'.
      or (p_created, (v_status = 'active')::int, p_event_id) > (r.status_at, coalesce((r.status = 'active')::int, 0), coalesce(r.status_event, ''))) then
    r.status := v_status; r.status_at := p_created; r.status_event := p_event_id;
    v_news := true;
  end if;
  if v_plan is not null and (r.plan_at is null or (p_created, p_event_id) > (r.plan_at, coalesce(r.plan_event, ''))) then
    r.plan := v_plan; r.plan_at := p_created; r.plan_event := p_event_id;
    v_news := true;
  end if;
  if p_patch ? 'cancel_at_period_end' and (r.ending_at is null or p_created >= r.ending_at) then
    if r.ending is distinct from (p_patch ->> 'cancel_at_period_end')::boolean then v_news := true; end if;
    r.ending := (p_patch ->> 'cancel_at_period_end')::boolean;
    r.ending_at := p_created;
  end if;

  -- The shop's own subscription (also one from before this migration) is bound whatever the event.
  if s.stripe_subscription_id = p_subscription then r.bound := true; end if;
  if not r.bound and p_kind <> 'invoice' and coalesce(v_status, '') <> 'canceled' then
    -- Only a subscription that came out of one of this shop's own checkout operations may be bound.
    select * into v_op from public.billing_checkout_ops
      where shop_id = v_shop and op_id = p_op and family = r.family; -- also one given up here: its Stripe page may still be paid
    if found and not (p_kind = 'checkout' and p_price is distinct from v_op.price_id) then
      select b.subscription_id into v_primary from public.billing_subscriptions b
       where b.shop_id = v_shop and b.family = r.family and b.bound and not b.extra and not b.canceled
         and b.subscription_id <> p_subscription limit 1;
      r.bound := true;
      r.extra := v_primary is not null;
      v_news := true;
    end if;
  end if;

  update public.billing_subscriptions set family = r.family, bound = r.bound, extra = r.extra, paid_until = r.paid_until, canceled = r.canceled,
         status = r.status, status_at = r.status_at, status_event = r.status_event, plan = r.plan, plan_at = r.plan_at,
         plan_event = r.plan_event, ending = r.ending, ending_at = r.ending_at
   where subscription_id = p_subscription;
  -- Kept above; counted when the subscription is bound. Invoices and cancellations never bind.
  if not r.bound then return 'ignored'; end if;
  -- Money reported while the card page was open (before this event) moved what the card has to wait for.
  if v_op.op_id is not null and not r.extra and exists (select 1 from public.billing_orders o join app.billing_products bp on bp.product = o.product
       where o.shop_id = v_shop and bp.family = r.family and not o.voided and o.paid_at >= v_op.created_at - interval '1 minute') then
    perform app.card_wait(v_shop, r.family);
  end if;
  -- A card that renews: a renewal invoice still waiting is no longer wanted.
  if not r.canceled and not coalesce(r.ending, false) and coalesce(r.status, 'active') <> 'past_due' then
    update public.billing_orders o set closed = true from app.billing_products bp
     where bp.product = o.product and bp.family = r.family and o.shop_id = v_shop and o.for_end is not null and o.paid_at is null;
  end if;

  if p_kind = 'checkout' and p_op is not null then
    update public.billing_checkout_ops set status = 'completed', updated_at = now()
      where shop_id = v_shop and op_id = p_op and status in ('in_flight', 'open');
  end if;

  update public.shops set stripe_customer_id = p_customer,
    stripe_subscription_id = case when r.family = 'hosting' and not r.extra and (shops.stripe_subscription_id is null
        or not r.canceled and not exists (select 1 from public.billing_subscriptions b
             where b.subscription_id = shops.stripe_subscription_id and not b.canceled))
      then p_subscription else shops.stripe_subscription_id end,
    last_billing_event_at = greatest(last_billing_event_at, p_created),
    last_billing_event_id = p_event_id
  where id = v_shop;
  perform app.billing_project(v_shop);
  return case when v_news then 'applied' else 'stale' end;
exception when unique_violation then
  return 'ignored'; -- customer already belongs to another shop
end
$$;

-- A one-time payment of ours: paid ('paid'), or the chance to pay it is over ('closed').
create function public.billing_order_event(
  p_event_id text, p_order uuid, p_customer text, p_amount bigint, p_state text, p_created timestamptz
) returns text language plpgsql security definer set search_path = ''
as $$
declare
  s public.shops;
  o public.billing_orders;
  v_family text;
begin
  if p_state not in ('paid', 'closed') or p_created is null or p_created <= 'epoch'::timestamptz then return 'ignored'; end if;
  select * into o from public.billing_orders where id = p_order;
  if not found then return 'unknown_shop'; end if;
  select * into s from public.shops where id = o.shop_id for update;
  if s.stripe_customer_id is distinct from p_customer then return 'ignored'; end if;
  select * into o from public.billing_orders where id = p_order for update;
  if p_state = 'closed' then
    update public.billing_orders set closed = true where id = p_order and paid_at is null;
    update public.billing_checkout_ops set status = 'expired', updated_at = now() where order_id = p_order and status in ('in_flight', 'open');
    return 'applied';
  end if;
  if coalesce(p_amount, -1) < o.amount_sen then return 'ignored'; end if;
  if o.paid_at is not null and o.paid_at <= p_created then return 'stale'; end if;
  update public.billing_orders set paid_at = p_created, closed = true where id = p_order;
  update public.billing_checkout_ops set status = 'completed', updated_at = now() where order_id = p_order and status in ('in_flight', 'open');
  select family into v_family from app.billing_products where product = o.product;
  -- Any other payment of this family still waiting is withdrawn: what it asked for may be paid for now.
  update public.billing_orders x set closed = true from app.billing_products bp
   where bp.product = x.product and bp.family = v_family and x.shop_id = o.shop_id and x.paid_at is null;
  if o.action = 'upgrade' then
    if v_family = 'hosting' then
      update public.shops set next_plan = null where id = o.shop_id;
    else
      update public.shops set next_books = null where id = o.shop_id;
    end if;
    update public.billing_subscriptions set reprice = true
     where shop_id = o.shop_id and family = v_family and bound and not extra and not canceled
       and o.product in ('pro', 'books_plus') and plan is distinct from o.product;
  end if;
  perform app.card_wait(o.shop_id, v_family);
  perform app.billing_project(o.shop_id);
  return 'applied';
end
$$;

-- Money given back. A payment is taken back once the refunds that went through (refunds less those that failed) reach what
-- was paid, or a dispute over it is lost. Safe to repeat and in any order: Stripe's own event times decide.
--   'refund'         p_amount: everything refunded on the charge as of that event
--   'refund_failed'  p_amount: the one refund that did not go through
--   p_ends: Stripe says the whole charge is refunded, or the dispute was lost. p_paid: what the charge took.
drop function public.billing_apply_reversal(text, text, text, text, text, timestamptz, text, bigint, boolean);
create function public.billing_apply_reversal(
  p_event_id text, p_kind text, p_customer text, p_subscription text, p_invoice text, p_period_end timestamptz,
  p_charge text, p_amount bigint, p_ends boolean, p_order uuid default null, p_created timestamptz default null, p_paid bigint default null
) returns text language plpgsql security definer set search_path = ''
as $$
declare
  s public.shops;
  v_key text := coalesce(p_order::text, p_invoice);
  v_void boolean;
  v_at timestamptz := coalesce(p_created, clock_timestamp());
  v_fallback bigint;
  v_family text;
  v_was boolean;
  v_over boolean;
begin
  select * into s from public.shops where stripe_customer_id = p_customer for update;
  if not found then return 'unknown_shop'; end if;
  insert into public.billing_reversals (event_id, shop_id, kind, charge_id, invoice_id, amount, ended_time, happened_at, paid)
    values (p_event_id, s.id, p_kind, p_charge, v_key, p_amount, p_ends and v_key is not null, v_at, p_paid)
    on conflict (event_id) do nothing;
  if not found then return 'stale'; end if;
  if v_key is null then return case when p_ends then 'ignored' else 'applied' end; end if;
  v_fallback := coalesce((select o.amount_sen from public.billing_orders o where o.id = p_order and o.shop_id = s.id),
                         (select i.amount from public.billing_invoices i where i.invoice_id = v_key and i.shop_id = s.id));
  select exists (select 1 from public.billing_reversals r where r.shop_id = s.id and r.invoice_id = v_key and r.kind = 'dispute' and r.ended_time)
      or exists (
        select 1
          from (select distinct on (x.charge_id) x.charge_id, x.amount, x.happened_at, x.ended_time
                  from public.billing_reversals x
                 where x.shop_id = s.id and x.invoice_id = v_key and x.kind = 'refund'
                 order by x.charge_id, x.happened_at desc, x.amount desc nulls last) c
         where coalesce(c.amount, 0)
               - coalesce((select sum(f.amount) from public.billing_reversals f where f.shop_id = s.id and f.kind = 'refund_failed'
                             and f.charge_id = c.charge_id and f.happened_at >= c.happened_at), 0)
               >= coalesce((select max(y.paid) from public.billing_reversals y where y.shop_id = s.id and y.charge_id = c.charge_id),
                           v_fallback,
                           (select max(y.amount) from public.billing_reversals y where y.shop_id = s.id and y.charge_id = c.charge_id and y.ended_time))
      ) into v_void;
  v_was := coalesce((select o.voided from public.billing_orders o where o.id = p_order and o.shop_id = s.id),
                    (select i.voided from public.billing_invoices i where i.invoice_id = p_invoice and i.shop_id = s.id), false);
  if p_order is not null then
    update public.billing_orders set voided = v_void where id = p_order and shop_id = s.id;
    if not found then return 'ignored'; end if;
    select bp.family into v_family from public.billing_orders o join app.billing_products bp on bp.product = o.product where o.id = p_order;
    -- An upgrade given back (or whose refund failed): the card renews at the plan that is left.
    update public.billing_subscriptions b set reprice = true
     where b.shop_id = s.id and b.family = v_family and b.bound and not b.extra and not b.canceled
       and exists (select 1 from public.billing_orders o where o.id = p_order and o.action = 'upgrade');
  elsif v_void or exists (select 1 from public.billing_invoices where invoice_id = p_invoice) or p_ends then
    insert into public.billing_invoices (invoice_id, subscription_id, shop_id, period_end, voided)
      values (p_invoice, p_subscription, s.id, p_period_end, v_void)
      on conflict (invoice_id) do update set voided = excluded.voided;
    -- The same for an upgrade a card was charged for: an invoice for no later period than one paid before it.
    update public.billing_subscriptions b set reprice = true
      from public.billing_invoices i
     where i.invoice_id = p_invoice and i.shop_id = s.id and b.subscription_id = i.subscription_id and not b.canceled
       and exists (select 1 from public.billing_invoices j where j.subscription_id = i.subscription_id and j.invoice_id <> i.invoice_id
                     and j.paid_at < i.paid_at and coalesce(j.amount, 1) > 0 and j.period_end >= i.period_end);
    select b.family into v_family from public.billing_invoices i join public.billing_subscriptions b on b.subscription_id = i.subscription_id
     where i.invoice_id = p_invoice and i.shop_id = s.id;
  end if;
  -- Only a payment actually taken back (or restored) touches a card's dates: a partial refund changes none. Nothing is
  -- ever charged because of it: with paid time left a waiting card moves to its end, without any the card is stopped.
  if v_was <> v_void and v_family is not null then
    perform app.card_wait(s.id, v_family);
    v_over := coalesce((app.billing_now(s.id, v_family)).ends <= now(), true);
    update public.billing_subscriptions set halted = v_over, stop_sent = stop_sent and not v_over
     where shop_id = s.id and family = v_family and bound and not canceled;
  end if;
  perform app.billing_project(s.id);
  return 'applied';
end
$$;

-- ---------------------------------------------------------------------------
-- Starting a payment
-- ---------------------------------------------------------------------------
drop function public.billing_begin_checkout(uuid, text);
-- The shop's single live checkout operation of one family, serialized by the shop row lock. jsonb:
--   {status:'no_shop'|'already_subscribed'|'selfhost'|'busy'|'deleting'}
--   {status:'ok', op_id, customer_id}        new (or resumed in-flight same-price) operation
--   {status:'open', session_url}             the same price already has an open session
--   {status:'switch', op_id, session_id}     another is open: expire it, close it, begin again
create function public.billing_begin_checkout(p_shop uuid, p_price text, p_family text default 'hosting')
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare s public.shops; o public.billing_checkout_ops; v_id uuid;
begin
  select * into s from public.shops where id = p_shop for update;
  if not found then return jsonb_build_object('status', 'no_shop'); end if;
  if s.plan = 'selfhost' then return jsonb_build_object('status', 'selfhost'); end if;
  if exists (select 1 from app.shop_deletions d where d.shop_id = p_shop) then return jsonb_build_object('status', 'deleting'); end if;
  if p_price not like 'once:%' and exists (select 1 from public.billing_subscriptions b
       where b.shop_id = p_shop and b.family = p_family and b.bound and not b.canceled
         and coalesce(app.card_problem(b.subscription_id), 'ending') = 'ending') then
    return jsonb_build_object('status', 'already_subscribed');
  end if;

  update public.billing_checkout_ops set status = 'expired', updated_at = now()
    where shop_id = p_shop and status in ('in_flight', 'open') and created_at < now() - interval '23 hours';
  -- A checkout that was never handed to the browser does not hold another choice for a day.
  update public.billing_checkout_ops set status = 'expired', updated_at = now()
    where shop_id = p_shop and status = 'in_flight' and price_id <> p_price and created_at < now() - interval '2 minutes';

  select * into o from public.billing_checkout_ops where shop_id = p_shop and family = p_family and status in ('in_flight', 'open');
  if found then
    if o.price_id = p_price then
      if o.status = 'open' then return jsonb_build_object('status', 'open', 'session_url', o.session_url); end if;
      return jsonb_build_object('status', 'ok', 'op_id', o.op_id, 'customer_id', s.stripe_customer_id, 'order_id', o.order_id);
    end if;
    if o.status = 'open' then
      return jsonb_build_object('status', 'switch', 'op_id', o.op_id, 'session_id', o.stripe_session_id);
    end if;
    return jsonb_build_object('status', 'busy');
  end if;

  insert into public.billing_checkout_ops (shop_id, price_id, family) values (p_shop, p_price, p_family) returning op_id into v_id;
  return jsonb_build_object('status', 'ok', 'op_id', v_id, 'customer_id', s.stripe_customer_id, 'order_id', null);
end
$$;

-- Devices and outlets in use.
create function app.plan_usage(p_shop uuid, out outlets integer, out devices integer)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select (select count(*)::int from outlets o where o.shop_id = p_shop and o.active),
         (select count(*)::int from app_users a where a.shop_id = p_shop and a.role in ('device', 'kitchen') and a.revoked_at is null)
$$;
revoke all on function app.plan_usage(uuid) from public, anon, authenticated, service_role;

-- One outlet and two devices: Starter, and the Event pass.
create function app.assert_fits_starter(p_shop uuid, p_plan text default 'Starter') returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare u record;
begin
  select * into u from app.plan_usage(p_shop);
  if u.outlets > 1 or u.devices > 2 then
    raise exception 'rejected: % allows 1 outlet and 2 devices, and this shop uses % and %. Switch off the extra outlets and remove the extra devices first, or choose Pro. Nothing is deleted.',
      p_plan, u.outlets, u.devices;
  end if;
end
$$;
revoke all on function app.assert_fits_starter(uuid, text) from public, anon, authenticated, service_role;

-- What choosing p_product with p_method means for this shop, decided and checked here. jsonb status:
--   'ok'            a Stripe Checkout: {mode: 'subscription'|'payment', op_id, customer_id, order_id, amount_sen, founding, trial_end}
--   'upgrade_card'  change the running subscription now; Stripe charges the difference: {subscription_id, founding}
--   'downgrade'     from the renewal: {subscription_id|null, founding} then billing_set_next
--   'keep'          drop a waiting downgrade: {subscription_id|null, founding}
--   the refusals of billing_begin_checkout, or 'already_paid' | 'closed_shop' | 'need_hosting' | 'need_event_shop' | 'too_far_ahead'
-- Invoices no longer to be paid are listed in void_invoices. cancel: {subscription_id, now, refunded} a card subscription
-- that this payment replaces. now: it has failed or does not cover the shop, and is stopped at Stripe (its open invoice
-- with it) before the payment page is made. known: the invoices of its already recorded here.
create function public.billing_begin(p_shop uuid, p_product text, p_method text, p_price text, p_founding_price text default null)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  s public.shops;
  pr app.billing_products;
  cur app.billing_products;
  h record;
  now_ record;
  v_sub public.billing_subscriptions;
  v_next text;
  v_founding boolean;
  v_problem text;
  v_failing boolean;
  v_replace boolean;
  v_bank_instead boolean;
  v_cancel jsonb;
  v_payable boolean;
  v_action text := 'buy';
  v_amount bigint;
  v_upgrade bigint;
  v_void jsonb;
  b jsonb;
  v_order uuid;
  v_price text := p_price;
  v_trial_end timestamptz;
begin
  select * into s from public.shops where id = p_shop for update;
  if not found then return jsonb_build_object('status', 'no_shop'); end if;
  if s.plan = 'selfhost' then return jsonb_build_object('status', 'selfhost'); end if;
  if exists (select 1 from app.shop_deletions d where d.shop_id = p_shop and d.closed_at is not null) then
    return jsonb_build_object('status', 'closed_shop');
  end if;
  if exists (select 1 from app.shop_deletions d where d.shop_id = p_shop) then return jsonb_build_object('status', 'deleting'); end if;
  select * into pr from app.billing_products where product = p_product;
  if not found or p_method not in ('card', 'bank') then raise exception 'rejected: bad payload'; end if;
  select * into now_ from app.billing_now(p_shop, pr.family);
  select * into h from app.billing_now(p_shop, 'hosting');
  select * into cur from app.billing_products where product = now_.product;
  select * into v_sub from public.billing_subscriptions
   where shop_id = p_shop and family = pr.family and bound and not extra and not canceled limit 1;
  v_problem := app.card_problem(v_sub.subscription_id);
  v_failing := v_problem is not null;
  -- A card that renews is the one way to pay. One that failed or does not cover the shop may be replaced by any payment; one
  -- that is ending, by a bank payment.
  v_replace := coalesce(v_problem in ('failed', 'stopped'), false);
  v_bank_instead := v_failing and p_method = 'bank';
  v_payable := now_.ends is null or now_.ends <= now() + interval '60 days';
  v_founding := coalesce(s.founding_until > now(), false);
  if v_founding then v_price := coalesce(nullif(p_founding_price, ''), p_price); end if;
  v_next := case pr.family when 'hosting' then s.next_plan else s.next_books end;

  if p_product = 'event' then
    if not exists (select 1 from public.settings st where st.shop_id = p_shop and st.edition = 'event') then
      return jsonb_build_object('status', 'need_event_shop');
    end if;
    if (h.ends > now() and h.product <> 'event') or (v_sub.subscription_id is not null and not v_failing) then
      return jsonb_build_object('status', 'already_paid');
    end if;
    -- At most 90 days of passes ahead.
    if h.ends > now() + interval '60 days' then return jsonb_build_object('status', 'too_far_ahead'); end if;
  elsif pr.family = 'books' and not coalesce(h.ends > now() and h.product in ('starter', 'pro'), false) then
    return jsonb_build_object('status', 'need_hosting');
  end if;

  -- Invoices waiting for another choice are withdrawn once a new one is made.
  select coalesce(jsonb_agg(o.stripe_invoice_id) filter (where o.stripe_invoice_id is not null), '[]') into v_void
    from public.billing_orders o join app.billing_products p on p.product = o.product
   where o.shop_id = p_shop and p.family = pr.family and o.paid_at is null and not o.closed and o.stripe_invoice_id is not null;

  -- A change while paid time is running: up now, down at the renewal.
  if p_product <> 'event' and (now_.ends > now() and cur.product <> 'event'
       or v_sub.subscription_id is not null and not v_replace and cur.product is not null) then
    v_upgrade := app.billing_upgrade_price(p_shop, p_product);
    if pr.rank < cur.rank then
      if pr.product = 'starter' then perform app.assert_fits_starter(p_shop); end if;
      -- The next year at the smaller plan, chosen already, is paid for like any other year.
      if not (p_method = 'bank' and v_payable and (v_bank_instead or v_sub.subscription_id is null and v_next is not distinct from p_product)) then
        return jsonb_build_object('status', 'downgrade', 'subscription_id', v_sub.subscription_id, 'founding', v_founding, 'void_invoices', v_void);
      end if;
    elsif v_upgrade is not null then
      -- Stripe can only charge the difference on a subscription that has been charged for the time in question. In a card's
      -- trial (time paid by bank), or on a failed one, the difference is its own payment.
      if v_sub.subscription_id is not null and not v_failing and exists (select 1 from public.billing_invoices i
           where i.subscription_id = v_sub.subscription_id and not i.voided and coalesce(i.amount, 1) > 0
             and i.period_end > now() and now_.ends <= i.period_end + interval '3 days') then
        return jsonb_build_object('status', 'upgrade_card', 'subscription_id', v_sub.subscription_id, 'founding', v_founding, 'void_invoices', v_void);
      end if;
      v_action := 'upgrade';
    elsif pr.rank = cur.rank and v_next is not null then
      return jsonb_build_object('status', 'keep', 'subscription_id', v_sub.subscription_id, 'founding', v_founding, 'void_invoices', v_void);
    end if;
  end if;
  if v_action = 'buy' and p_product <> 'event' then
    if v_sub.subscription_id is not null and not v_replace and not v_bank_instead then
      return jsonb_build_object('status', 'already_subscribed');
    end if;
    if p_method = 'bank' and cur.product is distinct from 'event' and not v_payable then
      return jsonb_build_object('status', 'already_paid');
    end if;
  end if;
  if p_product = 'starter' and v_action = 'buy' then perform app.assert_fits_starter(p_shop); end if;
  if p_product = 'event' then perform app.assert_fits_starter(p_shop, 'The Event pass'); end if;

  v_amount := case when v_action = 'upgrade' then v_upgrade else app.billing_amount(p_shop, p_product) end;

  if p_method = 'bank' or p_product = 'event' or v_action = 'upgrade' then
    v_price := 'once:' || p_product || ':' || v_action || ':' || v_amount;
  elsif now_.ends > now() + interval '3 days' and cur.product <> 'event' then
    v_trial_end := least(now_.ends, now() + interval '729 days'); -- time already paid by bank: the card is first charged when it ends
  end if;

  -- Paying the difference for an upgrade by card does not replace the card; every other payment made here does.
  if v_replace and (p_method = 'bank' or p_product = 'event' or v_action = 'buy') then
    v_cancel := jsonb_strip_nulls(jsonb_build_object('subscription_id', v_sub.subscription_id, 'now', true,
      'known', (select jsonb_agg(i.invoice_id) from public.billing_invoices i
                 where i.subscription_id = v_sub.subscription_id)));
  elsif v_bank_instead then
    v_cancel := jsonb_build_object('subscription_id', v_sub.subscription_id, 'now', false);
  end if;

  b := public.billing_begin_checkout(p_shop, v_price, pr.family);
  if b ->> 'status' = 'open' then return b || jsonb_build_object('cancel', v_cancel); end if;
  if b ->> 'status' <> 'ok' then return b; end if;
  update public.billing_checkout_ops set product = p_product where shop_id = p_shop and op_id = (b ->> 'op_id')::uuid;
  -- One live way to pay: a waiting invoice gives way to this page. The daily run sends another if this one is not paid.
  update public.billing_orders o set closed = true from app.billing_products p
   where p.product = o.product and p.family = pr.family and o.shop_id = p_shop and o.for_end is not null and o.paid_at is null;
  if v_price like 'once:%' then
    v_order := (b ->> 'order_id')::uuid;
    if v_order is null then
      insert into public.billing_orders (shop_id, product, action, amount_sen, upgrade_until)
        values (p_shop, p_product, v_action, v_amount, case when v_action = 'upgrade' then now_.ends end)
        returning id into v_order;
      update public.billing_checkout_ops set order_id = v_order where shop_id = p_shop and op_id = (b ->> 'op_id')::uuid;
    end if;
  end if;
  return b || jsonb_build_object('mode', case when v_price like 'once:%' then 'payment' else 'subscription' end, 'order_id', v_order,
    'amount_sen', v_amount, 'price', v_price, 'founding', v_founding, 'trial_end', v_trial_end, 'void_invoices', v_void,
    'cancel', v_cancel);
end
$$;

-- Stripe has ended this subscription at once, as asked before a bank payment.
create function public.billing_subscription_stopped(p_subscription text) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_shop uuid;
begin
  update public.billing_subscriptions set canceled = true, status_at = coalesce(status_at, now())
   where subscription_id = p_subscription returning shop_id into v_shop;
  if v_shop is not null then perform app.billing_project(v_shop); end if;
end
$$;

-- What the database has decided and Stripe has not done yet. The webhook and the daily run do these; each is safe to repeat.
--   void   withdraw an invoice nobody should pay any more
--   stop   no more renewals and the unpaid invoice withdrawn: a second subscription of a family (the owner is told on the
--          Billing page), or a card with no paid time left after money was given back
--   price  an upgrade paid or given back: the subscription renews at the price of the plan the shop will be on then,
--          worked out when this is read, so that an old try cannot undo a later choice
--   trial  what is paid ends elsewhere since (a bank payment, a refund): the card's first charge moves to that end, which
--          is always ahead
create function public.billing_todos() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(t.j), '[]'::jsonb) from (
    select jsonb_build_object('kind', 'void', 'id', o.id, 'invoiceId', o.stripe_invoice_id) as j from public.billing_orders o
     where o.closed and o.paid_at is null and o.stripe_invoice_id is not null and not o.withdrawn
    union all
    select jsonb_build_object('kind', 'stop', 'id', b.subscription_id) from public.billing_subscriptions b
     where b.bound and (b.extra and not coalesce(b.ending, false) or b.halted) and not b.canceled and not b.stop_sent
    union all
    select jsonb_build_object('kind', 'price', 'id', b.subscription_id, 'product', app.renewal_product(b.shop_id, b.family),
             'founding', coalesce((select s.founding_until > now() from public.shops s where s.id = b.shop_id), false))
      from public.billing_subscriptions b
     where b.reprice and not b.canceled and app.renewal_product(b.shop_id, b.family) is not null
    union all
    select jsonb_build_object('kind', 'trial', 'id', b.subscription_id, 'until', b.want_trial_end)
      from public.billing_subscriptions b
     where b.want_trial_end > now() and not b.canceled
       and not exists (select 1 from public.billing_invoices i where i.subscription_id = b.subscription_id and coalesce(i.amount, 1) > 0)) t
$$;

create function public.billing_todo_done(p_kind text, p_id text) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if p_kind = 'void' then
    update public.billing_orders set withdrawn = true where id = p_id::uuid;
  elsif p_kind = 'stop' then
    update public.billing_subscriptions set stop_sent = true where subscription_id = p_id;
  elsif p_kind = 'price' then
    update public.billing_subscriptions set reprice = false where subscription_id = p_id;
  elsif p_kind = 'trial' then
    update public.billing_subscriptions set want_trial_end = null where subscription_id = p_id;
  end if;
end
$$;

-- The owner gives up the payment pages still unfinished, after they have been expired at Stripe: what a page was for no
-- longer holds any limit. Money that still arrives counts all the same.
create function public.billing_drop_checkouts(p_shop uuid) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  perform 1 from public.shops where id = p_shop for update;
  update public.billing_orders set closed = true where shop_id = p_shop and paid_at is null
     and id in (select c.order_id from public.billing_checkout_ops c where c.shop_id = p_shop and c.status in ('in_flight', 'open'));
  update public.billing_checkout_ops set status = 'expired', updated_at = now() where shop_id = p_shop and status in ('in_flight', 'open');
end
$$;

-- A downgrade to start at the renewal, or (p_product null) no downgrade after all.
create function public.billing_set_next(p_shop uuid, p_family text, p_product text) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  perform 1 from public.shops where id = p_shop for update;
  if p_product = 'starter' then perform app.assert_fits_starter(p_shop); end if;
  if p_family = 'hosting' then
    update public.shops set next_plan = p_product where id = p_shop;
  elsif p_family = 'books' then
    update public.shops set next_books = p_product where id = p_shop;
  else
    raise exception 'rejected: bad payload';
  end if;
  -- The caller has just set the price at Stripe for this choice.
  update public.billing_subscriptions set reprice = false where shop_id = p_shop and family = p_family and not canceled;
  update public.billing_orders o set closed = true from app.billing_products p
   where p.product = o.product and p.family = p_family and o.shop_id = p_shop and o.paid_at is null;
end
$$;

-- Is this renewal invoice still wanted? Asked again just before it is sent.
create function public.billing_renewal_needed(p_order uuid) returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  o public.billing_orders;
  v_family text;
begin
  select * into o from public.billing_orders where id = p_order;
  if not found or o.closed or o.paid_at is not null or o.for_end is null then return false; end if;
  select family into v_family from app.billing_products where product = o.product;
  return o.for_end is not distinct from (app.billing_now(o.shop_id, v_family)).ends
     and not exists (select 1 from app.shop_deletions d where d.shop_id = o.shop_id)
     -- A card that renews, or a payment page open now, is the way to pay.
     and not exists (select 1 from public.billing_subscriptions b where b.shop_id = o.shop_id and b.family = v_family and b.bound
                       and not b.canceled and not coalesce(b.ending, false))
     and not exists (select 1 from public.billing_checkout_ops c where c.shop_id = o.shop_id and c.family = v_family
                       and c.status in ('in_flight', 'open') and c.created_at > now() - interval '23 hours');
end
$$;

-- For the daily job. Brings every paying shop up to date, then lists the renewal invoices to send: shops that pay by bank (or
-- whose card subscription is ending) and whose time ends within 30 days. A year that is still unpaid always has a way to be
-- paid: an invoice withdrawn is followed by another; a row whose invoice could not be made is listed again.
create function public.billing_renewals_due() returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  r record;
  f text;
  n record;
  s public.shops;
  v_product text;
begin
  for r in select distinct shop_id from (select shop_id from public.billing_orders where paid_at is not null
             union select shop_id from public.billing_invoices) x
  loop
    continue when exists (select 1 from app.shop_deletions d where d.shop_id = r.shop_id and d.closed_at is not null);
    perform app.billing_project(r.shop_id);
    select * into s from public.shops where id = r.shop_id;
    if s.plan = 'selfhost' or s.stripe_customer_id is null or exists (select 1 from app.shop_deletions d where d.shop_id = r.shop_id) then
      continue;
    end if;
    foreach f in array array['hosting', 'books'] loop
      select * into n from app.billing_now(r.shop_id, f);
      continue when n.ends is null or n.ends <= now() or n.ends > now() + interval '30 days' or n.product = 'event';
      continue when exists (select 1 from public.billing_subscriptions b where b.shop_id = r.shop_id and b.family = f and b.bound
                              and not b.canceled and not coalesce(b.ending, false));
      continue when exists (select 1 from public.billing_orders o join app.billing_products p on p.product = o.product
                             where o.shop_id = r.shop_id and p.family = f and o.for_end = n.ends and (o.paid_at is not null or not o.closed));
      continue when exists (select 1 from public.billing_checkout_ops c where c.shop_id = r.shop_id and c.family = f
                              and c.status in ('in_flight', 'open') and c.created_at > now() - interval '23 hours');
      -- Bookkeeping sits on top of hosting: no invoice for it when hosting is not paid beyond today.
      continue when f = 'books' and not coalesce((app.billing_now(r.shop_id, 'hosting')).ends > now(), false);
      v_product := coalesce(case f when 'hosting' then s.next_plan else s.next_books end, n.product);
      insert into public.billing_orders (shop_id, product, action, amount_sen, for_end)
        values (r.shop_id, v_product, 'buy', app.billing_amount(r.shop_id, v_product, n.ends), n.ends);
    end loop;
  end loop;
  return coalesce((select jsonb_agg(jsonb_build_object('orderId', o.id, 'shopId', o.shop_id, 'customerId', sh.stripe_customer_id,
                      'product', o.product, 'amountSen', o.amount_sen, 'endsAt', o.for_end) order by o.for_end, o.id)
                     from public.billing_orders o join public.shops sh on sh.id = o.shop_id
                    where o.for_end is not null and o.stripe_invoice_id is null and public.billing_renewal_needed(o.id)), '[]');
end
$$;

create function public.billing_invoice_sent(p_order uuid, p_invoice text, p_url text) returns void
language sql security definer set search_path = ''
as $$ update public.billing_orders set stripe_invoice_id = p_invoice, url = p_url where id = p_order $$;

-- The cron job's target, like schedule_shop_purge(). Vault secrets billing_renew_url and billing_renew_cron_secret.
create function public.schedule_billing_renewals() returns bigint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'billing_renew_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'billing_renew_cron_secret';
  if coalesce(v_url, '') = '' or coalesce(v_secret, '') = '' then
    raise exception 'rejected: billing renewals are not configured (vault secrets billing_renew_url and billing_renew_cron_secret)';
  end if;
  return net.http_post(url := v_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret), timeout_milliseconds := 90000);
end
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.billing_apply_event(text, text, uuid, text, text, timestamptz, uuid, text, jsonb)',
    'public.billing_order_event(text, uuid, text, bigint, text, timestamptz)',
    'public.billing_apply_reversal(text, text, text, text, text, timestamptz, text, bigint, boolean, uuid, timestamptz, bigint)',
    'public.billing_subscription_stopped(text)', 'public.billing_todos()', 'public.billing_todo_done(text, text)',
    'public.billing_renewal_needed(uuid)',
    'public.billing_begin_checkout(uuid, text, text)', 'public.billing_begin(uuid, text, text, text, text)',
    'public.billing_drop_checkouts(uuid)', 'public.billing_set_next(uuid, text, text)', 'public.billing_renewals_due()', 'public.billing_invoice_sent(uuid, text, text)',
    'public.schedule_billing_renewals()'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- What the screens are told is the plan that applies today.
select app.patch_function_text('public.bo_whoami()'::regprocedure,
  $find$'plan', s.plan,$find$, $new$'plan', case when v_shop is null then null else app.plan_now(v_shop) end,$new$);
-- A paying owner, for the limits of moving a Solo shop.
select app.patch_function_text('app.import_over(uuid,boolean)'::regprocedure,
  $find$s.plan in ('monthly', 'yearly')$find$, $new$s.plan in ('starter', 'pro')$new$);
