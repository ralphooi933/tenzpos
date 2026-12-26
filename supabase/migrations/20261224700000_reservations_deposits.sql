-- Reservations and deposits.
--
-- A deposit is money held for a booking (a liability): it is not a sale, has no SST and earns no points. It is applied to the
-- bill when the party is seated (the sale is where revenue is recognised: sales.deposit_sen is the part of the bill the
-- deposit paid), or refunded or forfeited by a manager. The server is the referee: a deposit leaves 'held' exactly once. A
-- tablet that acted offline on a deposit that was already settled is accepted (its money moved) and flagged, never refused.

-- ---------------------------------------------------------------------------
-- The permission. Counter scope (the Supervisor preset has it); the back office checks the same key.
-- ---------------------------------------------------------------------------
create or replace view permission_catalogue as
select v.key::text as key, v.scope::text as scope, v.label::text as label
from (values
  ('sell', 'counter', 'Sell'),
  ('manual_discount', 'counter', 'Apply manual discount'),
  ('void_line', 'counter', 'Void a line before payment'),
  ('refund', 'counter', 'Refund or void a sale'),
  ('open_drawer', 'counter', 'Open the cash drawer without a sale'),
  ('cash_in_out', 'counter', 'Cash in and out'),
  ('close_shift', 'counter', 'Close the shift'),
  ('reprint_receipt', 'counter', 'Reprint a receipt'),
  ('stock_in', 'counter', 'Stock in'),
  ('markdown_wastage', 'counter', 'Mark down and wastage'),
  ('view_reports_tablet', 'counter', 'View reports on the tablet'),
  ('edit_preorders', 'counter', 'Edit and cancel pre-orders'),
  ('reservations', 'counter', 'Reservations and deposits'),
  ('catalog', 'backoffice', 'Catalog'),
  ('promotions', 'backoffice', 'Promotions'),
  ('stock', 'backoffice', 'Stock'),
  ('reports', 'backoffice', 'Reports'),
  ('staff', 'backoffice', 'Staff and roles'),
  ('settings', 'backoffice', 'Settings'),
  ('purchasing', 'backoffice', 'Suppliers and purchase orders')
) as v (key, scope, label);

select app.patch_function_text('app.seed_default_roles(uuid)'::regprocedure,
$f$'view_reports_tablet', 'edit_preorders'], 20$f$,
$f$'view_reports_tablet', 'edit_preorders', 'reservations'], 20$f$);
update shop_roles set permissions = array_append(permissions, 'reservations')
 where preset in ('supervisor', 'manager') and not ('reservations' = any (permissions));

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table reservation_settings (
  shop_id uuid not null references shops (id) on delete cascade,
  id text not null default 'reservations',
  -- Two bookings of one table closer together than this are warned about.
  sitting_minutes integer not null default 90 check (sitting_minutes between 15 and 600),
  -- A party this size or larger should leave a deposit; null = never.
  deposit_party_size integer null check (deposit_party_size between 1 and 500),
  default_deposit_sen integer not null default 0 check (default_deposit_sen between 0 and 100000000 and default_deposit_sen % 5 = 0),
  primary key (shop_id, id),
  unique (shop_id)
);

create table reservations (
  shop_id uuid not null references shops (id),
  id text not null,
  outlet_id uuid not null,
  table_id text null,
  name text not null check (btrim(name) <> '' and char_length(name) <= 60),
  -- Stored as member phones are: the full number stays on the server, a tablet only ever gets the mask.
  phone text null check (phone ~ '^\+60[1-9][0-9]{7,9}$'),
  phone_mask text null,
  party_size integer not null check (party_size between 1 and 500),
  at timestamptz not null,
  note text not null default '' check (char_length(note) <= 300),
  status text not null default 'booked' check (status in ('booked', 'seated', 'no_show', 'cancelled')),
  device_id text not null,
  created_at timestamptz not null,
  created_by text not null,
  seated_at timestamptz null,
  seated_by text null,
  no_show_at timestamptz null,
  no_show_by text null,
  cancelled_at timestamptz null,
  cancelled_by text null,
  updated_at timestamptz not null default now(),
  primary key (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, table_id) references dining_tables (shop_id, id)
);
create index reservations_outlet_at_idx on reservations (shop_id, outlet_id, at);

