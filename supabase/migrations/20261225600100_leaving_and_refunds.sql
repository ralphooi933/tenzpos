-- Stopping the renewal of a shop that is leaving is the server's job, money given back takes its time back, and a plan
-- set to end says so.

-- ---------------------------------------------------------------------------
-- A shop that asked to be deleted stops renewing
-- ---------------------------------------------------------------------------
alter table app.shop_deletions add column renewal_stopped_at timestamptz null; -- set only when Stripe has confirmed
alter table app.shop_deletions add column claimed_at timestamptz null;         -- the purge has begun: no way back

-- A subscription or customer that turns up afterwards has to be stopped too.
create function app.deletion_renewal_again() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if (new.stripe_subscription_id, new.stripe_customer_id) is distinct from (old.stripe_subscription_id, old.stripe_customer_id) then
    update app.shop_deletions set renewal_stopped_at = null where shop_id = new.id;
  end if;
  return null;
end
$$;
revoke all on function app.deletion_renewal_again() from public, anon, authenticated, service_role;
create trigger deletion_renewal_again after update of stripe_subscription_id, stripe_customer_id on shops
  for each row execute function app.deletion_renewal_again();

create or replace function public.bo_deletion_status() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
begin
  return (select jsonb_build_object('shopName', s.name, 'requestedAt', d.requested_at, 'purgeAfter', d.purge_after,
                   'automatic', (select c.purge_enabled from app.deployment_config c),
                   'renewal', case when d.shop_id is null or s.stripe_customer_id is null then 'none'
                                   when d.renewal_stopped_at is not null then 'stopped' else 'pending' end)
            from shops s left join app.shop_deletions d on d.shop_id = s.id where s.id = v_shop);
end
$$;

-- Also says what happens to the subscription: 'none', 'ends' (renewal was switched off and stays off) or 'continues'.
create or replace function public.bo_cancel_shop_deletion() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
  d app.shop_deletions;
  v_sub text;
begin
  select * into d from app.shop_deletions where shop_id = v_shop for update;
  if d.claimed_at is not null then
    raise exception 'rejected: the deletion has started';
  end if;
  select case when s.stripe_subscription_id is null or s.plan_status = 'canceled' then 'none'
              when d.renewal_stopped_at is not null or s.cancel_at_period_end then 'ends' else 'continues' end
    into v_sub from shops s where s.id = v_shop;
  delete from app.shop_deletions where shop_id = v_shop;
  if found then
    perform app.audit_write(v_shop, 'shop.delete_cancelled', 'shop', v_shop::text, null, null);
  end if;
  return public.bo_deletion_status() || jsonb_build_object('subscription', v_sub);
end
$$;

-- For the scheduled run: the shops whose renewal is still to be stopped, and the record that it was.
create function public.shops_renewals_to_stop() returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('shopId', s.id, 'stripeCustomerId', s.stripe_customer_id,
                                               'stripeSubscriptionId', s.stripe_subscription_id) order by d.requested_at), '[]'::jsonb)
    from app.shop_deletions d join shops s on s.id = d.shop_id
   where d.renewal_stopped_at is null and s.stripe_customer_id is not null
$$;

create function public.shop_renewal_stopped(p_shop uuid) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ update app.shop_deletions set renewal_stopped_at = now() where shop_id = p_shop $$;

