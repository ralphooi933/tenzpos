-- Hosted billing (Stripe). Everything the billing Edge Functions need from the database, service role only.
-- public.shops already exists; this adds billing columns and objects to it.
-- Every security-definer function has search_path '' and schema-qualifies every object it touches.

alter table public.shops add column if not exists last_billing_event_at timestamptz null;  -- Stripe event.created last applied
alter table public.shops add column if not exists last_billing_event_id text null;         -- its event id: the tie-breaker

-- One shop per Stripe customer: webhook lookups by customer are unambiguous.
create unique index if not exists shops_stripe_customer_id_uq on public.shops (stripe_customer_id) where stripe_customer_id is not null;

-- Processed webhook events. A 'processing' row older than the stale window can be reclaimed; every claim
-- gets a fresh token and finish/release must present it, so a stale worker cannot touch a reclaimed row.
create table if not exists public.billing_events (
  event_id text primary key,
  type text not null,
  status text not null default 'processing' check (status in ('processing', 'processed')),
  claim_token uuid not null default pg_catalog.gen_random_uuid(),
  claimed_at timestamptz not null default now(),
  received_at timestamptz not null default now()
);
alter table public.billing_events enable row level security;
revoke all on public.billing_events from public, anon, authenticated;

-- Checkout operations: the durable per-shop state kept across the Stripe calls. op_id is the Stripe Idempotency-Key.
create table if not exists public.billing_checkout_ops (
  shop_id uuid not null references public.shops (id) on delete cascade,
  op_id uuid not null default pg_catalog.gen_random_uuid(),
  price_id text not null,
  stripe_session_id text null,
  session_url text null,
  status text not null default 'in_flight' check (status in ('in_flight', 'open', 'completed', 'expired')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shop_id, op_id)
);
-- At most one non-final operation per shop.
create unique index if not exists billing_checkout_ops_one_live_uq on public.billing_checkout_ops (shop_id) where status in ('in_flight', 'open');
alter table public.billing_checkout_ops enable row level security;
revoke all on public.billing_checkout_ops from public, anon, authenticated;

-- jsonb {status:'claimed', token} (process it), {status:'processed'} (true duplicate), {status:'processing'} (retry later).
create or replace function public.billing_claim_event(p_id text, p_type text, p_stale_seconds integer default 300)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_status text; v_claimed timestamptz; v_token uuid;
begin
  insert into public.billing_events (event_id, type) values (p_id, p_type)
    on conflict (event_id) do nothing returning claim_token into v_token;
  if v_token is not null then return pg_catalog.jsonb_build_object('status', 'claimed', 'token', v_token); end if;
  select status, claimed_at into v_status, v_claimed from public.billing_events where event_id = p_id for update;
  if v_status = 'processed' then return pg_catalog.jsonb_build_object('status', 'processed'); end if;
  if v_claimed < pg_catalog.now() - pg_catalog.make_interval(secs => p_stale_seconds) then
    v_token := pg_catalog.gen_random_uuid();
    update public.billing_events set claimed_at = pg_catalog.now(), claim_token = v_token where event_id = p_id;
    return pg_catalog.jsonb_build_object('status', 'claimed', 'token', v_token);
  end if;
  return pg_catalog.jsonb_build_object('status', 'processing');
end $$;

