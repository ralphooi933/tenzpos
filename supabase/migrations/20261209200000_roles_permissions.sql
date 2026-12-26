-- Per-shop roles and permissions.
--
-- A role is a name plus a set of permissions from one fixed catalogue (permission_catalogue; src/domain/permissions.ts
-- is the TypeScript copy and tests/server/roles-permissions.test.ts keeps the two equal). Each counter staff member has a
-- role (staff.role_id); a back-office manager may have one as an override (shop_members.role_id, null = every
-- back-office permission as before). An owner (the shop owner, or a staff row with role 'owner') always has everything.
-- Every shop gets three default roles (Cashier, Supervisor, Manager), made by create_shop.
--
-- The server is the authority: 20261209200200 adds the checks to the sync actions and back-office RPCs.

-- ---------------------------------------------------------------------------
-- A tool for later migrations: add a line to an existing function without copying its body (several migrations change
-- the same functions, so a second copy of one would undo the others' edits). It reads the function's current definition, inserts
-- p_replace in place of the first (or last) p_find, and redefines it. It fails loudly when p_find is missing, and does
-- nothing when p_replace is already there (so re-running is harmless). Nobody but the migration role can call it.
-- app.apply_permission_gates() (20261209200200) re-applies every permission gate, for a migration that redefines a gated function.
-- ---------------------------------------------------------------------------
create function app.patch_function_text(p_sig regprocedure, p_find_in text, p_replace_in text, p_last boolean default false) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_def text := pg_get_functiondef(p_sig);
  v_pos integer;
  p_find text := p_find_in;
  p_replace text := p_replace_in;
begin
  -- A file checked out with Windows line endings keeps them in the stored function text.
  if strpos(v_def, E'\r\n') > 0 then
    p_find := replace(p_find, E'\n', E'\r\n');
    p_replace := replace(p_replace, E'\n', E'\r\n');
  end if;
  if strpos(v_def, p_replace) > 0 then
    return;
  end if;
  if p_last then
    v_pos := case when strpos(reverse(v_def), reverse(p_find)) = 0 then 0
                  else length(v_def) - strpos(reverse(v_def), reverse(p_find)) - length(p_find) + 2 end;
  else
    v_pos := strpos(v_def, p_find);
  end if;
  if v_pos = 0 then
    raise exception 'patch_function_text: "%" not found in %', left(p_find, 60), p_sig;
  end if;
  execute left(v_def, v_pos - 1) || p_replace || substr(v_def, v_pos + length(p_find));
end
$$;
revoke all on function app.patch_function_text(regprocedure, text, text, boolean) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The permission catalogue (global, not per shop)
-- ---------------------------------------------------------------------------
-- A view over a fixed list (not a table, so nothing can edit or empty it).
create view permission_catalogue as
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
  ('catalog', 'backoffice', 'Catalog'),
  ('promotions', 'backoffice', 'Promotions'),
  ('stock', 'backoffice', 'Stock'),
  ('reports', 'backoffice', 'Reports'),
  ('staff', 'backoffice', 'Staff and roles'),
  ('settings', 'backoffice', 'Settings')
) as v (key, scope, label);
revoke all on permission_catalogue from public, anon, authenticated;
grant select on permission_catalogue to authenticated;

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------
create table shop_roles (
  id text primary key,
  shop_id uuid not null references shops (id) on delete cascade,
  name text not null check (btrim(name) <> '' and char_length(name) <= 40),
  permissions text[] not null default '{}',
  -- The largest manual discount (percent of the sale or line) this role may give or approve.
  max_discount_pct integer not null default 0 check (max_discount_pct between 0 and 100),
  -- Set on the three default roles made for every shop (they can be edited but not deleted).
  preset text null check (preset in ('cashier', 'supervisor', 'manager')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shop_id, id)
);
create unique index shop_roles_shop_name_key on shop_roles (shop_id, lower(btrim(name)));
create unique index shop_roles_shop_preset_key on shop_roles (shop_id, preset) where preset is not null;
create index shop_roles_shop_id_idx on shop_roles (shop_id);

alter table staff add column role_id text null;
alter table staff add constraint staff_role_id_fkey foreign key (shop_id, role_id) references shop_roles (shop_id, id);
alter table shop_members add column role_id text null;
alter table shop_members add constraint shop_members_role_id_fkey foreign key (shop_id, role_id) references shop_roles (shop_id, id);

-- ---------------------------------------------------------------------------
-- Who may do what. All security definer, fixed search_path, nothing granted to API roles (called by other definer
-- functions and by triggers only).
-- ---------------------------------------------------------------------------
-- The caller's permissions as an array, or null for "everything" (an owner, a manager with no override, a call with no JWT).
create function app.caller_permissions() returns text[]
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_shop uuid;
  m shop_members;
