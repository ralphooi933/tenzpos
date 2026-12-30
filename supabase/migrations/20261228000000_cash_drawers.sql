-- Two selling tablets in one outlet: one cash drawer per tablet.
--
-- A shift belongs to a drawer, and there is one open shift per DRAWER (it was one per outlet). The server alone chooses the
-- drawer, when the shift is inserted. Everything that chained or grouped shifts by outlet does it by drawer. With one drawer
-- per outlet every figure is the same as before.

-- ---------------------------------------------------------------------------
-- The drawers, and which one each tablet uses in each outlet
-- ---------------------------------------------------------------------------
create table cash_drawers (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  outlet_id uuid not null,
  name text not null check (btrim(name) <> '' and char_length(name) <= 60),
  -- A drawer made for a shift: when that shift opened.
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);

create table device_drawers (
  shop_id uuid not null references shops (id),
  device_id text not null,
  outlet_id uuid not null,
  drawer_id uuid not null,
  primary key (shop_id, device_id, outlet_id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, drawer_id) references cash_drawers (shop_id, id)
);
create index device_drawers_drawer on device_drawers (shop_id, drawer_id);

alter table shifts add column drawer_id uuid;
alter table books_skipped add column drawer_id uuid;

-- What is there already: one drawer per outlet for all of it, and the tablets that made the shifts use it (two paired
-- tablets of an outlet then share it, which is how it was). User triggers are off: nothing anyone should see has changed.
alter table shifts disable trigger user;
alter table books_skipped disable trigger user;
insert into cash_drawers (shop_id, outlet_id, name, created_at)
select o.shop_id, o.id, 'Drawer 1',
       least(o.created_at,
             (select min(s.opened_at) from shifts s where s.shop_id = o.shop_id and s.outlet_id = o.id),
             (select min(k.at) from books_skipped k where k.shop_id = o.shop_id and k.outlet_id = o.id))
  from outlets o
 where exists (select 1 from shifts s where s.shop_id = o.shop_id and s.outlet_id = o.id)
    or exists (select 1 from books_skipped k where k.shop_id = o.shop_id and k.outlet_id = o.id);
update shifts s set drawer_id = d.id from cash_drawers d where d.shop_id = s.shop_id and d.outlet_id = s.outlet_id;
update books_skipped k set drawer_id = d.id from cash_drawers d where d.shop_id = k.shop_id and d.outlet_id = k.outlet_id;
insert into device_drawers (shop_id, device_id, outlet_id, drawer_id)
select distinct s.shop_id, s.device_id, s.outlet_id, s.drawer_id from shifts s;
alter table shifts enable trigger user;
alter table books_skipped enable trigger user;

alter table shifts alter column drawer_id set not null;
alter table shifts add constraint shifts_drawer_id_fkey
  foreign key (shop_id, drawer_id) references cash_drawers (shop_id, id);
alter table books_skipped add constraint books_skipped_drawer_id_fkey
  foreign key (shop_id, drawer_id) references cash_drawers (shop_id, id);
create index shifts_drawer_opened_idx on shifts (shop_id, drawer_id, opened_at desc);

drop index one_open_shift;
create unique index one_open_shift on shifts (shop_id, drawer_id) where closed_at is null;

do $$
declare
  t text;
