-- Deleting a shop and deleting one member's personal data.
--
-- A shop: its owner asks (typing the shop's name) and has 30 days to change their mind. The purge (Edge Function
-- shop-purge and purge_shop(): photos, Stripe customer, every row) is OFF by default and deletes nothing until the
-- operator switches it on in the SQL editor:  update app.deployment_config set purge_enabled = true;
-- Check how long the law makes you keep business records before switching it on. Even when on, purge_shop() refuses a
-- shop whose request is not due.
-- A member: their name, phone, email, birthday and notes are blanked; the sales and ledgers stay, so totals hold.

-- No API role can read or write app.deployment_config, so only the operator can turn this on.
alter table app.deployment_config add column purge_enabled boolean not null default false;

create table app.shop_deletions (
  shop_id uuid primary key references public.shops (id) on delete cascade,
  requested_at timestamptz not null default now(),
  requested_by uuid not null,
  purge_after timestamptz not null
);
-- Proof that a deletion happened: no name, no email, nothing about a person.
create table app.shop_purges (
  purged_shop uuid primary key,
  requested_at timestamptz not null,
  purged_at timestamptz not null default now(),
  rows_removed bigint not null
);
revoke all on app.shop_deletions, app.shop_purges from public, anon, authenticated, service_role;

-- The caller's active shop, only if they are its OWNER (not a manager).
create function app.require_shop_owner() returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner(); -- the house refusal for devices and staff
  if v_shop is null or not exists (select 1 from shop_members where shop_id = v_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  return v_shop;
end
$$;
revoke all on function app.require_shop_owner() from public, anon, authenticated, service_role;

create function public.bo_deletion_status() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
begin
  return (select jsonb_build_object('shopName', s.name, 'requestedAt', d.requested_at, 'purgeAfter', d.purge_after)
            from shops s left join app.shop_deletions d on d.shop_id = s.id where s.id = v_shop);
end
$$;

-- Works for a lapsed shop too: leaving must never need a subscription.
create function public.bo_request_shop_deletion(p_confirm text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
  v_name text;
begin
  select name into v_name from shops where id = v_shop;
  if lower(btrim(coalesce(p_confirm, ''))) <> lower(btrim(v_name)) then
    raise exception 'rejected: the name does not match';
  end if;
  insert into app.shop_deletions (shop_id, requested_by, purge_after) values (v_shop, auth.uid(), now() + interval '30 days')
  on conflict (shop_id) do nothing;
  if found then
    perform app.audit_write(v_shop, 'shop.delete_requested', 'shop', v_shop::text, null, null);
  end if;
  return public.bo_deletion_status();
end
$$;

create function public.bo_cancel_shop_deletion() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
begin
  delete from app.shop_deletions where shop_id = v_shop;
  if found then
    perform app.audit_write(v_shop, 'shop.delete_cancelled', 'shop', v_shop::text, null, null);
  end if;
  return public.bo_deletion_status();
end
$$;

-- The shops whose 30 days are over, for the shop-purge function.
create function public.shops_due_for_purge() returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('shopId', s.id, 'stripeCustomerId', s.stripe_customer_id) order by d.purge_after), '[]'::jsonb)
    from app.shop_deletions d join shops s on s.id = d.shop_id
   where d.purge_after <= now() and (select c.purge_enabled from app.deployment_config c)
$$;

-- Removes every row of one shop. The guard triggers (append-only logs and ledgers) are switched off inside this
-- transaction only, table by table; foreign keys stay on, so tables are retried until their children are gone.
-- This locks those tables until it commits, so the job runs at night.
create function public.purge_shop(p_shop uuid) returns bigint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_requested timestamptz;
  v_users uuid[];
  v_tables text[] := '{}';
  v_todo text[];
  v_left text[];
  t text;
  v_has boolean;
  v_n bigint;
  v_total bigint := 0;
  v_progress boolean;
  v_error text;
