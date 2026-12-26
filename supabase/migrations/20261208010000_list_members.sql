-- list_members: the back office Team screen. Owners and managers of a shop see its members and its pending
-- invites. Member emails live in auth.users (not readable from the client), so this function reads them:
-- an owner sees full addresses, a manager sees them masked (a***@domain) so the roster is useful without
-- handing out everyone's address. Hardened search_path; every object is schema-qualified.
create or replace function public.list_members(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_role text;
begin
  select m.role into v_role from public.shop_members m where m.shop_id = p_shop and m.user_id = auth.uid();
  if auth.uid() is null or v_role is null or v_role not in ('owner', 'manager') then
    raise exception 'rejected: not owner';
  end if;
  return pg_catalog.jsonb_build_object(
    'members', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
               'userId', m.user_id,
               'email', case when v_role = 'owner' or u.email is null then u.email else app.mask_email(u.email) end,
               'role', m.role, 'createdAt', m.created_at)
             order by m.created_at, m.user_id)
      from public.shop_members m left join auth.users u on u.id = m.user_id
      where m.shop_id = p_shop), '[]'::jsonb),
    'invites', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
               'email', case when v_role = 'owner' then i.email else app.mask_email(i.email) end,
               'role', i.role, 'createdAt', i.created_at)
             order by i.created_at, i.email)
      from public.shop_invites i where i.shop_id = p_shop), '[]'::jsonb)
  );
end
$$;

-- a***@domain: first character, three stars, the domain.
create or replace function app.mask_email(p_email text) returns text
language sql immutable set search_path = ''
as $$
  select case
    when p_email is null then null
    when pg_catalog.strpos(p_email, '@') < 2 then '***'
    else pg_catalog.left(p_email, 1) || '***' || pg_catalog.substr(p_email, pg_catalog.strpos(p_email, '@'))
  end
$$;

revoke execute on function public.list_members(uuid) from public, anon;
grant execute on function public.list_members(uuid) to authenticated;
revoke execute on function app.mask_email(text) from public, anon;
grant execute on function app.mask_email(text) to authenticated;

-- bo_whoami: 'role' is the caller's role in the ACTIVE shop: owner, manager, staff (a member with no
-- back-office access), device (a bound tablet) or none. Managers get the back office; billing, shop
-- creation and owner invites stay owner-only (enforced by their own functions and the screens).
create or replace function public.bo_whoami() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  r text := 'none';
  s shops;
begin
  if auth.uid() is not null then
    if exists (select 1 from app_users where user_id = auth.uid() and revoked_at is null) then
      r := 'device';
    elsif v_shop is not null and is_owner() then
      r := (select m.role from shop_members m where m.shop_id = v_shop and m.user_id = auth.uid());
    elsif exists (select 1 from shop_members m where m.user_id = auth.uid()) then
      r := 'staff';
    end if;
  end if;
  select * into s from shops where id = v_shop;
  return jsonb_build_object(
    'role', coalesce(r, 'none'),
    'ownerExists', v_shop is not null and exists (select 1 from staff where shop_id = v_shop and role = 'owner'),
    'shopId', v_shop,
    'shopName', s.name,
    'plan', s.plan,
    'planStatus', s.plan_status,
    'trialEndsAt', s.trial_ends_at,
    'currentPeriodEnd', s.current_period_end,
    'canSync', case when v_shop is null then null else app.shop_can_sync(v_shop) end,
    'shops', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.shop_id, 'name', sh.name, 'role', m.role) order by m.created_at, m.shop_id)
      from shop_members m join shops sh on sh.id = m.shop_id
      where m.user_id = auth.uid()), '[]'::jsonb)
  );
end
$$;
