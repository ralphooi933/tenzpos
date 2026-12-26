-- Multiple outlets under one shop.
--
-- A shop (the tenant and the subscription) can have several outlets. Items, prices, promotions, vouchers, members, points and
-- store credit stay shared across the shop; stock, shifts, cash, sales, refunds and pre-orders belong to one outlet.
--
--  * outlets: the shop's branches. Exactly one default per shop (never switched off). An outlet with history is switched
--    off, never deleted. Every shop gets a default outlet named after it (by trigger).
--  * outlet_id (not null, composite key to outlets) on shifts, cash_movements, sales, refunds, stock_movements, preorders.
--  * device_outlet_assignments: the dated log of which outlet each tablet is bound to. A tablet's rows get their outlet from
--    THIS LOG on the server, never from the payload (see app.resolve_action_outlet below for the clock rules).
--  * The stock ledger stays one sum of stock_movements; per-outlet stock is that sum grouped by outlet (no second total).
--
-- A back-office RPC that writes stock for an outlet takes it through app.require_outlet.

-- ---------------------------------------------------------------------------
-- outlets
-- ---------------------------------------------------------------------------
create table outlets (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id) on delete cascade,
  name text not null check (btrim(name) <> '' and char_length(name) <= 60),
  code text not null check (code ~ '^[A-Z0-9]{1,8}$'),
  address text not null default '' check (char_length(address) <= 300),
  phone text not null default '' check (char_length(phone) <= 40),
  active boolean not null default true,
  is_default boolean not null default false,
  sort_order integer not null default 0 check (sort_order between 0 and 100000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shop_id, id),
  constraint outlets_default_active check (not is_default or active)
);
create unique index outlets_name_idx on outlets (shop_id, lower(btrim(name)));
create unique index outlets_code_key on outlets (shop_id, code);
create unique index outlets_one_default on outlets (shop_id) where is_default;

alter table outlets enable row level security;
-- Shop admins read their outlets; every write goes through the bo_*_outlet functions (audited, validated).
create policy shop_isolation on outlets for select to authenticated
  using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
revoke all on outlets from anon, authenticated;
grant select on outlets to authenticated;

create trigger ab_assert_writable before insert or update or delete on outlets
  for each row execute function app.writable_trigger();

-- Rules that hold however the row is written.
create function app.guard_outlet() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    -- Deleting a whole shop cascades here; nothing else may delete an outlet.
    if exists (select 1 from shops where id = old.shop_id) then
      raise exception 'rejected: an outlet is switched off, never deleted';
    end if;
    return old;
  end if;
  if new.shop_id is distinct from old.shop_id then
    raise exception 'rejected: a row never changes shop';
  end if;
  new.updated_at := now();
  return new;
end
$$;
create trigger ac_guard_outlet before update or delete on outlets
  for each row execute function app.guard_outlet();

-- Every shop with outlets has exactly one default (the unique index stops two; this stops none), checked at commit so the
-- default can move from one outlet to another inside one transaction.
create function app.outlets_check_default() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (select 1 from shops where id = new.shop_id)
     and not exists (select 1 from outlets o where o.shop_id = new.shop_id and o.is_default and o.active) then
    raise exception 'rejected: a shop needs exactly one active default outlet';
  end if;
  return null;
end
$$;
create constraint trigger ad_outlets_default after insert or update on outlets
  deferrable initially deferred for each row execute function app.outlets_check_default();

-- The default outlet of a shop.
create function app.default_outlet(p_shop uuid) returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select o.id from outlets o where o.shop_id = p_shop and o.is_default
$$;

