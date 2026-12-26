-- Custom payment types per shop, replacing a fixed four (cash, duitnow, tng, card).
--
-- payment_types(shop_id, id) name, kind, opens_drawer, needs_reference, active, sort_order. A sale's payment_method and a
-- refund's method are the id of one of the shop's payment types (every shop gets 'cash', 'duitnow', 'tng', 'card' and
-- 'credit' as rows with those ids). The kind says how money behaves: 'cash' rounds to 5 sen and takes
-- tendered/change; every other kind is exact. 'store_credit' is members' store credit.
--
-- A payment type is deactivated, never deleted (old sales name it), and its kind never changes (old reports and the rounding
-- rule depend on it). One active type always remains. Reports show the type's name; the ids stay as the stable keys.

create table payment_types (
  shop_id uuid not null references shops (id) on delete cascade,
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,40}$'),
  name text not null check (btrim(name) <> '' and char_length(name) <= 30),
  kind text not null check (kind in ('cash', 'card', 'ewallet', 'bank_transfer', 'other', 'store_credit')),
  opens_drawer boolean not null default false,
  needs_reference boolean not null default false,
  active boolean not null default true,
  sort_order integer not null default 0 check (sort_order between 0 and 100000),
  updated_at timestamptz not null default now(),
  primary key (shop_id, id)
);
-- One name per shop (ignoring case and spacing), so a report line is unambiguous.
create unique index payment_types_name_idx on payment_types (shop_id, lower(btrim(name)));

alter table payment_types enable row level security;
create policy shop_isolation on payment_types for all to authenticated
  using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))
  with check (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
-- Tables made after core get the platform's default grants; take them back, then give the owner what the policy allows.
revoke all on payment_types from anon, authenticated;
grant select, insert, update on payment_types to authenticated;

create trigger aa_stamp_shop before insert or update on payment_types
  for each row execute function app.stamp_shop();
create trigger ab_assert_writable before insert or update or delete on payment_types
  for each row execute function app.writable_trigger();
create trigger payment_types_log_change after insert or update or delete on payment_types
  for each row execute function log_change();

-- Rules that hold however the row is written (back office, a function, a migration).
create function app.guard_payment_type() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    -- Deleting a whole shop cascades here; nothing else may delete a payment type.
    if exists (select 1 from shops where id = old.shop_id) then
      raise exception 'rejected: a payment type is turned off, never deleted';
    end if;
    return old;
  end if;
  if new.kind is distinct from old.kind then
    raise exception 'rejected: a payment type''s kind cannot change';
  end if;
  if old.active and not new.active
     and not exists (select 1 from payment_types p where p.shop_id = new.shop_id and p.id <> new.id and p.active and p.kind <> 'store_credit') then
    raise exception 'rejected: at least one payment type must stay active';
  end if;
  return new;
end
$$;
create trigger ac_guard_payment_type before update or delete on payment_types
  for each row execute function app.guard_payment_type();

-- The kind and the name of a payment id as the shop knows it, falling back to the four original ids for a shop or a row
-- this migration has not seeded (never expected, but a report must not fail on it).
create function app.payment_kind(p_shop uuid, p_id text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select t.kind from payment_types t where t.shop_id = p_shop and t.id = p_id),
    case p_id when 'cash' then 'cash' when 'card' then 'card' when 'duitnow' then 'ewallet' when 'tng' then 'ewallet' when 'credit' then 'store_credit' end)
$$;
create function app.payment_name(p_shop uuid, p_id text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    (select t.name from payment_types t where t.shop_id = p_shop and t.id = p_id),
    case p_id when 'cash' then 'Cash' when 'card' then 'Card' when 'duitnow' then 'DuitNow' when 'tng' then 'Touch ''n Go' when 'credit' then 'Store credit' end,
    p_id)
$$;

