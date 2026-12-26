-- Back office core: owner guard, whoami, first-run owner claim, reserved BO device id.

-- The back office writes its own rows (stock adjustments, pre-order payments) under the reserved
-- device id BO, so a tablet must never be provisioned with it.
alter table app_users
  add constraint app_users_device_not_bo check (device_id is distinct from 'BO');

-- Every bo_* function starts with `perform require_owner();`. Not granted to the API roles:
-- it is reached only from security definer functions, which run as their owner.
create function require_owner() returns void
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
end
$$;

-- What the signed-in caller is, for the back office to pick a screen. Callable by any
-- signed-in user, so it is the one bo_* function that does not require the owner role.
create function bo_whoami() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  u app_users;
  r text := 'none';
begin
  select * into u from app_users where user_id = auth.uid();
  if found and u.revoked_at is null then
    r := u.role;
  end if;
  return jsonb_build_object(
    'role', r,
    'ownerExists', exists (select 1 from app_users where role = 'owner')
  );
end
$$;

-- The one email allowed to claim the first owner. Set by hand in Studio or SQL before first run
-- (docs/local-supabase.md); until then nobody can claim. Owner-only under RLS and no grant to anon.
create table owner_invite (
  singleton boolean primary key default true check (singleton),
  email text not null check (btrim(email) <> '')
);
alter table owner_invite enable row level security;
create policy owner_all on owner_invite for all using (is_owner()) with check (is_owner());
revoke all on owner_invite from public, anon, authenticated;
grant select, insert, update, delete on owner_invite to authenticated;

-- First-run setup: the one signed-in user who has no app_users row yet, and whose email is the
-- invited one, becomes the owner, once.
-- A revoked owner row still counts, so a revoked owner cannot be replaced by a stranger.
create function claim_first_owner(p_staff_id text, p_name text, p_pin jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  iter numeric;
begin
  -- Serialise concurrent claims so two fresh users cannot both pass the owner check.
  perform pg_advisory_xact_lock(hashtext('claim_first_owner'));
  if uid is null or exists (select 1 from app_users where user_id = uid) then
    raise exception 'rejected: not a new user';
  end if;
  if exists (select 1 from app_users where role = 'owner') then
    raise exception 'rejected: owner exists';
  end if;
  -- Closes the window in which any stranger with a login could take ownership first.
  if not exists (
    select 1 from owner_invite
    where lower(btrim(email)) = lower(btrim(coalesce(auth.jwt() ->> 'email', '')))
      and btrim(coalesce(auth.jwt() ->> 'email', '')) <> ''
  ) then
    raise exception 'rejected: not invited';
  end if;
  if coalesce(jsonb_typeof(p_pin), '') <> 'object'
     or coalesce(jsonb_typeof(p_pin -> 'saltB64'), '') <> 'string'
     or coalesce(p_pin ->> 'saltB64', '') = ''
     or coalesce(jsonb_typeof(p_pin -> 'hashB64'), '') <> 'string'
     or coalesce(p_pin ->> 'hashB64', '') = ''
     or coalesce(jsonb_typeof(p_pin -> 'iterations'), '') <> 'number' then
    raise exception 'rejected: bad pin';
  end if;
  iter := (p_pin ->> 'iterations')::numeric;
  if iter <> trunc(iter) or iter < 1000 then
    raise exception 'rejected: bad pin';
  end if;
  if p_name is null or btrim(p_name) = '' then
    raise exception 'rejected: name required';
  end if;
  if p_staff_id is null or btrim(p_staff_id) = '' then
    raise exception 'rejected: staff id required';
  end if;

  insert into app_users (user_id, role, device_id) values (uid, 'owner', null);
  insert into staff (id, name, role, pin, active)
  values (
    p_staff_id, btrim(p_name), 'owner',
    jsonb_build_object(
      'saltB64', p_pin -> 'saltB64', 'hashB64', p_pin -> 'hashB64', 'iterations', p_pin -> 'iterations'
    ),
    true
  );
  insert into settings (id, payment_methods)
  values ('settings', array['cash', 'duitnow', 'tng', 'card'])
  on conflict (id) do nothing;
end
$$;

revoke execute on function require_owner() from public, anon, authenticated;
revoke execute on function bo_whoami() from public, anon;
revoke execute on function claim_first_owner(text, text, jsonb) from public, anon;
grant execute on function bo_whoami() to authenticated;
grant execute on function claim_first_owner(text, text, jsonb) to authenticated;