create function app.seed_default_outlet(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  insert into outlets (shop_id, name, code, is_default, sort_order)
  select s.id, coalesce(nullif(left(btrim(s.name), 60), ''), 'Main'), 'MAIN', true, 0
  from shops s where s.id = p_shop
    and not exists (select 1 from outlets o where o.shop_id = s.id);
end
$$;

create function app.shops_seed_outlet() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.seed_default_outlet(new.id);
  return null;
end
$$;
create trigger shops_seed_outlet after insert on shops
  for each row execute function app.shops_seed_outlet();

-- Every existing shop gets its default outlet, named after the shop.
select app.seed_default_outlet(s.id) from shops s;

-- ---------------------------------------------------------------------------
-- Which outlet a back-office write names. A caller names an outlet explicitly; the server checks that it belongs to the
-- shop and is active. A shop with exactly one active outlet may leave it out.
-- ---------------------------------------------------------------------------
create function app.require_outlet(p_shop uuid, p_outlet text) returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid;
  o outlets;
begin
  if p_outlet is null or btrim(p_outlet) = '' then
    if (select count(*) from outlets where shop_id = p_shop and active) = 1 then
      select * into o from outlets where shop_id = p_shop and active;
      return o.id;
    end if;
    raise exception 'rejected: outlet required';
  end if;
  if p_outlet !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'rejected: unknown outlet';
  end if;
  v_id := p_outlet::uuid;
  select * into o from outlets where shop_id = p_shop and id = v_id;
  if not found then
    raise exception 'rejected: unknown outlet';
  end if;
  if not o.active then
    raise exception 'rejected: outlet is switched off';
  end if;
  return o.id;
end
$$;

-- A report filter: null means every outlet; otherwise the outlet must belong to the shop (switched off is fine to read).
create function app.assert_outlet(p_shop uuid, p_outlet uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_outlet is not null and not exists (select 1 from outlets where shop_id = p_shop and id = p_outlet) then
    raise exception 'rejected: unknown outlet';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- The assignment log: which outlet each tablet works for, and since when.
-- ---------------------------------------------------------------------------
create table device_outlet_assignments (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id) on delete cascade,
  device_id text not null,
  outlet_id uuid not null,
  -- Server clock. The first assignment of a device starts at the epoch, so every earlier claimed time still resolves to it.
  from_at timestamptz not null,
  -- When the tablet first pulled after the assignment began, i.e. learned of it (see app.resolve_action_outlet).
  acked_at timestamptz null,
  actor_user uuid null,
  created_at timestamptz not null default now(),
  unique (shop_id, id),
  unique (shop_id, device_id, from_at),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index device_outlet_assignments_lookup on device_outlet_assignments (shop_id, device_id, from_at desc);

alter table device_outlet_assignments enable row level security;
create policy shop_isolation on device_outlet_assignments for select to authenticated
  using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
revoke all on device_outlet_assignments from anon, authenticated;
grant select on device_outlet_assignments to authenticated;
create trigger aa_stamp_shop before insert or update on device_outlet_assignments
  for each row execute function app.stamp_shop();
-- (No ab_assert_writable: a tablet's pull marks an assignment as seen, which must work for a lapsed shop too. Moving a
-- device checks the shop is writable itself.)

-- The assignment in force for a device now.
create function app.device_outlet(p_shop uuid, p_device text) returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.outlet_id from device_outlet_assignments a
  where a.shop_id = p_shop and a.device_id = p_device order by a.from_at desc limit 1
$$;

-- The outlet a device belonged to at a moment (an earlier moment than its first assignment resolves to the first one).
create function app.device_outlet_at(p_shop uuid, p_device text, p_at timestamptz) returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select a.outlet_id from device_outlet_assignments a
      where a.shop_id = p_shop and a.device_id = p_device and a.from_at <= p_at order by a.from_at desc limit 1),
    (select a.outlet_id from device_outlet_assignments a
      where a.shop_id = p_shop and a.device_id = p_device order by a.from_at asc limit 1))
$$;

