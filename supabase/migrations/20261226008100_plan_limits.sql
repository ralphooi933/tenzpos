-- What each plan allows, enforced where the rows are written, so calls that skip the screens meet it too:
--   Starter and the Event pass: 1 outlet, 2 devices. Pro and the free trial: 3 outlets, 6 devices, QR ordering, kitchen display.
--   Solo and self-hosted: no limits.
-- A limit only refuses something NEW (an outlet, a device, switching QR ordering on). No sale, shift or sync is ever refused
-- for it, and nothing is deleted or switched off for being over it. QR ordering and the kitchen display stop answering on a
-- plan without them.

create function app.plan_has_pro(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select coalesce(app.plan_now(p_shop) in ('trial', 'pro', 'selfhost'), false) $$;

-- null: no limit. A smaller plan that is waiting for the renewal, being bought, or paid for a later period already stops
-- additions past what it allows.
create function app.plan_caps(p_shop uuid, out outlets integer, out devices integer, out pending boolean)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_plan text := app.plan_now(p_shop);
begin
  if v_plan = 'selfhost' or v_plan is null then
    return;
  end if;
  outlets := 1; devices := 2; pending := false;
  if v_plan in ('trial', 'pro')
     and not exists (select 1 from shops where id = p_shop and next_plan = 'starter')
     and not exists (select 1 from app.billing_segments(p_shop, 'hosting') g where g.starts > now() and g.product in ('starter', 'event')) then
    -- Held back only while a payment page for the smaller plan is unfinished; the owner can drop it on the Billing page.
    pending := exists (select 1 from billing_checkout_ops c where c.shop_id = p_shop and c.product in ('starter', 'event')
                         and c.status in ('in_flight', 'open') and c.created_at > now() - interval '23 hours');
    if not pending then outlets := 3; devices := 6; end if;
  end if;
end
$$;
revoke all on function app.plan_has_pro(uuid), app.plan_caps(uuid) from public, anon, authenticated, service_role;

-- What a shop has beyond what the plan that applies now allows, for the owner to switch off. Nothing is stopped for it here:
-- QR ordering and the kitchen screen already do not answer on a plan without them. Null: nothing.
create function app.plan_over(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_plan text := app.plan_now(p_shop);
  u record;
  v jsonb;
begin
  if v_plan is null or v_plan = 'selfhost' then return null; end if;
  select * into u from app.plan_usage(p_shop);
  v := jsonb_build_object(
    'outlets', greatest(u.outlets - case when v_plan in ('trial', 'pro') then 3 else 1 end, 0),
    'devices', greatest(u.devices - case when v_plan in ('trial', 'pro') then 6 else 2 end, 0),
    'qr', not app.plan_has_pro(p_shop) and exists (select 1 from qr_settings where shop_id = p_shop and enabled),
    'kitchen', not app.plan_has_pro(p_shop) and exists (select 1 from app_users where shop_id = p_shop and role = 'kitchen' and revoked_at is null),
    'fullVersion', v_plan = 'event' and exists (select 1 from settings where shop_id = p_shop and edition = 'full'));
  if v = '{"outlets": 0, "devices": 0, "qr": false, "kitchen": false, "fullVersion": false}'::jsonb then return null; end if;
  return v;
end
$$;
revoke all on function app.plan_over(uuid) from public, anon, authenticated, service_role;

-- The operator in the SQL editor (no role taken on: an API request always takes one).
create function app.operator_session() returns boolean
language sql stable set search_path = pg_catalog
as $$ select coalesce(current_setting('role', true), 'none') in ('none', '') and session_user in ('postgres', 'supabase_admin') $$;
revoke all on function app.operator_session() from public, anon, authenticated, service_role;

-- May this shop take one more device with this id (or bring it back)? Raises when not.
create function app.assert_device_room(p_shop uuid, p_device_id text, p_kind text, p_user uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c record;
  v_used integer;
begin
  select * into c from app.plan_caps(p_shop);
  if c.devices is null then return; end if;
  if p_kind = 'kitchen' and not app.plan_has_pro(p_shop) then
    raise exception 'rejected: the kitchen display is part of Pro. You can upgrade on the Billing page';
  end if;
  select count(*) into v_used from app_users a
   where a.shop_id = p_shop and a.role in ('device', 'kitchen') and a.revoked_at is null
     and a.user_id is distinct from p_user and a.device_id is distinct from p_device_id;
  if v_used >= c.devices then
    if c.pending then
      raise exception 'rejected: a payment page for a smaller plan is unfinished, and that plan allows % devices. Finish paying, or drop the page on the Billing page', c.devices;
    end if;
    raise exception 'rejected: your plan allows % devices. Remove a device first, or upgrade on the Billing page', c.devices;
  end if;
end
$$;

create function app.limit_devices() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.role not in ('device', 'kitchen') or new.revoked_at is not null or app.operator_session() or app.import_shop() is not null then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.revoked_at is null and old.role = new.role and old.shop_id = new.shop_id then
    return new; -- a device already counted
  end if;
  perform pg_advisory_xact_lock(7420010, hashtext(new.shop_id::text));
  -- An upsert of a device that is already there is not one more.
  if tg_op = 'INSERT' and exists (select 1 from app_users a where a.user_id = new.user_id and a.shop_id = new.shop_id
                                    and a.revoked_at is null and a.role = new.role) then
    return new;
  end if;
  perform app.assert_device_room(new.shop_id, new.device_id, new.role, new.user_id);
  return new;
end
$$;
create trigger ae_plan_limit before insert or update on app_users for each row execute function app.limit_devices();

create function app.limit_outlets() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c record;
begin
  if not new.active or app.operator_session() or app.import_shop() is not null then return new; end if;
  if tg_op = 'UPDATE' and old.active then return new; end if;
  select * into c from app.plan_caps(new.shop_id);
  perform pg_advisory_xact_lock(7420010, hashtext(new.shop_id::text));
  if c.outlets is not null
     and (select count(*) from outlets o where o.shop_id = new.shop_id and o.active and o.id is distinct from new.id) >= c.outlets then
    if c.pending then
      raise exception 'rejected: a payment page for a smaller plan is unfinished, and that plan allows % outlet(s). Finish paying, or drop the page on the Billing page', c.outlets;
    end if;
    raise exception 'rejected: your plan allows % outlet(s). Switch an outlet off first, or upgrade on the Billing page', c.outlets;
  end if;
  return new;
end
$$;
create trigger ae_plan_limit before insert or update on outlets for each row execute function app.limit_outlets();

create function app.limit_qr() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.enabled and not app.operator_session() and app.import_shop() is null and not app.plan_has_pro(new.shop_id) then
    raise exception 'rejected: QR ordering is part of Pro. You can upgrade on the Billing page';
  end if;
  return new;
end
$$;
create trigger ae_plan_limit before insert or update on qr_settings for each row execute function app.limit_qr();
revoke all on function app.assert_device_room(uuid, text, text, uuid), app.limit_devices(), app.limit_outlets(), app.limit_qr()
  from public, anon, authenticated, service_role;

-- A tablet code is not made for a device there is no room for.
select app.patch_function_text('public.bo_pair_start(uuid,text,text)'::regprocedure,
  $find$if not app.rate_hit('pair:shop:'$find$,
  $new$perform app.assert_device_room(v_shop, p_device_id, p_kind, (select au.user_id from app_users au where au.shop_id = v_shop and au.device_id = p_device_id));
  if not app.rate_hit('pair:shop:'$new$);

-- Customers' phones: no menu and no new order on a plan without QR ordering. Orders already sent still reach the counter.
select app.patch_function_text('app.qr_menu(text)'::regprocedure,
  $find$app.qr_resolve(p_token);$find$, $new$app.qr_resolve(p_token) x where app.plan_has_pro(x.shop_id);$new$);
select app.patch_function_text('public.qr_place_order(jsonb)'::regprocedure,
  $find$app.qr_resolve(p ->> 'token');$find$, $new$app.qr_resolve(p ->> 'token') x where app.plan_has_pro(x.shop_id);$new$);

-- The kitchen screen: says it is not in the plan, and marks nothing. (It still answers, which is how a tablet learns that its
-- login is a kitchen screen.) Kitchen slips printed by the counter are in every plan.
select app.patch_function_text('public.kitchen_state()'::regprocedure,
  $find$return jsonb_build_object($find$,
  $new$if not app.plan_has_pro(v_shop) then
    return jsonb_build_object('now', now(), 'outletName', (select name from outlets where shop_id = v_shop and id = v_outlet),
      'stations', '[]'::jsonb, 'open', '[]'::jsonb, 'recall', '[]'::jsonb, 'notInPlan', true);
  end if;
  return jsonb_build_object($new$);
select app.patch_function_text('public.kitchen_mark(jsonb)'::regprocedure,
  $find$if jsonb_typeof(p -> 'done')$find$,
  $new$if not app.plan_has_pro(v_shop) then
    raise exception 'rejected: the kitchen display is part of Pro';
  end if;
  if jsonb_typeof(p -> 'done')$new$);

-- While an Event pass pays for the shop it stays the Event version: the full version is Starter or Pro.
create function app.limit_edition() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.edition <> 'full' or app.operator_session() or app.import_shop() is not null or app.plan_now(new.shop_id) is distinct from 'event' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    -- A settings row made again (deleted first) is the Event version. One that exists goes on to the check of its update.
    if not exists (select 1 from settings where shop_id = new.shop_id) then new.edition := 'event'; end if;
  elsif old.edition = 'event' then
    raise exception 'rejected: the Event pass is for the Event version. Subscribe to Starter or Pro on the Billing page first';
  end if;
  return new;
end
$$;
revoke all on function app.limit_edition() from public, anon, authenticated, service_role;
create trigger ae_plan_limit before insert or update on settings for each row execute function app.limit_edition();

-- ---------------------------------------------------------------------------
-- The bookkeeping add-on's free trial: 14 days, once for a shop and once for an account.
-- ---------------------------------------------------------------------------
create table app.books_trials_used (
  user_id uuid primary key,
  at timestamptz not null default now()
);
revoke all on app.books_trials_used from public, anon, authenticated, service_role;

create function app.books_trial_open(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from shops s where s.id = p_shop and s.books_trial_until is null)
     and app.plan_now(p_shop) in ('trial', 'starter', 'pro')
     and app.shop_can_sync(p_shop)
     and not app.books_available(p_shop)
     and not exists (select 1 from app.books_trials_used t where t.user_id = auth.uid())
$$;
revoke all on function app.books_trial_open(uuid) from public, anon, authenticated, service_role;

create function public.bo_books_trial() returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
begin
  perform app.assert_shop_writable(v_shop);
  perform 1 from shops where id = v_shop for update;
  if not app.books_trial_open(v_shop) then
    raise exception 'rejected: the free bookkeeping trial is not available for this shop';
  end if;
  insert into app.books_trials_used (user_id) values (auth.uid()) on conflict do nothing;
  if not found then
    raise exception 'rejected: the free bookkeeping trial has been used';
  end if;
  update shops set books_trial_until = now() + interval '14 days' where id = v_shop;
  perform app.billing_project(v_shop);
  perform app.audit_write(v_shop, 'billing.books_trial', 'shop', v_shop::text, null, null);
end
$$;

-- ---------------------------------------------------------------------------
-- What the Billing page shows.
-- ---------------------------------------------------------------------------
create function public.bo_billing_status() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner(); -- plan, prices and invoice links are the owner's business
  s shops;
  h record;
  b record;
  c record;
  u record;
begin
  select * into s from shops where id = v_shop;
  select * into h from app.billing_now(v_shop, 'hosting');
  select * into b from app.billing_now(v_shop, 'books');
  select * into c from app.plan_caps(v_shop);
  select * into u from app.plan_usage(v_shop);
  return jsonb_build_object(
    'plan', app.plan_now(v_shop), 'paidUntil', h.ends,
    'nextPlan', case when s.next_plan is distinct from h.product then s.next_plan end,
    'card', exists (select 1 from billing_subscriptions x where x.shop_id = v_shop and x.family = 'hosting' and x.bound and not x.canceled),
    'cardProblem', (select app.card_problem(x.subscription_id) from billing_subscriptions x
                     where x.shop_id = v_shop and x.family = 'hosting' and x.bound and not x.extra and not x.canceled limit 1),
    'edition', (select edition from settings where shop_id = v_shop),
    'openPayment', coalesce(c.pending, false),
    'maxOutlets', c.outlets, 'maxDevices', c.devices, 'outlets', u.outlets, 'devices', u.devices,
    'foundingUntil', s.founding_until,
    'prices', (select jsonb_object_agg(p.product, app.billing_amount(v_shop, p.product)) from app.billing_products p),
    'books', jsonb_build_object(
      'product', case when b.ends + interval '7 days' > now() then b.product end, 'paidUntil', b.ends,
      'nextProduct', case when s.next_books is distinct from b.product then s.next_books end,
      'card', exists (select 1 from billing_subscriptions x where x.shop_id = v_shop and x.family = 'books' and x.bound and not x.canceled),
      'cardProblem', (select app.card_problem(x.subscription_id) from billing_subscriptions x
                       where x.shop_id = v_shop and x.family = 'books' and x.bound and not x.extra and not x.canceled limit 1),
      'trialUntil', s.books_trial_until, 'trialOpen', coalesce(app.books_trial_open(v_shop), false),
      'on', app.books_available(v_shop)),
    'invoices', coalesce((select jsonb_agg(jsonb_build_object('product', o.product, 'amountSen', o.amount_sen, 'url', o.url,
                                                              'endsAt', o.for_end) order by o.created_at)
                            from billing_orders o
                           where o.shop_id = v_shop and o.paid_at is null and not o.closed and o.url is not null), '[]'::jsonb),
    -- A cheaper plan already paid for after the present one.
    'laterPlan', (select g.product from app.billing_segments(v_shop, 'hosting') g join app.billing_products p on p.product = g.product
                   where g.starts > now() and g.product = 'starter' and h.product = 'pro' order by g.starts limit 1),
    'over', app.plan_over(v_shop),
    'secondSubscription', exists (select 1 from billing_subscriptions x where x.shop_id = v_shop and x.bound and x.extra and not x.canceled));
end
$$;

revoke all on function public.bo_books_trial(), public.bo_billing_status() from public, anon, authenticated;
grant execute on function public.bo_books_trial(), public.bo_billing_status() to authenticated;
