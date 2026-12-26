-- Server-side write gate. A shop that lapsed past its grace period (app.shop_can_sync is false) is read-only
-- for every signed-in caller, through table writes, RPCs and storage alike. The front end shows the paywall,
-- but only this enforces it.

create or replace function app.assert_shop_writable(p_shop uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- Billing webhooks, cron and migrations run as the service role or a superuser with no end-user JWT: let them
  -- through. A signed-in caller (auth.uid() set) is always checked, even inside a security definer RPC, where
  -- current_user is the function owner.
  if auth.uid() is null and current_user in ('service_role', 'postgres', 'supabase_admin') then
    return;
  end if;
  if p_shop is null or not app.shop_can_sync(p_shop) then
    raise exception 'shop_read_only' using errcode = 'PT402';
  end if;
end
$$;

create or replace function app.writable_trigger() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    perform app.assert_shop_writable(old.shop_id);
    return old;
  end if;
  perform app.assert_shop_writable(new.shop_id);
  if tg_op = 'UPDATE' and old.shop_id is distinct from new.shop_id then
    perform app.assert_shop_writable(old.shop_id);
  end if;
  return new;
end
$$;

revoke execute on function app.assert_shop_writable(uuid), app.writable_trigger() from public, anon;
grant execute on function app.assert_shop_writable(uuid), app.writable_trigger() to authenticated, service_role;

-- Every tenant business table: a public table with a shop_id column, except shops itself, the billing
-- tables (the webhook and checkout write those with the service role) and shop_members, shop_invites, user_prefs
-- and device_status (never gated). Named ab_ so it fires after aa_stamp_shop
-- has set the row's shop.
do $$
declare
  t record;
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'shop_id' and not a.attisdropped
    where n.nspname = 'public' and c.relkind in ('r', 'p')
      and c.relname <> 'shops' and c.relname not like 'billing\_%'
      -- Membership, invites, the active-shop preference and tablet status must keep working on a lapsed shop:
      -- accepting an invite, switching into it to renew, and a tablet reporting in.
      and c.relname not in ('shop_members', 'shop_invites', 'user_prefs', 'device_status')
  loop
    execute format('drop trigger if exists ab_assert_writable on public.%I', t.relname);
    execute format(
      'create trigger ab_assert_writable before insert or update or delete on public.%I
         for each row execute function app.writable_trigger()', t.relname);
  end loop;
end
$$;

create or replace function app.photo_path_writable(p_name text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from unnest(app.admin_shop_ids()) s
    where s::text = split_part(p_name, '/', 1) and app.shop_can_sync(s))
$$;
revoke execute on function app.photo_path_writable(text) from public, anon;
grant execute on function app.photo_path_writable(text) to authenticated;

-- Product photos: writes also need a writable shop, and the first path segment must be a shop the caller owns
-- or manages. Restrictive, so it narrows whatever permissive policies exist.
do $$
begin
  if to_regclass('storage.objects') is null then
    return;
  end if;
  drop policy if exists product_photos_writable_insert on storage.objects;
  drop policy if exists product_photos_writable_update on storage.objects;
  drop policy if exists product_photos_writable_delete on storage.objects;
  create policy product_photos_writable_insert on storage.objects as restrictive
    for insert to authenticated
    with check (bucket_id <> 'product-photos' or app.photo_path_writable(name));
  create policy product_photos_writable_update on storage.objects as restrictive
    for update to authenticated
    using (bucket_id <> 'product-photos' or app.photo_path_writable(name))
    with check (bucket_id <> 'product-photos' or app.photo_path_writable(name));
  create policy product_photos_writable_delete on storage.objects as restrictive
    for delete to authenticated
    using (bucket_id <> 'product-photos' or app.photo_path_writable(name));
end
$$;