-- A tablet that is bound gets its first assignment (the shop's default outlet) at once.
create function app.assign_device_outlet() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.role = 'device' and new.device_id is not null
     and not exists (select 1 from device_outlet_assignments a where a.shop_id = new.shop_id and a.device_id = new.device_id) then
    insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
    select new.shop_id, new.device_id, app.default_outlet(new.shop_id), 'epoch'::timestamptz, now()
    where app.default_outlet(new.shop_id) is not null;
  end if;
  return null;
end
$$;
create trigger app_users_assign_outlet after insert or update of device_id on app_users
  for each row execute function app.assign_device_outlet();

insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
select a.shop_id, a.device_id, app.default_outlet(a.shop_id), 'epoch'::timestamptz, now()
from app_users a
where a.role = 'device' and a.device_id is not null and app.default_outlet(a.shop_id) is not null
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- outlet_id on the six outlet-owned tables: filled with the shop's default outlet for existing rows.
-- (User triggers are switched off for the back-fill only: it is not a change anyone should see in a version, a log or an audit.)
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['shifts', 'cash_movements', 'sales', 'refunds', 'stock_movements', 'preorders'] loop
    execute format('alter table %I add column outlet_id uuid', t);
    execute format('alter table %I disable trigger user', t);
    execute format('update %I x set outlet_id = o.id from outlets o where o.shop_id = x.shop_id and o.is_default', t);
    execute format('alter table %I enable trigger user', t);
    execute format('alter table %I alter column outlet_id set not null', t);
    execute format('alter table %I add constraint %I foreign key (shop_id, outlet_id) references outlets (shop_id, id)', t, t || '_outlet_id_fkey');
  end loop;
end
$$;

create index sales_outlet_date_idx on sales (shop_id, outlet_id, business_date);
create index refunds_outlet_created_idx on refunds (shop_id, outlet_id, created_at);
create index stock_movements_outlet_variant_idx on stock_movements (shop_id, outlet_id, variant_id);
create index stock_movements_outlet_created_idx on stock_movements (shop_id, outlet_id, created_at);
create index shifts_outlet_opened_idx on shifts (shop_id, outlet_id, opened_at desc);
create index cash_movements_outlet_created_idx on cash_movements (shop_id, outlet_id, created_at);
create index preorders_outlet_status_idx on preorders (shop_id, outlet_id, status);

-- One open shift at a time per outlet.
drop index one_open_shift;
create unique index one_open_shift on shifts (shop_id, outlet_id) where closed_at is null;

-- ---------------------------------------------------------------------------
-- Which outlet a tablet's action belongs to. The SERVER decides, from the assignment log; a payload's outlet_id is ignored.
--
--  1. A shift, and every sale, refund and cash movement inside it, belongs to the outlet of that shift. When the shift
--     already exists on the server its outlet wins, so a shift is never split between outlets.
--  2. Otherwise the action's own time decides (a shift's opened_at, a sale's created_at ...) through the assignment log.
--     Wrong clocks are contained: a time in the future counts as now; a time before the device's first assignment counts as the
--     first assignment; and while the tablet has not yet pulled its latest assignment (it does not know of the move), every
--     action it pushes counts as made just before that move, whatever its clock says. The residual risk is a tablet whose clock
--     runs ahead by more than the time between the move and its next pull and which pushes AFTER pulling; open shifts are what the
--     rest of the design rests on (a move is refused while the server knows of an open shift).
-- The answer is kept in the transaction setting app.action_outlet for the stamp trigger.
-- ---------------------------------------------------------------------------
create function app.resolve_action_outlet(p jsonb, p_kind text) returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text := app.caller_device();
  v_sid text;
  v_o uuid;
  v_txt text;
  v_t timestamptz;
  cur device_outlet_assignments;
begin
  if v_shop is null or v_dev is null or p_kind not in ('shift', 'sale', 'refund', 'cash', 'stock', 'preorder') then
    return null;
  end if;
  v_sid := coalesce(p -> 'sale' ->> 'shift_id', p -> 'refund' ->> 'shift_id', p -> 'movement' ->> 'shift_id', p -> 'shift' ->> 'id');
  if v_sid is not null then
    select s.outlet_id into v_o from shifts s where s.shop_id = v_shop and s.id = v_sid;
    if found then
      return v_o;
    end if;
  end if;
  v_txt := case p_kind
    when 'shift' then p -> 'shift' ->> 'opened_at'
    when 'sale' then p -> 'sale' ->> 'created_at'
    when 'refund' then p -> 'refund' ->> 'created_at'
    when 'cash' then p -> 'movement' ->> 'created_at'
    when 'stock' then p -> 'movements' -> 0 ->> 'created_at'
    when 'preorder' then p -> 'preorder' ->> 'created_at'
  end;
  begin
    v_t := v_txt::timestamptz;
  exception when others then
    v_t := null;
  end;
  v_t := least(coalesce(v_t, now()), now());
  select * into cur from device_outlet_assignments a
  where a.shop_id = v_shop and a.device_id = v_dev order by a.from_at desc limit 1;
  if found and cur.acked_at is null and cur.from_at > 'epoch'::timestamptz then
    v_t := least(v_t, cur.from_at - interval '1 microsecond');
  end if;
  return app.device_outlet_at(v_shop, v_dev, v_t);
end
$$;

-- BEFORE INSERT on the six tables (and a guard on update): the row's outlet.
--  * a tablet: the server's answer (app.action_outlet), whatever the payload says; a pre-order's stock leaves from the outlet that took it.
--  * anyone else (back office, service, tests): the outlet named, which must be active when a signed-in user names it;
--    when none is named, the outlet of the row it belongs to (a refund: its sale; a pre-order's stock: the pre-order), else the shop's default.
create function app.outlet_stamp() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_o uuid;
  j jsonb := to_jsonb(new);
begin
  if tg_op = 'UPDATE' then
    if new.outlet_id is distinct from old.outlet_id then
      raise exception 'rejected: a row never changes outlet';
    end if;
    return new;
  end if;
  if app.device_shop_id() is not null then
    v_o := nullif(current_setting('app.action_outlet', true), '')::uuid;
    if v_o is null then
      v_o := app.device_outlet(new.shop_id, app.caller_device());
    end if;
    new.outlet_id := v_o;
  elsif new.outlet_id is not null and auth.uid() is not null
        and not exists (select 1 from outlets o where o.shop_id = new.shop_id and o.id = new.outlet_id and o.active) then
    raise exception 'rejected: outlet is switched off';
  end if;
  if tg_table_name = 'stock_movements' and j ->> 'type' = 'preorder_collect' and j ->> 'ref_id' is not null
     and (app.device_shop_id() is not null or new.outlet_id is null) then
    select p.outlet_id into v_o from preorders p where p.shop_id = new.shop_id and p.id = j ->> 'ref_id';
    if found then
      new.outlet_id := v_o;
    end if;
  end if;
  if new.outlet_id is null and tg_table_name = 'refunds' then
    select s.outlet_id into new.outlet_id from sales s where s.shop_id = new.shop_id and s.id = j ->> 'sale_id';
  end if;
  if new.outlet_id is null then
    new.outlet_id := app.default_outlet(new.shop_id);
  end if;
  return new;
end
$$;
do $$
declare
  t text;
begin
  foreach t in array array['shifts', 'cash_movements', 'sales', 'refunds', 'stock_movements', 'preorders'] loop
    execute format('create trigger ab_outlet_stamp before insert or update of outlet_id on %I
                    for each row execute function app.outlet_stamp()', t);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- begin_action: decide the action's outlet once, before the handlers write anything.
-- (Placed before the permission check so apply_permission_gates still finds its own lines.)
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.begin_action(jsonb,text)'::regprocedure,
  $f$  perform app.check_action_permission(p, p_kind);
  return null;$f$,
  $f$  perform set_config('app.action_outlet', coalesce(app.resolve_action_outlet(p, p_kind)::text, ''), true);
  perform app.check_action_permission(p, p_kind);
  return null;$f$);

-- A shift opens one per outlet, not one per shop.
select app.patch_function_text('public.sync_push_shift(jsonb)'::regprocedure,
  $f$where shop_id = v_shop and closed_at is null for update;$f$,
  $f$where shop_id = v_shop and closed_at is null
        and outlet_id = nullif(current_setting('app.action_outlet', true), '')::uuid for update;$f$);

-- A pre-order pushed again unchanged must still compare equal to its stored row, whatever outlet the payload carried.
select app.patch_function_text('public.sync_push_preorder(jsonb)'::regprocedure,
  $f$  v_new.cancel_reason := coalesce(v_new.cancel_reason, '');$f$,
  $f$  v_new.outlet_id := (select o.outlet_id from preorders o where o.shop_id = v_shop and o.id = v_new.id);
  v_new.cancel_reason := coalesce(v_new.cancel_reason, '');$f$);

-- ---------------------------------------------------------------------------
-- Back-office writes that touch stock name an outlet.
-- ---------------------------------------------------------------------------
-- Stock adjustment: on-hand (and the expected_on_hand check) is the outlet's own.
select app.patch_function_text('public.bo_adjust_stock(jsonb)'::regprocedure, $f$  v_done integer;$f$, $f$  v_done integer;
  v_outlet uuid;$f$);
select app.patch_function_text('public.bo_adjust_stock(jsonb)'::regprocedure,
  $f$  perform app.assert_bo_permission('stock');$f$,
  $f$  perform app.assert_bo_permission('stock');
  v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');$f$);
select app.patch_function_text('public.bo_adjust_stock(jsonb)'::regprocedure,
  $f$from stock_movements where shop_id = v_shop and variant_id = p ->> 'variant_id';$f$,
  $f$from stock_movements where shop_id = v_shop and outlet_id = v_outlet and variant_id = p ->> 'variant_id';$f$);
select app.patch_function_text('public.bo_adjust_stock(jsonb)'::regprocedure,
  $f$request_id, staff_id, reason)$f$, $f$request_id, staff_id, reason, outlet_id)$f$);
select app.patch_function_text('public.bo_adjust_stock(jsonb)'::regprocedure,
  $f$v_req, p ->> 'staff_id', v_reason);$f$, $f$v_req, p ->> 'staff_id', v_reason, v_outlet);$f$);