-- The four original types and the members' store credit, for a shop.
create function app.seed_payment_types(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  insert into payment_types (shop_id, id, name, kind, opens_drawer, needs_reference, active, sort_order)
  values (p_shop, 'cash', 'Cash', 'cash', true, false, true, 10),
         (p_shop, 'duitnow', 'DuitNow', 'ewallet', false, false, true, 20),
         (p_shop, 'tng', 'Touch ''n Go', 'ewallet', false, false, true, 30),
         (p_shop, 'card', 'Card', 'card', false, false, true, 40),
         -- Members' store credit: never listed to the cashier, offered when a member can cover the sale.
         (p_shop, 'credit', 'Store credit', 'store_credit', false, false, true, 90)
  on conflict (shop_id, id) do nothing;
end
$$;

-- A shop created outside create_shop (the service role, a migration, a test harness) is seeded here. create_shop runs as a
-- signed-in user, where the stamp trigger needs the new shop to be the active one first: it seeds itself (patched below).
create function app.seed_payment_types_trigger() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is null then
    perform app.seed_payment_types(new.id);
  end if;
  return null;
end
$$;
create trigger shops_seed_payment_types after insert on shops
  for each row execute function app.seed_payment_types_trigger();

-- Every existing shop.
insert into payment_types (shop_id, id, name, kind, opens_drawer, needs_reference, active, sort_order)
select s.id, v.id, v.name, v.kind, v.opens_drawer, false, true, v.sort_order
from shops s
cross join (values ('cash', 'Cash', 'cash', true, 10), ('duitnow', 'DuitNow', 'ewallet', false, 20),
                   ('tng', 'Touch ''n Go', 'ewallet', false, 30), ('card', 'Card', 'card', false, 40),
                   ('credit', 'Store credit', 'store_credit', false, 90))
  v(id, name, kind, opens_drawer, sort_order)
on conflict (shop_id, id) do nothing;

revoke all on function app.guard_payment_type(), app.payment_kind(uuid, text), app.payment_name(uuid, text),
  app.seed_payment_types(uuid), app.seed_payment_types_trigger() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- A sale and a refund name one of the shop's payment types (it may be switched off by now: an offline sale is still valid).
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select c.conrelid::regclass as tbl, c.conname
    from pg_constraint c
    where c.contype = 'c' and c.conrelid in ('sales'::regclass, 'refunds'::regclass, 'settings'::regclass)
      and pg_get_constraintdef(c.oid) like '%duitnow%'
  loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end
$$;

create function app.check_payment_method() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_method text := to_jsonb(new) ->> case tg_table_name when 'sales' then 'payment_method' else 'method' end;
begin
  if not exists (select 1 from payment_types t where t.shop_id = new.shop_id and t.id = v_method) then
    raise exception 'rejected: bad payment method';
  end if;
  return new;
end
$$;
revoke all on function app.check_payment_method() from public, anon, authenticated;
create trigger ac_check_payment_method before insert on sales for each row execute function app.check_payment_method();
create trigger ac_check_payment_method before insert on refunds for each row execute function app.check_payment_method();

-- ---------------------------------------------------------------------------
-- Patch the live functions: replace exactly one occurrence of `old` or abort the migration.
-- ---------------------------------------------------------------------------
create or replace function pg_temp.patch_function(p_sig regprocedure, p_old text, p_new text) returns void
language plpgsql
as $$
declare
  v_def text := replace(pg_get_functiondef(p_sig), chr(13), '');
  v_hits integer := (length(v_def) - length(replace(v_def, p_old, ''))) / greatest(length(p_old), 1);
begin
  if v_hits <> 1 then
    raise exception 'patch_function(%): expected exactly one match for %, found %', p_sig, left(p_old, 60), v_hits;
  end if;
  execute replace(v_def, p_old, p_new);
end
$$;

-- create_shop seeds the shop's types once it has made the shop the caller's active one.
select pg_temp.patch_function('create_shop(text)'::regprocedure,
$old$  insert into report_settings (shop_id, id) values (v_id, 'report');$old$,
$new$  insert into report_settings (shop_id, id) values (v_id, 'report');
  perform app.seed_payment_types(v_id);$new$);

-- Cash rounding and tendered/change apply to a cash-kind payment type.
select pg_temp.patch_function('check_sale_totals(jsonb,jsonb)'::regprocedure,
$old$  if s->>'payment_method' = 'cash' then$old$,
$new$  if app.payment_kind(app.active_shop_id(), s->>'payment_method') = 'cash' then$new$);

-- sync_pull sends the payment types to the tablets.
select pg_temp.patch_function('sync_pull(bigint,integer)'::regprocedure,
$old$'members', 'member_tiers', 'loyalty_settings') then$old$,
$new$'members', 'member_tiers', 'loyalty_settings', 'payment_types') then$new$);
-- A payment type's key is (shop_id, id): the pull already filters both.

