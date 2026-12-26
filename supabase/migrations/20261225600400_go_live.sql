-- Go-live: find and clear what testing left behind, before public sign-up opens.
-- Both are for the operator in the SQL editor only: no API role can run them.

-- Anything that only testing can have made. No rows means clean.
create function app.go_live_leftovers() returns table (what text, detail text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select 'shop', s.name || ' (' || s.plan || ', ' || s.plan_status || ')' from shops s
  union all select 'account', coalesce(u.email, u.id::text) from auth.users u
  union all select 'Stripe subscription record', b.subscription_id from billing_subscriptions b
  union all select 'Stripe event record', count(*)::text from billing_events having count(*) > 0
$$;

-- Every shop, as purge_shop() removes one, and the payment records. Refuses once there is more than a handful: by then
-- they are customers, not tests.
create function app.go_live_clear(p_confirm text) returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_was boolean;
  v_n integer := 0;
  v_ids uuid[];
  v_id uuid;
begin
  if p_confirm is distinct from 'DELETE ALL TEST SHOPS' then
    raise exception 'rejected: type the words to confirm';
  end if;
  if (select count(*) from shops) > 10 then
    raise exception 'rejected: there are more than 10 shops; these may be customers';
  end if;
  select purge_enabled into v_was from app.deployment_config;
  update app.deployment_config set purge_enabled = true;
  -- Listed first: purge_shop() alters the shops table, which it cannot while a loop is still reading it.
  select coalesce(array_agg(id), '{}') into v_ids from shops;
  foreach v_id in array v_ids loop
    insert into app.shop_deletions (shop_id, requested_by, purge_after)
      select v_id, coalesce(created_by, '00000000-0000-0000-0000-000000000000'), now() - interval '1 minute' from shops where id = v_id
    on conflict (shop_id) do update set purge_after = excluded.purge_after;
    perform public.purge_shop(v_id);
    v_n := v_n + 1;
  end loop;
  update app.deployment_config set purge_enabled = v_was;
  delete from billing_events;
  delete from app.trials_used;
  delete from app.shop_purges;
  delete from app.rate_counters;
  return v_n;
end
$$;
revoke all on function app.go_live_leftovers(), app.go_live_clear(text) from public, anon, authenticated, service_role;