begin
  foreach t in array array['cash_drawers', 'device_drawers'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('revoke all on %I from public, anon, authenticated, service_role', t);
    execute format('grant select on %I to authenticated', t);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Choosing the drawer
-- ---------------------------------------------------------------------------
-- Every choice and change of an outlet's drawers is made under this lock, so two tablets opening at once cannot get the
-- same new drawer, or both slip into one.
create function app.drawer_lock(p_shop uuid, p_outlet uuid) returns void
language sql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
  select pg_advisory_xact_lock(7420007, hashtext(p_shop::text || ':' || p_outlet::text))
$$;

-- A paired counter tablet that works in that outlet now: the only kind a drawer can be shared with.
create function app.drawer_tablet_there(p_shop uuid, p_device text, p_outlet uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from app_users u where u.shop_id = p_shop and u.role = 'device' and u.device_id = p_device and u.revoked_at is null)
     and coalesce(app.device_outlet(p_shop, p_device), p_outlet) = p_outlet
$$;

-- A drawer of the outlet whose other tablets are all unpaired and that has no open shift (a replaced tablet carries on
-- with the old one's drawer), the latest used first. A tablet that moved to another outlet is still paired and keeps it.
create function app.spare_drawer(p_shop uuid, p_outlet uuid, p_device text) returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select d.id from cash_drawers d
   where d.shop_id = p_shop and d.outlet_id = p_outlet
     and not exists (select 1 from device_drawers x join app_users u on u.shop_id = x.shop_id and u.device_id = x.device_id
                       where x.shop_id = p_shop and x.drawer_id = d.id and x.device_id <> p_device
                         and u.role = 'device' and u.revoked_at is null)
     and not exists (select 1 from shifts s where s.shop_id = p_shop and s.drawer_id = d.id and s.closed_at is null)
   -- (History clean-up deletes shifts: what it kept of them says when the drawer was last used.)
   order by greatest((select max(s.opened_at) from shifts s where s.shop_id = p_shop and s.drawer_id = d.id),
                     (select max(k.at) from books_skipped k where k.shop_id = p_shop and k.drawer_id = d.id)) desc nulls last,
            d.created_at desc, d.id
   limit 1
$$;

create function app.new_drawer(p_shop uuid, p_outlet uuid, p_at timestamptz) returns uuid
language sql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
  insert into cash_drawers (shop_id, outlet_id, name, created_at)
  select p_shop, p_outlet, 'Drawer ' || (count(*) + 1), least(coalesce(p_at, now()), now())
    from cash_drawers where shop_id = p_shop and outlet_id = p_outlet
  returning id
$$;

-- The tablet's drawer in that outlet: the one chosen for it already, else a spare one, else a new one.
create function app.drawer_for(p_shop uuid, p_device text, p_outlet uuid, p_at timestamptz) returns uuid
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid;
begin
  perform app.drawer_lock(p_shop, p_outlet);
  select drawer_id into v from device_drawers where shop_id = p_shop and device_id = p_device and outlet_id = p_outlet;
  if not found then
    v := app.spare_drawer(p_shop, p_outlet, p_device);
    if v is null then
      v := app.new_drawer(p_shop, p_outlet, p_at);
    end if;
    insert into device_drawers (shop_id, device_id, outlet_id, drawer_id) values (p_shop, p_device, p_outlet, v);
  end if;
  return v;
end
$$;

-- Set when the shift is inserted, whatever a payload says, and never changed. A row copied from another database (a move
-- to a server, a restore) keeps its own. ENABLE ALWAYS: rows written with triggers off still need a drawer.
create function app.shift_drawer() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if new.drawer_id is distinct from old.drawer_id and current_setting('session_replication_role') <> 'replica' then
      raise exception 'rejected: a row never changes drawer';
    end if;
    return new;
  end if;
  if new.drawer_id is not null
     and (current_setting('session_replication_role') = 'replica' or app.import_shop() is not null) then
    return new;
  end if;
  if new.outlet_id is null and app.import_shop() is not null then
    return new; -- a broken row: the table's own checks say what is wrong with it
  end if;
  new.drawer_id := app.drawer_for(new.shop_id, new.device_id, new.outlet_id, new.opened_at);
  return new;
end
$$;
create trigger zy_shift_drawer before insert or update of drawer_id on shifts for each row execute function app.shift_drawer();
alter table shifts enable always trigger zy_shift_drawer;

revoke all on function app.drawer_lock(uuid, uuid), app.drawer_tablet_there(uuid, text, uuid), app.spare_drawer(uuid, uuid, text),
  app.new_drawer(uuid, uuid, timestamptz), app.drawer_for(uuid, text, uuid, timestamptz), app.shift_drawer()
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- A tablet's shift. Each change below is made to the function's live text.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.sync_push_shift(jsonb)'::regprocedure,
  $find$  v_new := jsonb_populate_record(null::shifts, p->'shift');$find$,
  $new$  v_new := jsonb_populate_record(null::shifts, (p->'shift') - 'drawer_id');$new$);
select app.patch_function_text('public.sync_push_shift(jsonb)'::regprocedure,
  $find$  v_open shifts;$find$,
  $new$  v_open shifts;
  v_drawer uuid;$new$);
-- The open shift that stands in the way is the one in this tablet's drawer.
select app.patch_function_text('public.sync_push_shift(jsonb)'::regprocedure,
  $find$      select * into v_open from shifts where shop_id = v_shop and closed_at is null
        and outlet_id = nullif(current_setting('app.action_outlet', true), '')::uuid for update;$find$,
  $new$      v_drawer := app.drawer_for(v_shop, v_dev,
        coalesce(nullif(current_setting('app.action_outlet', true), '')::uuid, app.default_outlet(v_shop)), v_new.opened_at);
      select * into v_open from shifts where shop_id = v_shop and closed_at is null and drawer_id = v_drawer for update;$new$);

-- ---------------------------------------------------------------------------
-- What the tablet is told about its drawer, so it can say why a shift would be refused.
-- ---------------------------------------------------------------------------
-- Nothing unless another tablet shares it: {drawerSharedWith: [device ids], drawerOpenOn: the one with a shift open}.
create function app.tablet_drawer(p_shop uuid, p_device text, p_outlet uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with mine as (select drawer_id from device_drawers where shop_id = p_shop and device_id = p_device and outlet_id = p_outlet),
  others as (
    select x.device_id from mine join device_drawers x on x.shop_id = p_shop and x.drawer_id = mine.drawer_id
     where x.device_id <> p_device and app.drawer_tablet_there(p_shop, x.device_id, p_outlet))
  select case when exists (select 1 from others) then
    jsonb_strip_nulls(jsonb_build_object(
      'drawerSharedWith', (select jsonb_agg(device_id order by device_id) from others),
      'drawerOpenOn', (select s.device_id from mine join shifts s on s.shop_id = p_shop and s.drawer_id = mine.drawer_id
                        where s.closed_at is null and s.device_id in (select device_id from others))))
  else '{}'::jsonb end
$$;
revoke all on function app.tablet_drawer(uuid, text, uuid) from public, anon, authenticated, service_role;

select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
  $find$  v_result := jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more, 'outlet', v_outlet);$find$,
  $new$  v_outlet := v_outlet || app.tablet_drawer(v_shop, v_dev, o.id);
  v_result := jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more, 'outlet', v_outlet);$new$);

