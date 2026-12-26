-- Core schema: users and role helpers, catalog tables, change log, RLS and grants.
-- Money is integer sen; percentages are basis points.

-- ---------------------------------------------------------------------------
-- Default privileges: nothing created later in public is reachable by the API roles unless a
-- migration grants it explicitly. Functions lose the implicit PUBLIC execute grant.
-- ---------------------------------------------------------------------------
-- The PUBLIC execute default is global, and per-schema entries can only add to it, so this
-- one has to be the global form (it applies to functions the migrating role creates).
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
-- Supabase also grants all on new sequences to the API roles; identity sequences included.
alter default privileges in schema public revoke all on sequences from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Users
-- ---------------------------------------------------------------------------
create table app_users (
  user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'device')),
  device_id text unique null,
  revoked_at timestamptz null,
  constraint app_users_role_device_check check (
    (role = 'device' and device_id ~ '^[A-Z0-9]{1,8}$') or (role = 'owner' and device_id is null)
  )
);

-- security definer: reads app_users without tripping over app_users' own RLS policy.
create function is_owner() returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1 from app_users
    where user_id = auth.uid() and role = 'owner' and revoked_at is null
  )
$$;

-- The caller's device_id. Every sync_* function calls this first.
create function require_device() returns text
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  u app_users;
begin
  select * into u from app_users where user_id = auth.uid();
  if not found or u.role <> 'device' then
    raise exception 'rejected: not a device';
  end if;
  if u.revoked_at is not null then
    raise exception 'rejected: device revoked';
  end if;
  return u.device_id;
end
$$;

create function provision_device(p_user_id uuid, p_device_id text) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  existing app_users;
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  -- Never demote an owner (or any non-device user) into a device.
  select * into existing from app_users where user_id = p_user_id;
  if found and existing.role <> 'device' then
    raise exception 'rejected: not a device user';
  end if;
  if exists (select 1 from app_users where device_id = p_device_id and user_id <> p_user_id) then
    raise exception 'rejected: device id in use';
  end if;
  insert into app_users (user_id, role, device_id, revoked_at)
  values (p_user_id, 'device', p_device_id, null)
  on conflict (user_id) do update
    set role = 'device', device_id = excluded.device_id, revoked_at = null;
end
$$;

create function revoke_device(p_device_id text) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  -- Revoking an already revoked device keeps its original revocation time.
  update app_users set revoked_at = coalesce(revoked_at, now())
  where role = 'device' and device_id = p_device_id;
  if not found then
    raise exception 'rejected: unknown device';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Catalog