begin
  if v_uid is null then
    return null;
  end if;
  -- A bound tablet reaches the shop only through the sync functions, which check the staff member's own permissions.
  if app.device_shop_id() is not null then
    return null;
  end if;
  v_shop := app.active_shop_id();
  select * into m from shop_members where shop_id = v_shop and user_id = v_uid;
  if not found then
    return '{}'::text[];
  end if;
  if m.role = 'owner' or (m.role = 'manager' and m.role_id is null) then
    return null;
  end if;
  if m.role = 'manager' then
    return coalesce((select r.permissions from shop_roles r where r.shop_id = m.shop_id and r.id = m.role_id), '{}'::text[]);
  end if;
  return '{}'::text[];
end
$$;

create function app.has_bo_permission(p_perm text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(p_perm = any (app.caller_permissions()), true)
$$;

create function app.assert_bo_permission(p_perm text) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not app.has_bo_permission(p_perm) then
    raise exception 'rejected: no permission (%)', p_perm;
  end if;
end
$$;

-- Can this staff member of the active shop do p_perm? The shop owner's staff row (role 'owner') always can. A role-less
-- staff row can do nothing. p_discount_pct, when given, also needs the role's discount cap to reach it.
create function app.staff_can(p_staff text, p_perm text, p_discount_pct numeric default null) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((
    select s.active and (
      s.role = 'owner'
      or (r.id is not null and p_perm = any (r.permissions)
          and (p_discount_pct is null or p_discount_pct <= r.max_discount_pct)))
    from staff s left join shop_roles r on r.shop_id = s.shop_id and r.id = s.role_id
    where s.shop_id = app.active_shop_id() and s.id = p_staff), false)
$$;

-- Is this staff id a row of the active shop (so a permission check on it means something)?
create function app.staff_known(p_staff text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from staff where shop_id = app.active_shop_id() and id = p_staff)
$$;

-- A back-office write trigger: the caller must hold the permission named in the trigger's argument.
create function app.bo_permission_trigger() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.assert_bo_permission(tg_argv[0]);
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end
$$;

-- Back-office tables and the permission a manager needs to write them (an owner, or a manager with no role override,
-- has them all). Tablets are not affected: they write through the sync functions.
do $$
declare
  r record;
begin
  for r in select * from (values
    ('categories', 'catalog'), ('items', 'catalog'), ('variants', 'catalog'), ('item_addons', 'catalog'),
    ('promotions', 'promotions'), ('campaigns', 'promotions'), ('vouchers', 'promotions'),
    ('settings', 'settings'), ('report_settings', 'settings'),
    ('staff', 'staff'), ('shop_roles', 'staff'),
    ('stock_movements', 'stock')
  ) as x(t, perm)
  loop
    execute format('create trigger ac_bo_permission before insert or update %s on %I for each row execute function app.bo_permission_trigger(%L)',
                   case when r.t = 'stock_movements' then '' else 'or delete' end, r.t, r.perm);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- shop_roles: validation, tenancy, sync, RLS
-- ---------------------------------------------------------------------------
create function app.shop_roles_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
begin
  if tg_op = 'DELETE' then
    if old.preset is not null then
      raise exception 'rejected: the default roles cannot be deleted';
    end if;
    if exists (select 1 from staff where shop_id = old.shop_id and role_id = old.id)
       or exists (select 1 from shop_members where shop_id = old.shop_id and role_id = old.id) then
      raise exception 'rejected: role in use';
    end if;
    return old;
  end if;
  new.name := btrim(new.name);
  -- Only catalogue permissions, each once, in catalogue order.
  if exists (select 1 from unnest(new.permissions) p where p not in (select key from permission_catalogue)) then
    raise exception 'rejected: unknown permission';
  end if;
  new.permissions := coalesce((select array_agg(c.key order by c.scope, c.key) from permission_catalogue c where c.key = any (new.permissions)), '{}'::text[]);
  new.updated_at := now();
  -- Inside a server function (current_user is not an API role) the default roles are being made: no more checks.
  if tg_op = 'INSERT' and new.preset is not null then
    if current_user in ('authenticated', 'anon', 'authenticator') then
      raise exception 'rejected: default roles are made by the server';
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' and old.preset is distinct from new.preset then
    raise exception 'rejected: a role keeps its default marker';
  end if;
  return new;
end
$$;
-- A manager with a limited role cannot make a role stronger than their own (no escalation). Security definer, because it
-- reads the caller's membership; the other guard above must stay a plain trigger (it tells a direct API write from the server's
-- own seeding by current_user).
create function app.shop_roles_escalation() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_caller text[];
  v_caller_cap integer;
  m shop_members;
