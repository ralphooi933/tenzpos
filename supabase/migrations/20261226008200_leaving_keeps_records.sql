-- Leaving keeps the business records for 7 years (owner's decision, 2026-12-24; wording to be checked by a lawyer).
--
--   1. The owner asks (bo_request_shop_deletion), and has 30 days to change their mind.
--   2. The shop-purge function then CLOSES the shop: logins, tablets, members' and staff details and other contact details
--      are removed or blanked. Sales, purchases, books and the rest stay, read-only, until retain_until.
--   3. During that time the operator can hand the records over on request (app.open_closed_shop).
--   4. After it, purge_shop() removes everything. That stays OFF until the operator switches purge_enabled on.

-- A closed shop writes nothing, on any server.
alter function app.shop_can_sync(uuid) rename to shop_paid_up;
create function app.shop_can_sync(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select app.shop_paid_up(p_shop)
     and not exists (select 1 from app.shop_deletions d where d.shop_id = p_shop and d.closed_at is not null)
$$;
revoke all on function app.shop_can_sync(uuid), app.shop_paid_up(uuid) from public, anon, authenticated, service_role;
grant execute on function app.shop_can_sync(uuid) to service_role;

-- The order of a closing: the database first (close_shop, which either does all of it or nothing), only then the Stripe
-- customer. A shop stays listed until both have happened, so a run that fails at any step is simply made again.
alter table app.shop_deletions add column customer_deleted_at timestamptz null;

create function public.shops_due_for_close() returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('shopId', s.id, 'stripeCustomerId', s.stripe_customer_id) order by d.purge_after), '[]'::jsonb)
    from app.shop_deletions d join shops s on s.id = d.shop_id
   where d.purge_after <= now() and (d.closed_at is null or d.customer_deleted_at is null and s.stripe_customer_id is not null)
$$;

