-- The audit log.
--
-- An append-only record of who did what: price changes, promotions, settings, roles and members, refunds and voids,
-- drawer opens, cash in/out, shift close variances, stock adjustments and billing changes. Rows are written by
-- security definer functions and triggers only; no API role can insert, update, delete or even select from the table
-- (owners and managers read it through bo_audit_list). A trigger refuses every UPDATE and DELETE for everybody,
-- including the owner and the migration role; the only way to remove rows is app.audit_purge(), which the service role
-- runs and which only removes rows older than the shop's retention (shops.audit_retention_days, default 2 years).

alter table shops add column audit_retention_days integer not null default 730 check (audit_retention_days between 30 and 3650);

create table audit_log (
  id uuid primary key default gen_random_uuid(),
  -- No cascade: a shop's trail is never removed by deleting the shop row, only by the retention purge.
  shop_id uuid not null references shops (id),
  at timestamptz not null default clock_timestamp(),
  -- Who: a signed-in back-office user, or a counter staff member on a device (a tablet login), or neither (the system:
  -- billing webhook, cron).
  actor_user uuid null,
  actor_label text null,
  actor_staff text null,
  actor_device text null,
  action text not null check (btrim(action) <> ''),
  entity text not null,
  entity_id text null,
  before jsonb null,
  after jsonb null,
  -- The staff member whose permission or PIN approved the action, when one did.
  approved_by text null,
  unique (shop_id, id)
);
create index audit_log_shop_at_idx on audit_log (shop_id, at desc);
create index audit_log_shop_action_idx on audit_log (shop_id, action);

create function app.audit_log_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- The purge function sets this flag for its own transaction; nothing else does.
  if tg_op = 'DELETE' and current_setting('app.audit_purge', true) = 'on' then
    return old;
  end if;
  raise exception 'audit_log is append-only';
end
$$;
create trigger audit_log_immutable before update or delete on audit_log for each row execute function app.audit_log_immutable();
-- A row that names an approver names a staff member of its own shop (same validation the other soft references get).
create trigger zz_check_tenant_refs before insert or update on audit_log for each row execute function app.check_tenant_refs('approved_by:staff');

alter table audit_log enable row level security;
alter table audit_log force row level security;
revoke all on audit_log from public, anon, authenticated, service_role;
-- Only the definer functions (running as the migration role) touch it.
do $$
begin
  execute format('create policy owner_functions_only on audit_log for all to %I using (true) with check (true)', current_user);
end
$$;