-- Both return whether this token still owned the claim.
create or replace function public.billing_finish_event(p_id text, p_token uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.billing_events set status = 'processed' where event_id = p_id and claim_token = p_token and status = 'processing';
  get diagnostics n = row_count;
  return n = 1;
end $$;

create or replace function public.billing_release_event(p_id text, p_token uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  delete from public.billing_events where event_id = p_id and claim_token = p_token and status = 'processing';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- The atomic, conditional apply of one verified Stripe event.
--   p_shop: the shop the verified event names (null for invoices and events without our metadata: found by customer id)
--   p_op / p_price: the checkout operation id and price id our server wrote into the event metadata
-- A subscription id may be bound (first time, or after a cancellation) only when p_op is a checkout operation of
-- that shop. Returns 'applied' | 'stale' | 'ignored' | 'unknown_shop'.
create or replace function public.billing_apply_event(
  p_kind text, p_event_id text, p_shop uuid, p_customer text, p_subscription text, p_created timestamptz,
  p_op uuid, p_price text, p_patch jsonb
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.shops%rowtype;
  v_shop uuid := p_shop;
  v_status text := p_patch ->> 'plan_status';
  v_op public.billing_checkout_ops%rowtype;
  v_rebind boolean;
  v_rows integer;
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

  v_rebind := s.stripe_subscription_id is distinct from p_subscription;
  if v_rebind then
    if p_kind = 'invoice' then return 'ignored'; end if;                        -- must be the shop's own subscription
    if s.stripe_subscription_id is not null and s.plan_status <> 'canceled' then return 'ignored'; end if; -- live shop keeps its subscription
    if coalesce(v_status, '') = 'canceled' then return 'ignored'; end if;       -- never bind a subscription that is already over
    -- Only a subscription that came out of one of this shop's own checkout operations may be bound.
    select * into v_op from public.billing_checkout_ops
      where shop_id = v_shop and op_id = p_op and status in ('in_flight', 'open', 'completed');
    if not found then return 'ignored'; end if;
    if p_kind = 'checkout' and p_price is distinct from v_op.price_id then return 'ignored'; end if;
  end if;

  -- Order by (event.created, event id).
  if s.last_billing_event_at is not null
     and (p_created, p_event_id) < (s.last_billing_event_at, coalesce(s.last_billing_event_id, '')) then
    return 'stale';
  end if;

  update public.shops set
    stripe_customer_id = p_customer,
    stripe_subscription_id = p_subscription,
    -- 'selfhost' is never set from an event: only create_shop (from app.deployment_config) makes a selfhost shop.
    plan = case when p_patch ->> 'plan' in ('trial', 'monthly', 'yearly') then p_patch ->> 'plan' else plan end,
    plan_status = coalesce(v_status, plan_status),
    current_period_end = coalesce((p_patch ->> 'current_period_end')::timestamptz, current_period_end),
    last_billing_event_at = p_created,
    last_billing_event_id = p_event_id
  where id = v_shop
    and (stripe_customer_id is null or stripe_customer_id = p_customer)
    and (stripe_subscription_id is not distinct from s.stripe_subscription_id);
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then return 'ignored'; end if;

  if p_kind = 'checkout' and p_op is not null then
    update public.billing_checkout_ops set status = 'completed', updated_at = pg_catalog.now()
      where shop_id = v_shop and op_id = p_op and status in ('in_flight', 'open');
  end if;
  return 'applied';
exception when unique_violation then
  return 'ignored'; -- customer already belongs to another shop
end $$;

-- Starts or resumes the shop's single live checkout operation, serialized by the shop row lock. jsonb:
--   {status:'no_shop'|'already_subscribed'|'selfhost'|'busy'}
--   {status:'ok', op_id, customer_id}                     new (or resumed in-flight same-plan) operation: call Stripe with op_id
--   {status:'open', session_url}                          same plan already has an open session: reuse it
--   {status:'switch', op_id, session_id}                  a different plan is open: expire that Stripe session, call
--                                                         billing_close_checkout_op, then begin again
-- A different plan while another is in flight is 'busy'. Operations older than 23 h (Stripe sessions last 24 h) are expired.
create or replace function public.billing_begin_checkout(p_shop uuid, p_price text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.shops%rowtype; o public.billing_checkout_ops%rowtype; v_id uuid;
begin
  select * into s from public.shops where id = p_shop for update;
  if not found then return pg_catalog.jsonb_build_object('status', 'no_shop'); end if;
  if s.plan = 'selfhost' then return pg_catalog.jsonb_build_object('status', 'selfhost'); end if;
  if s.stripe_subscription_id is not null and s.plan in ('monthly', 'yearly') and s.plan_status in ('active', 'past_due') then
    return pg_catalog.jsonb_build_object('status', 'already_subscribed');
  end if;

  update public.billing_checkout_ops set status = 'expired', updated_at = pg_catalog.now()
    where shop_id = p_shop and status in ('in_flight', 'open') and created_at < pg_catalog.now() - interval '23 hours';

  select * into o from public.billing_checkout_ops where shop_id = p_shop and status in ('in_flight', 'open');
  if found then
    if o.price_id = p_price then
      if o.status = 'open' then return pg_catalog.jsonb_build_object('status', 'open', 'session_url', o.session_url); end if;
      return pg_catalog.jsonb_build_object('status', 'ok', 'op_id', o.op_id, 'customer_id', s.stripe_customer_id);
    end if;
    if o.status = 'open' then
      return pg_catalog.jsonb_build_object('status', 'switch', 'op_id', o.op_id, 'session_id', o.stripe_session_id);
    end if;
    return pg_catalog.jsonb_build_object('status', 'busy');
  end if;

  insert into public.billing_checkout_ops (shop_id, price_id) values (p_shop, p_price) returning op_id into v_id;
  return pg_catalog.jsonb_build_object('status', 'ok', 'op_id', v_id, 'customer_id', s.stripe_customer_id);
end $$;

create or replace function public.billing_save_checkout_session(p_shop uuid, p_op uuid, p_session text, p_url text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.billing_checkout_ops set stripe_session_id = p_session, session_url = p_url, status = 'open', updated_at = pg_catalog.now()
    where shop_id = p_shop and op_id = p_op and status = 'in_flight';
  get diagnostics n = row_count;
  return n = 1;
end $$;

create or replace function public.billing_close_checkout_op(p_shop uuid, p_op uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.billing_checkout_ops set status = 'expired', updated_at = pg_catalog.now()
    where shop_id = p_shop and op_id = p_op and status in ('in_flight', 'open');
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Links a freshly created Stripe customer once; returns the customer id the shop ends up with (the winner).
create or replace function public.billing_bind_customer(p_shop uuid, p_customer text) returns text
language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  update public.shops set stripe_customer_id = p_customer where id = p_shop and stripe_customer_id is null;
  select stripe_customer_id into v from public.shops where id = p_shop;
  if v is null then raise exception 'billing_bind_customer: shop not found or customer taken'; end if;
  return v;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.billing_claim_event(text, text, integer)', 'public.billing_finish_event(text, uuid)',
    'public.billing_release_event(text, uuid)',
    'public.billing_apply_event(text, text, uuid, text, text, timestamptz, uuid, text, jsonb)',
    'public.billing_begin_checkout(uuid, text)', 'public.billing_save_checkout_session(uuid, uuid, text, text)',
    'public.billing_close_checkout_op(uuid, uuid)', 'public.billing_bind_customer(uuid, text)'
  ] loop
    execute format('revoke all on function %s from public', f);
    execute format('revoke all on function %s from anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