-- ---------------------------------------------------------------------------
-- Back office, Devices: a tablet's drawer is its own, or shared with another tablet of the outlet.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.bo_list_devices()'::regprocedure,
  $find$'hasOpenShift', exists$find$,
  $new$'sharesDrawerWith', coalesce(app.tablet_drawer(a.shop_id, a.device_id, app.device_outlet(a.shop_id, a.device_id)) -> 'drawerSharedWith', '[]'::jsonb),
          'hasOpenShift', exists$new$);

create function public.bo_set_device_drawer(p_device_id text, p_share_with text default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v_cur uuid;
  v_to uuid;
  v_before jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if not exists (select 1 from app_users u where u.shop_id = v_shop and u.role = 'device' and u.device_id = p_device_id and u.revoked_at is null) then
    raise exception 'rejected: unknown device';
  end if;
  perform pg_advisory_xact_lock(7420005, hashtext(v_shop::text || ':' || p_device_id));
  v_outlet := coalesce(app.device_outlet(v_shop, p_device_id), app.default_outlet(v_shop));
  perform app.drawer_lock(v_shop, v_outlet);
  if exists (select 1 from shifts s where s.shop_id = v_shop and s.device_id = p_device_id and s.closed_at is null) then
    raise exception 'rejected: the device has an open shift';
  end if;
  select drawer_id into v_cur from device_drawers where shop_id = v_shop and device_id = p_device_id and outlet_id = v_outlet;
  v_before := app.tablet_drawer(v_shop, p_device_id, v_outlet);
  if p_share_with is not null then
    if p_share_with = p_device_id or not app.drawer_tablet_there(v_shop, p_share_with, v_outlet) then
      raise exception 'rejected: unknown device';
    end if;
    v_to := app.drawer_for(v_shop, p_share_with, v_outlet, now());
  elsif v_cur is not null and v_before = '{}'::jsonb then
    v_to := v_cur;
  else
    v_to := app.spare_drawer(v_shop, v_outlet, p_device_id);
    if v_to is null then
      v_to := app.new_drawer(v_shop, v_outlet, now());
    end if;
  end if;
  if v_to is not distinct from v_cur then
    return jsonb_build_object('status', 'unchanged');
  end if;
  insert into device_drawers (shop_id, device_id, outlet_id, drawer_id) values (v_shop, p_device_id, v_outlet, v_to)
    on conflict (shop_id, device_id, outlet_id) do update set drawer_id = excluded.drawer_id;
  perform app.audit_write(v_shop, 'device.drawer', 'device', p_device_id,
    jsonb_build_object('drawer_id', v_cur, 'shares_with', v_before -> 'drawerSharedWith'),
    jsonb_build_object('drawer_id', v_to, 'shares_with', app.tablet_drawer(v_shop, p_device_id, v_outlet) -> 'drawerSharedWith'));
  return jsonb_build_object('status', 'ok');
end
$$;
revoke all on function public.bo_set_device_drawer(text, text) from public, anon, authenticated;
grant execute on function public.bo_set_device_drawer(text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- The daily report names each shift's tablet.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
  $find$'openedBy', coalesce(st.name, sh.opened_by),$find$,
  $new$'openedBy', coalesce(st.name, sh.opened_by),
          'deviceId', sh.device_id,$new$);

-- ---------------------------------------------------------------------------
-- The books: by drawer where it was by outlet
-- ---------------------------------------------------------------------------
-- The drawer a tablet's money without a shift (a store credit top-up) went into: that of its latest shift there before it.
create function app.books_tablet_drawer(p_shop uuid, p_device text, p_outlet uuid, p_at timestamptz) returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select s.drawer_id from shifts s where s.shop_id = p_shop and s.device_id = p_device and s.outlet_id = p_outlet and s.opened_at <= p_at
      order by s.opened_at desc, s.id desc limit 1),
    (select x.drawer_id from device_drawers x where x.shop_id = p_shop and x.device_id = p_device and x.outlet_id = p_outlet))