begin
  if not coalesce((select c.purge_enabled from app.deployment_config c), false) then
    raise exception 'rejected: purging is switched off';
  end if;
  select requested_at into v_requested from app.shop_deletions where shop_id = p_shop and purge_after <= now() for update;
  if not found then
    raise exception 'rejected: no deletion is due';
  end if;
  perform 1 from shops where id = p_shop for update;
  select coalesce(array_agg(u), '{}') into v_users from (
    select user_id as u from shop_members where shop_id = p_shop
    union select user_id from app_users where shop_id = p_shop) x;
  perform set_config('lock_timeout', '30s', true);

  for t in
    select format('%I.%I', n.nspname, c.relname) from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'shop_id' and not a.attisdropped
     where n.nspname in ('public', 'app') and c.relkind in ('r', 'p')
     order by 1
  loop
    execute format('select exists (select 1 from %s where shop_id = $1)', t) into v_has using p_shop;
    if v_has then
      execute format('alter table %s disable trigger user', t);
      v_tables := v_tables || t;
    end if;
  end loop;
  alter table public.shops disable trigger user;

  v_todo := v_tables;
  while cardinality(v_todo) > 0 loop
    v_left := '{}';
    v_progress := false;
    foreach t in array v_todo loop
      begin
        execute format('delete from %s where shop_id = $1', t) using p_shop;
        get diagnostics v_n = row_count;
        v_total := v_total + v_n;
        v_progress := true;
      exception when integrity_constraint_violation or foreign_key_violation or restrict_violation then
        v_left := v_left || t;
        v_error := sqlerrm;
      end;
    end loop;
    if not v_progress then
      raise exception 'purge_shop is stuck on %: %', v_left, v_error;
    end if;
    v_todo := v_left;
  end loop;

  delete from shops where id = p_shop;
  -- Logins that belonged to this shop only. An owner of another shop keeps theirs.
  delete from auth.users u
   where u.id = any (v_users)
     and not exists (select 1 from shop_members m where m.user_id = u.id)
     and not exists (select 1 from app_users a where a.user_id = u.id);

  alter table public.shops enable trigger user;
  foreach t in array v_tables loop
    execute format('alter table %s enable trigger user', t);
  end loop;
  insert into app.shop_purges (purged_shop, requested_at, rows_removed) values (p_shop, v_requested, v_total);
  return v_total;
end
$$;

-- The cron job's target, like schedule_daily_report(). Vault secrets shop_purge_url and shop_purge_cron_secret.
create function public.schedule_shop_purge() returns bigint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'shop_purge_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'shop_purge_cron_secret';
  if coalesce(v_url, '') = '' or coalesce(v_secret, '') = '' then
    raise exception 'rejected: shop purge schedule is not configured (vault secrets shop_purge_url and shop_purge_cron_secret)';
  end if;
  return net.http_post(url := v_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret), timeout_milliseconds := 90000);
end
$$;

-- One member's personal data. Writes are blocked for a lapsed shop by the members table's own guard.
create function public.bo_erase_member(p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
  m members;
  v_phone text;
  v_national text;
  n integer := 1;
begin
  perform app.assert_shop_writable(v_shop);
  select * into m from members where shop_id = v_shop and id = p_id for update;
  if not found then
    raise exception 'rejected: unknown member';
  end if;
  if m.credit_balance_sen <> 0 then
    raise exception 'rejected: member still has credit';
  end if;
  -- A placeholder that passes the phone rules and is unique in the shop: +6099... is not a Malaysian number.
  loop
    v_phone := '+6099' || lpad(n::text, 8, '0');
    exit when not exists (select 1 from members where shop_id = v_shop and phone = v_phone);
    n := n + 1;
  end loop;
  v_national := substr(m.phone, 4);
  update reservations set name = 'Deleted member', phone = null, phone_mask = null, note = ''
   where shop_id = v_shop and phone = m.phone;
  update preorders set customer_name = 'Deleted member', phone = '', notes = '', version = version + 1, updated_at = now()
   where shop_id = v_shop and regexp_replace(regexp_replace(phone, '\D', '', 'g'), '^(60|0)', '') = v_national;
  update members set name = 'Deleted member', phone = v_phone, email = null, birthday = null, notes = '',
         marketing_consent = false, active = false, updated_at = now()
   where shop_id = v_shop and id = p_id;
  perform app.audit_write(v_shop, 'member.erase', 'member', p_id, null, null);
end
$$;

revoke all on function public.bo_deletion_status(), public.bo_request_shop_deletion(text), public.bo_cancel_shop_deletion(),
  public.shops_due_for_purge(), public.purge_shop(uuid), public.schedule_shop_purge(), public.bo_erase_member(text)
  from public, anon, authenticated;
grant execute on function public.bo_deletion_status(), public.bo_request_shop_deletion(text), public.bo_cancel_shop_deletion(),
  public.bo_erase_member(text) to authenticated;
grant execute on function public.shops_due_for_purge(), public.purge_shop(uuid), public.schedule_shop_purge() to service_role;