-- ---------------------------------------------------------------------------
create table categories (
  id text primary key,
  name text not null,
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table items (
  id text primary key,
  name text not null,
  category_id text not null references categories (id),
  photo_url text null,
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table variants (
  id text primary key,
  sku text unique not null,
  item_id text not null references items (id),
  category_id text not null references categories (id),
  name text not null,
  price_sen integer not null check (price_sen >= 0),
  cost_sen integer not null check (cost_sen >= 0),
  low_stock_threshold integer not null default 0 check (low_stock_threshold >= 0),
  is_clearance boolean not null default false,
  clearance_of_variant_id text null references variants (id),
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table promotions (
  id text primary key,
  name text not null,
  rule jsonb not null,
  scope jsonb not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  days_of_week int[] null,
  start_time text null,
  end_time text null,
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  constraint promotions_days_of_week_check check (days_of_week <@ array[0, 1, 2, 3, 4, 5, 6]),
  constraint promotions_start_time_check check (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  constraint promotions_end_time_check check (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  constraint promotions_window_check check (ends_at > starts_at)
);

create table vouchers (
  id text primary key,
  -- Stored normalised (upper-case, trimmed) so lookups and uniqueness ignore case and spaces.
  code text unique not null check (code = upper(btrim(code))),
  kind jsonb not null,
  min_spend_sen integer not null default 0 check (min_spend_sen >= 0),
  expires_at timestamptz null,
  max_uses integer not null check (max_uses >= 1),
  used_count integer not null default 0 check (used_count >= 0),
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table staff (
  id text primary key,
  name text not null,
  role text not null check (role in ('owner', 'staff')),
  pin jsonb not null,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

-- One row. No device_id: that is per device and stays on the tablet.
create table settings (
  id text primary key check (id = 'settings'),
  business_name text not null default '',
  ssm_no text not null default '',
  address text not null default '',
  phone text not null default '',
  footer_message text not null default '',
  sst_enabled boolean not null default false,
  sst_rate_bp integer not null default 0 check (sst_rate_bp >= 0),
  sst_no text not null default '',
  payment_methods text[] not null default '{}'
    constraint settings_payment_methods_check
    check (payment_methods <@ array['cash', 'duitnow', 'tng', 'card']),
  receipt_width integer not null default 32 check (receipt_width in (32, 48)),
  -- Weekdays the shop is always closed (0 = Sunday .. 6 = Saturday) and one-off closed dates.
  closed_weekdays smallint[] not null default '{}'
    constraint settings_closed_weekdays_check
    check (closed_weekdays <@ array[0, 1, 2, 3, 4, 5, 6]::smallint[]),
  holidays date[] not null default '{}',
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Change log: what pull reads to find catalog and pre-order changes after a cursor.
-- ---------------------------------------------------------------------------
create table change_log (
  seq bigint generated always as identity primary key,
  table_name text not null,
  row_id text not null,
  op text not null check (op in ('upsert', 'delete')),
  at timestamptz not null default now()
);

-- security definer: callers have no insert grant on change_log; only this trigger writes it.
create function log_change() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  -- Serialise every logged writer on one transaction-scoped advisory lock. A seq is taken
  -- while the lock is held and the lock is released only at commit, so transactions commit
  -- in seq order. A pull cursor ("seq > last seen") therefore can never skip a row whose
  -- transaction took a lower seq but committed after a higher one became visible.
  -- Writers that also hold other row locks can deadlock on this lock; Postgres then aborts one
  -- with SQLSTATE 40P01. That is not a 'rejected:' error, so the client treats it as transient
  -- and retries the action.
  perform pg_advisory_xact_lock(7420001);
  if tg_op = 'DELETE' then
    insert into change_log (table_name, row_id, op) values (tg_table_name, old.id, 'delete');
  elsif tg_op = 'UPDATE' and old.id <> new.id then
    -- A primary-key change: the old id is gone for pullers, then the new id is upserted.
    insert into change_log (table_name, row_id, op) values (tg_table_name, old.id, 'delete');
    insert into change_log (table_name, row_id, op) values (tg_table_name, new.id, 'upsert');
  else
    insert into change_log (table_name, row_id, op) values (tg_table_name, new.id, 'upsert');
  end if;
  return null;
end
$$;

create trigger categories_log_change after insert or update or delete on categories
  for each row execute function log_change();
create trigger items_log_change after insert or update or delete on items
  for each row execute function log_change();
create trigger variants_log_change after insert or update or delete on variants
  for each row execute function log_change();
create trigger promotions_log_change after insert or update or delete on promotions
  for each row execute function log_change();
create trigger vouchers_log_change after insert or update or delete on vouchers
  for each row execute function log_change();
create trigger staff_log_change after insert or update or delete on staff
  for each row execute function log_change();
create trigger settings_log_change after insert or update or delete on settings
  for each row execute function log_change();

-- ---------------------------------------------------------------------------
-- RLS: the owner has full access; nobody else reads or writes tables directly
-- (devices go through security definer sync_* functions).
-- ---------------------------------------------------------------------------
alter table app_users enable row level security;
alter table categories enable row level security;
alter table items enable row level security;
alter table variants enable row level security;
alter table promotions enable row level security;
alter table vouchers enable row level security;
alter table staff enable row level security;
alter table settings enable row level security;
alter table change_log enable row level security;

create policy owner_all on app_users for all using (is_owner()) with check (is_owner());
create policy owner_all on categories for all using (is_owner()) with check (is_owner());
create policy owner_all on items for all using (is_owner()) with check (is_owner());
create policy owner_all on variants for all using (is_owner()) with check (is_owner());
create policy owner_all on promotions for all using (is_owner()) with check (is_owner());
create policy owner_all on vouchers for all using (is_owner()) with check (is_owner());
create policy owner_all on staff for all using (is_owner()) with check (is_owner());
create policy owner_all on settings for all using (is_owner()) with check (is_owner());
create policy owner_all on change_log for all using (is_owner()) with check (is_owner());

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
grant select, insert, update, delete
  on categories, items, variants, promotions, vouchers, staff, settings
  to authenticated;
-- change_log is append-only and written only by the trigger.
grant select on change_log to authenticated;
-- app_users is changed only through provision_device / revoke_device.
grant select on app_users to authenticated;

-- ---------------------------------------------------------------------------
-- Function grants: no implicit PUBLIC execute; authenticated gets only what it needs.
-- Later migrations must grant execute on each sync_* function the same way.
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from public;
revoke execute on all functions in schema public from anon, authenticated;
grant execute on function is_owner() to authenticated;
grant execute on function require_device() to authenticated;
grant execute on function provision_device(uuid, text) to authenticated;
grant execute on function revoke_device(text) to authenticated;