$$;

select app.patch_function_text('app.books_shift_moved(uuid,text,date)'::regprocedure,
  $find$and h.opened_at <= c.created_at order by h.opened_at desc, h.id desc limit 1)$find$,
  $new$and h.opened_at <= c.created_at
                                     order by h.drawer_id is not distinct from app.books_tablet_drawer(p_shop, c.device_id, h.outlet_id, c.created_at) desc,
                                              h.opened_at desc, h.id desc limit 1)$new$);

-- Was the drawer there at that time? An outlet's first drawer is there when the outlet is. Another one is, when it was first
-- used by then or within the 7 days after: two tills set up together need not open on the same day, and one bought later
-- changes nothing that was said before.
create function app.books_drawer_there(p_shop uuid, p_drawer uuid, p_at timestamptz) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  -- (A drawer chosen in the back office is made then; a tablet that was offline may send older shifts for it.)
  select least(d.created_at,
               (select min(s.opened_at) from shifts s where s.shop_id = p_shop and s.drawer_id = d.id),
               (select min(k.at) from books_skipped k where k.shop_id = p_shop and k.drawer_id = d.id)) < p_at + interval '7 days'
         or not exists (select 1 from cash_drawers x where x.shop_id = p_shop and x.outlet_id = d.outlet_id
                          and (x.created_at, x.id) < (d.created_at, d.id))
    from cash_drawers d where d.shop_id = p_shop and d.id = p_drawer
$$;

drop function app.books_gap_account(uuid, uuid, timestamptz);
-- Where the books' first difference goes: in a shop with no other drawer that counts (there by then, and switched on or ever
-- used) it is a typing or counting difference in the opening cash.
create function app.books_gap_account(p_shop uuid, p_outlet uuid, p_drawer uuid, p_at timestamptz) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case when exists (
      select 1 from outlets o where o.shop_id = p_shop and o.id <> p_outlet and (o.is_default or o.created_at <= p_at)
         and (o.active or exists (select 1 from shifts s where s.shop_id = p_shop and s.outlet_id = o.id)
              or exists (select 1 from books_skipped k where k.shop_id = p_shop and k.source_type = 'drawer_left' and k.outlet_id = o.id)))
    or exists (
      select 1 from cash_drawers d where d.shop_id = p_shop and d.outlet_id = p_outlet and d.id <> p_drawer
         and app.books_drawer_there(p_shop, d.id, p_at)
         and (exists (select 1 from shifts s where s.shop_id = p_shop and s.drawer_id = d.id)
              or exists (select 1 from books_skipped k where k.shop_id = p_shop and k.source_type = 'drawer_left' and k.drawer_id = d.id)))
    then 'drawer_open' else 'opening_difference' end
