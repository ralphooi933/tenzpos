-- paid_until (shops.current_period_end) moves only when Stripe says an invoice was PAID.
--
-- Stripe starts a new period before it charges for it, so the subscription events carry the new period end even when the
-- renewal then fails. And it delivers events late, twice and in any order. So each subscription's facts are kept in one
-- row, each fact combined in a way that does not depend on arrival order, and the shop is a projection of that row:
--   paid_until  the latest period end of any paid invoice (only ever grows)
--   canceled    once true, stays true (Stripe never revives a subscription)
--   status/plan the newest event's (by event.created, then a fixed tie-break)
-- An event that arrives before its subscription is bound to the shop is kept in that row and applied on binding.

create table public.billing_subscriptions (
  subscription_id text primary key,
  shop_id uuid not null references public.shops (id) on delete cascade,
  customer_id text not null,
  paid_until timestamptz null,
  canceled boolean not null default false,
  status text null check (status in ('active', 'past_due')),
  status_at timestamptz null,
  status_event text null,
  plan text null check (plan in ('monthly', 'yearly')),
  plan_at timestamptz null,
  plan_event text null
);
alter table public.billing_subscriptions enable row level security;
revoke all on public.billing_subscriptions from public, anon, authenticated, service_role;

-- Shops already subscribed keep what they have.
insert into public.billing_subscriptions (subscription_id, shop_id, customer_id, paid_until, canceled, status, status_at, status_event, plan, plan_at, plan_event)
select s.stripe_subscription_id, s.id, s.stripe_customer_id, s.current_period_end, s.plan_status = 'canceled',
       case when s.plan_status in ('active', 'past_due') then s.plan_status end, s.last_billing_event_at, s.last_billing_event_id,
       case when s.plan in ('monthly', 'yearly') then s.plan end, s.last_billing_event_at, s.last_billing_event_id
  from public.shops s
 where s.stripe_subscription_id is not null and s.stripe_customer_id is not null
on conflict (subscription_id) do nothing;

-- Same signature and grants as before. Returns 'applied' | 'stale' | 'ignored' | 'unknown_shop'.
create or replace function public.billing_apply_event(
  p_kind text, p_event_id text, p_shop uuid, p_customer text, p_subscription text, p_created timestamptz,
  p_op uuid, p_price text, p_patch jsonb
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.shops%rowtype;
  r public.billing_subscriptions%rowtype;
  v_shop uuid := p_shop;
  v_status text := p_patch ->> 'plan_status';
  v_plan text := case when p_patch ->> 'plan' in ('monthly', 'yearly') then p_patch ->> 'plan' end;
  v_paid timestamptz;
  v_op public.billing_checkout_ops%rowtype;
  v_bound boolean;
  v_news boolean := false;
  v_new_status text;
  v_new_plan text;
  v_new_period timestamptz;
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

  -- Money first: only a PAID invoice carries paid time. Nothing else may, whatever its patch says.
  if p_kind = 'invoice' and v_status = 'active' then v_paid := (p_patch ->> 'current_period_end')::timestamptz; end if;

  insert into public.billing_subscriptions (subscription_id, shop_id, customer_id) values (p_subscription, v_shop, p_customer)
    on conflict (subscription_id) do nothing;
  select * into r from public.billing_subscriptions where subscription_id = p_subscription for update;
  if r.shop_id <> v_shop or r.customer_id <> p_customer then return 'ignored'; end if;

  if v_paid is not null and (r.paid_until is null or v_paid > r.paid_until) then
    r.paid_until := v_paid;
    v_news := true;
  end if;
  if v_status = 'canceled' then
    if not r.canceled then r.canceled := true; v_news := true; end if;
  elsif v_status in ('active', 'past_due') and (r.status_at is null
      -- Same second: 'active' beats 'past_due'.
      or (p_created, (v_status = 'active')::int, p_event_id) > (r.status_at, coalesce((r.status = 'active')::int, 0), coalesce(r.status_event, ''))) then
    r.status := v_status; r.status_at := p_created; r.status_event := p_event_id;
    v_news := true;
  end if;
  if v_plan is not null and (r.plan_at is null or (p_created, p_event_id) > (r.plan_at, coalesce(r.plan_event, ''))) then
    r.plan := v_plan; r.plan_at := p_created; r.plan_event := p_event_id;
    v_news := true;
  end if;
  update public.billing_subscriptions set paid_until = r.paid_until, canceled = r.canceled, status = r.status, status_at = r.status_at,
         status_event = r.status_event, plan = r.plan, plan_at = r.plan_at, plan_event = r.plan_event
   where subscription_id = p_subscription;

  v_bound := s.stripe_subscription_id is not distinct from p_subscription;
  if not v_bound then
    -- Kept above; applied when the subscription is bound. Invoices and cancellations never bind.
    if p_kind = 'invoice' or coalesce(v_status, '') = 'canceled' then return 'ignored'; end if;
    -- A live shop keeps its subscription, and an old event cannot bring a dead one back.
    if s.stripe_subscription_id is not null
       and (s.plan_status <> 'canceled' or p_created < coalesce(s.last_billing_event_at, p_created)) then
      return 'ignored';
    end if;
    -- Only a subscription that came out of one of this shop's own checkout operations may be bound.
    select * into v_op from public.billing_checkout_ops
      where shop_id = v_shop and op_id = p_op and status in ('in_flight', 'open', 'completed');
    if not found then return 'ignored'; end if;
    if p_kind = 'checkout' and p_price is distinct from v_op.price_id then return 'ignored'; end if;
  end if;

  if p_kind = 'checkout' and p_op is not null then
    update public.billing_checkout_ops set status = 'completed', updated_at = pg_catalog.now()
      where shop_id = v_shop and op_id = p_op and status in ('in_flight', 'open');
  end if;

  v_new_status := case when r.canceled then 'canceled' else coalesce(r.status, s.plan_status) end;
  -- A paid invoice ends the trial, and revives a cancelled shop that has subscribed again.
  if r.paid_until is not null and not r.canceled and (v_new_status = 'trialing' or (r.status is null and v_new_status = 'canceled')) then
    v_new_status := 'active';
  end if;
  v_new_plan := coalesce(r.plan, s.plan); -- 'selfhost' is never set from an event
  v_new_period := greatest(s.current_period_end, r.paid_until);

  if v_bound and not v_news
     and (v_new_status, v_new_plan, v_new_period) is not distinct from (s.plan_status, s.plan, s.current_period_end) then
    return 'stale';
  end if;

  update public.shops set
    stripe_customer_id = p_customer,
    stripe_subscription_id = p_subscription,
    plan = v_new_plan,
    plan_status = v_new_status,
    current_period_end = v_new_period,
    last_billing_event_at = greatest(last_billing_event_at, p_created),
    last_billing_event_id = p_event_id
  where id = v_shop;
  return 'applied';
exception when unique_violation then
  return 'ignored'; -- customer already belongs to another shop
end $$;