-- Refunds go back by the sale's own method or in cash (any cash-kind type); cash-kind refunds round.
select pg_temp.patch_function('sync_push_refund(jsonb)'::regprocedure,
$old$  if r->>'method' is distinct from v_sale.payment_method and r->>'method' is distinct from 'cash'$old$,
$new$  if r->>'method' is distinct from v_sale.payment_method
     and app.payment_kind(v_sale.shop_id, r->>'method') is distinct from 'cash'$new$);
select pg_temp.patch_function('sync_push_refund(jsonb)'::regprocedure,
$old$  if r->>'method' = 'cash' then$old$,
$new$  if app.payment_kind(v_sale.shop_id, r->>'method') = 'cash' then$new$);
select pg_temp.patch_function('sync_push_refund(jsonb)'::regprocedure,
$old$       and not (v_empties and v_sale.payment_method = 'cash'$old$,
$new$       and not (v_empties and app.payment_kind(v_sale.shop_id, v_sale.payment_method) = 'cash'$new$);

select pg_temp.patch_function('bo_cancel_preorder(jsonb)'::regprocedure,
$old$                       or v_method not in ('cash', 'duitnow', 'tng', 'card')) then$old$,
$new$                       or not exists (select 1 from payment_types pt where pt.shop_id = v_shop and pt.id = v_method)) then$new$);
select pg_temp.patch_function('bo_cancel_preorder(jsonb)'::regprocedure,
$old$  if v_method <> 'cash' and v_method <> v_sale.payment_method then$old$,
$new$  if app.payment_kind(v_shop, v_method) is distinct from 'cash' and v_method <> v_sale.payment_method then$new$);
select pg_temp.patch_function('bo_cancel_preorder(jsonb)'::regprocedure,
$old$  if v_method = 'cash' then
    if v_sale.payment_method = 'cash' then$old$,
$new$  if app.payment_kind(v_shop, v_method) = 'cash' then
    if app.payment_kind(v_shop, v_sale.payment_method) = 'cash' then$new$);

-- Reports: one entry per payment type of the shop (plus any id an old sale used, store credit included once it was used), keyed by id.
select pg_temp.patch_function('sales_summary_core(uuid,date,date)'::regprocedure,
$old$            from (values ('cash'), ('duitnow'), ('tng'), ('card')) k(m)$old$,
$new$            from (select t.id as m from payment_types t where t.shop_id = p_shop and t.kind <> 'store_credit'
                  union select m from sm union select m from rm) k(m)$new$);

select pg_temp.patch_function('report_snapshot(uuid,date,timestamptz)'::regprocedure,
$old$      'byMethod', jsonb_build_object('cash', v_zero, 'duitnow', v_zero, 'tng', v_zero, 'card', v_zero)$old$,
$new$      'byMethod', coalesce((select jsonb_object_agg(t.id, v_zero) from payment_types t where t.shop_id = p_shop and t.kind <> 'store_credit'), '{}'::jsonb)$new$);
select pg_temp.patch_function('report_snapshot(uuid,date,timestamptz)'::regprocedure,
$old$    'summary', v_summary,$old$,
$new$    'summary', v_summary,
    -- The names the report prints for each method id.
    'paymentTypes', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'kind', t.kind) order by t.sort_order, t.id)
      from payment_types t where t.shop_id = p_shop), '[]'::jsonb),$new$);
select pg_temp.patch_function('report_snapshot(uuid,date,timestamptz)'::regprocedure,
$old$                   'method', s.payment_method, 'subtotalSen', s.subtotal_sen,$old$,
$new$                   'method', s.payment_method, 'methodName', app.payment_name(p_shop, s.payment_method),
                   'subtotalSen', s.subtotal_sen,$new$);
select pg_temp.patch_function('report_snapshot(uuid,date,timestamptz)'::regprocedure,
$old$                   'method', r.method, 'subtotalSen', -r.total_before_rounding_sen, 'discountSen', 0,$old$,
$new$                   'method', r.method, 'methodName', app.payment_name(p_shop, r.method),
                   'subtotalSen', -r.total_before_rounding_sen, 'discountSen', 0,$new$);

select pg_temp.patch_function('bo_dashboard(date,date,text,text)'::regprocedure,
$old$jsonb_build_object('method', m) || j order by m) from b where gm = 0 and m is not null$old$,
$new$jsonb_build_object('method', m, 'name', app.payment_name(v_shop, m)) || j order by m) from b where gm = 0 and m is not null$new$);