$$;

drop function app.books_start_drawers(uuid, date);
-- What each drawer was at as the books started: its latest shift opened before that day. A shift running over the day
-- (running) held that much as the day began; otherwise it is what the closing left, and day is when it closed. History
-- clean-up may have deleted the shift: what it kept of it is used.
create function app.books_start_drawers(p_shop uuid, p_start date)
returns table (outlet_id uuid, drawer_id uuid, running boolean, day date, sen bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select x.outlet_id, x.drawer_id, x.running, x.day,
         (case when x.running then coalesce(x.sen, x.float + app.books_shift_moved(p_shop, x.id, p_start))
               else greatest(coalesce(x.sen, app.books_shift_end(p_shop, x.id)) - app.books_after_sen(p_shop, x.id), 0) end)::bigint
    from (
      select distinct on (y.drawer_id) y.* from (
        select h.outlet_id, h.drawer_id, h.opened_at as at, h.id, h.closed_at is null or app.books_day(h.closed_at) >= p_start as running,
               app.books_day(coalesce(h.closed_at, h.opened_at)) as day, h.opening_float_sen::bigint as float, null::bigint as sen
          from shifts h where h.shop_id = p_shop and h.opened_at < p_start::timestamp at time zone 'Asia/Kuala_Lumpur'
        union all
        select k.outlet_id, k.drawer_id, k.at, k.source_id, k.source_type = 'drawer_held', k.day, null, k.sen
          from books_skipped k
         where k.shop_id = p_shop
           and (k.source_type = 'drawer_held' and k.day = p_start
             or k.source_type = 'drawer_left' and k.day < p_start and k.at < p_start::timestamp at time zone 'Asia/Kuala_Lumpur')
      ) y order by y.drawer_id, y.at desc, y.id desc, y.running desc) x
$$;

create or replace function app.books_shift_gaps(p_shop uuid, p_only text default null)
returns table (shift_id text, day date, sen bigint, other text, is_first boolean, float_sen bigint, as_of date)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with start as (
    select d, d::timestamp at time zone 'Asia/Kuala_Lumpur' as at, (d + 1)::timestamp at time zone 'Asia/Kuala_Lumpur' as next_at
      from (select coalesce((select start_date from books_settings where shop_id = p_shop), date '2000-01-01') as d) x
  ),
  kept as materialized (
    select k.source_type, k.source_id, k.outlet_id, k.drawer_id, k.at, k.day, k.sen from books_skipped k
     where k.shop_id = p_shop and k.source_type in ('drawer_left', 'gap_done')
  ),
  pre as materialized (select x.* from start cross join lateral app.books_start_drawers(p_shop, start.d) x),
  -- What the drawers of shifts running over the start day held as that day began. It is part of the opening cash.
  held as materialized (select drawer_id, sen from pre where running),
  sh as (
    select h.id, h.outlet_id, h.drawer_id, h.opening_float_sen::bigint as float, h.opened_at, app.books_day(h.opened_at) as day,
           lag(h.id) over w as before_id, lag(h.closed_at) over w as before_closed, lag(h.opened_at) over w as before_opened,
           lag(h.counted_cash_sen::bigint) over w as before_counted
      from shifts h where h.shop_id = p_shop
    window w as (partition by h.drawer_id order by h.opened_at, h.id)
  ),
  booked as (
    select sh.*, k.source_id as kept_id, k.sen as kept_sen,
           case when k.source_id is not null then k.day >= start.d
                else coalesce(app.books_day(coalesce(sh.before_closed, sh.before_opened)) >= start.d, false) end as follows
      from start
      join sh on sh.day >= start.d
      -- A deleted shift between this one and the one before it in the drawer.
      left join lateral (
        select x.source_id, x.sen, x.day from kept x
         where x.source_type = 'drawer_left' and x.drawer_id = sh.drawer_id and x.at < sh.opened_at
           and (sh.before_opened is null or x.at > sh.before_opened)
         order by x.at desc, x.source_id desc limit 1) k on true
  ),
  eligible as (
    select b.*, not b.follows and (not exists (select 1 from held) or exists (
             select 1 from outlets o, start where o.shop_id = p_shop and o.id = b.outlet_id
                and (o.is_default or o.created_at < start.next_at)
                and app.books_drawer_there(p_shop, b.drawer_id, start.next_at))) as may
      from booked b
  ),
  -- Once history clean-up has frozen the first difference, no other shift takes its place.
  frozen as (select k.* from kept k, start where k.source_type = 'gap_done' and k.day >= start.d),
  numbered as materialized (
    select e.*, e.may and row_number() over (partition by e.may order by e.opened_at, e.id) = 1
             and not exists (select 1 from frozen) as first
      from eligible e
  )
  select n.id, n.day, (n.float - case
           when n.follows then coalesce(n.kept_sen, n.before_counted, app.books_shift_end(p_shop, n.before_id))
                               - app.books_after_sen(p_shop, coalesce(n.kept_id, n.before_id))
           when n.first then app.books_cash_before(p_shop, c.as_of) - app.books_prestart_after(p_shop, start.d, c.as_of) - c.held
           else 0 end)::bigint,
         -- By the drawers there were when the shift opened, so adding one later changes nothing.
         case when n.first then app.books_gap_account(p_shop, n.outlet_id, n.drawer_id, n.opened_at) else 'drawer_open' end,
         n.first, n.float, case when n.first then c.as_of end
    from numbered n
   cross join start
   cross join lateral (
      select case when count(*) > 0 then start.d else n.day end as as_of, coalesce(sum(h.sen), 0)::bigint as held
        from held h where h.drawer_id <> n.drawer_id) c
   where (p_only is null or n.id = p_only)
     and not exists (select 1 from books_skipped k where k.shop_id = p_shop and k.source_type = 'gap_done' and k.source_id = n.id)
  union all
  select f.source_id, app.books_day(f.at), (f.sen - app.books_cash_before(p_shop, f.day))::bigint,
         app.books_gap_account(p_shop, f.outlet_id, f.drawer_id, f.at), true, f.sen, f.day
    from frozen f where p_only is null or f.source_id = p_only
  union all
  select 'start', start.d,
         (case when h.n > 0 and not exists (select 1 from frozen) and not exists (select 1 from numbered where first)
                    and not exists (
                      select 1 from pre x join outlets o on o.shop_id = p_shop and o.id = x.outlet_id
                       where not x.running and x.day >= start.d - 7 and o.active and (o.is_default or o.created_at < start.next_at))
               then h.sen - app.books_cash_before(p_shop, start.d) else 0 end)::bigint,
         'opening_difference', true, h.sen, start.d
    from start, (select count(*) as n, coalesce(sum(sen), 0)::bigint as sen from held) h
   where p_only is null or p_only = 'start'
$$;

-- The opening cash to offer: with it the first difference and the first floats of the other drawers cancel out. To what the
-- first shift (or, with none yet, the drawers running over the start) calls for, each other drawer there at the start adds
-- its first float inside the books, or else what its closing of the 7 days before the start left, if its outlet is on.
create or replace function app.books_suggest_cash(p_shop uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with start as (
    select d, d::timestamp at time zone 'Asia/Kuala_Lumpur' as at, (d + 1)::timestamp at time zone 'Asia/Kuala_Lumpur' as next_at
      from (select coalesce((select start_date from books_settings where shop_id = p_shop), date '2000-01-01') as d) x
  ),
  one as materialized (
    select g.shift_id, g.sen from app.books_shift_gaps(p_shop) g where g.is_first and g.shift_id <> 'start' order by g.day limit 1
  ),
  its_drawer as (
    select coalesce(
      (select s.drawer_id from one join shifts s on s.shop_id = p_shop and s.id = one.shift_id),
      (select k.drawer_id from one join books_skipped k on k.shop_id = p_shop and k.source_type = 'gap_done' and k.source_id = one.shift_id)) as id
  ),
  opened as (
    select distinct on (y.drawer_id) y.drawer_id, y.float from (
      select h.drawer_id, h.opened_at as at, h.id, h.opening_float_sen::bigint as float
        from shifts h, start where h.shop_id = p_shop and h.opened_at >= start.at
      union all
      select k.drawer_id, k.at, k.source_id, k.sen from books_skipped k, start
       where k.shop_id = p_shop and k.source_type = 'drawer_first' and k.day = start.d
    ) y order by y.drawer_id, y.at, y.id
  )
  select greatest(
    coalesce((select app.books_opening_cash(p_shop) + sen from one), (select g.float_sen from app.books_shift_gaps(p_shop, 'start') g), 0)
    + coalesce((
        select sum(coalesce(f.float, case when o.active and p.day >= start.d - 7 then p.sen end, 0))
          from start
          join outlets o on o.shop_id = p_shop and (o.is_default or o.created_at < start.next_at)
          join cash_drawers d on d.shop_id = p_shop and d.outlet_id = o.id and app.books_drawer_there(p_shop, d.id, start.next_at)
          left join opened f on f.drawer_id = d.id
          left join lateral app.books_start_drawers(p_shop, start.d) p on p.drawer_id = d.id
         where not coalesce(p.running, false) and d.id is distinct from (select id from its_drawer)), 0), 0)::bigint
$$;

revoke all on function app.books_tablet_drawer(uuid, text, uuid, timestamptz), app.books_drawer_there(uuid, uuid, timestamptz),
  app.books_gap_account(uuid, uuid, uuid, timestamptz), app.books_start_drawers(uuid, date)
  from public, anon, authenticated, service_role;

-- History clean-up keeps what it needs of each drawer.
select app.patch_function_text('app.books_before_cleanup(uuid,date)'::regprocedure,
  $find$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select p_shop, 'gap_done', x.id, x.outlet_id, x.opened_at, g.as_of, g.sen + app.books_cash_before(p_shop, g.as_of) from (
      select id, outlet_id, opened_at, lag(closed_at) over w as before, bool_or(opened_at < v_cut) over () as old
        from shifts where shop_id = p_shop window w as (partition by outlet_id order by opened_at, id)) x$find$,
  $new$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, drawer_id, at, day, sen)
    select p_shop, 'gap_done', x.id, x.outlet_id, x.drawer_id, x.opened_at, g.as_of, g.sen + app.books_cash_before(p_shop, g.as_of) from (
      select id, outlet_id, drawer_id, opened_at, lag(closed_at) over w as before, bool_or(opened_at < v_cut) over () as old
        from shifts where shop_id = p_shop window w as (partition by drawer_id order by opened_at, id)) x$new$);
select app.patch_function_text('app.books_before_cleanup(uuid,date)'::regprocedure,
  $find$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select p_shop, 'drawer_held', h.id, h.outlet_id, h.opened_at, st.start_date,$find$,
  $new$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, drawer_id, at, day, sen)
    select p_shop, 'drawer_held', h.id, h.outlet_id, h.drawer_id, h.opened_at, st.start_date,$new$);
