-- Multi-shop tenancy. One database, many shops; every business row carries shop_id and row-level
-- security keeps each shop to its own rows.
--
--
-- This file: the shops and members tables, shop_id on every business table (existing rows go to one
-- "legacy" shop), per-shop uniqueness, the app.* helper functions, the shop-stamping trigger, RLS, create_shop,
-- invites and the billing grace check. The next file (20261208000200_multi_shop_functions.sql) redefines every
-- RPC and trigger function so that it reads and writes one shop only.
--
-- How the caller's shop is found (app.active_shop_id): a bound tablet has exactly one shop (its app_users row).
-- A signed-in member uses the shop chosen with set_active_shop(), else the oldest shop they own or manage.
-- A caller with no JWT has no shop: no production function falls back to a default shop, and the service functions
-- (daily report) take the shop as an explicit argument. The only fallback is in the stamp trigger, for rows that a
-- migration or test harness inserts as postgres/supabase_admin with no shop_id: it needs the session flag
-- app.allow_default_shop = 'on' (set only by the test harness) and then reads app.default_shop (see app.default_shop()).
-- Billing is off for self-host: `update app.deployment_config set billing_mode = 'selfhost'` (a table nobody but
-- the owner role can touch; there is deliberately no session or database setting that changes billing).

create schema app;
grant usage on schema app to authenticated, service_role;
revoke create on schema public from public, anon, authenticated;

-- One row of trusted deployment configuration. No grants: only the security definer functions read it.
create table app.deployment_config (
  singleton boolean primary key default true check (singleton),
  billing_mode text not null default 'hosted' check (billing_mode in ('hosted', 'selfhost'))
);
insert into app.deployment_config default values;
revoke all on app.deployment_config from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Shops, members, invites, preferences
-- ---------------------------------------------------------------------------
create table shops (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  slug text unique,
  plan text not null default 'trial' check (plan in ('trial', 'monthly', 'yearly', 'selfhost')),
  plan_status text not null default 'trialing' check (plan_status in ('trialing', 'active', 'past_due', 'canceled')),
  trial_ends_at timestamptz null,
  current_period_end timestamptz null,
  stripe_customer_id text null,
  stripe_subscription_id text null,
  created_at timestamptz not null default now()
);

create table shop_members (
  shop_id uuid not null references shops (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'manager', 'staff')),
  created_at timestamptz not null default now(),
  primary key (shop_id, user_id)
);
create index shop_members_user_id_idx on shop_members (user_id);

-- Which shop a member with several shops is working in.
create table user_prefs (
  user_id uuid primary key references auth.users (id) on delete cascade,
  active_shop_id uuid null references shops (id) on delete set null
);

-- An invitation to join a shop, accepted when the invited email signs in (accept_invites).
create table shop_invites (
  shop_id uuid not null references shops (id) on delete cascade,
  email text not null check (email = lower(btrim(email)) and email <> ''),
  role text not null check (role in ('owner', 'manager', 'staff')),
  invited_by uuid null references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (shop_id, email)
);

-- ---------------------------------------------------------------------------
-- shop_id on every business table. Existing rows (a single-shop install being upgraded) go to one
-- legacy shop made here; on an empty database no shop is made. The column is added with a constant
-- default so existing rows are filled without firing row triggers; the default is dropped straight after.
-- ---------------------------------------------------------------------------
do $$
declare
  v_legacy uuid := gen_random_uuid();
  v_has_data boolean;
  n_owners bigint;
  n_devices bigint;
  n_invites bigint;
  t text;
  tables text[] := array[
    'app_users', 'categories', 'items', 'variants', 'promotions', 'vouchers', 'staff', 'settings', 'change_log',
    'shifts', 'cash_movements', 'sales', 'sale_lines', 'refunds', 'refund_lines', 'stock_movements', 'preorders',
    'sync_actions', 'device_receipt_seq', 'owner_flags', 'device_status', 'report_settings', 'shift_edits',
    'history_purges', 'purged_sales', 'campaigns', 'item_addons', 'report_runs', 'report_device_runs'];
