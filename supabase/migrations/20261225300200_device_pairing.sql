-- Tablet logins made from the back office (Edge Function device-pair). The function makes the auth user; these decide
-- who may, bind it to the shop and device id, and hand it over once against a short-lived code. Only the code's hash is
-- kept, and no password: the tablet gets a fresh one when it uses the code.

create table app.device_pairings (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops (id) on delete cascade,
  device_id text not null,
  kind text not null check (kind in ('device', 'kitchen')),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  user_id uuid null,
  code_hash text null unique,
  expires_at timestamptz null,
  used_at timestamptz null
);
create index device_pairings_shop_idx on app.device_pairings (shop_id, device_id);
revoke all on app.device_pairings from public, anon, authenticated, service_role;

-- As the signed-in owner or manager: may this device id be added to p_shop (which must be the caller's own active shop)?
-- Answers {id, userId}: userId is set when a login made earlier and never used can be given a new code.
create function public.bo_pair_start(p_shop uuid, p_device_id text, p_kind text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  a app_users;
  v_reuse uuid;
  v_id uuid;
begin
  perform require_owner();
  if p_shop is distinct from v_shop then
    raise exception 'rejected: not your shop';
  end if;
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if p_device_id is null or p_device_id !~ '^[A-Z0-9]{1,8}$' or p_kind is null or p_kind not in ('device', 'kitchen') then
    raise exception 'rejected: bad payload';
  end if;
  if p_device_id = 'BO' then
    raise exception 'rejected: reserved device id';
  end if;
  if not app.rate_hit('pair:shop:' || v_shop::text, 10, 3600) then
    raise exception 'rejected: too many pairing codes';
  end if;
  select * into a from app_users where shop_id = v_shop and device_id = p_device_id;
  if found and a.revoked_at is null then
    -- Taken, unless it is a login this page made that no tablet has used.
    if a.role <> p_kind
       or not exists (select 1 from app.device_pairings d where d.user_id = a.user_id and d.shop_id = v_shop)
       or exists (select 1 from app.device_pairings d where d.user_id = a.user_id and d.used_at is not null) then
      raise exception 'rejected: device id in use';
    end if;
    v_reuse := a.user_id;
  end if;
  -- One live code per device id.
  update app.device_pairings set expires_at = now() where shop_id = v_shop and device_id = p_device_id and used_at is null;
  insert into app.device_pairings (shop_id, device_id, kind, created_by) values (v_shop, p_device_id, p_kind, auth.uid())
  returning id into v_id;
  perform app.audit_write(v_shop, 'device.pair_code', 'device', p_device_id, null, jsonb_build_object('kind', p_kind));
  return jsonb_build_object('id', v_id, 'userId', v_reuse);
end
$$;
revoke all on function public.bo_pair_start(uuid, text, text) from public, anon, authenticated;
grant execute on function public.bo_pair_start(uuid, text, text) to authenticated;

-- Service role only: binds the login to the pairing's shop and device id and arms the code for ten minutes.
-- Answers {expiresAt, replacedUserId}: a revoked tablet that had the device id gives it up, and its login is to be deleted.
create function public.device_pair_bind(p_id uuid, p_user uuid, p_code_hash text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d app.device_pairings;
  a app_users;
  v_replaced uuid;
  v_expires timestamptz := now() + interval '10 minutes';
begin
  select * into d from app.device_pairings
   where id = p_id and code_hash is null and used_at is null and created_at > now() - interval '5 minutes' for update;
  if not found then
    raise exception 'rejected: unknown pairing';
  end if;
  if exists (select 1 from shop_members where user_id = p_user)
     or exists (select 1 from app_users where user_id = p_user and shop_id <> d.shop_id) then
    raise exception 'rejected: not a device user';
  end if;
  select * into a from app_users where shop_id = d.shop_id and device_id = d.device_id and user_id <> p_user;
  if found then
    if a.revoked_at is null then
      raise exception 'rejected: device id in use';
    end if;
    delete from app_users where user_id = a.user_id;
    v_replaced := a.user_id;
  end if;
  insert into app_users (shop_id, user_id, role, device_id, revoked_at)
  values (d.shop_id, p_user, d.kind, d.device_id, null)
  on conflict (user_id) do update set device_id = excluded.device_id, revoked_at = null;
  update app.device_pairings set user_id = p_user, code_hash = p_code_hash, expires_at = v_expires where id = p_id;
  return jsonb_build_object('expiresAt', v_expires, 'replacedUserId', v_replaced);
end
$$;

-- Service role only: uses a code once. {status: 'ok', userId, deviceId, shopName} | {status: 'bad'} | {status: 'limited'}.
create function public.device_pair_redeem(p_code_hash text, p_ip text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d app.device_pairings;
begin
  if not app.rate_hit('pair:ip:' || left(coalesce(p_ip, ''), 64), 10, 600) or not app.rate_hit('pair:all', 300, 60) then
    return jsonb_build_object('status', 'limited');
  end if;
  update app.device_pairings p set used_at = now()
   where p.code_hash = p_code_hash and p.used_at is null and p.expires_at > now()
     and exists (select 1 from app_users a where a.user_id = p.user_id and a.shop_id = p.shop_id and a.device_id = p.device_id
                    and a.revoked_at is null)
  returning * into d;
  if not found then
    return jsonb_build_object('status', 'bad');
  end if;
  perform app.audit_write(d.shop_id, 'device.paired', 'device', d.device_id, null, jsonb_build_object('kind', d.kind));
  return jsonb_build_object('status', 'ok', 'userId', d.user_id, 'deviceId', d.device_id,
    'shopName', (select name from shops where id = d.shop_id));
end
$$;
revoke all on function public.device_pair_bind(uuid, uuid, text), public.device_pair_redeem(text, text) from public, anon, authenticated;
grant execute on function public.device_pair_bind(uuid, uuid, text), public.device_pair_redeem(text, text) to service_role;