-- A back-office pre-order is taken at an outlet (its stock reserves there); its payment sale is that outlet's.
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure, $f$  v_seq integer;$f$, $f$  v_seq integer;
  v_outlet uuid;$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
  $f$  perform require_owner();$f$, $f$  perform require_owner();
  v_outlet := app.require_outlet(app.active_shop_id(), p ->> 'outlet_id');$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
  $f$'request_id', v_req, 'receipt_no', v_receipt, 'staff_id', v_staff, 'created_at', v_created));$f$,
  $f$'request_id', v_req, 'receipt_no', v_receipt, 'staff_id', v_staff, 'created_at', v_created,
    'outlet_id', v_outlet));$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
  $f$version, created_at, updated_at, staff_id)$f$, $f$version, created_at, updated_at, staff_id, outlet_id)$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
  $f$s ->> 'id', 1, now(), now(), v_staff);$f$, $f$s ->> 'id', 1, now(), now(), v_staff, v_outlet);$f$);

-- The carry-forward that replaces deleted history is per outlet, so each outlet keeps its own stock on hand.
select app.patch_function_text('public.bo_delete_history(jsonb)'::regprocedure,
  $f$request_id, staff_id, reason)
  select 'purge:' || v_req || ':' || m.variant_id, 'BO', m.variant_id, 'adjustment', m.total::integer, null,
         v_cutoff, 'purge:' || v_req || ':' || m.variant_id, v_staff,
         'Balance carried forward after history deletion before ' || v_date::text
  from (select variant_id, sum(qty) as total from stock_movements
        where shop_id = v_shop and created_at < v_cutoff group by variant_id having sum(qty) <> 0) m;$f$,
  $f$request_id, staff_id, reason, outlet_id)
  select 'purge:' || v_req || ':' || m.variant_id || case when m.is_default then '' else ':' || m.outlet_id::text end,
         'BO', m.variant_id, 'adjustment', m.total::integer, null,
         v_cutoff, 'purge:' || v_req || ':' || m.variant_id || case when m.is_default then '' else ':' || m.outlet_id::text end, v_staff,
         'Balance carried forward after history deletion before ' || v_date::text, m.outlet_id
  from (select sm.variant_id, sm.outlet_id, o.is_default, sum(sm.qty) as total
        from stock_movements sm join outlets o on o.shop_id = sm.shop_id and o.id = sm.outlet_id
        where sm.shop_id = v_shop and sm.created_at < v_cutoff
        group by sm.variant_id, sm.outlet_id, o.is_default having sum(sm.qty) <> 0) m;$f$);