select app.patch_function_text('app.books_before_cleanup(uuid,date)'::regprocedure,
  $find$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select distinct on (h.outlet_id) p_shop, 'drawer_first', h.id, h.outlet_id, h.opened_at, st.start_date, h.opening_float_sen$find$,
  $new$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, drawer_id, at, day, sen)
    select distinct on (h.drawer_id) p_shop, 'drawer_first', h.id, h.outlet_id, h.drawer_id, h.opened_at, st.start_date, h.opening_float_sen$new$);
select app.patch_function_text('app.books_before_cleanup(uuid,date)'::regprocedure,
  $find$     order by h.outlet_id, h.opened_at, h.id$find$,
  $new$     order by h.drawer_id, h.opened_at, h.id$new$);
select app.patch_function_text('app.books_before_cleanup(uuid,date)'::regprocedure,
  $find$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select p_shop, 'drawer_left', h.id, h.outlet_id, h.opened_at,$find$,
  $new$    insert into books_skipped (shop_id, source_type, source_id, outlet_id, drawer_id, at, day, sen)
    select p_shop, 'drawer_left', h.id, h.outlet_id, h.drawer_id, h.opened_at,$new$);

create or replace function app.books_after_cleanup(p_shop uuid) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  with every as (
    select distinct on (y.drawer_id, y.at, y.id) y.* from (
      select drawer_id, opened_at as at, id, false as gone from shifts where shop_id = p_shop
      union all
      select drawer_id, at, source_id, true from books_skipped where shop_id = p_shop and source_type = 'drawer_left'
    ) y order by y.drawer_id, y.at, y.id, y.gone
  ),
  runs as (select id, gone, lead(gone) over (partition by drawer_id order by at, id) as next_gone from every)
  delete from books_skipped k using runs r
   where k.shop_id = p_shop and k.source_type = 'drawer_left' and r.id = k.source_id and (not r.gone or r.next_gone)
