-- Last-owner guard, provisioning a tablet by its login email, device list,
-- and the tablet's sync report ("Last synced").

-- Staff are archived, never deleted (refunds reference approved_by). Whatever the cause, the
-- shop must keep one active owner: with none, a tablet resync would have no owner PIN to use.
create function staff_keep_owner() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  -- Only a change that takes an active owner away can matter.
  if old.role = 'owner' and old.active
     and (tg_op = 'DELETE' or new.role <> 'owner' or not new.active) then
    -- Serialise, so two owners deactivating each other at once cannot both pass.
    perform pg_advisory_xact_lock(hashtext('staff_keep_owner'));
    if not exists (
      select 1 from staff where role = 'owner' and active and id <> old.id
    ) then
      raise exception 'rejected: last owner';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end
$$;

create trigger staff_keep_owner before update or delete on staff
  for each row execute function staff_keep_owner();

-- What each tablet last told the server: when, what is still waiting, and any problems.
create table device_status (
  device_id text primary key,
  reported_at timestamptz not null,
  pending_actions integer not null check (pending_actions >= 0),
  problems integer not null check (problems >= 0),
  app_version text null
);

alter table device_status enable row level security;
create policy owner_read on device_status for select using (is_owner());
-- Written only by sync_report (security definer). Take back the platform's default grants first.
revoke all on device_status from public, anon, authenticated;
grant select on device_status to authenticated;

-- A tablet reports after a successful sync: { pending, problems, app_version? }.
create function sync_report(p jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  dev text := require_device();
  pend numeric;
  prob numeric;
  ver text;
begin
  if coalesce(jsonb_typeof(p), '') <> 'object'
     or coalesce(jsonb_typeof(p -> 'pending'), '') <> 'number'
     or coalesce(jsonb_typeof(p -> 'problems'), '') <> 'number'
     or (p ? 'app_version' and jsonb_typeof(p -> 'app_version') not in ('string', 'null')) then
    raise exception 'rejected: bad payload';
  end if;
  pend := (p ->> 'pending')::numeric;
  prob := (p ->> 'problems')::numeric;
  if pend <> trunc(pend) or pend < 0 or pend > 2147483647
     or prob <> trunc(prob) or prob < 0 or prob > 2147483647 then
    raise exception 'rejected: bad payload';
  end if;
  ver := p ->> 'app_version';
  insert into device_status (device_id, reported_at, pending_actions, problems, app_version)
  values (dev, now(), pend::integer, prob::integer, ver)
  on conflict (device_id) do update
    set reported_at = excluded.reported_at,
        pending_actions = excluded.pending_actions,
        problems = excluded.problems,
        app_version = excluded.app_version;
end
$$;

-- Owner: make the login with this email a tablet. The login itself is made in Studio (a browser
-- must never hold the service key); this only gives it the device role and id.
create function bo_provision_device(p_email text, p_device_id text) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  uid uuid;
begin
  perform require_owner();
  select id into uid from auth.users where lower(email) = lower(btrim(coalesce(p_email, '')));
  if uid is null then
    raise exception 'rejected: unknown login';
  end if;
  if p_device_id = 'BO' then
    raise exception 'rejected: reserved device id';
  end if;
  perform provision_device(uid, p_device_id);
end
$$;

-- Owner: every tablet with its login email and its last report.
create function bo_list_devices() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  perform require_owner();
  return coalesce(
    (
      select jsonb_agg(
        jsonb_build_object(
          'userId', a.user_id,
          'email', u.email,
          'deviceId', a.device_id,
          'revokedAt', a.revoked_at,
          'reportedAt', s.reported_at,
          'pendingActions', s.pending_actions,
          'problems', s.problems,
          'appVersion', s.app_version
        )
        order by a.device_id
      )
      from app_users a
      left join auth.users u on u.id = a.user_id
      left join device_status s on s.device_id = a.device_id
      where a.role = 'device'
    ),
    '[]'::jsonb
  );
end
$$;

revoke execute on function staff_keep_owner() from public, anon, authenticated;
revoke execute on function sync_report(jsonb) from public, anon;
revoke execute on function bo_provision_device(text, text) from public, anon;
revoke execute on function bo_list_devices() from public, anon;
grant execute on function sync_report(jsonb) to authenticated;
grant execute on function bo_provision_device(text, text) to authenticated;
grant execute on function bo_list_devices() to authenticated;