-- ---------------------------------------------------------------------------
-- Writing
-- ---------------------------------------------------------------------------
-- Small JSON: no PIN hash, photo or timestamps, no value over 1000 characters, strings cut to 200.
create function app.audit_trim(j jsonb) returns jsonb
language sql immutable set search_path = pg_catalog
as $$
  select case when j is null then null else coalesce((
    select jsonb_object_agg(e.k, case when jsonb_typeof(e.v) = 'string' and length(e.v #>> '{}') > 200
                                      then to_jsonb(left(e.v #>> '{}', 200)) else e.v end)
    from jsonb_each(j - 'pin' - 'photo_url' - 'shop_id' - 'updated_at' - 'created_at') as e(k, v)
    where length(e.v::text) <= 1000), '{}'::jsonb) end
$$;

create function app.audit_write(
  p_shop uuid, p_action text, p_entity text, p_entity_id text, p_before jsonb, p_after jsonb,
  p_staff text default null, p_approver text default null
) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_dev text;
  v_label text;
begin
  if v_uid is not null then
    select a.device_id into v_dev from app_users a where a.user_id = v_uid and a.role = 'device';
    if v_dev is null then
      select u.email into v_label from auth.users u where u.id = v_uid;
    end if;
  else
    v_label := 'system';
  end if;
  insert into audit_log (shop_id, actor_user, actor_label, actor_staff, actor_device, action, entity, entity_id, before, after, approved_by)
  values (p_shop, case when v_dev is null then v_uid end, v_label, p_staff, v_dev, p_action, p_entity, p_entity_id,
          app.audit_trim(p_before), app.audit_trim(p_after), p_approver);
end
$$;

-- Generic row trigger for tables whose rows are edited by people: arguments (entity, action stem).
-- INSERT -> stem.create (after), UPDATE -> stem.update (only the changed columns, before and after), DELETE -> stem.delete.
create function app.audit_generic() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_before jsonb;
  v_after jsonb;
  v_row jsonb := coalesce(v_new, v_old);
  v_shop uuid := (v_row ->> 'shop_id')::uuid;
  v_id text := coalesce(v_row ->> 'id', v_row ->> 'user_id', v_row ->> 'email');
begin
  if tg_op = 'UPDATE' then
    select jsonb_object_agg(k, v_old -> k), jsonb_object_agg(k, v_new -> k)
      into v_before, v_after
      from jsonb_object_keys(v_new) k
     where v_new -> k is distinct from v_old -> k and k not in ('updated_at', 'pin', 'created_at');
    if v_row ? 'pin' and v_old -> 'pin' is distinct from v_new -> 'pin' then
      v_after := coalesce(v_after, '{}'::jsonb) || '{"pin_changed": true}'::jsonb;
    end if;
    if v_after is null then
      return null;
    end if;
  elsif tg_op = 'INSERT' then
    v_after := v_new;
  else
    v_before := v_old;
  end if;
  perform app.audit_write(v_shop, tg_argv[1] || '.' || case tg_op when 'INSERT' then 'create' else lower(tg_op::text) end, tg_argv[0], v_id, v_before, v_after);
  return null;
end
$$;

do $$
declare
  r record;
begin
  for r in select * from (values
    ('promotions', 'promotion', 'promotion'), ('campaigns', 'campaign', 'campaign'), ('vouchers', 'voucher', 'voucher'),
    ('settings', 'settings', 'settings'), ('report_settings', 'report_settings', 'settings'),
    ('shop_roles', 'role', 'role'), ('shop_members', 'member', 'member'), ('shop_invites', 'invite', 'invite'),
    ('staff', 'staff', 'staff')
  ) as x(t, entity, stem)
  loop
    execute format('create trigger zz_audit after insert or update or delete on %I for each row execute function app.audit_generic(%L, %L)',
                   r.t, r.entity, r.stem);
  end loop;
end
$$;

-- Catalog price changes (price or cost of a variant).
create function app.audit_price_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.price_sen is distinct from old.price_sen or new.cost_sen is distinct from old.cost_sen then
    perform app.audit_write(new.shop_id, 'catalog.price_change', 'variant', new.id,
      jsonb_build_object('price_sen', old.price_sen, 'cost_sen', old.cost_sen, 'sku', old.sku),
      jsonb_build_object('price_sen', new.price_sen, 'cost_sen', new.cost_sen, 'sku', new.sku));
  end if;
  return null;
end
$$;
create trigger zz_audit after update on variants for each row execute function app.audit_price_change();

-- Refunds and voids (a void is a refund of the whole sale): the staff member, and who approved it.
create function app.audit_refund() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.audit_write(new.shop_id, case when new.is_void then 'sale.void' else 'refund.create' end, 'refund', new.id, null,
    jsonb_build_object('sale_id', new.sale_id, 'total_sen', new.total_sen, 'method', new.method, 'reason', new.reason),
    new.staff_id, new.approved_by);
  return null;
end
$$;
create trigger zz_audit after insert on refunds for each row execute function app.audit_refund();

create function app.audit_cash() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.audit_write(new.shop_id, case new.kind when 'cash_in' then 'cash.in' else 'cash.out' end, 'cash_movement', new.id, null,
    jsonb_build_object('sen', new.sen, 'reason', new.reason, 'shift_id', new.shift_id), new.staff_id);
  return null;
end
$$;
create trigger zz_audit after insert on cash_movements for each row execute function app.audit_cash();

-- Shift close, with the cash variance (counted minus expected), and later edits of the counted cash or float.
create function app.audit_shift() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.closed_at is not null and (tg_op = 'INSERT' or old.closed_at is null) then
    perform app.audit_write(new.shop_id, 'shift.close', 'shift', new.id, null,
      jsonb_build_object('expected_cash_sen', new.expected_cash_sen, 'counted_cash_sen', new.counted_cash_sen,
        'variance_sen', new.counted_cash_sen - new.expected_cash_sen, 'opening_float_sen', new.opening_float_sen),
      new.closed_by);
  elsif tg_op = 'UPDATE' and (new.counted_cash_sen is distinct from old.counted_cash_sen
                              or new.opening_float_sen is distinct from old.opening_float_sen) then
    perform app.audit_write(new.shop_id, 'shift.edit', 'shift', new.id,
      jsonb_build_object('counted_cash_sen', old.counted_cash_sen, 'opening_float_sen', old.opening_float_sen),
      jsonb_build_object('counted_cash_sen', new.counted_cash_sen, 'opening_float_sen', new.opening_float_sen),
      new.edited_by, new.edited_by);
  end if;
  return null;
end
$$;
create trigger zz_audit after insert or update on shifts for each row execute function app.audit_shift();

-- Stock adjustments: every movement that is not part of a sale, refund or pre-order collection.
create function app.audit_stock() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.type in ('sale', 'refund_return', 'preorder_collect') then
    return null;
  end if;
  perform app.audit_write(new.shop_id, 'stock.' || new.type, 'stock_movement', new.id, null,
    jsonb_build_object('variant_id', new.variant_id, 'qty', new.qty, 'unit_cost_sen', new.unit_cost_sen,
                       'reason', new.reason, 'supplier_name', new.supplier_name),
    new.staff_id);
  return null;
end
$$;
create trigger zz_audit after insert on stock_movements for each row execute function app.audit_stock();

-- Billing changes (plan, status, dates). The Stripe ids are left out.
create function app.audit_billing() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if (new.plan, new.plan_status, new.trial_ends_at, new.current_period_end) is distinct from
     (old.plan, old.plan_status, old.trial_ends_at, old.current_period_end) then
    perform app.audit_write(new.id, 'billing.change', 'shop', new.id::text,
      jsonb_build_object('plan', old.plan, 'plan_status', old.plan_status, 'trial_ends_at', old.trial_ends_at, 'current_period_end', old.current_period_end),
      jsonb_build_object('plan', new.plan, 'plan_status', new.plan_status, 'trial_ends_at', new.trial_ends_at, 'current_period_end', new.current_period_end));
  end if;
  return null;
end
$$;
create trigger zz_audit after update on shops for each row execute function app.audit_billing();