$$;

-- Closed shifts for "taken (or put in) after closing": each DRAWER's last closing, and the drawer is named when its outlet
-- has more than one.
create or replace function app.b5_shifts(p_shop uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with lasts as (select distinct on (x.drawer_id) x.drawer_id, x.id, x.opened_at, x.closed_at
                   from shifts x where x.shop_id = p_shop and x.closed_at is not null
                  order by x.drawer_id, x.closed_at desc, x.id desc),
  usual as (
    select h.id from lasts h
     where h.closed_at >= (select max(closed_at) from lasts) - interval '7 days'
       and not exists (select 1 from shifts n where n.shop_id = p_shop and n.closed_at is null)
       and not exists (select 1 from shifts n where n.shop_id = p_shop and n.drawer_id = h.drawer_id
                        and (n.opened_at, n.id) > (h.opened_at, h.id)))
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'day', app.books_day(s.closed_at), 'countedSen', s.counted_cash_sen,
           'floatSen', s.opening_float_sen, 'leftSen', s.left_sen, 'usual', s.id in (select id from usual),
           'outlet', nullif(concat_ws(', ',
              case when (select count(*) from outlets o where o.shop_id = p_shop) > 1
                   then (select o.name from outlets o where o.shop_id = p_shop and o.id = s.outlet_id) end,
              case when (select count(distinct n.drawer_id) from shifts n where n.shop_id = p_shop and n.outlet_id = s.outlet_id) > 1
                   then (select d.name from cash_drawers d where d.shop_id = p_shop and d.id = s.drawer_id) || ' (' || s.device_id || ')' end), ''),
           'suggestSen', greatest(s.left_sen - coalesce(s.next_float, s.opening_float_sen), 0)) order by s.closed_at desc, s.id), '[]')
    from (select h.*, greatest(app.books_shift_end(p_shop, h.id) - app.books_after_sen(p_shop, h.id), 0) as left_sen,
                 (select n.opening_float_sen from shifts n where n.shop_id = p_shop and n.drawer_id = h.drawer_id and n.id <> h.id
                    and n.opened_at >= h.closed_at order by n.opened_at, n.id limit 1) as next_float
            from (select x.*, row_number() over (partition by x.drawer_id order by x.closed_at desc, x.id desc) as rn
                    from shifts x where x.shop_id = p_shop and x.closed_at is not null) h
           where (h.rn = 1 or h.closed_at >= now() - interval '62 days')
             and not app.books_before_start(p_shop, app.books_day(h.closed_at))
           order by (h.rn = 1) desc, h.closed_at desc limit 200) s