begin
  -- Any row in any business table means an upgrade: they all need a shop to point at.
  v_has_data := false;
  foreach t in array tables loop
    execute format('select exists (select 1 from %I)', t) into v_has_data;
    exit when v_has_data;
  end loop;
  select count(*) into n_owners from app_users where role = 'owner';
  select count(*) into n_devices from app_users where role = 'device';
  select count(*) into n_invites from owner_invite;
  -- An old owner invite alone also counts as data (it becomes a shop invite below).
  v_has_data := v_has_data or n_invites > 0;
  if v_has_data then
    insert into shops (id, name, slug, plan, plan_status)
    values (v_legacy,
            coalesce(nullif(btrim((select business_name from settings limit 1)), ''), 'My shop'),
            'legacy-' || substr(v_legacy::text, 1, 8), 'selfhost', 'active');
    -- The old owners become the legacy shop's owners; an old owner invite becomes a shop invite.
    insert into shop_members (shop_id, user_id, role)
    select v_legacy, user_id, 'owner' from app_users where role = 'owner';
    delete from app_users where role = 'owner';
    insert into shop_invites (shop_id, email, role)
    select v_legacy, lower(btrim(email)), 'owner' from owner_invite
    on conflict do nothing;
    -- Reconcile: every old owner is a member now, every tablet is still registered, the invite carried over.
    if (select count(*) from shop_members where shop_id = v_legacy and role = 'owner') <> n_owners then
      raise exception 'multi-shop migration: % old owners but % owner memberships', n_owners,
        (select count(*) from shop_members where shop_id = v_legacy and role = 'owner');
    end if;
    if (select count(*) from app_users where role = 'device') <> n_devices then
      raise exception 'multi-shop migration: tablet registry changed';
    end if;
    if (select count(*) from shop_invites where shop_id = v_legacy) <> n_invites then
      raise exception 'multi-shop migration: owner invite not carried over';
    end if;
  end if;
  foreach t in array tables loop
    if v_has_data then
      execute format('alter table %I add column shop_id uuid not null default %L references shops (id)', t, v_legacy);
      execute format('alter table %I alter column shop_id drop default', t);
    else
      -- Brand-new database: no rows, no legacy shop, and no default pointing at a shop that does not exist.
      execute format('alter table %I add column shop_id uuid not null references shops (id)', t);
    end if;
    execute format('create index %I on %I (shop_id)', t || '_shop_id_idx', t);
  end loop;
end
$$;

drop table owner_invite;

