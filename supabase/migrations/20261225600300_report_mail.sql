-- Report mail: one mail account serves every shop.
--   * a test report goes only to the shop's own people, a few a day per shop and for the whole server;
--   * an address outside the shop gets reports only after its holder says yes;
--   * each shop has its own failure-alert throttle.

create table app.report_recipients (
  shop_id uuid not null references public.shops (id) on delete cascade,
  email text not null,
  token_hash text not null,
  requested_at timestamptz not null default now(),
  requests integer not null default 1,
  confirmed_at timestamptz null,
  primary key (shop_id, email)
);
revoke all on app.report_recipients from public, anon, authenticated, service_role;

-- The shop's report addresses, sorted by what may be sent to them.
create function app.mail_addresses(p_shop uuid) returns table (email text, status text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select e.email,
         case when exists (select 1 from shop_members m join auth.users u on u.id = m.user_id
                            where m.shop_id = p_shop and u.email_confirmed_at is not null and lower(u.email) = lower(e.email)
                              and not exists (select 1 from app_users a where a.user_id = u.id)) then 'own'
              when exists (select 1 from app.report_recipients r
                            where r.shop_id = p_shop and r.email = lower(e.email) and r.confirmed_at is not null) then 'confirmed'
              else 'waiting' end
    from report_settings s, unnest(s.emails) as e(email)
   where s.shop_id = p_shop
$$;
revoke all on function app.mail_addresses(uuid) from public, anon, authenticated, service_role;

create function public.report_recipients(p_shop uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object(
           'own', coalesce(jsonb_agg(email) filter (where status = 'own'), '[]'::jsonb),
           'confirmed', coalesce(jsonb_agg(email) filter (where status = 'confirmed'), '[]'::jsonb),
           'unconfirmed', coalesce(jsonb_agg(email) filter (where status = 'waiting'), '[]'::jsonb))
    from app.mail_addresses(p_shop)
$$;

-- The same, for the owner's settings screen.
create function public.bo_report_recipients() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.require_shop_owner();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('email', email, 'status', status)), '[]'::jsonb) from app.mail_addresses(v_shop));
end
$$;

-- Mail a shop can cause besides its daily report (tests, confirmations). Capped for the whole server too, well under what
-- the mail account allows in a day, so sign-up and password mail are not starved.
create function app.mail_extra_claim(p_shop uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not app.rate_hit('mail:shop:' || p_shop::text, 5, 86400) then
    return false;
  end if;
  return app.rate_hit('mail:extra:all', 30, 86400);
end
$$;
revoke all on function app.mail_extra_claim(uuid) from public, anon, authenticated, service_role;

create function public.report_test_claim(p_shop uuid) returns boolean
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select app.mail_extra_claim(p_shop) $$;

-- May a confirmation be mailed to this address now? At most three, a day apart.
create function public.report_confirm_claim(p_shop uuid, p_email text, p_token_hash text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_email text := lower(btrim(p_email));
  r app.report_recipients;
begin
  if not exists (select 1 from app.mail_addresses(p_shop) a where lower(a.email) = v_email and a.status = 'waiting') then
    return false;
  end if;
  select * into r from app.report_recipients where shop_id = p_shop and email = v_email for update;
  if found and (r.requests >= 3 or r.requested_at > now() - interval '24 hours') then
    return false;
  end if;
  if not app.mail_extra_claim(p_shop) then
    return false;
  end if;
  insert into app.report_recipients as x (shop_id, email, token_hash) values (p_shop, v_email, p_token_hash)
  on conflict (shop_id, email) do update set token_hash = excluded.token_hash, requested_at = now(), requests = x.requests + 1;
  return true;
end
$$;

-- The yes. The link works for seven days; returns the shop's name, or null.
create function public.report_confirm(p_token_hash text) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid;
begin
  update app.report_recipients set confirmed_at = coalesce(confirmed_at, now())
   where token_hash = p_token_hash and requested_at > now() - interval '7 days'
  returning shop_id into v_shop;
  return (select name from shops where id = v_shop);
end
$$;

-- One throttle per shop: one shop's failures no longer silence the alert about another's.
alter table report_alerts drop constraint report_alerts_id_check;

create function public.report_alert_claim(p_shop uuid, p_now timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  insert into report_alerts (id, last_sent_at) values (p_shop::text, p_now)
  on conflict (id) do update set prev_sent_at = report_alerts.last_sent_at, last_sent_at = excluded.last_sent_at
    where report_alerts.last_sent_at <= p_now - interval '1 hour';
  return found;
end
$$;

create function public.report_alert_release(p_shop uuid, p_now timestamptz) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  update report_alerts set last_sent_at = coalesce(prev_sent_at, '-infinity'::timestamptz), prev_sent_at = null
   where id = p_shop::text and last_sent_at = p_now
$$;

revoke all on function public.report_recipients(uuid), public.report_test_claim(uuid), public.report_confirm_claim(uuid, text, text),
  public.report_confirm(text), public.report_alert_claim(uuid, timestamptz), public.report_alert_release(uuid, timestamptz),
  public.bo_report_recipients()
  from public, anon, authenticated;
grant execute on function public.report_recipients(uuid), public.report_test_claim(uuid), public.report_confirm_claim(uuid, text, text),
  public.report_confirm(text), public.report_alert_claim(uuid, timestamptz), public.report_alert_release(uuid, timestamptz)
  to service_role;
grant execute on function public.bo_report_recipients() to authenticated;