create table deposits (
  shop_id uuid not null references shops (id),
  id text not null,
  reservation_id text not null,
  outlet_id uuid not null,
  sen integer not null check (sen > 0 and sen <= 100000000 and sen % 5 = 0),
  method text not null,
  payment_ref text null check (char_length(payment_ref) <= 60),
  receipt_no text not null check (char_length(receipt_no) <= 40),
  shift_id text not null,
  device_id text not null,
  status text not null default 'held' check (status in ('held', 'applied', 'refunded', 'forfeited')),
  taken_at timestamptz not null,
  taken_by text not null,
  settled_at timestamptz null,
  settled_by text null,
  sale_id text null,
  primary key (shop_id, id),
  foreign key (shop_id, reservation_id) references reservations (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index deposits_reservation_idx on deposits (shop_id, reservation_id);
create index deposits_held_idx on deposits (shop_id, outlet_id) where status = 'held';

-- Every movement of a deposit. A conflicting one (the deposit was already settled) is kept and marked: the money moved.
create table deposit_events (
  shop_id uuid not null references shops (id),
  id text not null,
  deposit_id text not null,
  outlet_id uuid not null,
  kind text not null check (kind in ('taken', 'applied', 'refunded', 'forfeited')),
  sen integer not null check (sen >= 0),
  method text not null,
  shift_id text null,
  sale_id text null,
  staff_id text not null,
  approved_by text null,
  device_id text not null,
  conflict boolean not null default false,
  created_at timestamptz not null,
  primary key (shop_id, id),
  foreign key (shop_id, deposit_id) references deposits (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index deposit_events_created_idx on deposit_events (shop_id, created_at);

create trigger zz_check_tenant_refs before insert or update on reservations
  for each row execute function app.check_tenant_refs('created_by:staff', 'seated_by:staff', 'no_show_by:staff', 'cancelled_by:staff');
create trigger zz_check_tenant_refs before insert or update on deposits
  for each row execute function app.check_tenant_refs('shift_id:shifts', 'taken_by:staff', 'settled_by:staff', 'sale_id:sales');
create trigger zz_check_tenant_refs before insert or update on deposit_events
  for each row execute function app.check_tenant_refs('shift_id:shifts', 'sale_id:sales', 'staff_id:staff', 'approved_by:staff');

do $do$
declare
  t text;
begin
  -- No select grants: the full phone number is read through bo_reservations (permission checked) only.
  foreach t in array array['reservation_settings', 'reservations', 'deposits', 'deposit_events'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
end
$do$;

-- ---------------------------------------------------------------------------
-- The sale's claim on a deposit
-- ---------------------------------------------------------------------------
alter table sales
  add column deposit_id text null,
  add column deposit_sen integer not null default 0 check (deposit_sen >= 0);

create function app.sales_deposit_defaults() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  new.deposit_sen := coalesce(new.deposit_sen, 0);
  return new;
end
$$;
create trigger aa_sales_deposit_defaults before insert on sales for each row execute function app.sales_deposit_defaults();

-- Totals: the deposit pays part of the bill, so the money tendered is for the rest.
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$sc bigint := 0; scs bigint := 0;$f$,
$f$sc bigint := 0; scs bigint := 0; dep bigint := 0;$f$);
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$  tend := (s->>'tendered_sen')::bigint;$f$,
$f$  if coalesce(jsonb_typeof(s->'deposit_sen'), 'null') <> 'null' then
    if not is_int(s->'deposit_sen') then
      raise exception 'rejected: bad totals';
    end if;
    dep := (s->>'deposit_sen')::bigint;
  end if;
  if dep < 0 or dep > total or dep % 5 <> 0 or (dep > 0 and coalesce(s->>'deposit_id', '') = '') then
    raise exception 'rejected: bad totals';
  end if;
  tend := (s->>'tendered_sen')::bigint;$f$);
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$    if total % 5 <> 0 or abs(adj) > 2 or tend is null or tend < total or chg is distinct from tend - total then$f$,
$f$    if total % 5 <> 0 or abs(adj) > 2 or tend is null or tend < total - dep or chg is distinct from tend - (total - dep) then$f$);
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$(tend is not null and (tend < total or chg <> tend - total))$f$,
$f$(tend is not null and (tend < total - dep or chg <> tend - (total - dep)))$f$);

-- A sale is never refused over its deposit. The deposit row is locked here, so two payments of it wait for each other.
create function app.deposit_review_flags(p_shop uuid, s jsonb) returns text[]
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d deposits;
  v_sen bigint := case when is_int(s -> 'deposit_sen') then (s ->> 'deposit_sen')::bigint else 0 end;
begin
  if coalesce(s ->> 'deposit_id', '') = '' then
    return '{}';
  end if;
  select * into d from deposits where shop_id = p_shop and id = s ->> 'deposit_id' for update;
  if not found then
    return array['deposit_unknown'];
  end if;
  return case when d.status <> 'held' or v_sen > d.sen then array['deposit_used_twice'] else '{}'::text[] end;
end
$$;

select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$f$app.open_order_review_flags(v_shop, s);$f$,
$f$app.open_order_review_flags(v_shop, s) || app.deposit_review_flags(v_shop, s);$f$);