-- From here the owner can no longer keep the shop.
create function public.claim_shop_close(p_shop uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update app.shop_deletions set claimed_at = coalesce(claimed_at, now())
   where shop_id = p_shop and purge_after <= now();
  return found;
end
$$;

create function public.shop_customer_deleted(p_shop uuid) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  update app.shop_deletions set customer_deleted_at = now(), renewal_stopped_at = coalesce(renewal_stopped_at, now())
   where shop_id = p_shop and closed_at is not null
$$;

-- Removes and blanks what is personal. Returns the number of logins removed. The guard triggers are off inside this
-- transaction only, for the tables it touches.
create function public.close_shop(p_shop uuid) returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_users uuid[];
  v_tables text[];
  t text;
  r record;
  v_n integer;
begin
  perform 1 from app.shop_deletions where shop_id = p_shop and purge_after <= now() for update;
  if not found then
    raise exception 'rejected: no closing is due';
  end if;
  -- Closed already: a repeated run changes nothing (and keeps a login the operator has let in to read).
  if exists (select 1 from app.shop_deletions where shop_id = p_shop and closed_at is not null) then
    return 0;
  end if;
  perform 1 from shops where id = p_shop for update;
  perform set_config('lock_timeout', '30s', true);
  select coalesce(array_agg(u), '{}') into v_users from (
    select user_id as u from shop_members where shop_id = p_shop
    union select user_id from app_users where shop_id = p_shop) x;

  -- Columns that hold who did something, on any table of the shop.
  select array_agg(distinct format('%I.%I', c.table_schema, c.table_name)) into v_tables
    from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
   where c.table_schema = 'public' and x.table_type = 'BASE TABLE' and (c.column_name ~ '_(by_)?label$' or c.column_name in ('actor_label', 'staff_name'))
     and c.column_name <> 'scope_label'
     and exists (select 1 from information_schema.columns y where y.table_schema = c.table_schema and y.table_name = c.table_name and y.column_name = 'shop_id');
  v_tables := v_tables || array['public.members', 'public.staff', 'public.reservations', 'public.preorders', 'public.qr_orders',
    'public.kitchen_tickets', 'public.ar_customers', 'public.suppliers', 'public.supplier_banks', 'public.shop_members',
    'public.app_users', 'public.shop_invites', 'public.report_settings', 'public.audit_log', 'public.shops',
    'public.staff_approval_keys', 'public.loyalty_settings', 'public.sale_buyers', 'public.ar_invoices', 'public.payment_types',
    'public.sync_actions', 'public.owner_flags', 'public.report_runs', 'public.purchase_orders', 'public.purchase_receipts',
    'public.ingredient_movements', 'public.stock_transfers', 'public.stock_takes', 'public.einvoice_exports'];
  for t in select distinct u from unnest(v_tables) u loop
    execute format('alter table %s disable trigger user', t);
  end loop;

  for r in
    select format('%I.%I', c.table_schema, c.table_name) as t, c.column_name as col
      from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
     where format('%I.%I', c.table_schema, c.table_name) = any (v_tables) and c.data_type = 'text'
       and (c.column_name ~ '_(by_)?label$' or c.column_name in ('actor_label', 'staff_name')) and c.column_name <> 'scope_label'
  loop
    execute format('update %s set %I = %L where shop_id = $1 and %I <> %L', r.t, r.col, '', r.col, '') using p_shop;
  end loop;

  -- A member keeps only an id and a stand-in number that ties sales, points and credit together. +6099... is not a Malaysian
  -- number. Only numbers no member has are taken (an erased member holds one already), and what is worked out from the phone
  -- number is worked out again from the stand-in, so nothing of the real one is left.
  with m as (select id, row_number() over (order by id) as i from members where shop_id = p_shop),
       free as (select x.p, row_number() over (order by x.p) as i
                  from (select '+6099' || lpad(g::text, 8, '0') as p
                          from generate_series(1, (select 2 * count(*) + 1 from members where shop_id = p_shop)) g) x
                 where not exists (select 1 from members u where u.shop_id = p_shop and u.phone = x.p))
  update members t set name = 'Deleted member', phone = free.p, phone_mask = app.phone_mask(free.p),
         phone_hash = app.phone_hash(p_shop, free.p), email = null, birthday = null,
         notes = '', marketing_consent = false, active = false, updated_at = now()
    from m join free on free.i = m.i where t.shop_id = p_shop and t.id = m.id;
  -- The key a PIN approval is checked with can be used to guess the PIN.
  delete from staff_approval_keys where shop_id = p_shop;
  with n as (select id, row_number() over (order by id) as i from staff where shop_id = p_shop)
  update staff s set name = 'Former staff ' || n.i, pin = '{}'::jsonb, active = false, updated_at = now()
    from n where s.shop_id = p_shop and s.id = n.id;
  update reservations set name = 'Deleted', phone = null, phone_mask = null, note = '' where shop_id = p_shop;
  update preorders set customer_name = 'Deleted', phone = '', notes = '' where shop_id = p_shop;
  update qr_orders set customer_name = '' where shop_id = p_shop;
  -- A customer's name and tax numbers stay: they are on the invoices. An issued invoice keeps its own copy of the address;
  -- the address book's copy, the contact person, phone and email go (the same for suppliers).
  update ar_customers set contact_name = '', phone = '', email = '', address = '', note = '' where shop_id = p_shop;
  update ar_invoices set buyer_address = '' where shop_id = p_shop and status = 'draft';
  update suppliers set contact_person = '', phone = '', email = '', address = '', notes = '' where shop_id = p_shop;
  delete from supplier_banks where shop_id = p_shop;

  -- A buyer of a sale that went into an e-invoice file keeps the name and tax numbers on it (kept for the 7 years). Buyer
  -- details that never went into one are no business record. Phone, email and address go either way (question for a lawyer:
  -- must an issued e-invoice record keep the address?).
  delete from sale_buyers b where b.shop_id = p_shop
     and not exists (select 1 from einvoice_export_items i where i.shop_id = p_shop and i.sale_id = b.sale_id);
  update sale_buyers set email = '', phone = '', address1 = '', address2 = '', city = '', postcode = '', state_code = '' where shop_id = p_shop;

  -- A payment QR picture can be a person's own bank QR. Working copies and messages from tablets and mail are not records.
  update payment_types set qr_image_url = null where shop_id = p_shop;
  update sync_actions set result = '{}'::jsonb where shop_id = p_shop;
  update owner_flags set detail = '{}'::jsonb where shop_id = p_shop;
  update report_runs set warnings = '{}', error = null, provider_response = null where shop_id = p_shop;
  update qr_orders set lines = '[]'::jsonb where shop_id = p_shop;
  delete from app.import_jobs where shop_id = p_shop; -- and with it every uploaded chunk

  update report_settings set emails = '{}' where shop_id = p_shop;
  delete from app.report_recipients where shop_id = p_shop;
  delete from app.device_pairings where shop_id = p_shop;
  delete from shop_invites where shop_id = p_shop;
  delete from shop_members where shop_id = p_shop;
  delete from app_users where shop_id = p_shop;
  -- What happened stays; who it was about does not.
  update audit_log set
      before = case when jsonb_typeof(before) = 'object' then before - case when entity in ('member', 'staff', 'shop', 'device', 'reservation', 'preorder', 'supplier', 'ar_customer', 'qr_order', 'deposit', 'sale')
          then array['name', 'email', 'phone', 'phone_mask', 'birthday', 'notes', 'note', 'customer_name', 'contact_name', 'contact_person', 'address', 'id_no']
          else array['email', 'phone', 'phone_mask', 'birthday', 'customer_name', 'contact_name', 'contact_person', 'id_no'] end else before end,
      after = case when jsonb_typeof(after) = 'object' then after - case when entity in ('member', 'staff', 'shop', 'device', 'reservation', 'preorder', 'supplier', 'ar_customer', 'qr_order', 'deposit', 'sale')
          then array['name', 'email', 'phone', 'phone_mask', 'birthday', 'notes', 'note', 'customer_name', 'contact_name', 'contact_person', 'address', 'id_no']
          else array['email', 'phone', 'phone_mask', 'birthday', 'customer_name', 'contact_name', 'contact_person', 'id_no'] end else after end
    where shop_id = p_shop;

  -- Read-only from now, and nothing left to renew.
  update shops set plan_status = 'canceled', trial_ends_at = null, current_period_end = least(coalesce(current_period_end, now()), now()),
         next_plan = null, next_books = null where id = p_shop;

  -- While the guards are still off: removing a login also blanks "who made this" on records that may not otherwise change.
  delete from auth.users u
   where u.id = any (v_users)
     and not exists (select 1 from shop_members m where m.user_id = u.id)
     and not exists (select 1 from app_users a where a.user_id = u.id);
  get diagnostics v_n = row_count;

  for t in select distinct u from unnest(v_tables) u loop
    execute format('alter table %s enable trigger user', t);
  end loop;
  -- The 7 years are counted from the end of the year of closing.
  update app.shop_deletions set closed_at = now(),
         retain_until = (date_trunc('year', now() at time zone 'Asia/Kuala_Lumpur') + interval '8 years') at time zone 'Asia/Kuala_Lumpur'
   where shop_id = p_shop;
  return v_n;
end
$$;

-- On request: lets a person whose identity the operator has checked sign in, read and export a closed shop (it stays
-- read-only). Operator only, in the SQL editor. app.close_records_access takes it away again.
create function app.open_closed_shop(p_shop uuid, p_email text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user uuid;
begin
  if not exists (select 1 from app.shop_deletions where shop_id = p_shop and closed_at is not null) then
    raise exception 'rejected: that shop is not closed';
  end if;
  select id into v_user from auth.users where lower(email) = lower(btrim(p_email));
  if v_user is null then
    raise exception 'rejected: there is no login with that email; the person makes an account first';
  end if;
  insert into shop_members (shop_id, user_id, role) values (p_shop, v_user, 'owner')
    on conflict (shop_id, user_id) do update set role = 'owner';
end
$$;
create function app.close_records_access(p_shop uuid) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  delete from shop_members where shop_id = p_shop
     and exists (select 1 from app.shop_deletions where shop_id = p_shop and closed_at is not null)
$$;
revoke all on function app.open_closed_shop(uuid, text), app.close_records_access(uuid) from public, anon, authenticated, service_role;

-- The end of the 7 years. Both the list and the claim want the switch, the closing and the date.
create or replace function public.shops_due_for_purge() returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('shopId', s.id,
           'stripeCustomerId', case when d.customer_deleted_at is null then s.stripe_customer_id end) order by d.retain_until), '[]'::jsonb)
    from app.shop_deletions d join shops s on s.id = d.shop_id
   where d.closed_at is not null and d.retain_until <= now() and (select c.purge_enabled from app.deployment_config c)