begin
  if tg_op = 'DELETE' or (tg_op = 'INSERT' and new.preset is not null) then
    return coalesce(new, old);
  end if;
  v_caller := app.caller_permissions();
  if v_caller is not null then
    if exists (select 1 from unnest(new.permissions) p where p <> all (v_caller)) then
      raise exception 'rejected: cannot grant a permission you do not have';
    end if;
    select * into m from shop_members where shop_id = new.shop_id and user_id = auth.uid();
    select r.max_discount_pct into v_caller_cap from shop_roles r where r.shop_id = m.shop_id and r.id = m.role_id;
    if new.max_discount_pct > coalesce(v_caller_cap, 0) then
      raise exception 'rejected: cannot grant a bigger discount than your own';
    end if;
  end if;
  return new;
end
$$;
create trigger aa_stamp_shop before insert or update on shop_roles for each row execute function app.stamp_shop();
create trigger ab_assert_writable before insert or update or delete on shop_roles for each row execute function app.writable_trigger();
create trigger ad_shop_roles_guard before insert or update or delete on shop_roles for each row execute function app.shop_roles_guard();
create trigger ae_shop_roles_escalation before insert or update on shop_roles for each row execute function app.shop_roles_escalation();
create trigger shop_roles_log_change after insert or update or delete on shop_roles for each row execute function log_change();

alter table shop_roles enable row level security;
create policy shop_isolation on shop_roles for all to authenticated
  using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))
  with check (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
revoke all on shop_roles from public, anon, authenticated;
grant select, insert, update, delete on shop_roles to authenticated;

-- A new counter staff member with no role gets the shop's Cashier role; an owner row needs none.
create function app.staff_default_role() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.role = 'staff' and new.role_id is null then
    perform app.seed_default_roles(new.shop_id);
    select id into new.role_id from shop_roles where shop_id = new.shop_id and preset = 'cashier';
  end if;
  return new;
end
$$;

-- ---------------------------------------------------------------------------
-- The three default roles (kept equal to DEFAULT_ROLES in src/domain/permissions.ts by a test)
-- ---------------------------------------------------------------------------
create function app.seed_default_roles(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_all_counter text[] := array(select key from permission_catalogue where scope = 'counter');
  v_all text[] := array(select key from permission_catalogue);
begin
  insert into shop_roles (id, shop_id, name, permissions, max_discount_pct, preset) values
    (gen_random_uuid()::text, p_shop, 'Cashier',
     array['sell', 'void_line', 'cash_in_out', 'close_shift', 'reprint_receipt'], 0, 'cashier'),
    (gen_random_uuid()::text, p_shop, 'Supervisor',
     array['sell', 'manual_discount', 'void_line', 'refund', 'open_drawer', 'cash_in_out', 'close_shift', 'reprint_receipt',
           'stock_in', 'markdown_wastage', 'view_reports_tablet', 'edit_preorders'], 20, 'supervisor'),
    (gen_random_uuid()::text, p_shop, 'Manager', v_all, 100, 'manager')
  on conflict (shop_id, preset) where preset is not null do nothing;
end
$$;

create trigger ac_staff_default_role before insert on staff for each row execute function app.staff_default_role();
-- (named ac_ after aa_stamp_shop, which sets the shop first; the roles' own stamp trigger accepts it: the staff row's shop
-- is the caller's active shop.)

-- Existing shops: seed the roles, then give each active or archived counter staff member the Cashier role.
-- (A shop made by a plain insert, as the test harness does, gets them from this trigger.)
create function app.shops_seed_roles() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is null then
    perform app.seed_default_roles(new.id);
  end if;
  return new;
end
$$;

do $$
declare
  s record;
begin
  for s in select id from shops loop
    perform app.seed_default_roles(s.id);
  end loop;
  update staff st set role_id = r.id
    from shop_roles r where r.shop_id = st.shop_id and r.preset = 'cashier' and st.role = 'staff' and st.role_id is null;
end
$$;

create trigger shops_seed_roles after insert on shops for each row execute function app.shops_seed_roles();

-- create_shop seeds the roles after the caller's active shop is set (so the roles' stamp trigger agrees).
do $$
begin
  perform app.patch_function_text('public.create_shop(text)'::regprocedure, E'  return v_id;', E'  perform app.seed_default_roles(v_id);\n  return v_id;');
end
$$;