-- Applies the deposit the sale names: once. What the bill does not use goes back the way it came.
create function app.sales_deposit() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d deposits;
  v_ok boolean;
begin
  if new.deposit_id is null or new.deposit_sen = 0 then
    return null;
  end if;
  select * into d from deposits where shop_id = new.shop_id and id = new.deposit_id for update;
  if not found then
    return null;
  end if;
  v_ok := d.status = 'held' and new.deposit_sen <= d.sen;
  insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, sale_id, staff_id, device_id,
                              conflict, created_at)
  values (new.shop_id, d.id || ':applied:' || new.id, d.id, d.outlet_id, 'applied', new.deposit_sen, d.method, new.shift_id,
          new.id, new.staff_id, new.device_id, not v_ok, new.created_at);
  -- What the bill did not need went back with the sale, whether or not the deposit was still there to take it from.
  if d.sen > new.deposit_sen then
    insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, sale_id, staff_id, device_id,
                                conflict, created_at)
    values (new.shop_id, d.id || ':excess:' || new.id, d.id, d.outlet_id, 'refunded', d.sen - new.deposit_sen, d.method,
            new.shift_id, new.id, new.staff_id, new.device_id, not v_ok, new.created_at);
  end if;
  if not v_ok then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('deposit_conflict', new.device_id, d.id,
            jsonb_build_object('action', 'applied', 'status', d.status, 'sale_id', new.id, 'sen', new.deposit_sen));
    return null;
  end if;
  update deposits set status = 'applied', settled_at = new.created_at, settled_by = new.staff_id, sale_id = new.id
  where shop_id = new.shop_id and id = d.id;
  perform app.audit_write(new.shop_id, 'deposit.apply', 'deposit', d.id, null,
    jsonb_build_object('sale_id', new.id, 'sen', new.deposit_sen, 'returned_sen', d.sen - new.deposit_sen), new.staff_id);
  return null;
end
$$;
create trigger zy_deposit after insert on sales for each row execute function app.sales_deposit();