$$;
create or replace function public.claim_shop_purge(p_shop uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return exists (select 1 from app.shop_deletions
                  where shop_id = p_shop and closed_at is not null and retain_until <= now())
     and coalesce((select c.purge_enabled from app.deployment_config c), false);
end
$$;
select app.patch_function_text('public.purge_shop(uuid)'::regprocedure,
  $find$where shop_id = p_shop and purge_after <= now() for update;$find$,
  $new$where shop_id = p_shop and closed_at is not null and retain_until <= now() for update;$new$);
-- Clearing test shops before go-live does not wait 7 years.
select app.patch_function_text('app.go_live_clear(text)'::regprocedure,
  $find$perform public.purge_shop(v_id);$find$,
  $new$update app.shop_deletions set closed_at = now(), retain_until = now() - interval '1 minute' where shop_id = v_id;
    perform public.purge_shop(v_id);$new$);
revoke all on function public.shops_due_for_close(), public.claim_shop_close(uuid), public.close_shop(uuid),
  public.shop_customer_deleted(uuid) from public, anon, authenticated;
grant execute on function public.shops_due_for_close(), public.claim_shop_close(uuid), public.close_shop(uuid),
  public.shop_customer_deleted(uuid) to service_role;

-- Keeping the shop: invoices were withdrawn when it asked to leave, so the daily run may make new ones.
select app.patch_function_text('public.bo_cancel_shop_deletion()'::regprocedure,
  $find$delete from app.shop_deletions where shop_id = v_shop;$find$,
  $new$update billing_orders set closed = true where shop_id = v_shop and for_end is not null and paid_at is null and stripe_invoice_id is not null;
  delete from app.shop_deletions where shop_id = v_shop;$new$);

-- New terms: hosting is yearly and records are kept after leaving.
create or replace function app.terms_version() returns text
language sql immutable set search_path = pg_catalog
as $$ select '2026-12-26'::text $$;