-- ---------------------------------------------------------------------------
-- Tablet pull: stock adjustments and pre-orders of its own outlet only; its outlet's name and address; a refresh after a move.
-- ---------------------------------------------------------------------------
create or replace function sync_pull(p_after bigint, p_limit int default 500) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_limit int := least(greatest(coalesce(p_limit, 500), 1), 1000);
  v_after bigint := coalesce(p_after, 0);
  v_cursor bigint;
  v_has_more boolean;
  r record;
  v_row jsonb;
  v_changes jsonb := '[]'::jsonb;
  cur device_outlet_assignments;
  o outlets;
  v_other uuid;
  v_outlet jsonb;
  v_opening jsonb;
  v_result jsonb;
begin
  v_dev := require_device();
  select * into cur from device_outlet_assignments a
  where a.shop_id = v_shop and a.device_id = v_dev order by a.from_at desc limit 1;
  if not found then
    -- (A tablet with no assignment yet gets one now.)
    insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
    values (v_shop, v_dev, app.default_outlet(v_shop), 'epoch'::timestamptz, now())
    returning * into cur;
  end if;
  select * into o from outlets where shop_id = v_shop and id = cur.outlet_id;

  -- Find the page's last seq (this shop's change log only). The extra row (limit + 1) tells whether another
  -- page follows.
  select count(*) > v_limit, coalesce(max(seq) filter (where n <= v_limit), v_after)
  into v_has_more, v_cursor
  from (select seq, row_number() over (order by seq) as n
        from (select seq from change_log where shop_id = v_shop and seq > v_after order by seq limit v_limit + 1) c) numbered;

  for r in
    select l.seq, l.table_name, l.row_id
    from (select c.*, row_number() over (partition by c.table_name, c.row_id order by c.seq desc) as rn
          from change_log c where c.shop_id = v_shop and c.seq > v_after and c.seq <= v_cursor) l
    where l.rn = 1
    order by l.seq
  loop
    -- A table this version does not sync (a newer migration's) is skipped, not an error: an
    -- error here would stop every pull for good. The cursor still moves past it.
    if r.table_name not in ('categories', 'items', 'variants', 'promotions', 'campaigns', 'item_addons', 'vouchers',
                            'staff', 'shop_roles', 'settings', 'preorders', 'stock_movements', 'history_purges',
                            'members', 'member_tiers', 'loyalty_settings', 'payment_types') then
      continue;
    end if;
    if r.table_name in ('preorders', 'stock_movements') then
      -- Stock and reservations are the outlet's own: another outlet's rows are not sent at all.
      execute format('select t.outlet_id from public.%I t where t.id = $1 and t.shop_id = $2', r.table_name)
        into v_other using r.row_id, v_shop;
      if v_other is not null and v_other <> cur.outlet_id then
        continue;
      end if;
    end if;
    execute format('select %s from public.%I t where t.id = $1 and t.shop_id = $2', case when r.table_name = 'members' then 'jsonb_build_object(''id'', t.id, ''name'', t.name, ''phone_mask'', t.phone_mask, ''tier_id'', t.tier_id, ''points_balance'', t.points_balance, ''credit_balance_sen'', t.credit_balance_sen, ''active'', t.active)' when r.table_name = 'loyalty_settings' then 'to_jsonb(t) - ''shop_id'' - ''phone_salt''' when r.table_name in ('preorders', 'stock_movements') then 'to_jsonb(t) - ''shop_id'' - ''outlet_id''' else 'to_jsonb(t) - ''shop_id''' end, r.table_name)
      into v_row using r.row_id, v_shop;
    v_changes := v_changes || jsonb_build_object(
      'seq', r.seq,
      'table', r.table_name,
      'id', r.row_id,
      'op', case when v_row is null then 'delete' else 'upsert' end,
      'row', v_row);
  end loop;

  -- The receipt header: the outlet's own name, address and phone, falling back to the shop's where blank.
  v_outlet := jsonb_build_object(
    'id', o.id, 'code', o.code, 'name', o.name, 'assignmentId', cur.id,
    'moved', (select count(*) from device_outlet_assignments a where a.shop_id = v_shop and a.device_id = v_dev) > 1,
    'multi', (select count(*) from outlets x where x.shop_id = v_shop and x.active) > 1,
    'address', coalesce(nullif(btrim(o.address), ''), (select s.address from settings s where s.shop_id = v_shop limit 1), ''),
    'phone', coalesce(nullif(btrim(o.phone), ''), (select s.phone from settings s where s.shop_id = v_shop limit 1), ''));
  v_result := jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more, 'outlet', v_outlet);
  -- A tablet that has been moved starts again from cursor 0 (it clears its stock and pre-orders first), and is told the
  -- outlet's stock from movements it will never be sent row by row (sales, receipts ...); the owner's adjustments come as rows.
  if v_after = 0 and (select count(*) from device_outlet_assignments a where a.shop_id = v_shop and a.device_id = v_dev) > 1 then
    select coalesce(jsonb_agg(jsonb_build_object('variant_id', x.variant_id, 'on_hand', x.s) order by x.variant_id), '[]'::jsonb)
      into v_opening
      from (select m.variant_id, sum(m.qty)::bigint as s from stock_movements m
            where m.shop_id = v_shop and m.outlet_id = cur.outlet_id and m.type <> 'adjustment'
            group by m.variant_id having sum(m.qty) <> 0) x;
    v_result := v_result || jsonb_build_object('openingStock', v_opening);
  end if;
  update device_outlet_assignments set acked_at = now() where id = cur.id and acked_at is null;
  return v_result;