-- ---------------------------------------------------------------------------
-- Shared writes (the tablet's and the back office's)
-- ---------------------------------------------------------------------------
-- Moves a reservation on. False when the move is not allowed from where it is now; a repeat of where it is now is true.
create function app.reservation_move(p_shop uuid, p_id text, p_to text, p_by text, p_at timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r reservations;
begin
  select * into r from reservations where shop_id = p_shop and id = p_id for update;
  if r.status = p_to then
    return true;
  end if;
  if not (case p_to
       when 'seated' then r.status in ('booked', 'no_show')
       when 'no_show' then r.status = 'booked'
       when 'cancelled' then r.status in ('booked', 'seated', 'no_show')
       else false
     end) then
    return false;
  end if;
  update reservations set
    status = p_to, updated_at = now(),
    seated_at = case when p_to = 'seated' then p_at else seated_at end,
    seated_by = case when p_to = 'seated' then p_by else seated_by end,
    no_show_at = case when p_to = 'no_show' then p_at else no_show_at end,
    no_show_by = case when p_to = 'no_show' then p_by else no_show_by end,
    cancelled_at = case when p_to = 'cancelled' then p_at else cancelled_at end,
    cancelled_by = case when p_to = 'cancelled' then p_by else cancelled_by end
  where shop_id = p_shop and id = p_id;
  perform app.audit_write(p_shop, 'reservation.' || p_to, 'reservation', p_id,
    jsonb_build_object('status', r.status), jsonb_build_object('status', p_to), p_by);
  return true;
end
$$;

-- Refunds or forfeits a deposit of this reservation. A refund of one already settled is recorded and flagged (the money
-- left the drawer); a forfeit of one moves no money, so it is only flagged.
create function app.deposit_settle(p_shop uuid, p_reservation text, p_deposit text, p_kind text, p_shift text, p_staff text,
                                   p_approver text, p_device text, p_at timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d deposits;
  v_status text := case p_kind when 'refund' then 'refunded' else 'forfeited' end;
  v_ok boolean;
begin
  select * into d from deposits where shop_id = p_shop and id = p_deposit and reservation_id = p_reservation for update;
  if not found then
    raise exception 'rejected: unknown deposit';
  end if;
  v_ok := d.status = 'held';
  if v_ok then
    update deposits set status = v_status, settled_at = p_at, settled_by = coalesce(p_approver, p_staff)
    where shop_id = p_shop and id = d.id;
  else
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('deposit_conflict', p_device, d.id, jsonb_build_object('action', v_status, 'status', d.status, 'sen', d.sen));
  end if;
  if v_ok or p_kind = 'refund' then
    insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, staff_id, approved_by,
                                device_id, conflict, created_at)
    values (p_shop, d.id || ':' || v_status || ':' || gen_random_uuid()::text, d.id, d.outlet_id, v_status, d.sen, d.method,
            p_shift, p_staff, p_approver, p_device, not v_ok, p_at);
  end if;
  perform app.audit_write(p_shop, 'deposit.' || p_kind, 'deposit', d.id, jsonb_build_object('status', d.status),
    jsonb_build_object('status', v_status, 'sen', d.sen, 'conflict', not v_ok), p_staff, p_approver, p_approver is not null);
  return v_ok;
end
$$;

-- ---------------------------------------------------------------------------
-- Tablet: one reservation action (queued, works offline)
-- ---------------------------------------------------------------------------
select app.patch_function_text('app.approval_amount(jsonb,text)'::regprocedure,
$f$    else 0$f$,
$f$    when 'reservation' then app.int_or_zero(p -> 'settle' -> 'sen')
    else 0$f$);

-- {action_id, op, staff_id, approved_by?, approval_proof?, reservation: {device_id, id, table_id, name, phone?, party_size,
--  at, note, created_at}, deposit?: {device_id, id, sen, method, payment_ref, receipt_no, shift_id, created_at},
--  settle?: {device_id, id, sen, kind: 'refund'|'forfeit', shift_id, created_at}}
create function sync_push_reservation(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  h jsonb := p -> 'reservation';
  x jsonb := p -> 'deposit';
  st jsonb := p -> 'settle';
  v_op text := p ->> 'op';
  v_staff text := coalesce(p ->> 'staff_id', '');
  v_by text := nullif(p ->> 'approved_by', '');
  v_who text;
  v_at timestamptz;
  v_outlet uuid;
  v_id text;
  r reservations;
  v_new boolean;
  v_moved boolean := true;
  v_to text;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'reservation');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(h) is distinct from 'object' or not app.is_client_id(h ->> 'id')
     or coalesce(v_op, '') not in ('save', 'seat', 'no_show', 'cancel', 'take', 'settle') then
    raise exception 'rejected: bad payload';
  end if;
  v_id := h ->> 'id';
  v_at := (h ->> 'created_at')::timestamptz;

  -- Who may: the actor, or the manager whose PIN proof is on the action. Money back needs a manager's proof.
  if v_by is not null and not app.verify_approval(p, 'reservation', v_by) then
    raise exception 'rejected: approval proof invalid';
  end if;
  v_who := coalesce(v_by, v_staff);
  if v_op = 'seat' then
    if not app.staff_can(v_who, 'sell') then
      raise exception 'rejected: no permission (sell)';
    end if;
  elsif not app.staff_can(v_who, 'reservations') then
    raise exception 'rejected: no permission (reservations)';
  end if;
  if v_op = 'settle' and jsonb_typeof(st) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(st) = 'object' then
    if v_op not in ('settle', 'no_show', 'cancel') or coalesce(st ->> 'kind', '') not in ('refund', 'forfeit') then
      raise exception 'rejected: bad payload';
    end if;
    if v_by is null or not app.staff_can(v_by, 'reservations') or not app.staff_can(v_by, 'refund') then
      raise exception 'rejected: no permission (a manager must allow it)';
    end if;
  end if;

  -- A tablet only moves money in its own drawer (begin_action checks a sale's shift the same way).
  if exists (select 1 from shifts s where s.shop_id = v_shop and s.id = st ->> 'shift_id' and s.device_id <> v_dev) then
    raise exception 'rejected: wrong device';
  end if;

  perform pg_advisory_xact_lock(7420011, hashtext(v_shop::text || v_id));
  select * into r from reservations where shop_id = v_shop and id = v_id for update;
  v_new := not found;
  if v_new then
    if v_op <> 'save' then
      raise exception 'rejected: unknown reservation';
    end if;
    v_outlet := app.device_outlet_at(v_shop, v_dev, least(coalesce(v_at, now()), now()));
  else
    v_outlet := r.outlet_id;
    if v_outlet is distinct from app.device_outlet(v_shop, v_dev)
       and v_outlet is distinct from app.device_outlet_at(v_shop, v_dev, least(coalesce(v_at, now()), now())) then
      raise exception 'rejected: that reservation is at another outlet';
    end if;
  end if;

  if v_op = 'save' then
    if h ->> 'table_id' is not null and not exists (select 1 from dining_tables t where t.shop_id = v_shop
         and t.id = h ->> 'table_id' and t.outlet_id = v_outlet) then
      raise exception 'rejected: unknown table';
    end if;
    if not is_int(h -> 'party_size') then
      raise exception 'rejected: bad payload';
    end if;
    if v_new then
      insert into reservations (shop_id, id, outlet_id, table_id, name, phone, phone_mask, party_size, at, note, device_id,
                                created_at, created_by)
      values (v_shop, v_id, v_outlet, h ->> 'table_id', left(btrim(h ->> 'name'), 60), h ->> 'phone',
              app.phone_mask(h ->> 'phone'), (h ->> 'party_size')::integer, (h ->> 'at')::timestamptz,
              left(coalesce(h ->> 'note', ''), 300), v_dev, v_at, v_staff);
      perform app.audit_write(v_shop, 'reservation.create', 'reservation', v_id, null,
        jsonb_build_object('name', h ->> 'name', 'party_size', h -> 'party_size', 'at', h ->> 'at'), v_staff, v_by, v_by is not null);
    elsif r.status = 'booked' then
      update reservations set
        table_id = h ->> 'table_id', name = left(btrim(h ->> 'name'), 60),
        phone = coalesce(h ->> 'phone', phone), phone_mask = coalesce(app.phone_mask(h ->> 'phone'), phone_mask),
        party_size = (h ->> 'party_size')::integer, at = (h ->> 'at')::timestamptz, note = left(coalesce(h ->> 'note', ''), 300),
        updated_at = now()
      where shop_id = v_shop and id = v_id;
      perform app.audit_write(v_shop, 'reservation.update', 'reservation', v_id,
        jsonb_build_object('name', r.name, 'party_size', r.party_size, 'at', r.at, 'table_id', r.table_id),
        jsonb_build_object('name', h ->> 'name', 'party_size', h -> 'party_size', 'at', h ->> 'at', 'table_id', h ->> 'table_id'),
        v_staff, v_by, v_by is not null);
    else
      v_moved := false;
    end if;
  elsif v_op in ('seat', 'no_show', 'cancel') then
    -- A table picked while seating. It needs no more than selling does.
    if v_op = 'seat' and r.status in ('booked', 'no_show') and exists (select 1 from dining_tables t where t.shop_id = v_shop
         and t.id = h ->> 'table_id' and t.outlet_id = v_outlet) then
      update reservations set table_id = h ->> 'table_id' where shop_id = v_shop and id = v_id;
    end if;
    v_to := case v_op when 'seat' then 'seated' when 'no_show' then 'no_show' else 'cancelled' end;
    v_moved := app.reservation_move(v_shop, v_id, v_to, v_staff, (p ->> 'at')::timestamptz);
  elsif v_op = 'take' then
    if jsonb_typeof(x) is distinct from 'object' or not app.is_client_id(x ->> 'id') or not is_int(x -> 'sen')
       or (x ->> 'sen')::bigint <= 0 or (x ->> 'sen')::bigint > 100000000 or (x ->> 'sen')::bigint % 5 <> 0 then
      raise exception 'rejected: bad payload';
    end if;
    if not app.known_payment_method(v_shop, x ->> 'method') then
      raise exception 'rejected: bad payment method';
    end if;
    if not exists (select 1 from shifts s where s.shop_id = v_shop and s.id = x ->> 'shift_id' and s.device_id = v_dev) then
      raise exception 'rejected: shift missing';
    end if;
    if not exists (select 1 from deposits d where d.shop_id = v_shop and d.id = x ->> 'id') then
      -- Taken on a booking that was cancelled meanwhile, or a second one: the money is in, so it is kept and flagged.
      if r.status = 'cancelled' or exists (select 1 from deposits d where d.shop_id = v_shop and d.reservation_id = v_id
                                             and d.status = 'held') then
        v_moved := false;
      end if;
      insert into deposits (shop_id, id, reservation_id, outlet_id, sen, method, payment_ref, receipt_no, shift_id, device_id,
                            taken_at, taken_by)
      values (v_shop, x ->> 'id', v_id, v_outlet, (x ->> 'sen')::integer, x ->> 'method', nullif(left(x ->> 'payment_ref', 60), ''),
              left(coalesce(x ->> 'receipt_no', ''), 40), x ->> 'shift_id', v_dev, (x ->> 'created_at')::timestamptz, v_staff);
      insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, staff_id, approved_by,
                                  device_id, created_at)
      values (v_shop, (x ->> 'id') || ':taken', x ->> 'id', v_outlet, 'taken', (x ->> 'sen')::integer, x ->> 'method',
              x ->> 'shift_id', v_staff, v_by, v_dev, (x ->> 'created_at')::timestamptz);
      perform app.audit_write(v_shop, 'deposit.take', 'deposit', x ->> 'id', null,
        jsonb_build_object('reservation_id', v_id, 'sen', x -> 'sen', 'method', x ->> 'method'), v_staff, v_by, v_by is not null);
    end if;
  end if;

  if jsonb_typeof(st) = 'object' then
    -- A forfeit goes with the status: a party that turned out to be seated keeps its deposit.
    if st ->> 'kind' = 'refund' or v_moved then
      perform app.deposit_settle(v_shop, v_id, st ->> 'id', st ->> 'kind', st ->> 'shift_id', v_staff, v_by, v_dev,
                                 (st ->> 'created_at')::timestamptz);
    end if;
  end if;
  if not v_moved then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('reservation_conflict', v_dev, v_id,
            jsonb_build_object('action', v_op, 'status', (select status from reservations where shop_id = v_shop and id = v_id)));
  end if;
  return finish_action(p, 'reservation', jsonb_build_object('status', 'ok'));
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- ---------------------------------------------------------------------------
-- What a tablet holds: its outlet's bookings from today to 7 days on, and earlier ones still holding a deposit. No phone.
-- ---------------------------------------------------------------------------
create function app.reservations_pending(p_shop uuid, p_outlet uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with today as (select (now() at time zone 'Asia/Kuala_Lumpur')::date as d)
  select jsonb_build_object(
    'settings', jsonb_build_object(
      'sitting_minutes', coalesce((select sitting_minutes from reservation_settings where shop_id = p_shop), 90),
      'deposit_party_size', (select deposit_party_size from reservation_settings where shop_id = p_shop),
      'default_deposit_sen', coalesce((select default_deposit_sen from reservation_settings where shop_id = p_shop), 0)),
    'rows', coalesce((
      select jsonb_agg((to_jsonb(r) - 'shop_id' - 'phone' - 'outlet_id' - 'device_id' - 'updated_at') || jsonb_build_object(
               'deposits', coalesce((
                 select jsonb_agg(jsonb_build_object('id', d.id, 'sen', d.sen, 'method', d.method, 'status', d.status,
                          'receipt_no', d.receipt_no, 'taken_at', d.taken_at) order by d.taken_at, d.id)
                 from deposits d where d.shop_id = p_shop and d.reservation_id = r.id), '[]'::jsonb))
             order by r.at, r.id)
      from reservations r, today
      where r.shop_id = p_shop and r.outlet_id = p_outlet
        and r.at < (today.d + 8)::timestamp at time zone 'Asia/Kuala_Lumpur'
        -- Found by id from both sides, so that a tablet's every sync does not read the outlet's whole booking history.
        and r.id in (
          select n.id from reservations n
           where n.shop_id = p_shop and n.outlet_id = p_outlet
             and n.at >= (select d from today)::timestamp at time zone 'Asia/Kuala_Lumpur'
             and n.at < ((select d from today) + 8)::timestamp at time zone 'Asia/Kuala_Lumpur'
          union all
          select d.reservation_id from deposits d where d.shop_id = p_shop and d.status = 'held')
      ), '[]'::jsonb))
$$;

select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
$f$  update device_outlet_assignments set acked_at = now()$f$,
$f$  if exists (select 1 from reservations where shop_id = v_shop) or exists (select 1 from reservation_settings where shop_id = v_shop) then
    v_result := v_result || jsonb_build_object('reservations', app.reservations_pending(v_shop, cur.outlet_id));
  end if;
  update device_outlet_assignments set acked_at = now()$f$);

-- The full number, one booking at a time, for a staff member who sells, at the booking's own outlet.
create function reservation_phone(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  r reservations;
begin
  v_dev := require_device();
  if not app.staff_can(p ->> 'staff_id', 'sell') then
    raise exception 'rejected: no permission (sell)';
  end if;
  select * into r from reservations where shop_id = v_shop and id = p ->> 'reservation_id';
  if not found or r.outlet_id is distinct from app.device_outlet(v_shop, v_dev) then
    raise exception 'rejected: unknown reservation';
  end if;
  if app.shop_can_sync(v_shop) then
    perform app.audit_write(v_shop, 'reservation.phone_lookup', 'reservation', r.id, null, null, p ->> 'staff_id');
  end if;
  return jsonb_build_object('phone', r.phone);
end
$$;

-- ---------------------------------------------------------------------------
-- Back office
-- ---------------------------------------------------------------------------
-- {from, to (Malaysia dates), outlet_id?, status?}
create function bo_reservations(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_from date;
  v_to date;
  v_outlet uuid;
begin
  perform require_owner();
  perform app.assert_bo_permission('reservations');
  v_from := (p ->> 'from')::date;
  v_to := (p ->> 'to')::date;
  v_outlet := nullif(p ->> 'outlet_id', '')::uuid;
  perform app.assert_outlet(v_shop, v_outlet);
  if v_from is null or v_to is null or v_to < v_from or v_to - v_from > 62 then
    raise exception 'rejected: bad range';
  end if;
  return jsonb_build_object(
    'settings', app.reservations_pending(v_shop, null) -> 'settings',
    'rows', coalesce((
      select jsonb_agg((to_jsonb(r) - 'shop_id') || jsonb_build_object(
               'deposits', coalesce((
                 select jsonb_agg(jsonb_build_object('id', d.id, 'sen', d.sen, 'method', d.method,
                          'method_name', app.payment_name(v_shop, d.method), 'method_kind', app.payment_kind(v_shop, d.method),
                          'status', d.status, 'receipt_no', d.receipt_no, 'taken_at', d.taken_at) order by d.taken_at, d.id)
                 from deposits d where d.shop_id = v_shop and d.reservation_id = r.id), '[]'::jsonb))
             order by r.at, r.id)
      from reservations r
      where r.shop_id = v_shop and (v_outlet is null or r.outlet_id = v_outlet)
        and r.at >= v_from::timestamp at time zone 'Asia/Kuala_Lumpur'
        and r.at < (v_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur'
        and (nullif(p ->> 'status', '') is null or r.status = p ->> 'status')), '[]'::jsonb));
end
$$;

-- {id?, outlet_id, table_id?, name, phone?, clear_phone?, party_size, at, note?}
create function bo_save_reservation(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v_id text := nullif(p ->> 'id', '');
  v_phone text := nullif(p ->> 'phone', '');
  r reservations;
begin
  perform require_owner();
  perform app.assert_bo_permission('reservations');
  perform app.assert_shop_writable(v_shop);
  if v_id is not null then
    select * into r from reservations where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown reservation';
    end if;
    if r.status <> 'booked' then
      raise exception 'rejected: only a booked reservation can be changed';
    end if;
    v_outlet := r.outlet_id;
  else
    v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
  end if;
  if p ->> 'table_id' is not null and not exists (select 1 from dining_tables t where t.shop_id = v_shop
       and t.id = p ->> 'table_id' and t.outlet_id = v_outlet) then
    raise exception 'rejected: unknown table';
  end if;
  if coalesce(btrim(p ->> 'name'), '') = '' or char_length(btrim(p ->> 'name')) > 60 then
    raise exception 'rejected: bad name';
  end if;
  if v_phone is not null and v_phone !~ '^\+60[1-9][0-9]{7,9}$' then
    raise exception 'rejected: bad phone';
  end if;
  if v_id is null then
    v_id := gen_random_uuid()::text;
    insert into reservations (shop_id, id, outlet_id, table_id, name, phone, phone_mask, party_size, at, note, device_id,
                              created_at, created_by)
    values (v_shop, v_id, v_outlet, p ->> 'table_id', btrim(p ->> 'name'), v_phone, app.phone_mask(v_phone),
            (p ->> 'party_size')::integer, (p ->> 'at')::timestamptz, left(coalesce(p ->> 'note', ''), 300), 'BO', now(), 'BO');
    perform app.audit_write(v_shop, 'reservation.create', 'reservation', v_id, null,
      jsonb_build_object('name', p ->> 'name', 'party_size', p -> 'party_size', 'at', p ->> 'at'));
  else
    update reservations set
      table_id = p ->> 'table_id', name = btrim(p ->> 'name'),
      phone = case when coalesce((p ->> 'clear_phone')::boolean, false) then null else coalesce(v_phone, phone) end,
      phone_mask = case when coalesce((p ->> 'clear_phone')::boolean, false) then null
                        else coalesce(app.phone_mask(v_phone), phone_mask) end,
      party_size = (p ->> 'party_size')::integer, at = (p ->> 'at')::timestamptz, note = left(coalesce(p ->> 'note', ''), 300),
      updated_at = now()
    where shop_id = v_shop and id = v_id;
    perform app.audit_write(v_shop, 'reservation.update', 'reservation', v_id,
      jsonb_build_object('name', r.name, 'party_size', r.party_size, 'at', r.at, 'table_id', r.table_id),
      jsonb_build_object('name', p ->> 'name', 'party_size', p -> 'party_size', 'at', p ->> 'at', 'table_id', p ->> 'table_id'));
  end if;
  return jsonb_build_object('status', 'ok', 'id', v_id);
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- {id, action: 'seat'|'no_show'|'cancel'|'settle', settle?: 'refund'|'forfeit', deposit_id?}. A cash deposit is refunded at
-- the counter only, so that the drawer is right.
create function bo_reservation_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_action text := p ->> 'action';
  v_settle text := nullif(p ->> 'settle', '');
  r reservations;
  d deposits;
begin
  perform require_owner();
  perform app.assert_bo_permission('reservations');
  perform app.assert_shop_writable(v_shop);
  select * into r from reservations where shop_id = v_shop and id = p ->> 'id' for update;
  if not found then
    raise exception 'rejected: unknown reservation';
  end if;
  if coalesce(v_action, '') not in ('seat', 'no_show', 'cancel', 'settle') then
    raise exception 'rejected: bad payload';
  end if;
  if v_settle is not null then
    perform app.assert_bo_permission('refund');
    select * into d from deposits where shop_id = v_shop and reservation_id = r.id and id = p ->> 'deposit_id' for update;
    if not found or v_settle not in ('refund', 'forfeit') then
      raise exception 'rejected: unknown deposit';
    end if;
    if d.status <> 'held' then
      raise exception 'rejected: the deposit is already settled';
    end if;
    if v_settle = 'refund' and app.payment_kind(v_shop, d.method) = 'cash' then
      raise exception 'rejected: refund a cash deposit at the counter';
    end if;
  elsif v_action = 'settle' then
    raise exception 'rejected: bad payload';
  elsif v_action in ('no_show', 'cancel') and exists (select 1 from deposits x where x.shop_id = v_shop
          and x.reservation_id = r.id and x.status = 'held') then
    raise exception 'rejected: refund or forfeit its deposit';
  end if;
  if v_action <> 'settle'
     and not app.reservation_move(v_shop, r.id,
           case v_action when 'seat' then 'seated' when 'no_show' then 'no_show' else 'cancelled' end, 'BO', now()) then
    raise exception 'rejected: the reservation changed';
  end if;
  if v_settle is not null then
    perform app.deposit_settle(v_shop, r.id, d.id, v_settle, null, 'BO', null, 'BO', now());
  end if;
  return jsonb_build_object('status', 'ok');
end
$$;

-- {sitting_minutes, deposit_party_size|null, default_deposit_sen}
create function bo_save_reservation_settings(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  old reservation_settings;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  select * into old from reservation_settings where shop_id = v_shop;
  insert into reservation_settings (shop_id, sitting_minutes, deposit_party_size, default_deposit_sen)
  values (v_shop, (p ->> 'sitting_minutes')::integer, (p ->> 'deposit_party_size')::integer,
          coalesce((p ->> 'default_deposit_sen')::integer, 0))
  on conflict (shop_id) do update set sitting_minutes = excluded.sitting_minutes,
    deposit_party_size = excluded.deposit_party_size, default_deposit_sen = excluded.default_deposit_sen;
  perform app.audit_write(v_shop, 'reservation.settings', 'reservation_settings', 'reservations',
    to_jsonb(old) - 'shop_id', p);
  return jsonb_build_object('status', 'ok');
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

select app.patch_function_text('public.bo_set_outlet_active(uuid,boolean)'::regprocedure,
$f$    if exists (select 1 from preorders po $f$,
$f$    if exists (select 1 from deposits dp where dp.shop_id = v_shop and dp.outlet_id = p_outlet and dp.status = 'held') then
      raise exception 'rejected: it holds a reservation deposit';
    end if;
    if exists (select 1 from preorders po $f$);

revoke all on function app.sales_deposit_defaults(), app.deposit_review_flags(uuid, jsonb), app.sales_deposit(),
  app.reservation_move(uuid, text, text, text, timestamptz),
  app.deposit_settle(uuid, text, text, text, text, text, text, text, timestamptz), app.reservations_pending(uuid, uuid)
  from public, anon, authenticated;
revoke all on function sync_push_reservation(jsonb), reservation_phone(jsonb), bo_reservations(jsonb), bo_save_reservation(jsonb),
  bo_reservation_action(jsonb), bo_save_reservation_settings(jsonb) from public, anon, authenticated;
grant execute on function sync_push_reservation(jsonb), reservation_phone(jsonb), bo_reservations(jsonb),
  bo_save_reservation(jsonb), bo_reservation_action(jsonb), bo_save_reservation_settings(jsonb) to authenticated;

select app.apply_permission_gates();
