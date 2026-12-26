-- Roles, approvals and audit log: hardening.
--
-- 1. Approval proof. A tablet can no longer name any qualifying manager as approver: the manager's PIN-derived key signs the
--    action (HMAC-SHA256 over action id, kind, amount, approver and time) and the server checks it against a key it holds
--    for that staff member (staff_approval_keys, service-only). The key is derived from the PIN with PBKDF2 and a per-staff
--    salt, so a tablet that only has the (slow, salted) PIN hash cannot forge it without guessing the PIN. The proof is made
--    offline and checked when the action syncs. The PIN is never sent: a key derived from it signs instead (Postgres has no
--    X25519 or RSA-OAEP, and pgcrypto only does OpenPGP, so a sealed box is not an option).
--    A sale that already happened with a failed proof is kept and flagged (audit row + owner alert); every other action with a
--    missing or invalid proof is rejected.
-- 2. sync_push_audit: the actor device is derived server-side, the staff id must be an active staff member of the shop, the
--    identity is recorded as a claim (the server cannot see who is signed in on a tablet), and an approver needs a valid proof.
-- 3. Role assignment goes through bo_set_staff_role / bo_set_member_role (no direct writes to role_id), with no escalation.
-- 4. Devices hold no back-office permissions.
-- 5. Audit hygiene: validated actor and approver, per-entity field allowlists, PII redaction.
-- 6. Retention: audit_purge_all() runs daily (pg_cron when present) and records every run.
-- 7. The function patches are asserted after they are applied.
-- 8. Least-privilege reads of staff, roles, settings, promotions and stock for managers without the permission.