end
$$;

-- ---------------------------------------------------------------------------
-- Stock per outlet: the same sum of stock_movements, grouped by outlet (and the outlet's own open pre-orders).
-- ---------------------------------------------------------------------------
create view stock_levels_by_outlet with (security_invoker = true) as
select
  o.id as outlet_id,
  o.name as outlet_name,
  v.id as variant_id,
  i.name as item_name,
  v.name,
  v.sku,
  v.active,
  coalesce(m.on_hand, 0)::integer as on_hand,
  coalesce(r.reserved, 0)::integer as reserved,
  (coalesce(m.on_hand, 0) - coalesce(r.reserved, 0))::integer as available,
  v.low_stock_threshold,
  (coalesce(m.on_hand, 0) - coalesce(r.reserved, 0)) <= v.low_stock_threshold as low,
  v.shop_id
from variants v
join items i on i.id = v.item_id and i.shop_id = v.shop_id
join outlets o on o.shop_id = v.shop_id
left join (
  select shop_id, outlet_id, variant_id, sum(qty) as on_hand from stock_movements group by shop_id, outlet_id, variant_id
) m on m.shop_id = v.shop_id and m.outlet_id = o.id and m.variant_id = v.id
left join (
  select p.shop_id, p.outlet_id, l ->> 'variant_id' as variant_id, sum((l ->> 'qty')::integer) as reserved
  from preorders p, jsonb_array_elements(p.lines) l
  where p.status in ('open', 'ready')
    and (p.sale_id is not null
         or (p.pickup_at at time zone 'Asia/Kuala_Lumpur')::date >= (now() at time zone 'Asia/Kuala_Lumpur')::date)
  group by p.shop_id, p.outlet_id, l ->> 'variant_id'
) r on r.shop_id = v.shop_id and r.outlet_id = o.id and r.variant_id = v.id
where o.active or m.variant_id is not null or r.variant_id is not null
order by i.name, v.name, v.id, o.sort_order, o.name;
revoke all on stock_levels_by_outlet from public, anon, authenticated;
grant select on stock_levels_by_outlet to authenticated;

-- ---------------------------------------------------------------------------
-- Back-office RPCs for outlets and device moves. 'settings' is the permission (as for devices, payment types and shop settings).
-- Every change is audited (outlet.create / outlet.update / outlet.default / outlet.activate / outlet.deactivate / device.move).
-- ---------------------------------------------------------------------------
create function bo_save_outlet(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  v_name text;
  v_code text;
  v_address text;
  v_phone text;
  v_sort integer;
  old outlets;
  v_new outlets;
  v_constraint text;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p -> 'name') is distinct from 'string' or btrim(p ->> 'name') = '' or char_length(btrim(p ->> 'name')) > 60 then
    raise exception 'rejected: bad name';
  end if;
  v_name := regexp_replace(btrim(p ->> 'name'), '\s+', ' ', 'g');
  v_code := upper(btrim(coalesce(p ->> 'code', '')));
  if v_code !~ '^[A-Z0-9]{1,8}$' then
    raise exception 'rejected: bad code';
  end if;
  v_address := btrim(coalesce(p ->> 'address', ''));
  v_phone := btrim(coalesce(p ->> 'phone', ''));
  if char_length(v_address) > 300 or char_length(v_phone) > 40 then
    raise exception 'rejected: bad payload';
  end if;
  if p ? 'sort_order' and jsonb_typeof(p -> 'sort_order') <> 'null' then
    if not is_int(p -> 'sort_order') or (p ->> 'sort_order')::bigint not between 0 and 100000 then
      raise exception 'rejected: bad payload';
    end if;
    v_sort := (p ->> 'sort_order')::integer;
  end if;
  if p ? 'id' and jsonb_typeof(p -> 'id') <> 'null' then
    if jsonb_typeof(p -> 'id') <> 'string' or (p ->> 'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'rejected: unknown outlet';
    end if;
    v_id := (p ->> 'id')::uuid;
    select * into old from outlets where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown outlet';
    end if;
    update outlets set name = v_name, code = v_code, address = v_address, phone = v_phone,
                       sort_order = coalesce(v_sort, old.sort_order)
    where shop_id = v_shop and id = v_id returning * into v_new;
    perform app.audit_write(v_shop, 'outlet.update', 'outlet', v_id::text,
      jsonb_build_object('name', old.name, 'code', old.code, 'address', old.address, 'phone', old.phone, 'sort_order', old.sort_order),
      jsonb_build_object('name', v_new.name, 'code', v_new.code, 'address', v_new.address, 'phone', v_new.phone, 'sort_order', v_new.sort_order));
  else
    insert into outlets (shop_id, name, code, address, phone, sort_order)
    values (v_shop, v_name, v_code, v_address, v_phone,
            coalesce(v_sort, (select coalesce(max(o.sort_order), 0) + 10 from outlets o where o.shop_id = v_shop)))
    returning * into v_new;
    perform app.audit_write(v_shop, 'outlet.create', 'outlet', v_new.id::text, null,
      jsonb_build_object('name', v_new.name, 'code', v_new.code, 'address', v_new.address, 'phone', v_new.phone));
  end if;
  return to_jsonb(v_new) - 'shop_id';
exception
  when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'outlets_code_key' then
      raise exception 'rejected: that code is already used';
    end if;
    raise exception 'rejected: that name is already used';
end
$$;

create function bo_set_default_outlet(p_outlet uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  o outlets;
  v_old uuid;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  select * into o from outlets where shop_id = v_shop and id = p_outlet for update;
  if not found then
    raise exception 'rejected: unknown outlet';
  end if;
  if not o.active then
    raise exception 'rejected: outlet is switched off';
  end if;
  if o.is_default then
    return;
  end if;
  select id into v_old from outlets where shop_id = v_shop and is_default;
  update outlets set is_default = false where shop_id = v_shop and is_default;
  update outlets set is_default = true where shop_id = v_shop and id = p_outlet;
  perform app.audit_write(v_shop, 'outlet.default', 'outlet', p_outlet::text,
    jsonb_build_object('default_outlet', v_old), jsonb_build_object('default_outlet', p_outlet));
end
$$;

create function bo_set_outlet_active(p_outlet uuid, p_active boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  o outlets;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if p_active is null then
    raise exception 'rejected: bad payload';
  end if;
  select * into o from outlets where shop_id = v_shop and id = p_outlet for update;
  if not found then
    raise exception 'rejected: unknown outlet';
  end if;
  if o.active = p_active then
    return;
  end if;
  if not p_active then
    if o.is_default then
      raise exception 'rejected: the default outlet cannot be switched off';
    end if;
    if exists (
      select 1 from device_outlet_assignments a
      join app_users u on u.shop_id = a.shop_id and u.device_id = a.device_id and u.role = 'device' and u.revoked_at is null
      where a.shop_id = v_shop and a.outlet_id = p_outlet
        and a.from_at = (select max(x.from_at) from device_outlet_assignments x where x.shop_id = a.shop_id and x.device_id = a.device_id)
    ) then
      raise exception 'rejected: move its devices to another outlet first';
    end if;
    if exists (select 1 from shifts s where s.shop_id = v_shop and s.outlet_id = p_outlet and s.closed_at is null) then
      raise exception 'rejected: it has an open shift';
    end if;
    if exists (select 1 from preorders po where po.shop_id = v_shop and po.outlet_id = p_outlet and po.status in ('open', 'ready')) then
      raise exception 'rejected: it has open pre-orders';
    end if;
  end if;
  update outlets set active = p_active where shop_id = v_shop and id = p_outlet;
  perform app.audit_write(v_shop, case when p_active then 'outlet.activate' else 'outlet.deactivate' end, 'outlet', p_outlet::text,
    jsonb_build_object('active', not p_active), jsonb_build_object('active', p_active));
end
$$;

-- Moves a tablet to another outlet from now on. Refused while the server knows of an open shift on that tablet. What the tablet has
-- not synced yet still lands in the outlet it was made at (see app.resolve_action_outlet).
create function bo_move_device(p_device_id text, p_outlet uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  o outlets;
  cur device_outlet_assignments;
  v_from timestamptz;
  v_id uuid;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if not exists (select 1 from app_users u where u.shop_id = v_shop and u.role = 'device' and u.device_id = p_device_id and u.revoked_at is null) then
    raise exception 'rejected: unknown device';
  end if;
  select * into o from outlets where shop_id = v_shop and id = p_outlet;
  if not found then
    raise exception 'rejected: unknown outlet';
  end if;
  if not o.active then
    raise exception 'rejected: outlet is switched off';
  end if;
  perform pg_advisory_xact_lock(7420005, hashtext(v_shop::text || ':' || p_device_id));
  select * into cur from device_outlet_assignments a
  where a.shop_id = v_shop and a.device_id = p_device_id order by a.from_at desc limit 1;
  if found and cur.outlet_id = p_outlet then
    return jsonb_build_object('status', 'unchanged', 'outletId', p_outlet);
  end if;
  if exists (select 1 from shifts s where s.shop_id = v_shop and s.device_id = p_device_id and s.closed_at is null) then
    raise exception 'rejected: the device has an open shift';
  end if;
  v_from := greatest(now(), coalesce(cur.from_at, 'epoch'::timestamptz) + interval '1 microsecond');
  insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, actor_user)
  values (v_shop, p_device_id, p_outlet, v_from, auth.uid()) returning id into v_id;
  perform app.audit_write(v_shop, 'device.move', 'device', p_device_id,
    jsonb_build_object('outlet_id', cur.outlet_id), jsonb_build_object('outlet_id', p_outlet));
  return jsonb_build_object('status', 'ok', 'outletId', p_outlet, 'assignmentId', v_id);
end
$$;

-- The device list shows each tablet's outlet and whether the server knows of an open shift on it.
select app.patch_function_text('public.bo_list_devices()'::regprocedure,
  $f$'appVersion', s.app_version$f$,
  $f$'appVersion', s.app_version,
          'outletId', (select x.outlet_id from device_outlet_assignments x
                        where x.shop_id = a.shop_id and x.device_id = a.device_id order by x.from_at desc limit 1),
          'outletName', (select o.name from device_outlet_assignments x join outlets o on o.shop_id = x.shop_id and o.id = x.outlet_id
                          where x.shop_id = a.shop_id and x.device_id = a.device_id order by x.from_at desc limit 1),
          'hasOpenShift', exists (select 1 from shifts sh where sh.shop_id = a.shop_id and sh.device_id = a.device_id and sh.closed_at is null)$f$);

-- Grants: a client-facing RPC is granted on purpose; helpers are not.
revoke all on function bo_save_outlet(jsonb), bo_set_default_outlet(uuid), bo_set_outlet_active(uuid, boolean),
  bo_move_device(text, uuid) from public, anon, authenticated;
grant execute on function bo_save_outlet(jsonb), bo_set_default_outlet(uuid), bo_set_outlet_active(uuid, boolean),
  bo_move_device(text, uuid) to authenticated;
revoke all on function app.guard_outlet(), app.outlets_check_default(), app.default_outlet(uuid), app.seed_default_outlet(uuid),
  app.shops_seed_outlet(), app.require_outlet(uuid, text), app.assert_outlet(uuid, uuid), app.device_outlet(uuid, text),
  app.device_outlet_at(uuid, text, timestamptz), app.assign_device_outlet(), app.resolve_action_outlet(jsonb, text),
  app.outlet_stamp() from public, anon, authenticated, service_role;

-- This migration re-created or patched gated functions (sync_pull, begin_action, bo_adjust_stock, bo_list_devices ...).
select app.apply_permission_gates();
select app.assert_permission_gates();