-- Before anything outside the database is removed: is this deletion still due? From here it cannot be cancelled.
create function public.claim_shop_purge(p_shop uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update app.shop_deletions set claimed_at = coalesce(claimed_at, now())
   where shop_id = p_shop and purge_after <= now() and (select c.purge_enabled from app.deployment_config c);
  return found;
end
$$;

revoke all on function public.shops_renewals_to_stop(), public.shop_renewal_stopped(uuid), public.claim_shop_purge(uuid)
  from public, anon, authenticated;
grant execute on function public.shops_renewals_to_stop(), public.shop_renewal_stopped(uuid), public.claim_shop_purge(uuid)
  to service_role;

-- No new checkout while the shop waits to be deleted. And a checkout that was never handed to the browser (no page was
-- saved for it) does not hold the other plan for a day.
select app.patch_function_text('public.billing_begin_checkout(uuid,text)'::regprocedure,
  $find$if s.plan = 'selfhost' then return pg_catalog.jsonb_build_object('status', 'selfhost'); end if;$find$,
  $new$if s.plan = 'selfhost' then return pg_catalog.jsonb_build_object('status', 'selfhost'); end if;
  if exists (select 1 from app.shop_deletions d where d.shop_id = p_shop) then return pg_catalog.jsonb_build_object('status', 'deleting'); end if;
  update public.billing_checkout_ops set status = 'expired', updated_at = pg_catalog.now()
    where shop_id = p_shop and status = 'in_flight' and price_id <> p_price and created_at < pg_catalog.now() - interval '2 minutes';$new$);

-- ---------------------------------------------------------------------------
-- A plan set to end with the paid period
-- ---------------------------------------------------------------------------
alter table shops add column cancel_at_period_end boolean not null default false;
alter table billing_subscriptions add column ending boolean not null default false;
alter table billing_subscriptions add column ending_at timestamptz null;

select app.patch_function_text('public.bo_whoami()'::regprocedure,
  $find$'currentPeriodEnd', s.current_period_end,$find$,
  $new$'currentPeriodEnd', s.current_period_end, 'cancelAtPeriodEnd', s.cancel_at_period_end,$new$);

-- ---------------------------------------------------------------------------
-- Money given back
-- ---------------------------------------------------------------------------
-- What each paid invoice bought, so that one of them can be taken back.
create table public.billing_invoices (
  invoice_id text primary key,
  subscription_id text null,
  shop_id uuid not null references public.shops (id) on delete cascade,
  period_end timestamptz null,
  voided boolean not null default false
);
-- Every refund and dispute Stripe reported, whether or not it changed anything.
create table public.billing_reversals (
  event_id text primary key,
  shop_id uuid not null references public.shops (id) on delete cascade,
  kind text not null check (kind in ('refund', 'dispute')),
  charge_id text not null,
  invoice_id text null,
  amount bigint null,
  ended_time boolean not null,
  at timestamptz not null default now()
);
alter table public.billing_invoices enable row level security;
alter table public.billing_reversals enable row level security;
revoke all on public.billing_invoices, public.billing_reversals from public, anon, authenticated, service_role;

select app.patch_function_text('public.billing_apply_event(text,text,uuid,text,text,timestamptz,uuid,text,jsonb)'::regprocedure,
  $find$if v_paid is not null and (r.paid_until is null or v_paid > r.paid_until) then$find$,
  $new$if v_paid is not null and p_patch ->> 'invoice_id' is not null then
    insert into public.billing_invoices (invoice_id, subscription_id, shop_id, period_end)
      values (p_patch ->> 'invoice_id', p_subscription, v_shop, v_paid) on conflict (invoice_id) do nothing;
    -- Given back already (the refund can arrive first): it buys nothing.
    if exists (select 1 from public.billing_invoices i where i.invoice_id = p_patch ->> 'invoice_id' and i.voided) then v_paid := null; end if;
  end if;
  if p_patch ? 'cancel_at_period_end' and (r.ending_at is null or p_created >= r.ending_at) then
    if r.ending is distinct from (p_patch ->> 'cancel_at_period_end')::boolean then v_news := true; end if;
    r.ending := (p_patch ->> 'cancel_at_period_end')::boolean;
    update public.billing_subscriptions set ending = r.ending, ending_at = p_created where subscription_id = p_subscription;
  end if;
  if v_paid is not null and (r.paid_until is null or v_paid > r.paid_until) then$new$);
select app.patch_function_text('public.billing_apply_event(text,text,uuid,text,text,timestamptz,uuid,text,jsonb)'::regprocedure,
  $find$current_period_end = v_new_period,$find$,
  $new$current_period_end = v_new_period,
    cancel_at_period_end = r.ending and v_new_status <> 'canceled',$new$);

-- p_ends: the whole charge was refunded, or a dispute over it was lost. Safe to repeat and in any order.
create function public.billing_apply_reversal(
  p_event_id text, p_kind text, p_customer text, p_subscription text, p_invoice text, p_period_end timestamptz,
  p_charge text, p_amount bigint, p_ends boolean
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.shops%rowtype;
  v_left timestamptz;
  v_new timestamptz;
begin
  select * into s from public.shops where stripe_customer_id = p_customer for update;
  if not found then return 'unknown_shop'; end if;
  insert into public.billing_reversals (event_id, shop_id, kind, charge_id, invoice_id, amount, ended_time)
    values (p_event_id, s.id, p_kind, p_charge, p_invoice, p_amount, p_ends and p_invoice is not null)
    on conflict (event_id) do nothing;
  if not found then return 'stale'; end if;
  if not p_ends then return 'applied'; end if;
  if p_invoice is null then return 'ignored'; end if;

  insert into public.billing_invoices (invoice_id, subscription_id, shop_id, period_end, voided)
    values (p_invoice, p_subscription, s.id, p_period_end, true)
    on conflict (invoice_id) do update set voided = true;
  select pg_catalog.max(i.period_end) into v_left from public.billing_invoices i where i.shop_id = s.id and not i.voided;
  update public.billing_subscriptions b
     set paid_until = (select pg_catalog.max(i.period_end) from public.billing_invoices i where i.subscription_id = b.subscription_id and not i.voided)
   where b.shop_id = s.id and b.subscription_id = p_subscription;
  -- Only the period the shop is living on ends its time; an old invoice given back changes nothing now.
  if s.current_period_end is null or p_period_end is null or p_period_end >= s.current_period_end then
    -- Read-only at once when nothing else paid is left: no days of grace on money given back.
    v_new := case when v_left > pg_catalog.now() then v_left else pg_catalog.now() - interval '7 days 1 second' end;
    update public.shops set current_period_end = v_new where id = s.id;
  end if;
  return 'applied';
end $$;
revoke all on function public.billing_apply_reversal(text, text, text, text, text, timestamptz, text, bigint, boolean)
  from public, anon, authenticated;
grant execute on function public.billing_apply_reversal(text, text, text, text, text, timestamptz, text, bigint, boolean) to service_role;