-- ---------------------------------------------------------------------------
-- Keys and HMAC
-- ---------------------------------------------------------------------------
create table staff_approval_keys (
  shop_id uuid not null,
  staff_id text not null,
  key bytea not null,
  updated_at timestamptz not null default now(),
  primary key (shop_id, staff_id),
  -- (deferred: the key is written by the staff row's own BEFORE trigger, before the row exists)
  foreign key (shop_id, staff_id) references staff (shop_id, id) on delete cascade deferrable initially deferred
);
alter table staff_approval_keys enable row level security;
alter table staff_approval_keys force row level security;
revoke all on staff_approval_keys from public, anon, authenticated, service_role;
do $$
begin
  execute format('create policy owner_functions_only on staff_approval_keys for all to %I using (true) with check (true)', current_user);
end
$$;

create function app.hmac_sha256(p_key bytea, p_msg bytea) returns bytea
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  k bytea := p_key;
  ipad bytea;
  opad bytea;
  i integer;
begin
  if length(k) > 64 then
    k := sha256(k);
  end if;
  k := k || decode(repeat('00', 64 - length(k)), 'hex');
  ipad := k;
  opad := k;
  for i in 0..63 loop
    ipad := set_byte(ipad, i, get_byte(k, i) # 54);
    opad := set_byte(opad, i, get_byte(k, i) # 92);
  end loop;
  return sha256(opad || sha256(ipad || p_msg));
end
$$;

-- A PIN change that carries a new key (the client derives it from the PIN) replaces the stored one; a change without one
-- removes it (the old key no longer matches the PIN). The key is stripped from the row, so a tablet never pulls it.
create function app.staff_proof_key() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.pin is not null and jsonb_typeof(new.pin) = 'object' and new.pin ? 'proofKeyB64' then
    insert into staff_approval_keys (shop_id, staff_id, key)
    values (new.shop_id, new.id, decode(new.pin ->> 'proofKeyB64', 'base64'))
    on conflict (shop_id, staff_id) do update set key = excluded.key, updated_at = now();
    new.pin := new.pin - 'proofKeyB64';
  elsif tg_op = 'UPDATE' and new.pin is distinct from old.pin then
    delete from staff_approval_keys where shop_id = old.shop_id and staff_id = old.id;
  end if;
  return new;
end
$$;
create trigger af_staff_proof_key before insert or update on staff for each row execute function app.staff_proof_key();

-- The amount an approval covers, per action kind (the tablet computes the same numbers: src/counter/sync/approval.ts).
create function app.int_or_zero(j jsonb) returns bigint
language sql immutable set search_path = pg_catalog
as $$
  select case when jsonb_typeof(j) = 'number' and j::text ~ '^-?[0-9]{1,15}$' then (j #>> '{}')::bigint else 0 end
$$;

create function app.approval_amount(p jsonb, p_kind text) returns bigint
language sql immutable set search_path = pg_catalog, public
as $$
  select case p_kind
    when 'sale' then app.int_or_zero(p -> 'sale' -> 'manual_discount_sen')
    when 'refund' then app.int_or_zero(p -> 'refund' -> 'total_sen')
    when 'cash' then app.int_or_zero(p -> 'movement' -> 'sen')
    when 'stock' then (select coalesce(sum(abs(app.int_or_zero(m -> 'qty'))), 0)::bigint
                         from jsonb_array_elements(case when jsonb_typeof(p -> 'movements') = 'array' then p -> 'movements' else '[]'::jsonb end) m)
    when 'shift' then app.int_or_zero(p -> 'shift' -> 'counted_cash_sen')
    when 'catalog_item' then app.int_or_zero(p -> 'variant' -> 'price_sen')
    else 0
  end
$$;

-- Does the action carry a valid proof that p_approver entered their PIN for exactly this action? Never raises.
create function app.verify_approval(p jsonb, p_kind text, p_approver text) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_proof jsonb := p -> 'approval_proof';
  v_key bytea;
  v_ts bigint;
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_bind text;
  v_mac text;
begin
  if p_approver is null or jsonb_typeof(v_proof) is distinct from 'object'
     or v_proof ->> 'approver_id' is distinct from p_approver
     or jsonb_typeof(v_proof -> 'ts') is distinct from 'number'
     or jsonb_typeof(v_proof -> 'mac') is distinct from 'string'
     or jsonb_typeof(p -> 'action_id') is distinct from 'string' then
    return false;
  end if;
  v_ts := (v_proof ->> 'ts')::numeric::bigint;
  -- Made offline and synced later: not from the future, and not older than two weeks.
  if v_ts > v_now + 600000 or v_ts < v_now - 14 * 86400000 then
    return false;
  end if;
  select k.key into v_key
    from staff_approval_keys k join staff s on s.shop_id = k.shop_id and s.id = k.staff_id
   where k.shop_id = app.active_shop_id() and k.staff_id = p_approver and s.active;
  if v_key is null then
    return false;
  end if;
  v_bind := 'tz1|' || p_kind || '|' || (p ->> 'action_id') || '|' || app.approval_amount(p, p_kind) || '|' || p_approver || '|' || v_ts;
  v_mac := encode(app.hmac_sha256(v_key, convert_to(v_bind, 'UTF8')), 'hex');
  return v_mac = lower(v_proof ->> 'mac');
exception when others then
  return false;
end
$$;

-- ---------------------------------------------------------------------------
-- Devices hold no back-office permissions; the BO write triggers skip them (they write only through the sync functions,
-- and row security gives them no direct write access at all: tests/server/roles-permissions.test.ts).
-- ---------------------------------------------------------------------------
create or replace function app.caller_permissions() returns text[]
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
  if app.device_shop_id() is not null then
    return '{}'::text[];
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

create or replace function app.bo_permission_trigger() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- A tablet reaches these tables only inside the sync functions (which check the staff member's permissions themselves).
  if app.device_shop_id() is null then
    perform app.assert_bo_permission(tg_argv[0]);
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end
$$;

-- ---------------------------------------------------------------------------
-- Role assignment: only through the RPCs
-- ---------------------------------------------------------------------------
create function app.staff_role_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is null or app.device_shop_id() is not null or current_setting('app.role_assign', true) = 'on' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.role_id is not null and not exists (select 1 from shop_roles r where r.shop_id = new.shop_id and r.id = new.role_id and r.preset = 'cashier') then
      raise exception 'rejected: assign roles with bo_set_staff_role';
    end if;
  elsif new.role_id is distinct from old.role_id then
    raise exception 'rejected: assign roles with bo_set_staff_role';
  end if;
  return new;
end
$$;
create trigger ag_staff_role_guard before insert or update on staff for each row execute function app.staff_role_guard();

create function app.shop_members_role_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is not null and current_setting('app.role_assign', true) is distinct from 'on' and new.role_id is distinct from old.role_id then
    raise exception 'rejected: assign roles with bo_set_member_role';
  end if;
  return new;
end
$$;
create trigger ag_members_role_guard before update on shop_members for each row execute function app.shop_members_role_guard();

-- May the caller hand out this role? An owner (or a manager with no override) may. Anyone else only a role whose
-- permissions and discount cap the caller holds.
create function app.assert_can_assign(p_shop uuid, p_role_id text) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_caller text[] := app.caller_permissions();
  v_cap integer;
  v_role shop_roles;
begin
  select * into v_role from shop_roles where shop_id = p_shop and id = p_role_id;
  if not found then
    raise exception 'rejected: unknown role';
  end if;
  if v_caller is null then
    return;
  end if;
  if exists (select 1 from unnest(v_role.permissions) x where x <> all (v_caller)) then
    raise exception 'rejected: cannot grant a permission you do not have';
  end if;
  select r.max_discount_pct into v_cap
    from shop_members m join shop_roles r on r.shop_id = m.shop_id and r.id = m.role_id
   where m.shop_id = p_shop and m.user_id = auth.uid();
  if v_role.max_discount_pct > coalesce(v_cap, 0) then
    raise exception 'rejected: cannot grant a bigger discount than your own';
  end if;
end
$$;

create function bo_set_staff_role(p_staff text, p_role_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_caller text;
  s staff;
begin
  perform require_owner();
  select role into v_caller from shop_members where shop_id = v_shop and user_id = auth.uid();
  if v_caller is null or v_caller not in ('owner', 'manager') then
    raise exception 'rejected: not owner';
  end if;
  perform app.assert_bo_permission('staff');
  select * into s from staff where shop_id = v_shop and id = p_staff;
  if not found then
    raise exception 'rejected: unknown staff';
  end if;
  if s.role <> 'staff' then
    raise exception 'rejected: an owner has every permission';
  end if;
  perform app.assert_can_assign(v_shop, p_role_id);
  -- Someone whose role is stronger than the caller's cannot be changed by the caller either.
  if s.role_id is not null and v_caller <> 'owner' then
    perform app.assert_can_assign(v_shop, s.role_id);
  end if;
  perform set_config('app.role_assign', 'on', true);
  update staff set role_id = p_role_id, updated_at = now() where shop_id = v_shop and id = p_staff;
  perform set_config('app.role_assign', 'off', true);
end
$$;

create or replace function bo_set_member_role(p_shop uuid, p_user uuid, p_role_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_caller text;
  v_target text;
begin
  perform require_owner();
  if p_shop is distinct from app.active_shop_id() then
    raise exception 'rejected: not a member of that shop';
  end if;
  select role into v_caller from shop_members where shop_id = p_shop and user_id = auth.uid();
  if v_caller is null or v_caller not in ('owner', 'manager') then
    raise exception 'rejected: not owner';
  end if;
  perform app.assert_bo_permission('staff');
  select role into v_target from shop_members where shop_id = p_shop and user_id = p_user;
  if v_target is null then
    raise exception 'rejected: not a member of that shop';
  end if;
  if v_target <> 'manager' then
    raise exception 'rejected: only a manager can have a role override';
  end if;
  if v_caller <> 'owner' and p_user = auth.uid() then
    raise exception 'rejected: not owner';
  end if;
  if p_role_id is null and v_caller <> 'owner' then
    raise exception 'rejected: not owner';
  end if;
  if p_role_id is not null then
    perform app.assert_can_assign(p_shop, p_role_id);
  end if;
  perform set_config('app.role_assign', 'on', true);
  update shop_members set role_id = p_role_id where shop_id = p_shop and user_id = p_user;
  perform set_config('app.role_assign', 'off', true);
end
$$;

-- ---------------------------------------------------------------------------
-- Audit log: provenance columns, validated writes, field allowlists, redaction
-- ---------------------------------------------------------------------------
alter table audit_log
  add column actor_claimed boolean not null default false,
  add column approver_verified boolean not null default false,
  add column claimed_actor text null,
  add column claimed_approver text null;

create function app.caller_device() returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.device_id from app_users a where a.user_id = auth.uid() and a.role = 'device'
$$;

-- Redacts what must not sit in a log: PINs, tokens, photos, addresses, birthdays; phones and emails are masked.
create function app.audit_clean(j jsonb, p_depth integer default 0) returns jsonb
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  v_out jsonb := '{}'::jsonb;
  v_val jsonb;
begin
  if j is null then
    return null;
  end if;
  if jsonb_typeof(j) <> 'object' then
    return j;
  end if;
  for r in select e.key as k, e.value as v from jsonb_each(j) as e loop
    if r.k in ('pin', 'photo_url', 'shop_id', 'updated_at', 'created_at', 'birthday', 'address', 'proof_key', 'approval_proof')
       or r.k ~* '(password|token|secret|iban|account_no|card)' then
      continue;
    end if;
    if r.k ~* '(phone|mobile|^tel)' then
      v_val := to_jsonb('***' || right(regexp_replace(coalesce(r.v #>> '{}', ''), '[^0-9]', '', 'g'), 3));
    elsif r.k ~* 'email' then
      v_val := to_jsonb(app.mask_email(r.v #>> '{}'));
    elsif jsonb_typeof(r.v) = 'object' and p_depth < 3 then
      v_val := app.audit_clean(r.v, p_depth + 1);
    elsif jsonb_typeof(r.v) = 'string' and length(r.v #>> '{}') > 200 then
      v_val := to_jsonb(left(r.v #>> '{}', 200));
    else
      v_val := r.v;
    end if;
    if length(v_val::text) <= 1000 then
      v_out := v_out || jsonb_build_object(r.k, v_val);
    end if;
  end loop;
  return v_out;
end
$$;

drop function app.audit_trim(jsonb);

drop function app.audit_write(uuid, text, text, text, jsonb, jsonb, text, text);
create function app.audit_write(
  p_shop uuid, p_action text, p_entity text, p_entity_id text, p_before jsonb, p_after jsonb,
  p_staff text default null, p_approver text default null, p_verified boolean default false, p_claimed_approver text default null
) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_dev text;
  v_label text;
  v_staff text;
  v_claimed text;
  v_approver text;
begin
  if v_uid is not null then
    v_dev := app.caller_device();
    if v_dev is null then
      select u.email into v_label from auth.users u where u.id = v_uid;
    end if;
  else
    v_label := 'system';
  end if;
  -- The actor and approver must be staff of this shop; anything else is kept only as a claim.
  if p_staff is not null then
    if exists (select 1 from staff s where s.shop_id = p_shop and s.id = p_staff) then
      v_staff := p_staff;
    else
      v_claimed := p_staff;
    end if;
  end if;
  if p_approver is not null then
    if exists (select 1 from staff s where s.shop_id = p_shop and s.id = p_approver) then
      v_approver := p_approver;
    else
      p_claimed_approver := coalesce(p_claimed_approver, p_approver);
      p_verified := false;
    end if;
  end if;
  insert into audit_log (shop_id, actor_user, actor_label, actor_staff, actor_device, action, entity, entity_id, before, after,
                         approved_by, actor_claimed, approver_verified, claimed_actor, claimed_approver)
  values (p_shop, case when v_dev is null then v_uid end, v_label, v_staff, v_dev, p_action, p_entity, p_entity_id,
          app.audit_clean(p_before), app.audit_clean(p_after), v_approver,
          -- A tablet names its own staff member; the server cannot see who is signed in on it.
          v_dev is not null and p_staff is not null, coalesce(p_verified, false) and v_approver is not null, v_claimed, p_claimed_approver);
end
$$;

-- Row triggers record only listed columns (argument 3: the audited fields); other changed columns are named, not copied.
create or replace function app.audit_generic() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_fields text[] := string_to_array(tg_argv[2], ',');
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_before jsonb;
  v_after jsonb;
  v_row jsonb := coalesce(v_new, v_old);
  v_shop uuid := (v_row ->> 'shop_id')::uuid;
  v_id text := coalesce(v_row ->> 'id', v_row ->> 'user_id', v_row ->> 'email');
  v_other text[];
begin
  if tg_argv[0] = 'invite' then
    v_id := app.mask_email(v_id);
  end if;
  if tg_op = 'UPDATE' then
    select jsonb_object_agg(k, v_old -> k), jsonb_object_agg(k, v_new -> k)
      into v_before, v_after
      from unnest(v_fields) k
     where v_new -> k is distinct from v_old -> k;
    select array_agg(k order by k) into v_other
      from jsonb_object_keys(v_new) k
     where k <> all (v_fields) and k not in ('updated_at', 'created_at', 'pin', 'shop_id') and v_new -> k is distinct from v_old -> k;
    if v_row ? 'pin' and v_old -> 'pin' is distinct from v_new -> 'pin' then
      v_after := coalesce(v_after, '{}'::jsonb) || '{"pin_changed": true}'::jsonb;
    end if;
    if v_other is not null then
      v_after := coalesce(v_after, '{}'::jsonb) || jsonb_build_object('other_fields_changed', to_jsonb(v_other));
    end if;
    if v_after is null then
      return null;
    end if;
  elsif tg_op = 'INSERT' then
    select jsonb_object_agg(k, v_new -> k) into v_after from unnest(v_fields) k where v_new ? k;
  else
    select jsonb_object_agg(k, v_old -> k) into v_before from unnest(v_fields) k where v_old ? k;
  end if;
  perform app.audit_write(v_shop, tg_argv[1] || '.' || case tg_op when 'INSERT' then 'create' else lower(tg_op::text) end,
                          tg_argv[0], v_id, v_before, v_after);
  return null;
end
$$;

do $$
declare
  r record;
begin
  for r in select * from (values
    ('promotions', 'promotion', 'promotion', 'id,name,rule,scope,campaign_id,discount_type,display_order'),
    ('campaigns', 'campaign', 'campaign', 'id,name,starts_at,ends_at,days_of_week,start_time,end_time,active,description,trigger_type,is_draft,time_limitation_type,target_audience_type,location_scope'),
    ('vouchers', 'voucher', 'voucher', 'id,code,kind,min_spend_sen,expires_at,max_uses,active'),
    ('settings', 'settings', 'settings', 'id,business_name,sst_enabled,sst_rate_bp,sst_no,payment_methods,receipt_width,closed_weekdays,show_name_alt,receipt_logo_url,receipt_qr_text'),
    ('payment_types', 'payment_type', 'payment_type', 'id,name,kind,opens_drawer,needs_reference,active,sort_order'),
    ('report_settings', 'report_settings', 'settings', 'id,send_time'),
    ('shop_roles', 'role', 'role', 'id,name,permissions,max_discount_pct,preset'),
    ('shop_members', 'member', 'member', 'user_id,role,role_id'),
    ('shop_invites', 'invite', 'invite', 'role'),
    ('staff', 'staff', 'staff', 'id,name,role,active,role_id')
  ) as x(t, entity, stem, fields)
  loop
    execute format('drop trigger zz_audit on %I', r.t);
    execute format('create trigger zz_audit after insert or update or delete on %I for each row execute function app.audit_generic(%L, %L, %L)',
                   r.t, r.entity, r.stem, r.fields);
  end loop;
end
$$;

-- Item fields are audited when they change; so are a variant's open price, weight unit and price limits.
create trigger zz_audit after update on items for each row
  execute function app.audit_generic('item', 'item', 'id,name,name_alt,internal_name,description,min_qty,max_qty,active,category_id');

create or replace function app.audit_price_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.price_sen is distinct from old.price_sen or new.cost_sen is distinct from old.cost_sen then
    perform app.audit_write(new.shop_id, 'catalog.price_change', 'variant', new.id,
      jsonb_build_object('price_sen', old.price_sen, 'cost_sen', old.cost_sen, 'sku', old.sku),
      jsonb_build_object('price_sen', new.price_sen, 'cost_sen', new.cost_sen, 'sku', new.sku));
  end if;
  if new.sold_by is distinct from old.sold_by or new.open_price is distinct from old.open_price
     or new.open_price_min_sen is distinct from old.open_price_min_sen or new.open_price_max_sen is distinct from old.open_price_max_sen then
    perform app.audit_write(new.shop_id, 'catalog.pricing_mode_change', 'variant', new.id,
      jsonb_build_object('sold_by', old.sold_by, 'open_price', old.open_price,
                         'open_price_min_sen', old.open_price_min_sen, 'open_price_max_sen', old.open_price_max_sen),
      jsonb_build_object('sold_by', new.sold_by, 'open_price', new.open_price,
                         'open_price_min_sen', new.open_price_min_sen, 'open_price_max_sen', new.open_price_max_sen));
  end if;
  return null;
end
$$;

-- ---------------------------------------------------------------------------
-- The action check, with approval proofs
-- ---------------------------------------------------------------------------
create or replace function app.check_action_permission(p jsonb, p_kind text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_actor text;
  v_by text := nullif(p ->> 'approved_by', '');
  s jsonb;
  m jsonb;
  v_pct numeric;
  v_old_closed timestamptz;
  v_old_status text;
  v_perm text;
begin
  if p_kind = 'sale' then
    s := p -> 'sale';
    v_actor := s ->> 'staff_id';
    if app.staff_known(v_actor) and not app.staff_can(v_actor, 'sell') then
      raise exception 'rejected: no permission (sell)';
    end if;
    if is_int(s -> 'manual_discount_sen') and (s ->> 'manual_discount_sen')::bigint > 0 and is_int(s -> 'subtotal_sen') then
      v_pct := (s ->> 'manual_discount_sen')::numeric * 100 / greatest((s ->> 'subtotal_sen')::numeric, 1);
      if v_by is null or v_by = v_actor then
        if not app.staff_can(v_actor, 'manual_discount', v_pct) then
          raise exception 'rejected: no permission (manual_discount)';
        end if;
      else
        if not app.staff_can(v_by, 'manual_discount', v_pct) then
          raise exception 'rejected: no permission (manual_discount)';
        end if;
        if app.verify_approval(p, 'sale', v_by) then
          perform app.audit_write(v_shop, 'sale.discount_approved', 'sale', s ->> 'id', null,
            jsonb_build_object('manual_discount_sen', (s ->> 'manual_discount_sen')::bigint, 'subtotal_sen', s -> 'subtotal_sen'),
            v_actor, v_by, true);
        else
          -- The sale already happened at the counter: keep it, but say loudly that the approval could not be proven.
          perform app.audit_write(v_shop, 'sale.approval_unverified', 'sale', s ->> 'id', null,
            jsonb_build_object('manual_discount_sen', (s ->> 'manual_discount_sen')::bigint, 'subtotal_sen', s -> 'subtotal_sen',
                               'reason', case when jsonb_typeof(p -> 'approval_proof') is null then 'no proof' else 'invalid proof' end),
            v_actor, null, false, v_by);
          insert into owner_flags (kind, device_id, record_id, detail)
          values ('approval_unverified', coalesce(app.caller_device(), 'BO'), s ->> 'id',
                  jsonb_build_object('claimed_approver', v_by, 'actor', v_actor, 'action', 'sale',
                                     'manual_discount_sen', (s ->> 'manual_discount_sen')::bigint));
        end if;
      end if;
    end if;

  elsif p_kind = 'stock' then
    for m in select e from jsonb_array_elements(case when jsonb_typeof(p -> 'movements') = 'array' then p -> 'movements' else '[]'::jsonb end) e loop
      v_actor := m ->> 'staff_id';
      v_perm := case when m ->> 'type' in ('supplier_in', 'baked_in') then 'stock_in' else 'markdown_wastage' end;
      if app.staff_known(coalesce(v_by, v_actor)) and not app.staff_can(coalesce(v_by, v_actor), v_perm) then
        raise exception 'rejected: no permission (%)', v_perm;
      end if;
    end loop;
    if v_by is not null and not app.verify_approval(p, 'stock', v_by) then
      raise exception 'rejected: approval proof invalid';
    end if;

  elsif p_kind = 'shift' then
    s := p -> 'shift';
    if jsonb_typeof(s) = 'object' and s ->> 'closed_at' is not null then
      select closed_at into v_old_closed from shifts where shop_id = v_shop and id = s ->> 'id';
      if not found or v_old_closed is null then
        if app.staff_known(coalesce(v_by, s ->> 'closed_by')) and not app.staff_can(coalesce(v_by, s ->> 'closed_by'), 'close_shift') then
          raise exception 'rejected: no permission (close_shift)';
        end if;
        if v_by is not null and not app.verify_approval(p, 'shift', v_by) then
          raise exception 'rejected: approval proof invalid';
        end if;
      end if;
    end if;

  elsif p_kind = 'cash' then
    m := p -> 'movement';
    if jsonb_typeof(m) = 'object' then
      if app.staff_known(coalesce(v_by, m ->> 'staff_id')) and not app.staff_can(coalesce(v_by, m ->> 'staff_id'), 'cash_in_out') then
        raise exception 'rejected: no permission (cash_in_out)';
      end if;
      if v_by is not null and not app.verify_approval(p, 'cash', v_by) then
        raise exception 'rejected: approval proof invalid';
      end if;
    end if;

  elsif p_kind = 'preorder' then
    s := p -> 'preorder';
    if jsonb_typeof(s) = 'object' and s ->> 'status' = 'cancelled' then
      select status into v_old_status from preorders where shop_id = v_shop and id = s ->> 'id';
      if v_old_status is distinct from 'cancelled' then
        if exists (select 1 from staff where shop_id = v_shop and id = coalesce(v_by, s ->> 'cancelled_by') and active)
           and not app.staff_can(coalesce(v_by, s ->> 'cancelled_by'), 'edit_preorders') then
          raise exception 'rejected: no permission (edit_preorders)';
        end if;
        if v_by is not null and not app.verify_approval(p, 'preorder', v_by) then
          raise exception 'rejected: approval proof invalid';
        end if;
        perform app.audit_write(v_shop, 'preorder.cancel', 'preorder', s ->> 'id', null,
          jsonb_build_object('reason', s ->> 'cancel_reason'), s ->> 'staff_id', v_by, v_by is not null, null);
      end if;
    end if;

  elsif p_kind = 'refund' then
    v_by := nullif(p -> 'refund' ->> 'approved_by', '');
    -- (The refund function itself refuses an approver without the permission, with its own message.)
    if v_by is not null and app.staff_can(v_by, 'refund') and not app.verify_approval(p, 'refund', v_by) then
      raise exception 'rejected: approval proof invalid';
    end if;

  elsif p_kind in ('catalog_item', 'item_rename') then
    if v_by is not null and app.staff_can(v_by, 'catalog') and not app.verify_approval(p, p_kind, v_by) then
      raise exception 'rejected: approval proof invalid';
    end if;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Tablet events: the actor device is derived from the login, the staff id is a claim about an active staff member, and an
-- approver counts only with a valid proof.
-- ---------------------------------------------------------------------------
create or replace function sync_push_audit(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  e jsonb := p -> 'event';
  v_kind text;
  v_staff text;
  v_by text;
  v_ok boolean;
  v_perm text;
begin
  perform require_device();
  v_dup := begin_action(p, 'audit');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(e) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_kind := e ->> 'kind';
  v_staff := e ->> 'staff_id';
  if v_kind not in ('drawer_open', 'line_void', 'receipt_reprint')
     or jsonb_typeof(e -> 'staff_id') is distinct from 'string' or btrim(v_staff) = ''
     or jsonb_typeof(e -> 'id') is distinct from 'string'
     or jsonb_typeof(coalesce(e -> 'detail', '{}'::jsonb)) <> 'object'
     or jsonb_typeof(coalesce(nullif(e -> 'approved_by', 'null'::jsonb), '""'::jsonb)) <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from staff where shop_id = v_shop and id = v_staff and active) then
    raise exception 'rejected: unknown staff';
  end if;
  v_by := nullif(e ->> 'approved_by', '');
  v_ok := v_by is not null and app.verify_approval(p, 'audit', v_by);
  v_perm := case v_kind when 'drawer_open' then 'open_drawer' when 'line_void' then 'void_line' else 'reprint_receipt' end;
  perform app.audit_write(v_shop,
    case v_kind when 'drawer_open' then 'drawer.open' when 'line_void' then 'sale.line_void' else 'receipt.reprint' end,
    'tablet', e ->> 'id', null,
    jsonb_build_object('permitted', app.staff_can(case when v_ok then v_by else v_staff end, v_perm),
                       'at', e ->> 'at', 'detail', coalesce(e -> 'detail', '{}'::jsonb)),
    v_staff, case when v_ok then v_by end, v_ok, case when not v_ok then v_by end);
  return finish_action(p, 'audit', jsonb_build_object('status', 'ok'));
end
$$;

-- The audit list, with the claimed-actor and approval-verified flags.
create or replace function bo_audit_list(
  p_from timestamptz default null, p_to timestamptz default null, p_actor text default null, p_action text default null,
  p_limit integer default 200, p_offset integer default 0
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_role text;
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 1000);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_actor text := nullif(btrim(coalesce(p_actor, '')), '');
  v_action text := nullif(btrim(coalesce(p_action, '')), '');
  v_rows jsonb;
  v_total bigint;
begin
  perform require_owner();
  select role into v_role from shop_members where shop_id = v_shop and user_id = auth.uid();
  if v_role is null or v_role not in ('owner', 'manager') then
    raise exception 'rejected: not owner';
  end if;
  with base as (
    select a.*,
           coalesce(
             (select s.name || coalesce(' (' || a.actor_device || ')', '') from staff s where s.shop_id = a.shop_id and s.id = a.actor_staff),
             case when a.actor_label like '%@%' and v_role <> 'owner' then app.mask_email(a.actor_label) else a.actor_label end,
             a.actor_device, 'unknown') as actor_name,
           (select s.name from staff s where s.shop_id = a.shop_id and s.id = a.approved_by) as approver_name
      from audit_log a
     where a.shop_id = v_shop
       and (p_from is null or a.at >= p_from) and (p_to is null or a.at < p_to)
       and (v_action is null or a.action = v_action or a.action like v_action || '.%')
  ), filtered as (
    select * from base where v_actor is null or actor_name ilike '%' || replace(replace(replace(v_actor, '\', '\\'), '%', '\%'), '_', '\_') || '%'
  )
  select (select count(*) from filtered),
         coalesce(jsonb_agg(jsonb_build_object(
           'id', f.id, 'at', f.at, 'actor', f.actor_name, 'device', f.actor_device, 'action', f.action, 'entity', f.entity,
           'entityId', f.entity_id, 'before', f.before, 'after', f.after,
           'approvedBy', coalesce(f.approver_name, f.approved_by),
           'actorClaimed', f.actor_claimed, 'approverVerified', f.approver_verified,
           'claimedActor', f.claimed_actor, 'claimedApprover', f.claimed_approver) order by f.at desc, f.id desc), '[]'::jsonb)
    into v_total, v_rows
    from (select * from filtered order by at desc, id desc limit v_limit offset v_offset) f;
  return jsonb_build_object('rows', v_rows, 'total', v_total,
    'retentionDays', (select audit_retention_days from shops where id = v_shop));
end
$$;

-- ---------------------------------------------------------------------------
-- Retention: every shop, every day, each run recorded
-- ---------------------------------------------------------------------------
create table audit_purge_runs (
  id uuid primary key default gen_random_uuid(),
  run_at timestamptz not null default clock_timestamp(),
  shop_id uuid not null,
  deleted bigint not null default 0,
  ok boolean not null,
  error text null
);
alter table audit_purge_runs enable row level security;
alter table audit_purge_runs force row level security;
revoke all on audit_purge_runs from public, anon, authenticated, service_role;
do $$
begin
  execute format('create policy owner_functions_only on audit_purge_runs for all to %I using (true) with check (true)', current_user);
end
$$;

create function app.audit_purge_all() returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s record;
  v_n bigint;
  v_runs integer := 0;
begin
  for s in select id from shops loop
    begin
      v_n := audit_purge(s.id);
      insert into audit_purge_runs (shop_id, deleted, ok) values (s.id, v_n, true);
    exception when others then
      insert into audit_purge_runs (shop_id, deleted, ok, error) values (s.id, 0, false, left(sqlerrm, 500));
    end;
    v_runs := v_runs + 1;
  end loop;
  return v_runs;
end
$$;
revoke all on function app.audit_purge_all() from public, anon, authenticated;
grant execute on function app.audit_purge_all() to service_role;

-- Scheduled daily (19:15 UTC, 03:15 Malaysia) when pg_cron is on, like the daily report. Otherwise, once, in the SQL editor:
--   select cron.schedule('audit-purge', '15 19 * * *', 'select app.audit_purge_all()');
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('audit-purge', '15 19 * * *', 'select app.audit_purge_all()');
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Least-privilege reads for managers without the permission (owners and unrestricted managers pass)
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in select * from (values
    ('staff', 'app.has_bo_permission(''staff'') or app.has_bo_permission(''reports'')'),
    ('shop_roles', 'app.has_bo_permission(''staff'')'),
    ('settings', 'app.has_bo_permission(''settings'')'), ('report_settings', 'app.has_bo_permission(''settings'')'),
    ('promotions', 'app.has_bo_permission(''promotions'')'), ('campaigns', 'app.has_bo_permission(''promotions'')'),
    ('vouchers', 'app.has_bo_permission(''promotions'')'),
    ('stock_movements', 'app.has_bo_permission(''stock'') or app.has_bo_permission(''reports'')')
  ) as x(t, cond)
  loop
    execute format('create policy permission_read on %I as restrictive for select to authenticated using ((select %s))', r.t, r.cond);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- The patches stay in place: markers asserted, helpers not callable by the API roles
-- ---------------------------------------------------------------------------
create function app.permission_gate_markers() returns table (sig text, marker text)
language sql immutable set search_path = pg_catalog
as $$
  select * from (values
    ('public.create_shop(text)', 'app.seed_default_roles(v_id)'),
    ('public.begin_action(jsonb,text)', 'app.check_action_permission(p, p_kind)'),
    ('public.sync_push_refund(jsonb)', 'approver lacks permission (refund)'),
    ('public.sync_push_catalog_item(jsonb)', 'app.staff_can(p->>''approved_by'', ''catalog'')'),
    ('public.sync_push_item_rename(jsonb)', 'app.staff_can(p->>''approved_by'', ''catalog'')'),
    ('public.sync_pull(bigint,integer)', '''shop_roles'''),
    ('public.list_members(uuid)', 'app.assert_bo_permission(''staff'')'),
    ('public.list_members(uuid)', '''roleId'', m.role_id'),
    ('public.invite_member(uuid,text,text)', 'app.assert_bo_permission(''staff'')'),
    ('public.provision_device(uuid,text)', 'app.assert_bo_permission(''settings'')'),
    ('public.revoke_device(text)', 'app.assert_bo_permission(''settings'')'),
    ('public.bo_sales_summary(date,date)', 'app.assert_bo_permission(''reports'')'),
    ('public.bo_top_items(date,date,integer)', 'app.assert_bo_permission(''reports'')'),
    ('public.bo_dashboard(date,date,text,text)', 'app.assert_bo_permission(''reports'')'),
    ('public.bo_sales_series(date,date,text,text,text,text,text)', 'app.assert_bo_permission(''reports'')'),
    ('public.bo_search_sales(date,date,text,boolean,integer,integer,text,text)', 'app.assert_bo_permission(''reports'')'),
    ('public.bo_count_sales_before(date)', 'app.assert_bo_permission(''reports'')'),
    ('public.bo_edit_shift(jsonb)', 'app.assert_bo_permission(''reports'')'),
    ('public.bo_save_item(jsonb)', 'app.assert_bo_permission(''catalog'')'),
    ('public.bo_import_items(jsonb)', 'app.assert_bo_permission(''catalog'')'),
    ('public.bo_save_campaign(jsonb,jsonb)', 'app.assert_bo_permission(''promotions'')'),
    ('public.bo_campaign_analytics(text)', 'app.assert_bo_permission(''promotions'')'),
    ('public.bo_adjust_stock(jsonb)', 'app.assert_bo_permission(''stock'')'),
    ('public.bo_delete_history(jsonb)', 'app.assert_bo_permission(''settings'')'),
    ('public.bo_provision_device(text,text)', 'app.assert_bo_permission(''settings'')'),
    ('public.bo_list_devices()', 'app.assert_bo_permission(''settings'')')
  ) as x(sig, marker)
$$;

create function app.assert_permission_gates() returns void
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
begin
  for r in select * from app.permission_gate_markers() loop
    if to_regprocedure(r.sig) is null then
      continue; -- (a function that has since been removed has nothing to gate)
    end if;
    if strpos(replace(pg_get_functiondef(r.sig::regprocedure), E'\r', ''), r.marker) = 0 then
      raise exception 'permission gate missing in %: %', r.sig, r.marker;
    end if;
  end loop;
end
$$;

-- Re-apply on whatever later definitions exist now, then check.
select app.apply_permission_gates();
select app.assert_permission_gates();

revoke all on function app.apply_permission_gates() from public, anon, authenticated;
revoke all on function app.patch_function_text(regprocedure, text, text, boolean) from public, anon, authenticated;
revoke all on function app.assert_permission_gates() from public, anon, authenticated;
revoke all on function app.permission_gate_markers() from public, anon, authenticated;
revoke all on function app.int_or_zero(jsonb), app.hmac_sha256(bytea, bytea), app.verify_approval(jsonb, text, text), app.approval_amount(jsonb, text),
  app.staff_proof_key(), app.staff_role_guard(), app.shop_members_role_guard(), app.assert_can_assign(uuid, text),
  app.caller_device(), app.audit_clean(jsonb, integer) from public, anon, authenticated;
revoke all on function bo_set_staff_role(text, text) from public, anon, authenticated;
grant execute on function bo_set_staff_role(text, text) to authenticated;
