-- The server enforces permissions.
--
-- * app.check_action_permission(p, kind) runs inside begin_action, so every sync action that maps to a counter permission is
--   checked in one place: sale (sell, manual discount with the approver's cap), stock (stock in, mark down and wastage), shift
--   close (close shift), cash (cash in/out), pre-order cancel (edit pre-orders). Approval by another staff member is the
--   top-level `approved_by` of the payload: that person must hold the permission (an owner always does).
-- * The refund, catalog-item and item-rename approvers are checked by permission (refund, catalog) instead of "is an owner".
-- * Back-office RPCs check the caller's back-office permission (an owner, or a manager with no role override, has them all).
--   Direct table writes are gated by the ac_bo_permission triggers (20261209200000), and reads of sales data by a policy below.
-- * Who approved is recorded in audit_log (the refund trigger, and approval rows written here).
--
-- The gates are added to the existing functions by app.apply_permission_gates() (text patches, not copies of the bodies:
-- other migrations change those functions too). It is idempotent; a migration that redefines one of these functions can call
-- `select app.apply_permission_gates();` again after its own definition.

-- ---------------------------------------------------------------------------
-- Sync action checks
-- ---------------------------------------------------------------------------
create function app.check_action_permission(p jsonb, p_kind text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_actor text;
  v_by text := nullif(p ->> 'approved_by', '');
  v_eff text;
  s jsonb;
  m jsonb;
  v_pct numeric;
  v_old_closed timestamptz;
  v_old_status text;
begin
  if p_kind = 'sale' then
    s := p -> 'sale';
    v_actor := s ->> 'staff_id';
    if app.staff_known(v_actor) and not app.staff_can(v_actor, 'sell') then
      raise exception 'rejected: no permission (sell)';
    end if;
    if is_int(s -> 'manual_discount_sen') and (s ->> 'manual_discount_sen')::bigint > 0 and is_int(s -> 'subtotal_sen') then
      v_eff := coalesce(v_by, v_actor);
      -- The discount as a percent of the sale before discounts; the effective person's cap must reach it.
      v_pct := (s ->> 'manual_discount_sen')::numeric * 100 / greatest((s ->> 'subtotal_sen')::numeric, 1);
      if not app.staff_can(v_eff, 'manual_discount', v_pct) then
        raise exception 'rejected: no permission (manual_discount)';
      end if;
      if v_eff is distinct from v_actor then
        perform app.audit_write(v_shop, 'sale.discount_approved', 'sale', s ->> 'id', null,
          jsonb_build_object('manual_discount_sen', (s ->> 'manual_discount_sen')::bigint, 'subtotal_sen', s -> 'subtotal_sen'),
          v_actor, v_eff);
      end if;
    end if;

  elsif p_kind = 'stock' then
    for m in select e from jsonb_array_elements(case when jsonb_typeof(p -> 'movements') = 'array' then p -> 'movements' else '[]'::jsonb end) e loop
      v_actor := m ->> 'staff_id';
      v_eff := coalesce(v_by, v_actor);
      if app.staff_known(v_eff) and not app.staff_can(v_eff,
           case when m ->> 'type' in ('supplier_in', 'baked_in') then 'stock_in' else 'markdown_wastage' end) then
        raise exception 'rejected: no permission (%)',
          case when m ->> 'type' in ('supplier_in', 'baked_in') then 'stock_in' else 'markdown_wastage' end;
      end if;
    end loop;

  elsif p_kind = 'shift' then
    s := p -> 'shift';
    if jsonb_typeof(s) = 'object' and s ->> 'closed_at' is not null then
      select closed_at into v_old_closed from shifts where shop_id = v_shop and id = s ->> 'id';
      -- Only the close itself (the shift was open, or is new here); a later edit has its own owner approval.
      if not found or v_old_closed is null then
        v_eff := coalesce(v_by, s ->> 'closed_by');
        if app.staff_known(v_eff) and not app.staff_can(v_eff, 'close_shift') then
          raise exception 'rejected: no permission (close_shift)';
        end if;
      end if;
    end if;

  elsif p_kind = 'cash' then
    m := p -> 'movement';
    if jsonb_typeof(m) = 'object' then
      v_eff := coalesce(v_by, m ->> 'staff_id');
      if app.staff_known(v_eff) and not app.staff_can(v_eff, 'cash_in_out') then
        raise exception 'rejected: no permission (cash_in_out)';
      end if;
    end if;

  elsif p_kind = 'preorder' then
    s := p -> 'preorder';
    if jsonb_typeof(s) = 'object' and s ->> 'status' = 'cancelled' then
      select status into v_old_status from preorders where shop_id = v_shop and id = s ->> 'id';
      if v_old_status is distinct from 'cancelled' then
        v_eff := coalesce(v_by, s ->> 'cancelled_by');
        -- (An unknown or archived staff member is refused by sync_push_preorder itself, as 'bad staff'.)
        if exists (select 1 from staff where shop_id = v_shop and id = v_eff and active) and not app.staff_can(v_eff, 'edit_preorders') then
          raise exception 'rejected: no permission (edit_preorders)';
        end if;
        perform app.audit_write(v_shop, 'preorder.cancel', 'preorder', s ->> 'id', null,
          jsonb_build_object('reason', s ->> 'cancel_reason'), s ->> 'staff_id', v_eff);
      end if;
    end if;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- The audit event action: things that happen only on the tablet (drawer opened without a sale, a line voided before payment,
-- a receipt reprinted). Recorded whatever the permission says (it already happened), with `permitted` false when the staff
-- member or approver did not hold it, so the owner sees it.
-- ---------------------------------------------------------------------------
create function sync_push_audit(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  e jsonb := p -> 'event';
  v_kind text;
  v_staff text;
  v_eff text;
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
  v_perm := case v_kind when 'drawer_open' then 'open_drawer' when 'line_void' then 'void_line' else 'reprint_receipt' end;
  v_eff := coalesce(nullif(e ->> 'approved_by', ''), v_staff);
  perform app.audit_write(v_shop,
    case v_kind when 'drawer_open' then 'drawer.open' when 'line_void' then 'sale.line_void' else 'receipt.reprint' end,
    'tablet', e ->> 'id', null,
    jsonb_build_object('permitted', case when app.staff_known(v_eff) then app.staff_can(v_eff, v_perm) end,
                       'at', e ->> 'at', 'detail', coalesce(e -> 'detail', '{}'::jsonb)),
    v_staff, nullif(e ->> 'approved_by', ''));
  return finish_action(p, 'audit', jsonb_build_object('status', 'ok'));
end
$$;

-- ---------------------------------------------------------------------------
-- Client RPCs
-- ---------------------------------------------------------------------------
-- The caller's role and back-office permissions in the active shop.
create function bo_my_permissions() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_role text;
  v_perms text[];
begin
  perform require_owner();
  select m.role into v_role from shop_members m where m.shop_id = v_shop and m.user_id = auth.uid();
  if v_role is null then
    return jsonb_build_object('role', 'none', 'unrestricted', false, 'permissions', '[]'::jsonb);
  end if;
  v_perms := app.caller_permissions();
  return jsonb_build_object(
    'role', v_role,
    'unrestricted', v_perms is null and v_role in ('owner', 'manager'),
    'permissions', to_jsonb(case when v_perms is null and v_role in ('owner', 'manager')
                                 then array(select key from permission_catalogue order by scope, key)
                                 else coalesce(v_perms, '{}'::text[]) end));
end
$$;

-- Gives a back-office manager a role (their permissions are then that role's), or null to go back to everything.
create function bo_set_member_role(p_shop uuid, p_user uuid, p_role_id text) returns void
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
  -- A manager cannot widen or narrow their own override: that is for an owner.
  if v_caller <> 'owner' and p_user = auth.uid() then
    raise exception 'rejected: not owner';
  end if;
  if p_role_id is not null and not exists (select 1 from shop_roles where shop_id = p_shop and id = p_role_id) then
    raise exception 'rejected: unknown role';
  end if;
  -- A manager hands out only a role no stronger than their own.
  if p_role_id is null and v_caller <> 'owner' then
    raise exception 'rejected: not owner';
  end if;
  if p_role_id is not null and app.caller_permissions() is not null
     and exists (select 1 from shop_roles r, unnest(r.permissions) x
                  where r.shop_id = p_shop and r.id = p_role_id and x <> all (app.caller_permissions())) then
    raise exception 'rejected: cannot grant a permission you do not have';
  end if;
  update shop_members set role_id = p_role_id where shop_id = p_shop and user_id = p_user;
end
$$;

create function bo_set_audit_retention(p_days integer) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  if not exists (select 1 from shop_members where shop_id = v_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  if p_days is null or p_days < 30 or p_days > 3650 then
    raise exception 'rejected: bad retention';
  end if;
  update shops set audit_retention_days = p_days where id = v_shop;
  perform app.audit_write(v_shop, 'settings.audit_retention', 'shop', v_shop::text, null, jsonb_build_object('audit_retention_days', p_days));
end
$$;

-- The audit log for the Audit Log screen. Owner and manager only. A manager sees user emails masked.
-- p_actor matches the actor's name or email or the device (case-insensitive part); p_action is the action or its prefix ("refund").
create function bo_audit_list(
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
           'approvedBy', coalesce(f.approver_name, f.approved_by)) order by f.at desc, f.id desc), '[]'::jsonb)
    into v_total, v_rows
    from (select * from filtered order by at desc, id desc limit v_limit offset v_offset) f;
  return jsonb_build_object('rows', v_rows, 'total', v_total,
    'retentionDays', (select audit_retention_days from shops where id = v_shop));
end
$$;

-- The only way to remove audit rows: older than the shop's retention. Service role only.
create function audit_purge(p_shop uuid default null) returns bigint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_n bigint;
begin
  perform set_config('app.audit_purge', 'on', true);
  delete from audit_log a using shops s
   where s.id = a.shop_id and (p_shop is null or s.id = p_shop)
     and a.at < now() - make_interval(days => s.audit_retention_days);
  get diagnostics v_n = row_count;
  perform set_config('app.audit_purge', 'off', true);
  return v_n;
end
$$;

-- ---------------------------------------------------------------------------
-- Reads of sales data need the back-office "reports" permission (a restrictive policy on top of the shop isolation one).
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['sales', 'sale_lines', 'refunds', 'refund_lines', 'shifts', 'cash_movements']
  loop
    execute format('create policy reports_permission on %I as restrictive for select to authenticated using ((select app.has_bo_permission(%L)))', t, 'reports');
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Gates added to existing functions
-- ---------------------------------------------------------------------------
create function app.apply_permission_gates() returns void
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
begin
  -- create_shop: the three default roles (after the active shop is set, so the roles are stamped with it).
  perform app.patch_function_text('public.create_shop(text)'::regprocedure, E'  return v_id;', E'  perform app.seed_default_roles(v_id);\n  return v_id;', true);
  -- Every sync action: the shared permission check.
  perform app.patch_function_text('public.begin_action(jsonb,text)'::regprocedure, E'  return null;', E'  perform app.check_action_permission(p, p_kind);\n  return null;', true);
  -- Approvers by permission instead of "is an owner".
  perform app.patch_function_text('public.sync_push_refund(jsonb)'::regprocedure,
    E'if not is_active_owner_staff(r->>''approved_by'') then\n    raise exception ''rejected: approver not owner'';',
    E'if not app.staff_can(r->>''approved_by'', ''refund'') then\n    raise exception ''rejected: approver lacks permission (refund)'';');
  perform app.patch_function_text('public.sync_push_catalog_item(jsonb)'::regprocedure,
    E'not is_active_owner_staff(p->>''approved_by'')', E'not app.staff_can(p->>''approved_by'', ''catalog'')');
  perform app.patch_function_text('public.sync_push_item_rename(jsonb)'::regprocedure,
    E'not is_active_owner_staff(p->>''approved_by'')', E'not app.staff_can(p->>''approved_by'', ''catalog'')');
  -- Tablets pull the shop's roles with the staff.
  perform app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure, E'''staff'', ''settings''', E'''staff'', ''shop_roles'', ''settings''');
  -- Back-office RPCs: the first owner check is followed by the permission check.
  for r in select * from (values
    ('public.bo_sales_summary(date,date)', 'reports'), ('public.bo_top_items(date,date,integer)', 'reports'),
    ('public.bo_dashboard(date,date,text,text)', 'reports'),
    ('public.bo_sales_series(date,date,text,text,text,text,text)', 'reports'),
    ('public.bo_search_sales(date,date,text,boolean,integer,integer,text,text)', 'reports'),
    ('public.bo_count_sales_before(date)', 'reports'), ('public.bo_edit_shift(jsonb)', 'reports'),
    ('public.bo_save_item(jsonb)', 'catalog'), ('public.bo_import_items(jsonb)', 'catalog'),
    ('public.bo_save_campaign(jsonb,jsonb)', 'promotions'), ('public.bo_campaign_analytics(text)', 'promotions'),
    ('public.bo_adjust_stock(jsonb)', 'stock'),
    ('public.bo_delete_history(jsonb)', 'settings'), ('public.bo_provision_device(text,text)', 'settings'),
    ('public.bo_list_devices()', 'settings')
  ) as x(sig, perm)
  loop
    perform app.patch_function_text(r.sig::regprocedure, E'perform require_owner();',
      E'perform require_owner();\n  perform app.assert_bo_permission(''' || r.perm || E''');');
  end loop;
  perform app.patch_function_text('public.provision_device(uuid,text)'::regprocedure, E'  if not is_owner() then',
    E'  perform app.assert_bo_permission(''settings'');\n  if not is_owner() then');
  perform app.patch_function_text('public.revoke_device(text)'::regprocedure, E'  if not is_owner() then',
    E'  perform app.assert_bo_permission(''settings'');\n  if not is_owner() then');
  perform app.patch_function_text('public.list_members(uuid)'::regprocedure, E'  return pg_catalog.jsonb_build_object(',
    E'  perform app.assert_bo_permission(''staff'');\n  return pg_catalog.jsonb_build_object(');
  -- The team list carries each member's role override, for the Team screen.
  perform app.patch_function_text('public.list_members(uuid)'::regprocedure, E'''role'', m.role, ''createdAt'', m.created_at)',
    E'''role'', m.role, ''roleId'', m.role_id, ''createdAt'', m.created_at)');
  perform app.patch_function_text('public.invite_member(uuid,text,text)'::regprocedure, E'  if p_role is null or p_role not in',
    E'  perform app.assert_bo_permission(''staff'');\n  if p_role is null or p_role not in');
end
$$;

select app.apply_permission_gates();

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke execute on function
  sync_push_audit(jsonb), bo_my_permissions(), bo_set_member_role(uuid, uuid, text), bo_set_audit_retention(integer),
  bo_audit_list(timestamptz, timestamptz, text, text, integer, integer), audit_purge(uuid)
  from public, anon, authenticated;
grant execute on function
  sync_push_audit(jsonb), bo_my_permissions(), bo_set_member_role(uuid, uuid, text), bo_set_audit_retention(integer),
  bo_audit_list(timestamptz, timestamptz, text, text, integer, integer)
  to authenticated;
grant execute on function audit_purge(uuid) to service_role;
-- The helper the row-level security policy above calls as the signed-in user.
grant execute on function app.has_bo_permission(text) to authenticated;
