-- Events: the event record, its stock counts and menu, and the seller's own payment QR image.
--
-- An event is a named run of days with a starting cash float. A day is an ordinary shift (open with a cash count, close with a cash
-- count): nothing here stores days. event_items holds, per event, the price each item had and "I brought N" (brought is null for
-- an item that is not counted). The stock itself stays in stock_movements: counting is a receive movement, sales are sale movements.
--
-- Writes go through sync_push_event (tablet, idempotent like every counter action) or bo_event (back office). No table grants.

-- ---------------------------------------------------------------------------
-- The payment QR image: a column of the payment type, stored like an item photo (the product-photos bucket, or a data: URL).
-- ---------------------------------------------------------------------------
alter table payment_types add column qr_image_url text null;

create function app.check_qr_image() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.qr_image_url is not null then
    if char_length(new.qr_image_url) > 2900000
       or not (new.qr_image_url ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$'
               or new.qr_image_url ~ ('^https?://[^?#\s]+/storage/v1/object/public/product-photos/' || new.shop_id::text || '/[A-Za-z0-9._-]+$')) then
      raise exception 'rejected: bad qr image';
    end if;
  end if;
  return new;
end
$$;
revoke all on function app.check_qr_image() from public, anon, authenticated;
create trigger ac_check_qr_image before insert or update of qr_image_url on payment_types
  for each row execute function app.check_qr_image();

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table events (
  shop_id uuid not null references shops (id) on delete cascade,
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  name text not null check (btrim(name) <> '' and char_length(name) <= 60),
  starts_on date not null,
  ends_on date not null,
  float_sen integer not null default 0 check (float_sen between 0 and 100000000),
  status text not null check (status in ('running', 'ended')),
  device_id text not null,
  opened_by text null,
  closed_by text null,
  started_at timestamptz not null,
  ended_at timestamptz null,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  check (ends_on >= starts_on and ends_on - starts_on <= 61),
  primary key (shop_id, id)
);
create unique index one_running_event on events (shop_id) where status = 'running';

create table event_items (
  shop_id uuid not null references shops (id) on delete cascade,
  id text not null,
  event_id text not null,
  variant_id text not null,
  price_sen integer not null check (price_sen >= 0),
  brought integer null check (brought between 0 and 100000),
  updated_at timestamptz not null default now(),
  check (id = event_id || ':' || variant_id),
  primary key (shop_id, id),
  unique (shop_id, event_id, variant_id),
  foreign key (shop_id, event_id) references events (shop_id, id) on delete cascade,
  foreign key (shop_id, variant_id) references variants (shop_id, id) on delete cascade
);

do $$
declare
  t text;
begin
  foreach t in array array['events', 'event_items'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
    execute format('grant select on %I to authenticated', t);
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on %I for each row execute function app.writable_trigger()', t);
    execute format('create trigger %I after insert or update or delete on %I for each row execute function log_change()', t || '_log_change', t);
  end loop;
end
$$;
create trigger zz_check_tenant_refs before insert or update on events
  for each row execute function app.check_tenant_refs('opened_by:staff', 'closed_by:staff');

-- Tablets pull events and their items like the catalogue.
select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
  $f$'payment_types') then$f$, $f$'payment_types', 'events', 'event_items') then$f$);

-- ---------------------------------------------------------------------------
-- Shared helpers (private)
-- ---------------------------------------------------------------------------
-- The menu as it is now: every sellable variant and its price, kept on the event so the next one can start from it.
create function app.event_snapshot_menu(p_shop uuid, p_event text) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  insert into event_items (shop_id, id, event_id, variant_id, price_sen)
  select p_shop, p_event || ':' || v.id, p_event, v.id, v.price_sen
  from variants v join items i on i.id = v.item_id and i.shop_id = p_shop
  where v.shop_id = p_shop and v.active and i.active and not v.is_clearance
  on conflict (shop_id, event_id, variant_id) do update set price_sen = excluded.price_sen, updated_at = now()
$$;