-- ---------------------------------------------------------------------------
-- Tenant-safe relationships. Ids are global, so a single-column foreign key would let a row of one shop
-- point at a parent of another. Every reference from one tenant table to another's id is listed below, once:
--   fk     the parent gets a (shop_id, id) key and the child references that pair (cascade behaviour kept), so the
--          database itself refuses a cross-shop reference (the stamp trigger fixes the child's shop_id first);
--   soft   a real foreign key is impossible, because the parent may legitimately be missing (a purged sale, a staff
--          member or variant a tablet names before it has synced, an array column, a reference that can point at one of
--          several tables). A validation trigger (app.check_tenant_refs) refuses the one thing that matters:
--          a parent that exists in another shop.
--   A null reference is not checked. tests/server/tenant-refs.test.ts re-derives this list from the catalog and fails
--   if a tenant column that references another tenant table's id is in neither group.
-- A preflight first refuses to continue if any existing row already points across shops.
-- ---------------------------------------------------------------------------
create temp table tenant_refs (kind text, child text, col text, parents text, is_array boolean, on_delete text);
insert into tenant_refs values
  ('fk', 'cash_movements', 'shift_id', 'shifts', false, 'no action'),
  ('fk', 'item_addons', 'item_id', 'items', false, 'cascade'),
  ('fk', 'items', 'category_id', 'categories', false, 'no action'),
  ('fk', 'promotions', 'campaign_id', 'campaigns', false, 'cascade'),
  ('fk', 'refund_lines', 'refund_id', 'refunds', false, 'no action'),
  ('fk', 'refund_lines', 'sale_line_id', 'sale_lines', false, 'no action'),
  ('fk', 'refunds', 'approved_by', 'staff', false, 'no action'),
  ('fk', 'refunds', 'sale_id', 'sales', false, 'no action'),
  ('fk', 'sale_lines', 'sale_id', 'sales', false, 'no action'),
  ('fk', 'sales', 'shift_id', 'shifts', false, 'no action'),
  ('fk', 'shift_edits', 'shift_id', 'shifts', false, 'cascade'),
  ('fk', 'stock_movements', 'variant_id', 'variants', false, 'no action'),
  ('fk', 'variants', 'category_id', 'categories', false, 'no action'),
  ('fk', 'variants', 'item_id', 'items', false, 'no action'),
  ('fk', 'variants', 'clearance_of_variant_id', 'variants', false, 'no action'),
  -- purged_sales is written before its history_purges row inside bo_delete_history: checked at commit.
  ('fk', 'purged_sales', 'purge_id', 'history_purges', false, 'deferred'),
  ('soft', 'cash_movements', 'staff_id', 'staff', false, null),
  ('soft', 'preorders', 'staff_id', 'staff', false, null),
  ('soft', 'preorders', 'cancelled_by', 'staff', false, null),
  ('soft', 'preorders', 'sale_id', 'sales', false, null),
  ('soft', 'purged_sales', 'sale_id', 'sales', false, null),
  ('soft', 'refunds', 'staff_id', 'staff', false, null),
  ('soft', 'refunds', 'shift_id', 'shifts', false, null),
  ('soft', 'sale_lines', 'variant_id', 'variants', false, null),
  ('soft', 'sale_lines', 'promotion_id', 'promotions', false, null),
  ('soft', 'sales', 'staff_id', 'staff', false, null),
  ('soft', 'sales', 'preorder_id', 'preorders', false, null),
  ('soft', 'sales', 'cart_promotion_id', 'promotions', false, null),
  ('soft', 'sales', 'applied_promotion_ids', 'promotions', true, null),
  ('soft', 'shift_edits', 'edited_by', 'staff', false, null),
  ('soft', 'shifts', 'opened_by', 'staff', false, null),
  ('soft', 'shifts', 'closed_by', 'staff', false, null),
  ('soft', 'shifts', 'edited_by', 'staff', false, null),
  ('soft', 'stock_movements', 'staff_id', 'staff', false, null),
  ('soft', 'stock_movements', 'ref_id', 'sales|refunds|preorders', false, null);

-- Preflight: no existing row may point at a parent of another shop.
do $$
declare
  r record;
  p text;
  n bigint;
begin
  for r in select * from tenant_refs loop
    foreach p in array string_to_array(r.parents, '|') loop
      if r.is_array then
        execute format('select count(*) from %I c cross join lateral unnest(c.%I) as x(v) join %I t on t.id = x.v where t.shop_id <> c.shop_id',
                       r.child, r.col, p) into n;
      else
        execute format('select count(*) from %I c join %I t on t.id = c.%I where t.shop_id <> c.shop_id', r.child, p, r.col) into n;
      end if;
      if n > 0 then
        raise exception 'multi-shop migration: % rows of %.% point at a % of another shop', n, r.child, r.col, p;
      end if;
    end loop;
  end loop;
end
$$;

-- The validation trigger for the soft references. Security definer, so it sees parents whatever the caller's RLS says.
-- Arguments, one per reference: 'column:parent|parent' (scalar) or 'column:parent[]' (a text array column).
create function app.check_tenant_refs() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  a text;
  v_col text;
  v_parents text[];
  v_vals text[];
  j jsonb := to_jsonb(new);
  p text;
  n bigint;
begin
  foreach a in array tg_argv loop
    v_col := split_part(a, ':', 1);
    v_parents := string_to_array(replace(split_part(a, ':', 2), '[]', ''), '|');
    if j -> v_col is null or jsonb_typeof(j -> v_col) = 'null' then
      continue;
    elsif jsonb_typeof(j -> v_col) = 'array' then
      select array_agg(x) into v_vals from jsonb_array_elements_text(j -> v_col) x;
    else
      v_vals := array[j ->> v_col];
    end if;
    foreach p in array v_parents loop
      execute format('select count(*) from public.%I t where t.id = any ($1) and t.shop_id <> $2', p)
        into n using v_vals, new.shop_id;
      if n > 0 then
        raise exception 'rejected: % points at a % of another shop', v_col, p;
      end if;
    end loop;
  end loop;
  return new;
end
$$;

do $$
declare
  r record;
  t text;
begin
  -- Real foreign keys: (shop_id, id) key on every parent, then composite references.
  for t in select distinct parents from tenant_refs where kind = 'fk' loop
    execute format('alter table %I add constraint %I unique (shop_id, id)', t, t || '_shop_id_id_key');
  end loop;
  for r in select * from tenant_refs where kind = 'fk' loop
    execute format('alter table %I drop constraint if exists %I', r.child, r.child || '_' || r.col || '_fkey');
    execute format('alter table %I add constraint %I foreign key (shop_id, %I) references %I (shop_id, id)%s',
                   r.child, r.child || '_' || r.col || '_fkey', r.col, r.parents,
                   case r.on_delete when 'deferred' then ' deferrable initially deferred'
                                    else ' on delete ' || r.on_delete end);
  end loop;
  -- Soft references: one validation trigger per child table ("zz_" sorts after aa_stamp_shop and the other BEFORE triggers
  -- that set the shop).
  for t in select distinct child from tenant_refs where kind = 'soft' loop
    execute format('create trigger zz_check_tenant_refs before insert or update on %I for each row execute function app.check_tenant_refs(%s)',
                   t, (select string_agg(quote_literal(col || ':' || parents || case when is_array then '[]' else '' end), ', ' order by col)
                         from tenant_refs where kind = 'soft' and child = t));
  end loop;
end
$$;
drop table tenant_refs;

create index change_log_shop_seq_idx on change_log (shop_id, seq);
-- change_log is written by log_change, which always names the row's shop: the column has no default.
create index sales_shop_business_date_idx on sales (shop_id, business_date);
create index stock_movements_shop_created_idx on stock_movements (shop_id, created_at);

-- ---------------------------------------------------------------------------
-- Per-shop uniqueness (device codes, SKUs, receipt numbers, request ids, one-row-per-shop settings)
-- ---------------------------------------------------------------------------
-- app_users is now only the registry of bound tablets; owners are shop_members.
alter table app_users
  drop constraint app_users_role_check,
  drop constraint app_users_role_device_check,
  drop constraint app_users_device_id_key,
  add constraint app_users_role_check check (role = 'device'),
  add constraint app_users_role_device_check check (device_id is not null and device_id ~ '^[A-Z0-9]{1,8}$'),
  add constraint app_users_shop_device_key unique (shop_id, device_id);

alter table variants drop constraint variants_sku_key, add constraint variants_shop_sku_key unique (shop_id, sku);
alter table vouchers drop constraint vouchers_code_key, add constraint vouchers_shop_code_key unique (shop_id, code);

alter table settings drop constraint settings_pkey, add constraint settings_pkey primary key (shop_id);
alter table report_settings drop constraint report_settings_pkey, add constraint report_settings_pkey primary key (shop_id);

alter table sales
  drop constraint sales_request_id_key, drop constraint sales_receipt_no_key,
  add constraint sales_shop_request_id_key unique (shop_id, request_id),
  add constraint sales_shop_receipt_no_key unique (shop_id, receipt_no);
alter table cash_movements drop constraint cash_movements_request_id_key,
  add constraint cash_movements_shop_request_id_key unique (shop_id, request_id);
alter table refunds drop constraint refunds_request_id_key,
  add constraint refunds_shop_request_id_key unique (shop_id, request_id);
alter table stock_movements drop constraint stock_movements_request_id_key,
  add constraint stock_movements_shop_request_id_key unique (shop_id, request_id);

-- One open shift at a time per shop, across that shop's devices.
drop index one_open_shift;
create unique index one_open_shift on shifts (shop_id) where closed_at is null;

alter table device_receipt_seq drop constraint device_receipt_seq_pkey, add primary key (shop_id, device_id);
alter table device_status drop constraint device_status_pkey, add primary key (shop_id, device_id);
alter table report_runs drop constraint report_runs_pkey, add primary key (shop_id, business_date, version);
alter table report_device_runs drop constraint report_device_runs_pkey, add primary key (shop_id, business_date);

-- ---------------------------------------------------------------------------
-- Helpers. All security definer with a fixed search_path, so they read the membership tables whatever
-- the caller's own row-level security says. Nothing is granted to anon.
-- ---------------------------------------------------------------------------
-- The shop of the calling tablet (a bound, not revoked device), else null.
create function app.device_shop_id() returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.shop_id from app_users a where a.user_id = auth.uid() and a.role = 'device' and a.revoked_at is null
$$;

-- Shops where the caller is an owner or manager: the only people who read and write shop tables directly.
create function app.admin_shop_ids() returns uuid[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(array_agg(m.shop_id), '{}'::uuid[])
  from shop_members m where m.user_id = auth.uid() and m.role in ('owner', 'manager')
$$;

-- Every shop the caller belongs to: as a member of any role, plus the shop of the calling tablet.
create function app.current_shop_ids() returns uuid[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(array_agg(s), '{}'::uuid[])
  from (
    select m.shop_id as s from shop_members m where m.user_id = auth.uid()
    union
    select app.device_shop_id()
  ) x
  where s is not null
$$;

-- Only the stamp trigger uses this, for rows a migration or test harness inserts with no shop_id. It answers only when
-- ALL of: the session flag app.allow_default_shop = 'on' (set only by the test harness), the login is postgres or
-- supabase_admin (an API request logs in as authenticator, so never), and no API role has been switched to (the SET ROLE
-- setting is still visible inside security definer functions). Never used by any production function: those take the
-- caller's shop from the JWT or an explicit p_shop argument.
create function app.default_shop() returns uuid
language sql stable set search_path = pg_catalog
as $$
  select case
    when current_setting('app.allow_default_shop', true) = 'on'
     and session_user in ('postgres', 'supabase_admin')
     and coalesce(nullif(current_setting('role', true), ''), 'none') in ('none', 'postgres', 'supabase_admin')
    then nullif(current_setting('app.default_shop', true), '')::uuid
  end
$$;

-- The one shop the caller is working in (see the header). Null when there is none, so every
-- "shop_id = app.active_shop_id()" filter fails closed.
create function app.active_shop_id() returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when auth.uid() is null then null
    else coalesce(
      app.device_shop_id(),
      (select p.active_shop_id from user_prefs p
         join shop_members m on m.shop_id = p.active_shop_id and m.user_id = p.user_id and m.role in ('owner', 'manager')
        where p.user_id = auth.uid()),
      (select m.shop_id from shop_members m
        where m.user_id = auth.uid() and m.role in ('owner', 'manager')
        order by m.created_at, m.shop_id limit 1))
  end
$$;

-- Billing grace, failing closed. Only a self-hosted shop (plan 'selfhost', or the deployment's billing_mode) skips
-- billing. Every hosted shop needs a paid-to or trial-to date, and loses sync once that date is more than 7 days
-- past; a missing date counts as lapsed. Sales data is never deleted; this only gates sync pushes.
create function app.shop_can_sync(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((
    select case
      when s.plan = 'selfhost' or (select c.billing_mode from app.deployment_config c) = 'selfhost' then true
      when s.plan_status = 'trialing' then
        s.trial_ends_at is not null and s.trial_ends_at > now() - interval '7 days'
      when s.plan_status in ('active', 'past_due', 'canceled') then
        coalesce(s.current_period_end, s.trial_ends_at) is not null
        and coalesce(s.current_period_end, s.trial_ends_at) > now() - interval '7 days'
      else false
    end
    from shops s where s.id = p_shop
  ), false)
$$;

-- BEFORE INSERT: the row's shop is the caller's active shop, whatever the payload said (so a tablet can never
-- write into another shop). With no JWT (service role, migrations, tests) the row's own shop_id is kept, else, for
-- postgres/supabase_admin sessions with the harness flag only, app.default_shop() (otherwise the NOT NULL fails). BEFORE UPDATE: a row never changes shop.
create function app.stamp_shop() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    if auth.uid() is null then
      new.shop_id := coalesce(new.shop_id, app.default_shop());
    else
      new.shop_id := app.active_shop_id();
    end if;
  elsif new.shop_id is distinct from old.shop_id then
    raise exception 'rejected: a row never changes shop';
  end if;
  return new;
end
$$;

revoke execute on all functions in schema app from public, anon, authenticated, service_role;
grant execute on function app.admin_shop_ids(), app.current_shop_ids(), app.active_shop_id() to authenticated;
grant execute on function app.shop_can_sync(uuid) to service_role;

-- Who is an owner: an owner or manager of the shop the caller is working in. (A tablet is never one.)
create or replace function is_owner() returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select app.active_shop_id() is not null and app.active_shop_id() = any (app.admin_shop_ids())
$$;

-- The change log carries the row's shop, so a tablet only ever pulls its own shop's changes.
create or replace function log_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- See 20261121000100_core.sql: one lock serialises every logged writer so seq order is commit order.
  perform pg_advisory_xact_lock(7420001);
  if tg_op = 'DELETE' then
    insert into change_log (shop_id, table_name, row_id, op) values (old.shop_id, tg_table_name, old.id, 'delete');
  elsif tg_op = 'UPDATE' and old.id <> new.id then
    insert into change_log (shop_id, table_name, row_id, op) values (old.shop_id, tg_table_name, old.id, 'delete');
    insert into change_log (shop_id, table_name, row_id, op) values (new.shop_id, tg_table_name, new.id, 'upsert');
  else
    insert into change_log (shop_id, table_name, row_id, op) values (new.shop_id, tg_table_name, new.id, 'upsert');
  end if;
  return null;
end
$$;

-- Stamp (and freeze) the shop on every business table except change_log, which log_change fills.
do $$
declare
  t text;
begin
  foreach t in array array[
    'app_users', 'categories', 'items', 'variants', 'promotions', 'vouchers', 'staff', 'settings',
    'shifts', 'cash_movements', 'sales', 'sale_lines', 'refunds', 'refund_lines', 'stock_movements', 'preorders',
    'sync_actions', 'device_receipt_seq', 'owner_flags', 'device_status', 'report_settings', 'shift_edits',
    'history_purges', 'purged_sales', 'campaigns', 'item_addons', 'report_runs', 'report_device_runs']
  loop
    -- "aa_" sorts first, so later BEFORE triggers (variants_set_category ...) already see the shop.
    execute format('create trigger aa_stamp_shop before insert or update on %I
                    for each row execute function app.stamp_shop()', t);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Row-level security: a row is visible and writable only to an owner or manager of its shop. Tablets
-- are not in that set: they reach their shop only through the security definer sync_* functions.
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  -- Full access for shop admins (what the old owner_all policies gave the single owner).
  foreach t in array array[
    'categories', 'items', 'variants', 'promotions', 'vouchers', 'staff', 'settings', 'change_log', 'campaigns',
    'item_addons', 'report_settings', 'shifts', 'cash_movements', 'sales', 'sale_lines', 'refunds', 'refund_lines',
    'stock_movements', 'preorders', 'sync_actions', 'device_receipt_seq', 'owner_flags']
  loop
    execute format('drop policy owner_all on %I', t);
    execute format('create policy shop_isolation on %I for all to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))
                    with check (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
  end loop;
  -- Read-only for shop admins; written only by security definer functions.
  foreach t in array array['app_users', 'device_status', 'shift_edits', 'history_purges', 'purged_sales', 'report_runs']
  loop
    execute format('drop policy %I on %I', case t when 'app_users' then 'owner_all' when 'report_runs' then 'owner_select' else 'owner_read' end, t);
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
  end loop;
end
$$;
-- report_device_runs: only the report functions touch it. Row-level security is on and forced, with one policy for the
-- migration/function owner role, and nobody else has any table privilege.
alter table report_device_runs enable row level security;
alter table report_device_runs force row level security;
revoke all on report_device_runs from public, anon, authenticated;
do $$
begin
  execute format('create policy owner_functions_only on report_device_runs for all to %I using (true) with check (true)', current_user);
end
$$;

alter table shops enable row level security;
alter table shop_members enable row level security;
alter table user_prefs enable row level security;
alter table shop_invites enable row level security;
create policy shop_member_read on shops for select to authenticated
  using (id = any ((select app.current_shop_ids())::uuid[]));
create policy shop_member_read on shop_members for select to authenticated
  using (shop_id = any ((select app.admin_shop_ids())::uuid[]) or user_id = (select auth.uid()));
create policy own_prefs on user_prefs for select to authenticated using (user_id = (select auth.uid()));
create policy shop_admin_read on shop_invites for select to authenticated
  using (shop_id = any ((select app.admin_shop_ids())::uuid[]));
-- Billing columns are immutable for API roles: no UPDATE grant exists, and this trigger refuses a change even if one is ever
-- granted by mistake. They change only through create_shop, the billing functions (security definer, owned by the migration
-- role) and the service role. Plan 'selfhost' is set by create_shop from app.deployment_config (or by the legacy upgrade above).
create function app.guard_billing_columns() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if current_user in ('anon', 'authenticated', 'authenticator') then
    if tg_op = 'INSERT' then
      raise exception 'rejected: shops are made by create_shop';
    elsif (new.plan, new.plan_status, new.trial_ends_at, new.current_period_end, new.stripe_customer_id, new.stripe_subscription_id)
          is distinct from
          (old.plan, old.plan_status, old.trial_ends_at, old.current_period_end, old.stripe_customer_id, old.stripe_subscription_id) then
      raise exception 'rejected: billing fields are managed by the server';
    end if;
  end if;
  return new;
end
$$;
create trigger guard_billing_columns before insert or update on shops for each row execute function app.guard_billing_columns();

-- Nobody writes these four directly: create_shop, invite_member, accept_invites and set_active_shop do.
revoke all on shops, shop_members, user_prefs, shop_invites from public, anon, authenticated;
grant select on shops, shop_members, user_prefs, shop_invites to authenticated;

-- ---------------------------------------------------------------------------
-- The stock view gains shop_id (appended: create or replace may only add columns at the end).
-- security_invoker, so an owner's row-level security shows only their shops' rows. Both sums are grouped by shop too,
-- so a query for one shop reads only that shop's movements and pre-orders, even without row-level security (report_snapshot).
-- ---------------------------------------------------------------------------
create or replace view stock_levels with (security_invoker = true) as
select
  v.id as variant_id,
  i.name as item_name,
  v.name,
  v.sku,
  v.active,
  coalesce(m.on_hand, 0)::integer as on_hand,
  coalesce(r.reserved, 0)::integer as reserved,
  (coalesce(m.on_hand, 0) - coalesce(r.reserved, 0))::integer as available,
  v.low_stock_threshold,
  (coalesce(m.on_hand, 0) - coalesce(r.reserved, 0)) <= v.low_stock_threshold as low,
  v.shop_id
from variants v
join items i on i.id = v.item_id
left join (
  select shop_id, variant_id, sum(qty) as on_hand from stock_movements group by shop_id, variant_id
) m on m.shop_id = v.shop_id and m.variant_id = v.id
left join (
  select p.shop_id, l ->> 'variant_id' as variant_id, sum((l ->> 'qty')::integer) as reserved
  from preorders p, jsonb_array_elements(p.lines) l
  where p.status in ('open', 'ready')
    and (p.sale_id is not null
         or (p.pickup_at at time zone 'Asia/Kuala_Lumpur')::date >= (now() at time zone 'Asia/Kuala_Lumpur')::date)
  group by p.shop_id, l ->> 'variant_id'
) r on r.shop_id = v.shop_id and r.variant_id = v.id
order by i.name, v.name, v.id;

-- ---------------------------------------------------------------------------
-- Product photos: files live under a folder named for the shop's id, and only that shop's owners and
-- managers may write there. Reading stays public (the tablet's <img src> has no sign-in).
-- Guarded: plain Postgres (and the PGlite test server) has no storage schema, only Supabase does.
-- ---------------------------------------------------------------------------
do $$
declare
  pol record;
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    return;
  end if;
  -- Enumerate every policy on storage.objects that names the bucket (in its USING or WITH CHECK text) or is named for it,
  -- drop each explicitly, then recreate exactly the four below.
  for pol in select policyname from pg_policies
              where schemaname = 'storage' and tablename = 'objects'
                and (coalesce(qual, '') || ' ' || coalesce(with_check, '') like '%product-photos%'
                     or policyname ilike '%product%photo%')
  loop
    execute format('drop policy %I on storage.objects', pol.policyname);
  end loop;
  -- Anything left that does not name a bucket at all would also cover this one: say so, so it is looked at.
  for pol in select policyname from pg_policies
              where schemaname = 'storage' and tablename = 'objects'
                and coalesce(qual, '') || ' ' || coalesce(with_check, '') not like '%bucket_id%'
  loop
    raise notice 'storage.objects policy "%" names no bucket: check that it does not apply to product-photos', pol.policyname;
  end loop;
  -- Reads are public on purpose: the tablet shows photos with a plain <img src>, and the bucket is public.
  create policy product_photos_public_read on storage.objects
    for select to anon, authenticated using (bucket_id = 'product-photos');
  create policy product_photos_owner_insert on storage.objects
    for insert to authenticated
    with check (bucket_id = 'product-photos' and (storage.foldername(name))[1] in (select s::text from unnest(app.admin_shop_ids()) s));
  create policy product_photos_owner_update on storage.objects
    for update to authenticated
    using (bucket_id = 'product-photos' and (storage.foldername(name))[1] in (select s::text from unnest(app.admin_shop_ids()) s))
    with check (bucket_id = 'product-photos' and (storage.foldername(name))[1] in (select s::text from unnest(app.admin_shop_ids()) s));
  create policy product_photos_owner_delete on storage.objects
    for delete to authenticated
    using (bucket_id = 'product-photos' and (storage.foldername(name))[1] in (select s::text from unnest(app.admin_shop_ids()) s));
end
$$;

-- ---------------------------------------------------------------------------
-- create_shop: the signed-up user names a shop, becomes its owner, and starts the 14-day trial (or, on a
-- self-hosted server, an always-active shop). Seeds the shop's settings rows. Returns the shop id.
-- ---------------------------------------------------------------------------
create function create_shop(p_name text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  v_name text := btrim(coalesce(p_name, ''));
  v_id uuid := gen_random_uuid();
  v_self boolean := (select c.billing_mode from app.deployment_config c) = 'selfhost';
  v_base text;
begin
  if uid is null then
    raise exception 'rejected: not signed in';
  end if;
  if exists (select 1 from app_users where user_id = uid) then
    raise exception 'rejected: a tablet login cannot create a shop';
  end if;
  if v_name = '' or char_length(v_name) > 80 then
    raise exception 'rejected: bad shop name';
  end if;
  -- Serialise one user's creations so the count below cannot be raced past the limit.
  perform pg_advisory_xact_lock(hashtext('create_shop:' || uid::text));
  if (select count(*) from shop_members where user_id = uid and role = 'owner') >= 10 then
    raise exception 'rejected: too many shops';
  end if;
  v_base := left(trim(both '-' from regexp_replace(lower(v_name), '[^a-z0-9]+', '-', 'g')), 40);
  insert into shops (id, name, slug, plan, plan_status, trial_ends_at)
  values (v_id, v_name,
          coalesce(nullif(v_base, ''), 'shop') || '-' || substr(replace(v_id::text, '-', ''), 1, 8),
          case when v_self then 'selfhost' else 'trial' end,
          case when v_self then 'active' else 'trialing' end,
          case when v_self then null else now() + interval '14 days' end);
  insert into shop_members (shop_id, user_id, role) values (v_id, uid, 'owner');
  -- Work in the new shop from now on (this also makes the stamp trigger below pick it).
  insert into user_prefs (user_id, active_shop_id) values (uid, v_id)
  on conflict (user_id) do update set active_shop_id = excluded.active_shop_id;
  insert into settings (shop_id, id, business_name, payment_methods)
  values (v_id, 'settings', v_name, array['cash', 'duitnow', 'tng', 'card']);
  insert into report_settings (shop_id, id) values (v_id, 'report');
  return v_id;
end
$$;

-- Choose which of the caller's shops the back office works in.
create function set_active_shop(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from shop_members where shop_id = p_shop and user_id = auth.uid() and role in ('owner', 'manager')
  ) then
    raise exception 'rejected: not a member of that shop';
  end if;
  insert into user_prefs (user_id, active_shop_id) values (auth.uid(), p_shop)
  on conflict (user_id) do update set active_shop_id = excluded.active_shop_id;
end
$$;

-- An owner or manager invites an email to the shop. Only an owner may invite another owner. The invite is
-- taken up by accept_invites when that email signs in.
create function invite_member(p_shop uuid, p_email text, p_role text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_caller text;
begin
  select role into v_caller from shop_members where shop_id = p_shop and user_id = auth.uid();
  if v_caller is null or v_caller not in ('owner', 'manager') then
    raise exception 'rejected: not owner';
  end if;
  if p_role is null or p_role not in ('owner', 'manager', 'staff') then
    raise exception 'rejected: bad role';
  end if;
  if p_role = 'owner' and v_caller <> 'owner' then
    raise exception 'rejected: not owner';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'rejected: bad email';
  end if;
  if exists (select 1 from shop_members m join auth.users u on u.id = m.user_id
             where m.shop_id = p_shop and lower(u.email) = v_email) then
    raise exception 'rejected: already a member';
  end if;
  insert into shop_invites (shop_id, email, role, invited_by) values (p_shop, v_email, p_role, auth.uid())
  on conflict (shop_id, email) do update set role = excluded.role, invited_by = excluded.invited_by, created_at = now();
end
$$;

-- Called after sign-in: turns every invite for the caller's email into a membership. Returns
-- [{ shopId, role }]. A tablet login never joins a shop as a member.
create function accept_invites() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_email text;
  v_out jsonb;
begin
  if auth.uid() is null or exists (select 1 from app_users where user_id = auth.uid()) then
    return '[]'::jsonb;
  end if;
  -- Only a confirmed email can claim an invite (the stored address, not whatever the token says): otherwise
  -- anyone could sign up with someone else's address and take their place.
  select lower(btrim(u.email)) into v_email from auth.users u
   where u.id = auth.uid() and u.email_confirmed_at is not null;
  if v_email is null or v_email = '' then
    return '[]'::jsonb;
  end if;
  with taken as (
    delete from shop_invites where email = v_email returning shop_id, role
  ), added as (
    insert into shop_members (shop_id, user_id, role)
    select shop_id, auth.uid(), role from taken
    on conflict (shop_id, user_id) do nothing
    returning shop_id, role
  )
  select coalesce(jsonb_agg(jsonb_build_object('shopId', shop_id, 'role', role)), '[]'::jsonb) into v_out from added;
  return v_out;
end
$$;

revoke execute on function create_shop(text), set_active_shop(uuid), invite_member(uuid, text, text), accept_invites()
  from public, anon;
grant execute on function create_shop(text), set_active_shop(uuid), invite_member(uuid, text, text), accept_invites()
  to authenticated;
