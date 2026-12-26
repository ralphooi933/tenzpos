-- Events: counts and their stock movements, late ends, starts from a tablet that has not heard of a switch to the full
-- version, the payment QR picture in storage, and an event report that follows the cash box.

-- ---------------------------------------------------------------------------
-- When a shop left Event. A tablet that has not heard yet may still try to start an event: refused while this row is there.
-- ---------------------------------------------------------------------------
create table app.event_left (
  shop_id uuid primary key references public.shops (id) on delete cascade,
  at timestamptz not null
);
revoke all on app.event_left from public, anon, authenticated;

create or replace function app.settings_edition_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_was text := case when tg_op = 'UPDATE' then old.edition else 'full' end;
begin
  if new.edition is not distinct from v_was then
    return new;
  end if;
  -- No signed-in user: the server's own work (seeding, support).
  if auth.uid() is not null
     and not exists (select 1 from shop_members where shop_id = new.shop_id and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: only the owner can change this';
  end if;
  if tg_op = 'UPDATE' then
    if new.edition = 'full' and exists (select 1 from events where shop_id = new.shop_id and status = 'running') then
      raise exception 'rejected: end the event first';
    end if;
    if new.edition = 'event' then
      if exists (select 1 from open_orders where shop_id = new.shop_id and status = 'open') then
        raise exception 'rejected: settle the open table bills first';
      end if;
      if exists (select 1 from deposits where shop_id = new.shop_id and status = 'held') then
        raise exception 'rejected: a booking still holds a deposit';
      end if;
      if exists (select 1 from qr_settings where shop_id = new.shop_id and enabled) then
        raise exception 'rejected: turn QR ordering off first';
      end if;
    end if;
  end if;
  if new.edition = 'event' then
    delete from app.event_left where shop_id = new.shop_id;
  else
    insert into app.event_left (shop_id, at) values (new.shop_id, now()) on conflict (shop_id) do update set at = excluded.at;
  end if;
  return new;
end
$$;
revoke all on function app.settings_edition_guard() from public, anon, authenticated;

-- A start made after the shop left Event is refused. One made before (offline, arriving late) is taken.
create function app.assert_event_shop(p_shop uuid, p_started timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (select 1 from app.event_left l join settings s on s.shop_id = l.shop_id and s.edition = 'full'
              where l.shop_id = p_shop and p_started >= l.at) then
    raise exception 'rejected: this shop is not using Event';
  end if;
end
$$;
revoke all on function app.assert_event_shop(uuid, timestamptz) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The tablet's action. The stock movement of a count is worked out here, from what the server had counted before, so the
-- same count sent twice or by two tablets moves stock once, and a refused start moves nothing.
-- A start may carry counts (typed before the event, over the copied menu's).
-- ---------------------------------------------------------------------------
create function app.event_count_movement(p_shop uuid, p_device text, p_staff text, p_variant text, p_delta integer) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_delta = 0 then
    return;
  end if;
  insert into stock_movements (shop_id, id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, reason)
  select p_shop, gen_random_uuid()::text, p_device, v.id, case when p_delta > 0 then 'baked_in' else 'disposal' end, p_delta,
         v.cost_sen, now(), p_staff, 'Event count'
    from variants v where v.shop_id = p_shop and v.id = p_variant;
end
$$;
revoke all on function app.event_count_movement(uuid, text, text, text, integer) from public, anon, authenticated;

create or replace function public.sync_push_event(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  v_op text := p ->> 'op';
  e jsonb := p -> 'event';
  c jsonb;
  r record;
  v_by text := nullif(p ->> 'approved_by', '');
  v_eff text := coalesce(nullif(p ->> 'approved_by', ''), p ->> 'staff_id');
  v_copy text := nullif(p ->> 'copy_from', '');
  v_old events;
  v_open events;
  v_id text;
  v_variant text;
  v_new integer;
  v_prev integer;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'event');
  if v_dup is not null then
    return v_dup;
  end if;
  if v_op is null or v_op not in ('start', 'count', 'end') or jsonb_typeof(e) is distinct from 'object'
     or coalesce(e ->> 'id', '') !~ '^[A-Za-z0-9_-]{1,64}$' or jsonb_typeof(coalesce(p -> 'counts', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := e ->> 'id';
  if not coalesce(app.staff_can(v_eff, 'stock_in'), false) then
    raise exception 'rejected: no permission (stock_in)';
  end if;
  if v_by is not null and not app.verify_approval(p, 'event', v_by) then
    raise exception 'rejected: approval proof invalid';
  end if;

  select * into v_old from events where shop_id = v_shop and id = v_id for update;
  if v_op = 'start' then
    if found then
      raise exception 'rejected: id reused';
    end if;
    perform app.check_event_fields(e);
    perform app.assert_event_shop(v_shop, (e ->> 'started_at')::timestamptz);
    select * into v_open from events where shop_id = v_shop and status = 'running' for update;
    if found then
      if v_open.device_id <> v_dev then
        raise exception 'rejected: an event is already running';
      end if;
      -- This tablet's own earlier event never got its end here (a restored backup): end it.
      update events set status = 'ended', ended_at = greatest(v_open.started_at, (e ->> 'started_at')::timestamptz),
                        version = v_open.version + 1, updated_at = now()
       where shop_id = v_shop and id = v_open.id;
      perform app.event_snapshot_menu(v_shop, v_open.id);
    end if;
    insert into events (shop_id, id, name, starts_on, ends_on, float_sen, status, device_id, opened_by, started_at)
    values (v_shop, v_id, btrim(e ->> 'name'), (e ->> 'starts_on')::date, (e ->> 'ends_on')::date, (e ->> 'float_sen')::integer,
            'running', v_dev, e ->> 'opened_by', (e ->> 'started_at')::timestamptz);
    perform app.audit_write(v_shop, 'event.start', 'event', v_id, null, jsonb_build_object('name', btrim(e ->> 'name')),
                            p ->> 'staff_id', v_by, v_by is not null);
    if v_copy is not null then
      if not coalesce(app.staff_can(v_eff, 'catalog'), false) then
        raise exception 'rejected: no permission (catalog)';
      end if;
      perform app.event_copy_menu(v_shop, v_copy, v_id, false);
    end if;
  elsif not found then
    raise exception 'rejected: unknown event';
  elsif v_op = 'end' and v_old.status = 'running' then
    update events set status = 'ended', closed_by = e ->> 'closed_by', ended_at = (e ->> 'ended_at')::timestamptz,
                      ends_on = greatest(v_old.starts_on, least(v_old.starts_on + 61, (e ->> 'ends_on')::date)),
                      version = v_old.version + 1, updated_at = now()
     where shop_id = v_shop and id = v_id;
    perform app.audit_write(v_shop, 'event.end', 'event', v_id, null, jsonb_build_object('name', v_old.name),
                            p ->> 'staff_id', v_by, v_by is not null);
    perform app.event_snapshot_menu(v_shop, v_id);
  end if;

  for c in select x from jsonb_array_elements(coalesce(p -> 'counts', '[]')) x loop
    if not is_int(c -> 'brought') or (c ->> 'brought')::numeric < 0 or (c ->> 'brought')::numeric > 100000 then
      raise exception 'rejected: bad quantity';
    end if;
    v_variant := c ->> 'variant_id';
    v_new := (c ->> 'brought')::integer;
    if not exists (select 1 from variants where shop_id = v_shop and id = v_variant) then
      -- A number typed before the event for an item since removed does not stop the start.
      if v_op = 'start' then
        continue;
      end if;
      raise exception 'rejected: unknown variant';
    end if;
    select brought into v_prev from event_items where shop_id = v_shop and event_id = v_id and variant_id = v_variant for update;
    insert into event_items (shop_id, id, event_id, variant_id, price_sen, brought)
    select v_shop, v_id || ':' || v.id, v_id, v.id, v.price_sen, v_new from variants v where v.shop_id = v_shop and v.id = v_variant
    on conflict (shop_id, event_id, variant_id) do update set brought = excluded.brought, updated_at = now();
    -- A start's movements are written once, below, from what the event holds.
    if v_op <> 'start' then
      -- Lowering a count takes stock out of the books.
      if v_new < coalesce(v_prev, 0) and not coalesce(app.staff_can(v_eff, 'markdown_wastage'), false) then
        raise exception 'rejected: no permission (markdown_wastage)';
      end if;
      perform app.event_count_movement(v_shop, v_dev, p ->> 'staff_id', v_variant, v_new - coalesce(v_prev, 0));
    end if;
  end loop;

  if v_op = 'start' then
    for r in select variant_id, brought from event_items where shop_id = v_shop and event_id = v_id and brought > 0 order by variant_id loop
      perform app.event_count_movement(v_shop, v_dev, p ->> 'staff_id', r.variant_id, r.brought);
    end loop;
  end if;

  return finish_action(p, 'event', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;
revoke all on function public.sync_push_event(jsonb) from public, anon, authenticated;
grant execute on function public.sync_push_event(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- The back office. 'end' may name the last day (p.last_day); without it, an event ended late keeps its planned last day, so
-- ordinary shop sales made since do not go into its report.
-- ---------------------------------------------------------------------------
create or replace function public.bo_event(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_op text := p ->> 'op';
  v_id text := p ->> 'id';
  v_copy text := nullif(p ->> 'copy_from', '');
  v_today date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
  v_last date;
  v_old events;
  v_new events;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if v_op is null or v_op not in ('start', 'save', 'end') or v_id is null or v_id !~ '^[A-Za-z0-9_-]{1,64}$' then
    raise exception 'rejected: bad payload';
  end if;
  if v_op = 'start' then
    perform app.check_event_fields(p);
    if exists (select 1 from events where shop_id = v_shop and id = v_id) then
      select * into v_new from events where shop_id = v_shop and id = v_id;
      return to_jsonb(v_new) - 'shop_id';
    end if;
    perform app.assert_event_shop(v_shop, now());
    if exists (select 1 from events where shop_id = v_shop and status = 'running') then
      raise exception 'rejected: an event is already running';
    end if;
    insert into events (shop_id, id, name, starts_on, ends_on, float_sen, status, device_id, started_at)
    values (v_shop, v_id, btrim(p ->> 'name'), least((p ->> 'starts_on')::date, v_today), (p ->> 'ends_on')::date,
            (p ->> 'float_sen')::integer, 'running', 'BO', now())
    returning * into v_new;
    if v_copy is not null then
      perform app.assert_bo_permission('catalog');
      perform app.event_copy_menu(v_shop, v_copy, v_id, true);
    end if;
    perform app.audit_write(v_shop, 'event.start', 'event', v_id, null, jsonb_build_object('name', v_new.name));
  else
    select * into v_old from events where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown event';
    end if;
    if v_op = 'save' then
      perform app.check_event_fields(p);
      update events set name = btrim(p ->> 'name'), starts_on = (p ->> 'starts_on')::date, ends_on = (p ->> 'ends_on')::date,
                        float_sen = (p ->> 'float_sen')::integer, version = v_old.version + 1, updated_at = now()
       where shop_id = v_shop and id = v_id returning * into v_new;
    else
      if v_old.status = 'ended' then
        return to_jsonb(v_old) - 'shop_id';
      end if;
      if nullif(p ->> 'last_day', '') is null then
        v_last := greatest(v_old.starts_on, least(v_today, v_old.ends_on));
      else
        if (p ->> 'last_day') !~ '^\d{4}-\d{2}-\d{2}$' then
          raise exception 'rejected: bad event dates';
        end if;
        v_last := (p ->> 'last_day')::date;
        if v_last < v_old.starts_on or v_last > v_today or v_last - v_old.starts_on > 61 then
          raise exception 'rejected: bad event dates';
        end if;
      end if;
      update events set status = 'ended', ended_at = now(), ends_on = v_last, version = v_old.version + 1, updated_at = now()
       where shop_id = v_shop and id = v_id returning * into v_new;
      perform app.event_snapshot_menu(v_shop, v_id);
      perform app.audit_write(v_shop, 'event.end', 'event', v_id, null, jsonb_build_object('name', v_new.name));
    end if;
  end if;
  return to_jsonb(v_new) - 'shop_id';
end
$$;
revoke all on function public.bo_event(jsonb) from public, anon, authenticated;
grant execute on function public.bo_event(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- The event report's sales. A day of an event is one opening of the cash box, so what is sold after midnight counts on the day
-- the box was opened (for 24 hours; a box left open longer does not pull later days in). Otherwise as the report library:
-- every sale by the way it was paid, refunds taken off, a deposit under Deposit.
-- ---------------------------------------------------------------------------
create function public.bo_event_sales(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_result jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 365 then
    raise exception 'rejected: bad range';
  end if;
  with s as (
    select x.id, x.status, x.payment_method as method, x.total_sen::bigint as total, coalesce(x.deposit_sen, 0)::bigint as dep,
           extract(hour from x.created_at at time zone 'Asia/Kuala_Lumpur')::integer as h,
           case when sh.id is not null and x.created_at < sh.opened_at + interval '24 hours'
                then least((sh.opened_at at time zone 'Asia/Kuala_Lumpur')::date, x.business_date) else x.business_date end as d
    from sales x left join shifts sh on sh.shop_id = v_shop and sh.id = x.shift_id
    where x.shop_id = v_shop and x.business_date between p_from and p_to + 1
  ),
  rf as (
    select r.id, r.method, r.is_void, -r.total_sen::bigint as total,
           extract(hour from (case when r.is_void then x.created_at else r.created_at end) at time zone 'Asia/Kuala_Lumpur')::integer as h,
           case when sh.id is not null and r.created_at < sh.opened_at + interval '24 hours'
                then least((sh.opened_at at time zone 'Asia/Kuala_Lumpur')::date, (r.created_at at time zone 'Asia/Kuala_Lumpur')::date)
                else (r.created_at at time zone 'Asia/Kuala_Lumpur')::date end as d
    from refunds r
    join sales x on x.id = r.sale_id and x.shop_id = v_shop
    left join shifts sh on sh.shop_id = v_shop and sh.id = r.shift_id
    where r.shop_id = v_shop and r.created_at >= app.myt_start(p_from) and r.created_at < app.myt_start(p_to + 2)
  ),
  sales_in as (select * from s where d between p_from and p_to),
  refunds_in as (select * from rf where d between p_from and p_to),
  events_in as (
    select 'sale'::text as kind, method, h, total, status from sales_in
    union all select 'refund', method, h, total, null from refunds_in
  ),
  parts as (
    select kind, method, total from events_in
    union all select 'part', method, -dep from sales_in where dep > 0
    union all select 'part', 'deposit', dep from sales_in where dep > 0
    -- A fully covered bill is counted once, under Deposit.
    union all select x.kind, x.method, 0 from sales_in q
      cross join lateral (values ('uncount', q.method), ('sale', 'deposit')) x (kind, method)
      where q.dep > 0 and q.dep = q.total
  ),
  pay as (
    select method,
           count(*) filter (where kind = 'sale') - count(*) filter (where kind = 'uncount') as sales,
           coalesce(sum(total) filter (where kind in ('sale', 'part')), 0)::bigint as sales_sen,
           count(*) filter (where kind = 'refund') as refunds,
           coalesce(-sum(total) filter (where kind = 'refund'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from parts group by method
    having count(*) filter (where kind = 'sale') <> count(*) filter (where kind = 'uncount')
        or coalesce(sum(total) filter (where kind in ('sale', 'part')), 0) <> 0 or count(*) filter (where kind = 'refund') > 0
  ),
  hrs as (
    select h, count(*) filter (where kind = 'sale' and status = 'completed') as bills, sum(total)::bigint as net
    from events_in group by h
  ),
  lines as (
    select l.variant_id, l.item_name, l.variant_name, l.qty::bigint as qty, l.net_sen::bigint as net, l.sst_sen::bigint as sst
    from sales_in q join sale_lines l on l.sale_id = q.id and l.shop_id = v_shop
    union all
    select l.variant_id, l.item_name, l.variant_name, -rl.qty::bigint, -rl.net_sen::bigint, -rl.sst_sen::bigint
    from refunds_in q
    join refund_lines rl on rl.refund_id = q.id and rl.shop_id = v_shop
    join sale_lines l on l.id = rl.sale_line_id and l.shop_id = v_shop
  ),
  items as (
    select variant_id, max(item_name) as item, max(variant_name) as variant, sum(qty)::bigint as qty,
           sum(net)::bigint as net, sum(sst)::bigint as sst
    from lines group by variant_id having sum(qty) <> 0 or sum(net) <> 0 or sum(sst) <> 0
  )
  select jsonb_build_object(
    'bills', (select count(*) from sales_in where status = 'completed'),
    'items', (select coalesce(jsonb_agg(jsonb_build_object('item', item, 'variant', variant, 'qty', qty, 'netSen', net, 'sstSen', sst)
                              order by qty desc, net desc, item, variant_id), '[]'::jsonb) from items),
    'payments', (select coalesce(jsonb_agg(jsonb_build_object('method', app.payment_name(v_shop, method), 'sales', sales,
                              'salesSen', sales_sen, 'refunds', refunds, 'refundedSen', refunded, 'netSen', net)
                              order by net desc, method), '[]'::jsonb) from pay),
    'hours', (select coalesce(jsonb_agg(jsonb_build_object('hour', h, 'bills', bills, 'netSen', net) order by h), '[]'::jsonb) from hrs)
  ) into v_result;
  return v_result;
end
$$;
revoke all on function public.bo_event_sales(date, date) from public, anon, authenticated;
grant execute on function public.bo_event_sales(date, date) to authenticated;

-- ---------------------------------------------------------------------------
-- What a switch to Event would leave behind, for the warning and for keeping those screens reachable. Deposits and table
-- bills are not readable tables, so the back office asks here.
-- ---------------------------------------------------------------------------
create function public.bo_event_owed() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  return (select jsonb_build_object(
    'creditSen', coalesce(sum(credit_balance_sen), 0), 'customers', count(*),
    'deposits', (select count(*) from deposits where shop_id = v_shop and status = 'held'),
    'bills', (select count(*) from open_orders where shop_id = v_shop and status = 'open'))
    from members where shop_id = v_shop and credit_balance_sen > 0);
end
$$;
revoke all on function public.bo_event_owed() from public, anon, authenticated;
grant execute on function public.bo_event_owed() to authenticated;

-- ---------------------------------------------------------------------------
-- The payment QR picture in storage. A picture a payment type points at is never overwritten or deleted: it is replaced by
-- a new file and a change of the payment type, which needs "Settings" and is in the audit log. New ones are named
-- payment-qr..., and writing under that name needs "Settings" in that shop. Other pictures are as before.
-- ---------------------------------------------------------------------------
create function app.has_shop_permission(p_shop uuid, p_perm text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from shop_members m
     where m.shop_id = p_shop and m.user_id = auth.uid()
       and (m.role = 'owner' or (m.role = 'manager' and (m.role_id is null or exists (
             select 1 from shop_roles r where r.shop_id = m.shop_id and r.id = m.role_id and p_perm = any (r.permissions))))))
$$;
revoke all on function app.has_shop_permission(uuid, text) from public, anon, authenticated;

create function app.photo_qr_allowed(p_name text, p_change text) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid;
  v_used boolean;
begin
  select s into v_shop from unnest(app.admin_shop_ids()) s where s::text = split_part(p_name, '/', 1);
  if v_shop is null then
    return false;
  end if;
  v_used := exists (select 1 from payment_types t
                     where t.shop_id = v_shop and right(t.qr_image_url, length('/product-photos/' || p_name)) = '/product-photos/' || p_name);
  if v_used and p_change <> 'insert' then
    return false;
  end if;
  if v_used or lower(split_part(p_name, '/', 2)) like 'payment-qr%' then
    return app.has_shop_permission(v_shop, 'settings');
  end if;
  return true;
end
$$;
revoke all on function app.photo_qr_allowed(text, text) from public, anon, authenticated;
grant execute on function app.photo_qr_allowed(text, text) to authenticated;

do $$
begin
  if to_regclass('storage.objects') is null then
    return;
  end if;
  drop policy if exists product_photos_qr_insert on storage.objects;
  drop policy if exists product_photos_qr_update on storage.objects;
  drop policy if exists product_photos_qr_delete on storage.objects;
  create policy product_photos_qr_insert on storage.objects as restrictive
    for insert to authenticated
    with check (bucket_id <> 'product-photos' or app.photo_qr_allowed(name, 'insert'));
  create policy product_photos_qr_update on storage.objects as restrictive
    for update to authenticated
    using (bucket_id <> 'product-photos' or app.photo_qr_allowed(name, 'update'))
    with check (bucket_id <> 'product-photos' or app.photo_qr_allowed(name, 'update'));
  create policy product_photos_qr_delete on storage.objects as restrictive
    for delete to authenticated
    using (bucket_id <> 'product-photos' or app.photo_qr_allowed(name, 'delete'));
end
$$;

select app.apply_permission_gates();