$$;

-- "Another drawer", where the books screens said another outlet.
select app.patch_function_text('app.b5_drawer(uuid)'::regprocedure,
  $find$'manyOutlets', (select count(*) > 1 from outlets where shop_id = p_shop),$find$,
  $new$'manyOutlets', (select count(*) > 1 from outlets where shop_id = p_shop)
      or exists (select 1 from shifts n where n.shop_id = p_shop group by n.outlet_id having count(distinct n.drawer_id) > 1),$new$);
select app.patch_function_text('app.books_records(uuid)'::regprocedure,
  $find$'Carried from another outlet'$find$,
  $new$'Carried from another drawer'$new$);

-- ---------------------------------------------------------------------------
-- Moving a Solo shop: the drawers travel, before the shifts that name them.
-- ---------------------------------------------------------------------------
update app.import_tables set ord = -ord;
update app.import_tables set ord = -ord * 10;
insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  (15, 'cash_drawers', '{id,outlet_id,name,created_at}', '{id,outlet_id}', '{}', '{}'),
  (16, 'device_drawers', '{device_id,outlet_id,drawer_id}', '{outlet_id,drawer_id}', '{}', '{}');
update app.import_tables set cols = cols || '{drawer_id}'::text[], mapped = mapped || '{drawer_id}'::text[]
 where tbl in ('shifts', 'books_skipped');

-- This migration re-created or patched gated functions (sync_pull, bo_list_devices ...).
select app.apply_permission_gates();
select app.assert_permission_gates();