-- "Start from my last event's menu": items come back on sale at the price they had, and the counts are copied. With
-- p_movements (a back-office start) the receive movements are written here; a tablet writes its own.
create function app.event_copy_menu(p_shop uuid, p_from text, p_to text, p_movements boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
begin
  if not exists (select 1 from events where shop_id = p_shop and id = p_from and id <> p_to) then
    raise exception 'rejected: unknown event';
  end if;
  for r in
    select e.variant_id, e.price_sen, e.brought, v.item_id, v.cost_sen
    from event_items e join variants v on v.id = e.variant_id and v.shop_id = p_shop
    where e.shop_id = p_shop and e.event_id = p_from
    order by e.variant_id
  loop
    update items set active = true, updated_at = now() where shop_id = p_shop and id = r.item_id and not active;
    update variants set active = true, price_sen = r.price_sen, updated_at = now()
     where shop_id = p_shop and id = r.variant_id and (not active or price_sen <> r.price_sen);
    insert into event_items (shop_id, id, event_id, variant_id, price_sen, brought)
    values (p_shop, p_to || ':' || r.variant_id, p_to, r.variant_id, r.price_sen, r.brought)
    on conflict (shop_id, event_id, variant_id) do update set price_sen = excluded.price_sen, brought = excluded.brought, updated_at = now();
    if p_movements and coalesce(r.brought, 0) > 0 then
      insert into stock_movements (shop_id, id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, reason)
      values (p_shop, 'ev-' || p_to || '-' || r.variant_id, 'BO', r.variant_id, 'baked_in', r.brought, r.cost_sen, now(),
              coalesce((select s.id from staff s where s.shop_id = p_shop and s.role = 'owner' and s.active order by s.id limit 1), 'BO'),
              'Event count');
    end if;
  end loop;
end
$$;

-- The event fields of a payload, checked. Plain text only in the name.
create function app.check_event_fields(e jsonb) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if jsonb_typeof(e) is distinct from 'object'
     or jsonb_typeof(e -> 'name') is distinct from 'string' or btrim(e ->> 'name') = '' or char_length(btrim(e ->> 'name')) > 60
     or e ->> 'name' ~ '[[:cntrl:]<>]' then
    raise exception 'rejected: bad event name';
  end if;
  if coalesce(e ->> 'starts_on', '') !~ '^\d{4}-\d{2}-\d{2}$' or coalesce(e ->> 'ends_on', '') !~ '^\d{4}-\d{2}-\d{2}$'
     or (e ->> 'ends_on')::date < (e ->> 'starts_on')::date or (e ->> 'ends_on')::date - (e ->> 'starts_on')::date > 61 then
    raise exception 'rejected: bad event dates';
  end if;
  if not is_int(e -> 'float_sen') or (e ->> 'float_sen')::numeric < 0 or (e ->> 'float_sen')::numeric > 100000000 then
    raise exception 'rejected: bad amount';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- The tablet's action. p = { action_id, op: 'start' | 'count' | 'end', staff_id, approved_by?, copy_from? (start),
--   event: {id, device_id, name, starts_on, ends_on, float_sen, status, opened_by, closed_by, started_at, ended_at},
--   counts: [{device_id, variant_id, brought}] }
-- A count never changes the event itself and an end always applies to a running one, so two tablets cannot conflict.
-- All three need "Stock in"; copying a menu (it sets prices) also needs "Catalog".
-- ---------------------------------------------------------------------------
create function public.sync_push_event(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  v_op text := p ->> 'op';
  e jsonb := p -> 'event';
  c jsonb;
  v_by text := nullif(p ->> 'approved_by', '');
  v_eff text := coalesce(nullif(p ->> 'approved_by', ''), p ->> 'staff_id');
  v_copy text := nullif(p ->> 'copy_from', '');
  v_old events;
  v_open events;
  v_id text;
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
                      ends_on = greatest(v_old.starts_on, (e ->> 'ends_on')::date), version = v_old.version + 1, updated_at = now()
     where shop_id = v_shop and id = v_id;
    perform app.audit_write(v_shop, 'event.end', 'event', v_id, null, jsonb_build_object('name', v_old.name),
                            p ->> 'staff_id', v_by, v_by is not null);
    perform app.event_snapshot_menu(v_shop, v_id);
  end if;

  for c in select x from jsonb_array_elements(coalesce(p -> 'counts', '[]')) x loop
    if not is_int(c -> 'brought') or (c ->> 'brought')::numeric < 0 or (c ->> 'brought')::numeric > 100000 then
      raise exception 'rejected: bad quantity';
    end if;
    insert into event_items (shop_id, id, event_id, variant_id, price_sen, brought)
    select v_shop, v_id || ':' || v.id, v_id, v.id, v.price_sen, (c ->> 'brought')::integer
      from variants v where v.shop_id = v_shop and v.id = c ->> 'variant_id'
    on conflict (shop_id, event_id, variant_id) do update set brought = excluded.brought, updated_at = now();
    if not found then
      raise exception 'rejected: unknown variant';
    end if;
  end loop;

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
-- The back office: p = { op: 'start' | 'save' | 'end', id, name, starts_on, ends_on, float_sen, copy_from? }.
-- ---------------------------------------------------------------------------
create function public.bo_event(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_op text := p ->> 'op';
  v_id text := p ->> 'id';
  v_copy text := nullif(p ->> 'copy_from', '');
  v_today date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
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
      update events set status = 'ended', ended_at = now(), ends_on = greatest(v_old.starts_on, v_today),
                        version = v_old.version + 1, updated_at = now()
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

revoke all on function app.event_snapshot_menu(uuid, text), app.event_copy_menu(uuid, text, text, boolean), app.check_event_fields(jsonb)
  from public, anon, authenticated;
