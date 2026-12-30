-- What a tablet sends after the fact. Something that already happened at the counter (a sale, refund, shift close, cash or
-- stock movement) is KEPT and FLAGGED, never refused, unless it is malformed, a replay with other contents, or belongs to
-- another shop or device. Every function here starts from its live definition.

-- A sale may name a shift the server does not have (yet): it is kept and flagged. Another shop's shift is still refused.
alter table sales drop constraint sales_shift_id_fkey;
drop trigger zz_check_tenant_refs on sales;
create trigger zz_check_tenant_refs before insert or update on sales for each row
  execute function app.check_tenant_refs('applied_promotion_ids:promotions[]', 'cart_promotion_id:promotions', 'preorder_id:preorders',
                                         'staff_id:staff', 'shift_id:shifts');

-- The owner is told when the person named may not have done this: unknown, switched off, or (with p_perm) not allowed.
create function app.flag_staff(p_staff text, p_perm text, p_action text, p_record text, p_pct numeric default null) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_reason text;
begin
  select case when not s.active then 'off' when p_perm is not null and not app.staff_can(p_staff, p_perm, p_pct) then 'not_allowed' else '' end
    into v_reason from staff s where s.shop_id = v_shop and s.id = p_staff;
  v_reason := coalesce(v_reason, 'unknown');
  if v_reason <> '' and not exists (select 1 from owner_flags f where f.shop_id = v_shop and f.kind = 'no_permission' and f.record_id = p_record
                                       and f.detail ->> 'action' = p_action and f.detail ->> 'staff_id' is not distinct from p_staff) then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('no_permission', coalesce(app.caller_device(), 'BO'), coalesce(p_record, ''),
            jsonb_build_object('action', p_action, 'staff_id', p_staff, 'reason', v_reason,
                               'name', (select name from staff where shop_id = v_shop and id = p_staff)));
  end if;
end
$$;
revoke all on function app.flag_staff(text, text, text, text, numeric) from public, anon, authenticated;

-- A PIN approval that could not be checked.
create function app.flag_unproven(p_claimed text, p_action text, p_record text) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  insert into owner_flags (kind, device_id, record_id, detail)
  values ('approval_unverified', coalesce(app.caller_device(), 'BO'), coalesce(p_record, ''),
          jsonb_build_object('claimed_approver', p_claimed, 'action', p_action,
                             'name', (select name from staff where shop_id = app.active_shop_id() and id = p_claimed)))
$$;
revoke all on function app.flag_unproven(text, text, text) from public, anon, authenticated;

-- Stock that moved, against the lines: both are arrays of {variant_id, qty}.
create function app.flag_stock(p_device text, p_record text, p_receipt text, p_want jsonb, p_moved jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_diff jsonb;
begin
  select jsonb_agg(jsonb_build_object('variant_id', x.variant_id, 'name', (select v.name from variants v
                     where v.shop_id = app.active_shop_id() and v.id = x.variant_id), 'expected', x.want, 'moved', x.moved))
    into v_diff
    from (select u.variant_id, sum(u.want) as want, sum(u.moved) as moved
            from (select e ->> 'variant_id' as variant_id, (e ->> 'qty')::bigint as want, 0::bigint as moved from jsonb_array_elements(p_want) e
                  union all
                  select e ->> 'variant_id', 0, (e ->> 'qty')::bigint from jsonb_array_elements(p_moved) e) u
           group by u.variant_id having sum(u.want) <> sum(u.moved)) x;
  if v_diff is not null then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('stock_mismatch', p_device, p_record, jsonb_build_object('receipt_no', p_receipt, 'items', v_diff));
  end if;
end
$$;
revoke all on function app.flag_stock(text, text, text, jsonb, jsonb) from public, anon, authenticated;

-- Points given back expire like points earned today.
create function app.restore_expiry(p_shop uuid) returns timestamptz
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select now() + make_interval(months => expiry_months) from loyalty_settings where shop_id = p_shop $$;
revoke all on function app.restore_expiry(uuid) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION app.check_action_permission(p jsonb, p_kind text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_shop uuid := app.active_shop_id();
  v_actor text;
  v_by text := nullif(p ->> 'approved_by', '');
  s jsonb;
  m jsonb;
  v_pct numeric;
  v_old_closed timestamptz;
  v_old_status text;
  v_proven boolean;
  v_perm text;
  v_rec text;
begin
  if p_kind = 'sale' then
    s := p -> 'sale';
    v_actor := s ->> 'staff_id';
    perform app.flag_staff(v_actor, 'sell', 'sale', s ->> 'id');
    if is_int(s -> 'manual_discount_sen') and (s ->> 'manual_discount_sen')::bigint > 0 and is_int(s -> 'subtotal_sen') then
      -- The smallest limit whose rounded amount covers the discount: d <= floor((subtotal * limit + 50) / 100).
      v_pct := ((s ->> 'manual_discount_sen')::numeric * 100 - 50) / greatest((s ->> 'subtotal_sen')::numeric, 1);
      if v_by is null or v_by = v_actor then
        perform app.flag_staff(v_actor, 'manual_discount', 'discount', s ->> 'id', v_pct);
        -- Above what any cashier may give, the seller's own PIN must show: a tablet's word for who sold is not enough.
        if v_pct > coalesce((select max(max_discount_pct) from shop_roles where shop_id = v_shop and preset = 'cashier'), 0)
           and not app.verify_approval(p, 'sale', v_actor) then
          perform app.audit_write(v_shop, 'sale.approval_unverified', 'sale', s ->> 'id', null,
            jsonb_build_object('manual_discount_sen', (s ->> 'manual_discount_sen')::bigint, 'subtotal_sen', s -> 'subtotal_sen'),
            v_actor, null, false, v_actor);
          perform app.flag_unproven(v_actor, 'own_discount', s ->> 'id');
        end if;
      else
        perform app.flag_staff(v_by, 'manual_discount', 'discount', s ->> 'id', v_pct);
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
      v_rec := coalesce(v_rec, m ->> 'id');
      perform app.flag_staff(coalesce(v_by, v_actor), v_perm, 'stock', v_rec);
      if v_by is not null then
        perform app.flag_staff(v_actor, null, 'stock', v_rec);
      end if;
    end loop;
    if v_by is not null and not app.verify_approval(p, 'stock', v_by) then
      perform app.flag_unproven(v_by, 'stock', v_rec);
    end if;

  elsif p_kind = 'shift' then
    s := p -> 'shift';
    if jsonb_typeof(s) = 'object' and s ->> 'closed_at' is not null then
      select closed_at into v_old_closed from shifts where shop_id = v_shop and id = s ->> 'id';
      if not found or v_old_closed is null then
        perform app.flag_staff(coalesce(v_by, s ->> 'closed_by'), 'close_shift', 'shift_close', s ->> 'id');
        if v_by is not null then
          perform app.flag_staff(s ->> 'closed_by', null, 'shift_close', s ->> 'id');
          if not app.verify_approval(p, 'shift', v_by) then
            perform app.flag_unproven(v_by, 'shift_close', s ->> 'id');
          end if;
        end if;
      end if;
    end if;

  elsif p_kind = 'cash' then
    m := p -> 'movement';
    if jsonb_typeof(m) = 'object' then
      perform app.flag_staff(coalesce(v_by, m ->> 'staff_id'), 'cash_in_out', 'cash', m ->> 'id');
      if v_by is not null then
        perform app.flag_staff(m ->> 'staff_id', null, 'cash', m ->> 'id');
        if not app.verify_approval(p, 'cash', v_by) then
          perform app.flag_unproven(v_by, 'cash', m ->> 'id');
        end if;
      end if;
    end if;

  elsif p_kind = 'preorder' then
    s := p -> 'preorder';
    if jsonb_typeof(s) = 'object' and s ->> 'status' = 'cancelled' then
      select status into v_old_status from preorders where shop_id = v_shop and id = s ->> 'id';
      if v_old_status is distinct from 'cancelled' then
        -- It happened at the counter (its refund is kept too), so it is kept and said. An approver the shop has never
        -- had is no approval.
        if v_by is not null and not app.staff_known(v_by) then
          raise exception 'rejected: bad staff';
        end if;
        if app.staff_known(coalesce(v_by, s ->> 'cancelled_by')) then
          perform app.flag_staff(coalesce(v_by, s ->> 'cancelled_by'), 'edit_preorders', 'preorder', s ->> 'id');
          perform app.flag_staff(coalesce(s ->> 'cancelled_by', v_by), null, 'preorder', s ->> 'id');
        end if;
        v_proven := v_by is not null and app.verify_approval(p, 'preorder', v_by);
        if v_by is not null and not v_proven then
          perform app.flag_unproven(v_by, 'preorder', s ->> 'id');
        end if;
        perform app.audit_write(v_shop, 'preorder.cancel', 'preorder', s ->> 'id', null,
          jsonb_build_object('reason', s ->> 'cancel_reason'), s ->> 'staff_id', v_by, v_proven, null);
      end if;
    end if;

  elsif p_kind = 'refund' then
    s := p -> 'refund';
    v_by := nullif(s ->> 'approved_by', '');
    -- (The refund function itself refuses an approver the shop has never had.)
    if v_by is not null and app.staff_known(v_by) then
      perform app.flag_staff(v_by, 'refund', 'refund', s ->> 'id');
      perform app.flag_staff(s ->> 'staff_id', null, 'refund', s ->> 'id');
      if app.verify_approval(p, 'refund', v_by) then
        perform set_config('app.refund_verified', v_shop::text || '|' || coalesce(s ->> 'id', '') || '|' || v_by, true);
      else
        perform app.flag_unproven(v_by, 'refund', s ->> 'id');
      end if;
    end if;

  elsif p_kind in ('catalog_item', 'item_rename') then
    if v_by is not null and app.staff_can(v_by, 'catalog') and not app.verify_approval(p, p_kind, v_by) then
      raise exception 'rejected: approval proof invalid';
    end if;
  end if;
end
$function$;

-- ---------------------------------------------------------------------------
-- What a promotion was worth: earlier versions are kept, so a promotion changed or switched off after an offline sale
-- does not make that sale look wrong. (The audit log trims large values, so it cannot be used for this.) A version in
-- app.promotion_history is what the row was until replaced_at.
-- ---------------------------------------------------------------------------
create table app.promotion_history (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops (id) on delete cascade,
  tbl text not null check (tbl in ('promotions', 'campaigns')),
  row_id text not null,
  old_row jsonb not null,
  replaced_at timestamptz not null default now()
);
create index promotion_history_row_idx on app.promotion_history (shop_id, tbl, row_id, replaced_at);
revoke all on app.promotion_history from public, anon, authenticated, service_role;

create function app.keep_promotion_version() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  if tg_op = 'UPDATE' and to_jsonb(new) - 'updated_at' - 'name' - 'display_order' = to_jsonb(old) - 'updated_at' - 'name' - 'display_order' then
    return null;
  end if;
  -- (A shop being removed takes its history with it: nothing is added for it then.)
  if exists (select 1 from shops where id = old.shop_id) then
    insert into app.promotion_history (shop_id, tbl, row_id, old_row) values (old.shop_id, tg_table_name, old.id, to_jsonb(old));
  end if;
  return null;
end
$$;
revoke all on function app.keep_promotion_version() from public, anon, authenticated, service_role;
create trigger zz_keep_version after update or delete on promotions for each row execute function app.keep_promotion_version();
create trigger zz_keep_version after update or delete on campaigns for each row execute function app.keep_promotion_version();

-- A promotion as it is now, and as it was at any time since p_at (10 minutes of clock slack).
create function app.promotion_versions(p_shop uuid, p_id text, p_at timestamptz) returns setof jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select to_jsonb(p) from promotions p where p.shop_id = p_shop and p.id = p_id
  union all
  select h.old_row from app.promotion_history h
   where h.shop_id = p_shop and h.tbl = 'promotions' and h.row_id = p_id and h.replaced_at > p_at - interval '10 minutes'
$$;
revoke all on function app.promotion_versions(uuid, text, timestamptz) from public, anon, authenticated, service_role;

create function app.campaign_ran(p_shop uuid, p_id text, p_at timestamptz) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(bool_or((v ->> 'active')::boolean and not coalesce((v ->> 'is_draft')::boolean, false)
                          and p_at >= (v ->> 'starts_at')::timestamptz
                          and (v ->> 'ends_at' is null or p_at < (v ->> 'ends_at')::timestamptz)), false)
    from (select to_jsonb(c) as v from campaigns c where c.shop_id = p_shop and c.id = p_id
          union all
          select h.old_row from app.promotion_history h
           where h.shop_id = p_shop and h.tbl = 'campaigns' and h.row_id = p_id and h.replaced_at > p_at - interval '10 minutes') x
$$;
revoke all on function app.campaign_ran(uuid, text, timestamptz) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- What an item cost, how many of it a bill could hold, and its category, before each edit: a table's line, or a
-- promotion, is judged by what was in force since it was taken. That an item was edited is no excuse by itself: the time
-- of a line is the tablet's word.
-- ---------------------------------------------------------------------------
create table app.catalog_history (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops (id) on delete cascade,
  tbl text not null check (tbl in ('variants', 'item_addons', 'items')),
  row_id text not null,
  old_row jsonb not null,
  replaced_at timestamptz not null default now()
);
create index catalog_history_row_idx on app.catalog_history (shop_id, tbl, row_id, replaced_at);
revoke all on app.catalog_history from public, anon, authenticated, service_role;

-- The columns to keep are the trigger's arguments. An edit that changes none of them adds nothing.
create function app.keep_catalog_version() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_old jsonb;
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  select jsonb_object_agg(e.key, e.value) into v_old from jsonb_each(to_jsonb(old)) e where e.key = any (tg_argv);
  if tg_op = 'UPDATE' and to_jsonb(new) @> v_old then
    return null;
  end if;
  -- (A shop being removed takes its history with it: nothing is added for it then.)
  if exists (select 1 from shops where id = old.shop_id) then
    insert into app.catalog_history (shop_id, tbl, row_id, old_row) values (old.shop_id, tg_table_name, old.id, v_old);
  end if;
  return null;
end
$$;
revoke all on function app.keep_catalog_version() from public, anon, authenticated, service_role;
create trigger zz_keep_version after update or delete on variants for each row
  execute function app.keep_catalog_version('price_sen', 'sold_by', 'open_price', 'open_price_min_sen', 'open_price_max_sen');
create trigger zz_keep_version after update or delete on item_addons for each row
  execute function app.keep_catalog_version('item_id', 'price_sen');
create trigger zz_keep_version after update or delete on items for each row
  execute function app.keep_catalog_version('min_qty', 'max_qty', 'category_id');

-- The earlier versions of a row that were in force at any time since p_at (10 minutes of clock slack); none without p_at.
create function app.catalog_versions(p_shop uuid, p_tbl text, p_id text, p_at timestamptz) returns setof jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select h.old_row from app.catalog_history h
   where h.shop_id = p_shop and h.tbl = p_tbl and h.row_id = p_id and h.replaced_at > p_at - interval '10 minutes'
$$;
revoke all on function app.catalog_versions(uuid, text, text, timestamptz) from public, anon, authenticated, service_role;

-- The sum of the p_n largest units: p_rows is [{"v": value of one unit, "q": units}].
create function app.top_units(p_rows jsonb, p_n numeric) returns numeric
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(v * greatest(0, least(q, p_n - before))), 0)
    from (select v, q, coalesce(sum(q) over (order by v desc, i rows between unbounded preceding and 1 preceding), 0) as before
            from (select (e.value ->> 'v')::numeric as v, (e.value ->> 'q')::numeric as q, e.ordinality as i
                    from jsonb_array_elements(p_rows) with ordinality e) a) b
$$;
revoke all on function app.top_units(jsonb, numeric) from public, anon, authenticated, service_role;

-- An upper limit on what one version of an item promotion can give on the lines naming it (src/domain/promotions). Never
-- below what the till would give; null when it cannot be told. p_subtotal is the whole bill before discounts.
create function app.item_promotion_limit(p_shop uuid, p_at timestamptz, p_promo jsonb, p_lines jsonb, p_subtotal bigint) returns numeric
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r jsonb := p_promo -> 'rule';
  sc jsonb := p_promo -> 'scope';
  o jsonb := coalesce(p_promo -> 'optional_settings', '{}'::jsonb);
  v_type text := r ->> 'type';
  v_max numeric := (o ->> 'maxSets')::numeric;
  v_sets jsonb;
  l jsonb;
  vv variants;
  v_cats text[];
  v_scope boolean;
  v_reward boolean;
  v_price numeric;
  v_qty numeric;
  v_save numeric;
  v_all jsonb := '[]';   -- unit prices of the lines in the promotion
  v_saves jsonb := '[]'; -- savings per unit (reward units only, for buy-different)
  v_pools jsonb := '{}';
  v_units numeric := 0;
  v_line_sum numeric := 0;
  v_out numeric := 0;
  v_size numeric;
  v_groups numeric;
  k record;
begin
  if sc ->> 'kind' is distinct from 'items' then
    return 0;
  end if;
  if p_subtotal < coalesce((o ->> 'minSpendSen')::numeric, 0) then
    return 0;
  end if;
  v_sets := case v_type when 'combo_fixed' then r -> 'slots' else jsonb_build_array(sc) end;
  for l in select e from jsonb_array_elements(p_lines) e where not is_int(e -> 'weight_g') loop
    select * into vv from variants where shop_id = p_shop and id = l ->> 'variant_id';
    -- (Its category now, and any it had since the sale.)
    select coalesce(array_agg(c) filter (where c is not null), '{}') into v_cats from (
      select category_id as c from items where shop_id = p_shop and id = vv.item_id
      union all select h ->> 'category_id' from app.catalog_versions(p_shop, 'items', vv.item_id, p_at) h) x;
    v_scope := vv.id is null or exists (select 1 from jsonb_array_elements(v_sets) x
                  where coalesce(x -> 'variantIds', '[]') ? vv.id or coalesce(x -> 'categoryIds', '[]') ?| v_cats);
    v_reward := v_type = 'bxgy_different' and (vv.id is null
                  or coalesce(r -> 'rewardVariantIds', '[]') ? vv.id or coalesce(r -> 'rewardCategoryIds', '[]') ?| v_cats);
    continue when not (v_scope or v_reward);
    v_price := (l ->> 'unit_price_sen')::numeric;
    v_qty := greatest(0, (l ->> 'qty')::numeric);
    v_save := case
      when v_type = 'percent_off' then div(v_price * (r ->> 'bp')::numeric + 5000, 10000)
      when v_type = 'amount_off' then least((r ->> 'sen')::numeric, v_price)
      when v_type = 'fixed_price' then greatest(0, v_price - (r ->> 'sen')::numeric)
      when r -> 'reward' ->> 'type' = 'percent' then div(v_price * (r -> 'reward' ->> 'bp')::numeric + 5000, 10000)
      when r -> 'reward' ->> 'type' = 'fixed_price' then greatest(0, v_price - (r -> 'reward' ->> 'sen')::numeric)
      else v_price end;
    v_units := v_units + v_qty;
    v_line_sum := v_line_sum + case when v_type = 'percent_off' then div(v_price * v_qty * (r ->> 'bp')::numeric + 5000, 10000)
                                    else v_save * v_qty end;
    v_all := v_all || jsonb_build_object('v', v_price, 'q', v_qty);
    if v_type <> 'bxgy_different' or v_reward then
      v_saves := v_saves || jsonb_build_object('v', v_save, 'q', v_qty);
    end if;
    v_pools := jsonb_set(v_pools, array[l ->> 'variant_id'],
                         coalesce(v_pools -> (l ->> 'variant_id'), '[]') || jsonb_build_object('v', v_save, 'q', v_qty));
  end loop;

  if v_type in ('percent_off', 'amount_off', 'fixed_price') then
    v_out := case when v_max is null then v_line_sum else app.top_units(v_saves, v_max) end;
  elsif v_type in ('buy_x_get_y', 'bxgy_different') then
    v_groups := div(v_units, (r ->> 'buyQty')::numeric + (r ->> 'getQty')::numeric);
    v_out := app.top_units(v_saves, least(v_groups, coalesce(v_max, v_groups)) * (r ->> 'getQty')::numeric);
  elsif v_type = 'bxgy_same' then
    for k in select key, value from jsonb_each(v_pools) loop
      select div(sum((e ->> 'q')::numeric), (r ->> 'buyQty')::numeric + (r ->> 'getQty')::numeric) into v_groups
        from jsonb_array_elements(k.value) e;
      v_out := v_out + app.top_units(k.value, v_groups * (r ->> 'getQty')::numeric);
    end loop;
    if v_max is not null then
      v_out := least(v_out, app.top_units(v_saves, v_max * (r ->> 'getQty')::numeric));
    end if;
  elsif v_type in ('bundle_price', 'combo_fixed') then
    v_size := case v_type when 'bundle_price' then (r ->> 'qty')::numeric else jsonb_array_length(r -> 'slots') end;
    v_groups := div(v_units, v_size);
    v_groups := least(v_groups, coalesce(v_max, v_groups), 1000);
    for i in 1 .. v_groups::integer loop
      v_out := greatest(v_out, app.top_units(v_all, i * v_size) - i * (r ->> 'sen')::numeric);
    end loop;
  else
    return null;
  end if;
  return least(v_out, coalesce((o ->> 'capSen')::numeric, v_out));
exception when others then
  return null;
end
$$;
revoke all on function app.item_promotion_limit(uuid, timestamptz, jsonb, jsonb, bigint) from public, anon, authenticated, service_role;

-- The same for a discount on the whole bill; p_base is at least what it was taken on.
create function app.bill_promotion_limit(p_promo jsonb, p_base numeric, p_subtotal bigint) returns numeric
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  r jsonb := p_promo -> 'rule';
  o jsonb := coalesce(p_promo -> 'optional_settings', '{}'::jsonb);
  v numeric;
begin
  if p_promo -> 'scope' ->> 'kind' is distinct from 'cart' or p_subtotal < coalesce((o ->> 'minSpendSen')::numeric, 0) then
    return 0;
  end if;
  v := case r ->> 'type'
         when 'percent_off' then div(greatest(p_base, 0) * (r ->> 'bp')::numeric + 5000, 10000)
         when 'amount_off' then least((r ->> 'sen')::numeric, greatest(p_base, 0))
         else 0 end;
  return least(v, coalesce((o ->> 'capSen')::numeric, v));
exception when others then
  return null;
end
$$;
revoke all on function app.bill_promotion_limit(jsonb, numeric, bigint) from public, anon, authenticated, service_role;

-- A promotion discount against what it names. p_skip_lines: the lines are a pre-order's own frozen ones, so only what is
-- above their sum is checked. p_keyed: the frozen lines of an order being keyed in, where a line
-- keeps its share of a whole-bill promotion without naming it.
create function app.promotion_flags(p_shop uuid, p_at timestamptz, p_lines jsonb, p_promo bigint, p_subtotal bigint,
                                    p_cart text, p_skip_lines boolean, p_keyed boolean) returns text[]
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  n_flags text[] := '{}';
  v_lines jsonb := case when jsonb_typeof(p_lines) = 'array' then p_lines else '[]'::jsonb end;
  v_line_promo numeric;
  v_excess numeric;
  v_group record;
  v_ver jsonb;
  v_limit numeric;
  v_one numeric;
  v_known boolean;
  v_ran boolean;
  v_items numeric := 0;
  v_bill numeric := null;
  v_unbounded boolean := false;
begin
  select coalesce(sum((e ->> 'promotion_discount_sen')::bigint), 0) into v_line_promo
    from jsonb_array_elements(v_lines) e where is_int(e -> 'promotion_discount_sen');
  v_excess := p_promo - v_line_promo;
  if not p_skip_lines then
    for v_group in
      select e ->> 'promotion_id' as id, sum((e ->> 'promotion_discount_sen')::bigint) as given,
             jsonb_agg(e) as lines
        from jsonb_array_elements(v_lines) e
       where is_int(e -> 'promotion_discount_sen') and e ->> 'promotion_id' is not null
       group by 1
    loop
      continue when v_group.given <= 0;
      v_known := false;
      v_ran := false;
      v_limit := 0;
      for v_ver in select * from app.promotion_versions(p_shop, v_group.id, p_at) loop
        v_known := true;
        continue when not app.campaign_ran(p_shop, v_ver ->> 'campaign_id', p_at);
        v_ran := true;
        v_one := app.item_promotion_limit(p_shop, p_at, v_ver, v_group.lines, p_subtotal);
        v_limit := case when v_one is null or v_limit is null then null else greatest(v_limit, v_one) end;
      end loop;
      if not v_known then
        n_flags := array_append(n_flags, 'promotion_unknown');
      elsif not v_ran then
        n_flags := array_append(n_flags, 'promotion_not_running');
      elsif v_limit is null then
        v_unbounded := true;
      else
        v_items := v_items + v_limit;
        if not p_keyed and v_group.given > v_limit then
          n_flags := array_append(n_flags, 'promotion_over_value');
        end if;
      end if;
    end loop;
    if not p_keyed and exists (select 1 from jsonb_array_elements(v_lines) e
                where is_int(e -> 'promotion_discount_sen') and (e ->> 'promotion_discount_sen')::bigint > 0 and e ->> 'promotion_id' is null) then
      n_flags := array_append(n_flags, 'promotion_unknown');
    end if;
  end if;

  if p_keyed then
    -- The largest any bill promotion running then could give (the frozen lines cannot name one).
    for v_ver in
      select x from (select to_jsonb(p) as x from promotions p where p.shop_id = p_shop
                     union all
                     select h.old_row from app.promotion_history h where h.shop_id = p_shop and h.tbl = 'promotions'
                       and h.replaced_at > p_at - interval '10 minutes') a
       where x -> 'scope' ->> 'kind' = 'cart'
    loop
      continue when not app.campaign_ran(p_shop, v_ver ->> 'campaign_id', p_at);
      v_one := app.bill_promotion_limit(v_ver, p_subtotal, p_subtotal);
      v_bill := case when v_one is null then p_subtotal else greatest(coalesce(v_bill, 0), v_one) end;
    end loop;
    if v_bill is null and exists (select 1 from jsonb_array_elements(v_lines) e
                where is_int(e -> 'promotion_discount_sen') and (e ->> 'promotion_discount_sen')::bigint > 0 and e ->> 'promotion_id' is null) then
      n_flags := array_append(n_flags, 'promotion_unknown');
    elsif not v_unbounded and p_promo > v_items + coalesce(v_bill, 0) then
      n_flags := array_append(n_flags, 'promotion_over_value');
    end if;
  elsif v_excess > 0 then
    if p_cart is null then
      n_flags := array_append(n_flags, 'promotion_unknown');
    else
      v_known := false;
      v_ran := false;
      v_limit := 0;
      for v_ver in select * from app.promotion_versions(p_shop, p_cart, p_at) loop
        v_known := true;
        continue when not app.campaign_ran(p_shop, v_ver ->> 'campaign_id', p_at);
        v_ran := true;
        v_one := app.bill_promotion_limit(v_ver, p_subtotal - v_line_promo, p_subtotal);
        v_limit := case when v_one is null or v_limit is null then null else greatest(v_limit, v_one) end;
      end loop;
      if not v_known then
        n_flags := array_append(n_flags, 'promotion_unknown');
      elsif not v_ran then
        n_flags := array_append(n_flags, 'promotion_not_running');
      elsif v_excess > v_limit then
        n_flags := array_append(n_flags, 'promotion_over_value');
      end if;
    end if;
  end if;
  return n_flags;
end
$$;
revoke all on function app.promotion_flags(uuid, timestamptz, jsonb, bigint, bigint, text, boolean, boolean) from public, anon, authenticated, service_role;

-- What a shift's own rows say its drawer should hold: the tablet's formula (src/counter/services/shift.ts, and the
-- back office's shift review). Only the shift's own tablet's rows: its drawer holds no other tablet's money.
create function app.shift_expected_cash(p_shop uuid, p_shift text, p_device text, p_float bigint) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select p_float
    + coalesce((select sum(s.total_sen::bigint - coalesce(s.deposit_sen, 0)) from sales s
                 where s.shop_id = p_shop and s.shift_id = p_shift and s.device_id = p_device
                   and s.status in ('completed', 'voided') and app.payment_kind(p_shop, s.payment_method) = 'cash'), 0)
    - coalesce((select sum(r.total_sen::bigint) from refunds r
                 where r.shop_id = p_shop and r.shift_id = p_shift and r.device_id = p_device
                   and app.payment_kind(p_shop, r.method) = 'cash'), 0)
    + coalesce((select sum(case c.kind when 'cash_out' then -c.sen::bigint else c.sen::bigint end) from cash_movements c
                 where c.shop_id = p_shop and c.shift_id = p_shift and c.device_id = p_device), 0)
    + coalesce((select sum(case e.kind when 'taken' then e.sen::bigint else -e.sen::bigint end) from deposit_events e
                 where e.shop_id = p_shop and e.shift_id = p_shift and e.device_id = p_device and e.kind in ('taken', 'refunded')
                   and app.payment_kind(p_shop, e.method) = 'cash'), 0)
$$;
revoke all on function app.shift_expected_cash(uuid, text, text, bigint) from public, anon, authenticated, service_role;

-- How many of each variant: the lines of an order or a sale, however they are split.
create function app.line_totals(p_lines jsonb) returns jsonb
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_object_agg(v, q), '{}') from (
    select e ->> 'variant_id' as v, sum((e ->> 'qty')::numeric) as q
      from jsonb_array_elements(case when jsonb_typeof(p_lines) = 'array' then p_lines else '[]'::jsonb end) e
     where e ->> 'variant_id' is not null
     group by 1) x
$$;
revoke all on function app.line_totals(jsonb) from public, anon, authenticated, service_role;

-- Cash put in or taken out after the shift was counted, or by a clock that is ahead: kept, and said.
select app.patch_function_text('public.sync_push_cash(jsonb)'::regprocedure,
  $f$insert into cash_movements select * from jsonb_populate_record(null::cash_movements, m);$f$,
  $f$insert into cash_movements select * from jsonb_populate_record(null::cash_movements, m);
  if exists (select 1 from shifts where shop_id = v_shop and id = m->>'shift_id' and closed_at is not null) then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('late_cash', app.caller_device(), m->>'id',
            jsonb_build_object('shift_id', m->>'shift_id', 'kind', m->>'kind', 'sen', (m->>'sen')::bigint));
  end if;
  if (m->>'created_at')::timestamptz > now() + interval '10 minutes' then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('time_ahead', app.caller_device(), m->>'id', jsonb_build_object('what', 'cash'));
  end if;$f$);

-- The table order a sale pays part of, as the server holds it. A sale is taken as a table's only when the order is one
-- of this shop, at the tablet's outlet, and every line of the sale is one of that order's (the same item, as many as the
-- sale says it pays of it). Anything else is checked as a sale over the counter, whatever it says about a table.
-- state: 'none' no such claim or no such order (app.open_order_review_flags says so), 'other_outlet', 'differs', 'ok'.
create function app.table_sale(p_shop uuid, s jsonb, ls jsonb, out state text, out order_id text)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  o open_orders;
  v_dev text := app.caller_device();
  v_claim jsonb;
  v_lines jsonb;
begin
  state := 'none';
  if coalesce(s ->> 'open_order_id', '') = '' then
    return;
  end if;
  order_id := app.live_order(p_shop, s ->> 'open_order_id');
  if order_id is null then
    return;
  end if;
  select * into o from open_orders x where x.shop_id = p_shop and x.id = order_id;
  if v_dev is not null and o.outlet_id is distinct from app.device_outlet(p_shop, v_dev)
     and o.outlet_id is distinct from app.device_outlet_at(p_shop, v_dev, least(coalesce((s ->> 'created_at')::timestamptz, now()), now())) then
    state := 'other_outlet';
    order_id := null;
    return;
  end if;
  select coalesce(jsonb_object_agg(v, q), '{}') into v_claim from (
    select l.variant_id as v, sum(i.qty) as q
      from app.order_items(s -> 'open_order_items') i
      join open_order_lines l on l.shop_id = p_shop and l.id = i.line_id and l.order_id = table_sale.order_id
     group by 1) x;
  v_lines := app.line_totals(ls);
  if v_claim = v_lines and v_claim <> '{}'::jsonb then
    state := 'ok';
  else
    state := 'differs';
    order_id := null;
  end if;
end
$$;
revoke all on function app.table_sale(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.sale_review_flags(p_shop uuid, s jsonb, ls jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  l jsonb;
  a jsonb;
  v variants;
  n_flags text[] := '{}';
  -- Only a pre-order paid at its own frozen prices keeps them: any other sale is compared with the catalogue.
  v_pre boolean := coalesce(s ->> 'source', '') = 'preorder' and coalesce(s ->> 'open_order_id', '') = ''
    and exists (select 1 from preorders po where po.shop_id = p_shop and po.id = s ->> 'preorder_id' and po.frozen_lines is not null
                   and preorder_sale_lines_match(po.frozen_lines, coalesce(ls, '[]'::jsonb)));
  st settings;
  vch vouchers;
  v_at timestamptz;
  v_promo bigint;
  v_disc bigint;
  v_base bigint;
  v_addons bigint;
  v_unit bigint;
  v_typed bigint;
  v_cur integer;
  v_sold text;
  v_weighed boolean;
  r record;
  v_active boolean;
  v_table record;
  -- When a table's line was taken: a price the item had since then is as good as today's. Null for any other line.
  v_since timestamptz;
begin
  select * into v_table from app.table_sale(p_shop, s, ls);
  select * into st from settings where shop_id = p_shop and id = 'settings';
  for l in select e from jsonb_array_elements(case when jsonb_typeof(ls) = 'array' then ls else '[]'::jsonb end) e loop
    select * into v from variants where shop_id = p_shop and id = l ->> 'variant_id';
    if not found then
      n_flags := array_append(n_flags, 'variant_missing');
      continue;
    end if;
    if st.id is not null and is_int(l -> 'sst_rate_bp') and (l ->> 'sst_rate_bp')::bigint <>
         (case when st.sst_enabled and coalesce((select i.sst_applicable from items i where i.shop_id = p_shop and i.id = v.item_id), true)
              then st.sst_rate_bp else 0 end) then
      n_flags := array_append(n_flags, 'sst_differs');
    end if;
    v_unit := case when is_int(l -> 'unit_price_sen') then (l ->> 'unit_price_sen')::bigint end;
    v_since := null;
    if v_table.order_id is not null then
      select min(o.added_at) into v_since from open_order_lines o
       where o.shop_id = p_shop and o.order_id = v_table.order_id and o.variant_id = v.id and o.unit_price_sen = v_unit;
    end if;
    v_addons := 0;
    if addons_valid(coalesce(l -> 'addons', '[]'::jsonb)) then
      for a in select e from jsonb_array_elements(coalesce(l -> 'addons', '[]'::jsonb)) e loop
        v_addons := v_addons + (a ->> 'priceSen')::bigint;
        if not v_pre then
          select ia.price_sen into v_cur from item_addons ia where ia.shop_id = p_shop and ia.item_id = v.item_id and ia.id = a ->> 'addonId';
          if (not found or v_cur <> (a ->> 'priceSen')::integer)
             and not exists (select 1 from app.catalog_versions(p_shop, 'item_addons', a ->> 'addonId', v_since) h
                              where h ->> 'item_id' = v.item_id and (h ->> 'price_sen')::bigint = (a ->> 'priceSen')::bigint) then
            n_flags := array_append(n_flags, 'addon_price_differs');
          end if;
        end if;
      end loop;
    end if;
    v_weighed := is_int(l -> 'weight_g');
    v_sold := case when jsonb_typeof(l -> 'sold_by') = 'string' then l ->> 'sold_by' else 'unit' end;

    if v_weighed or v_sold <> 'unit' then
      if v_sold is distinct from v.sold_by then
        n_flags := array_append(n_flags, 'sold_by_differs');
      end if;
      if not v_pre and v_weighed and v_unit is not null and is_int(l -> 'rate_sen')
         and v_unit <> (((l ->> 'rate_sen')::bigint * (l ->> 'weight_g')::bigint + (case when v_sold = 'kg' then 500 else 50 end))
                        / (case when v_sold = 'kg' then 1000 else 100 end) + v_addons) then
        n_flags := array_append(n_flags, 'price_differs');
      end if;
      if not v_pre and (not is_int(l -> 'rate_sen') or (l ->> 'rate_sen')::bigint <> v.price_sen)
         and not exists (select 1 from app.catalog_versions(p_shop, 'variants', v.id, v_since) h
                          where is_int(l -> 'rate_sen') and h ->> 'sold_by' = v_sold and (h ->> 'price_sen')::bigint = (l ->> 'rate_sen')::bigint) then
        n_flags := array_append(n_flags, 'price_differs');
      end if;
    elsif v.sold_by <> 'unit' then
      n_flags := array_append(n_flags, 'sold_by_differs');
    elsif not v_pre and v_unit is not null then
      v_typed := v_unit - v_addons;
      if jsonb_typeof(l -> 'open_price') = 'boolean' and (l ->> 'open_price')::boolean then
        -- An open-price line: the typed price (unit price less add-ons) must sit inside the variant's limits.
        if (not v.open_price or v_typed < v.open_price_min_sen or v_typed > v.open_price_max_sen)
           and not exists (select 1 from app.catalog_versions(p_shop, 'variants', v.id, v_since) h
                            where (h ->> 'open_price')::boolean and v_typed >= coalesce((h ->> 'open_price_min_sen')::bigint, v_typed)
                              and v_typed <= coalesce((h ->> 'open_price_max_sen')::bigint, v_typed)) then
          n_flags := array_append(n_flags, case when v.open_price then 'open_price_outside_limits' else 'price_differs' end);
        end if;
      elsif (v.open_price or v_typed <> v.price_sen)
            and not exists (select 1 from app.catalog_versions(p_shop, 'variants', v.id, v_since) h
                             where not (h ->> 'open_price')::boolean and h ->> 'sold_by' = 'unit' and (h ->> 'price_sen')::bigint = v_typed) then
        n_flags := array_append(n_flags, 'price_differs');
      end if;
    end if;
  end loop;

  -- Bill limits per item (grams for a weighed line), as the counter's pricing applies them.
  for r in
    select i.id, i.min_qty, i.max_qty,
           sum(case when is_int(x.e -> 'weight_g') then (x.e ->> 'weight_g')::bigint
                    when is_int(x.e -> 'qty') then (x.e ->> 'qty')::bigint else 0 end) as units
      from jsonb_array_elements(case when jsonb_typeof(ls) = 'array' then ls else '[]'::jsonb end) x(e)
      join variants vv on vv.shop_id = p_shop and vv.id = x.e ->> 'variant_id'
      join items i on i.shop_id = p_shop and i.id = vv.item_id
     where (i.min_qty is not null or i.max_qty is not null)
       -- A pre-order's lines were agreed when it was keyed in; a table's are checked on the whole order (below).
       and not v_pre and v_table.order_id is null
     group by i.id, i.min_qty, i.max_qty
  loop
    if (r.min_qty is not null and r.units < r.min_qty) or (r.max_qty is not null and r.units > r.max_qty) then
      n_flags := array_append(n_flags, 'qty_outside_limits');
    end if;
  end loop;

  -- A table's bill may be paid in parts, so its limits are those of the whole order, not of this sale. The minimum: over
  -- everything put on it. The maximum: no line above it, and, on an order one tablet took alone (no merged table, none of
  -- it from the table's QR code), never more outstanding than it when a round was added, which is what the till checks
  -- (assertItemLimits). (Limits that were in force since the order was taken are as good
  -- as today's: it is flagged when it breaks them all.)
  if v_table.order_id is not null and exists (
    select 1
      from (select i.id as item_id, i.min_qty as min_now, i.max_qty as max_now, min(o.added_at) as since, max(coalesce(o.weight_g, o.qty)) as biggest,
                   sum(coalesce(o.weight_g, o.qty)) as units
              from open_order_lines o
              join variants vv on vv.shop_id = p_shop and vv.id = o.variant_id
              join items i on i.shop_id = p_shop and i.id = vv.item_id
             where o.shop_id = p_shop and o.order_id = v_table.order_id
               and (i.min_qty is not null or i.max_qty is not null)
               and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(ls) = 'array' then ls else '[]'::jsonb end) x(e)
                             join variants sv on sv.shop_id = p_shop and sv.id = x.e ->> 'variant_id' where sv.item_id = i.id)
             group by i.id, i.min_qty, i.max_qty) t
      cross join lateral (
        select t.min_now as min_qty, t.max_now as max_qty
        union all
        select (h ->> 'min_qty')::integer, (h ->> 'max_qty')::integer from app.catalog_versions(p_shop, 'items', t.item_id, t.since) h) lim
     group by t.item_id
    having bool_and(coalesce(t.units < lim.min_qty, false) or coalesce(t.biggest > lim.max_qty, false)
        or (lim.max_qty is not null
            and (select count(distinct o.device_id) from open_order_lines o
                  where o.shop_id = p_shop and o.order_id = v_table.order_id) = 1
            and not exists (select 1 from open_orders m where m.shop_id = p_shop and m.merged_into = v_table.order_id)
            and not exists (select 1 from qr_orders q where q.shop_id = p_shop and q.open_order_id = v_table.order_id)
            -- (A voided sale takes its payments away, so what was outstanding then can no longer be told.)
            and not exists (select 1 from sales x where x.shop_id = p_shop and x.open_order_id = v_table.order_id and x.status <> 'completed')
            and exists (
              select 1 from open_order_lines rd
               where rd.shop_id = p_shop and rd.order_id = v_table.order_id
                 and (select coalesce(sum(coalesce(o.weight_g, o.qty)
                        - coalesce((select sum(d.qty) from open_order_voids d
                                     where d.shop_id = p_shop and d.line_id = o.id and d.created_at <= rd.added_at), 0)
                        - coalesce((select sum(y.qty) from open_order_payments y
                                      join sales x on x.shop_id = p_shop and x.id = y.sale_id
                                     where y.shop_id = p_shop and y.line_id = o.id and x.created_at <= rd.added_at), 0)), 0)
                        from open_order_lines o
                        join variants vv on vv.shop_id = p_shop and vv.id = o.variant_id and vv.item_id = t.item_id
                       where o.shop_id = p_shop and o.order_id = v_table.order_id and o.added_at <= rd.added_at) > lim.max_qty)))) then
    n_flags := array_append(n_flags, 'qty_outside_limits');
  end if;
  if v_table.state = 'differs' then
    n_flags := array_append(n_flags, 'table_lines_differ');
  elsif v_table.state = 'other_outlet' then
    n_flags := array_append(n_flags, 'open_order_unknown');
  end if;

  -- A discount needs what it names: a promotion that was running when the sale was made, and worth that much; or a voucher.
  v_at := (s ->> 'created_at')::timestamptz;
  v_promo := case when is_int(s -> 'promotion_discount_sen') then (s ->> 'promotion_discount_sen')::bigint else 0 end;
  if v_promo > 0 and v_table.order_id is not null then
    -- The till prices a table's bill without promotions (orderCart in src/counter/services/tableOrders.ts).
    n_flags := array_append(n_flags, 'promotion_on_table');
  elsif v_promo > 0 then
    n_flags := n_flags || app.promotion_flags(p_shop, v_at, ls, v_promo,
      case when is_int(s -> 'subtotal_sen') then (s ->> 'subtotal_sen')::bigint else 0 end,
      s ->> 'cart_promotion_id', v_pre, false);
  end if;
  v_disc := case when is_int(s -> 'voucher_discount_sen') then (s ->> 'voucher_discount_sen')::bigint else 0 end;
  if v_disc > 0 then
    if nullif(btrim(s ->> 'voucher_code'), '') is null then
      n_flags := array_append(n_flags, 'voucher_no_code');
    else
      -- (An unknown, expired or used-up code is the voucher conflict the sale already carries.)
      select * into vch from vouchers where shop_id = p_shop and code = upper(btrim(s ->> 'voucher_code'));
      if found then
        v_base := case when is_int(s -> 'subtotal_sen') then (s ->> 'subtotal_sen')::bigint - v_promo else 0 end;
        if v_disc > (case vch.kind ->> 'type'
                      when 'amount' then (vch.kind ->> 'sen')::bigint
                      when 'percent' then (v_base * (vch.kind ->> 'bp')::bigint + 5000) / 10000
                      else (select price_sen::bigint from variants where shop_id = p_shop and id = vch.kind ->> 'variantId')
                    end) then
          n_flags := array_append(n_flags, 'voucher_over_value');
        end if;
        if v_base < vch.min_spend_sen then
          n_flags := array_append(n_flags, 'voucher_below_min');
        end if;
      end if;
    end if;
  end if;


  select t.active into v_active from payment_types t where t.shop_id = p_shop and t.id = s ->> 'payment_method';
  if found and not v_active then
    n_flags := array_append(n_flags, 'payment_type_inactive');
  end if;

  return coalesce((select array_agg(distinct f order by f) from unnest(n_flags) f), '{}'::text[]);
end
$function$;

-- A payload that names no order type is takeaway with no charge, and is compared like any other.
CREATE OR REPLACE FUNCTION app.order_review_flags(p_shop uuid, s jsonb, ls jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  st settings;
  v_pre boolean := coalesce(s ->> 'source', '') = 'preorder';
  v_type text := coalesce(s ->> 'order_type', 'takeaway');
  v_sc bigint;
  v_scs bigint;
  v_net bigint;
  v_want bigint := 0;
  v_want_sst bigint := 0;
  n_flags text[] := '{}';
begin
  select * into st from settings where shop_id = p_shop and id = 'settings';
  if not found then
    return n_flags;
  end if;
  v_sc := case when is_int(s -> 'service_charge_sen') then (s ->> 'service_charge_sen')::bigint else 0 end;
  v_scs := case when is_int(s -> 'service_charge_sst_sen') then (s ->> 'service_charge_sst_sen')::bigint else 0 end;
  -- A pre-order is takeaway and carries no charge, whatever the settings say.
  if not v_pre then
    if not v_type = any (st.order_types) then
      n_flags := array_append(n_flags, 'order_type_differs');
    end if;
    if v_type = any (st.service_charge_order_types) then
      select coalesce(sum((e ->> 'net_sen')::bigint), 0) into v_net
        from jsonb_array_elements(case when jsonb_typeof(ls) = 'array' then ls else '[]'::jsonb end) e
       where is_int(e -> 'net_sen');
      v_want := (v_net * st.service_charge_bp + 5000) / 10000;
    end if;
    if st.sst_enabled and st.sst_on_service_charge then
      v_want_sst := (v_want * st.sst_rate_bp + 5000) / 10000;
    end if;
  elsif v_type <> 'takeaway' then
    n_flags := array_append(n_flags, 'order_type_differs');
  end if;
  if v_sc <> v_want or v_scs <> v_want_sst then
    n_flags := array_append(n_flags, 'service_charge_differs');
  end if;
  return n_flags;
end
$function$;

CREATE OR REPLACE FUNCTION app.verify_approval(p jsonb, p_kind text, p_approver text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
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
  if app.caller_device() is null then
    return false;
  end if;
  v_bind := 'tz2|' || p_kind || '|' || app.active_shop_id() || '|' || app.caller_device() || '|' || (p ->> 'action_id') || '|' || app.approval_amount(p, p_kind)
    -- A refund's proof also names the sale and whether it voids it (approvalAmount in approval.ts).
    || case when p_kind = 'refund' then '|' || coalesce(p -> 'refund' ->> 'sale_id', '') || '|' || coalesce(p -> 'refund' ->> 'is_void', 'false') else '' end || '|' || p_approver || '|' || v_ts;
  v_mac := encode(app.hmac_sha256(v_key, convert_to(v_bind, 'UTF8')), 'hex');
  return sha256(convert_to(v_mac, 'UTF8')) = sha256(convert_to(lower(v_proof ->> 'mac'), 'UTF8'));
exception when others then
  return false;
end
$function$;

CREATE OR REPLACE FUNCTION public.begin_action(p jsonb, p_kind text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_dev text := require_device();
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  a sync_actions;
  k text;
  v jsonb;
  e jsonb;
  v_purged text;
begin
  -- A lapsed subscription (more than 7 days past its paid period) stops pushes. This is not a 'rejected:' error
  -- (those are permanent for the client): the tablet keeps the action queued and retries once the shop pays.
  -- SQLSTATE PT402 is answered as HTTP 402 by PostgREST.
  if not app.shop_can_sync(v_shop) then
    raise exception 'sync_suspended: the subscription has lapsed' using errcode = 'PT402';
  end if;
  if coalesce(p->>'action_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := (p->>'action_id')::uuid;
  -- Serialises concurrent pushes of one action, so a racing replay sees the first one's row.
  perform pg_advisory_xact_lock(7420002, hashtext(v_id::text));
  select * into a from sync_actions where action_id = v_id for update;
  if found then
    if a.shop_id = v_shop and a.payload_hash = md5(p::text) and a.kind = p_kind and a.device_id = v_dev then
      -- Only an 'ok' becomes 'duplicate'; a stored 'conflict' (or 'duplicate') replays as is,
      -- so a client whose response was lost still learns of the conflict.
      if a.result->>'status' = 'ok' then
        return jsonb_set(a.result, '{status}', '"duplicate"');
      end if;
      return a.result;
    end if;
    raise exception 'rejected: id reused';
  end if;

  for k, v in select key, value from jsonb_each(p) where key <> 'action_id' loop
    if jsonb_typeof(v) = 'object' then
      if (v->>'device_id') is distinct from v_dev then
        raise exception 'rejected: wrong device';
      end if;
    elsif jsonb_typeof(v) = 'array' then
      for e in select value from jsonb_array_elements(v) loop
        if jsonb_typeof(e) <> 'object' or (e->>'device_id') is distinct from v_dev then
          raise exception 'rejected: wrong device';
        end if;
      end loop;
    end if;
  end loop;

  -- Ownership checks look at this shop's rows only (a row of another shop is simply unknown here).
  if exists (
    select 1 from shifts
    where shop_id = v_shop
      -- (A sale or refund naming another tablet's shift already happened: it is kept and flagged.)
      and id in (p->'movement'->>'shift_id', p->'shift'->>'id')
      and device_id <> v_dev
  ) or exists (
    -- A refund is only ever the tablet's own sale. A pre-order may point at a back-office sale
    -- only when it is that sale's own existing back-office pre-order.
    select 1 from sales
    where shop_id = v_shop and id = p->'refund'->>'sale_id' and device_id <> v_dev
  ) or exists (
    select 1 from sales s
    where s.shop_id = v_shop and s.id = p->'preorder'->>'sale_id' and s.device_id <> v_dev
      and not (s.device_id = 'BO' and exists (
        select 1 from preorders o
        where o.shop_id = v_shop and o.id = p->'preorder'->>'id' and o.device_id = 'BO' and o.sale_id = s.id
      ))
  ) or exists (
    -- (A sale may name any device's pre-order: Collect & pay can run on another tablet, and a real
    -- sale is never refused. sync_push_sale settles the order.)
    select 1 from preorders
    where shop_id = v_shop and id = p->'preorder'->>'id' and device_id not in (v_dev, 'BO')
  ) then
    raise exception 'rejected: wrong device';
  end if;

  -- A refund or pre-order for a sale that a history purge removed cannot be applied. The action is
  -- answered 'rejected' (permanent: the client moves it to its problems), kept as the result so a
  -- replay gets the same answer, and handed to the owner as a flag holding the payload. This is a
  -- returned result and not an exception, because an exception would roll the flag back.
  select ps.sale_id into v_purged from purged_sales ps
  where ps.shop_id = v_shop and ps.sale_id in (p->'refund'->>'sale_id', p->'preorder'->>'sale_id') limit 1;
  if v_purged is not null then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('refund_after_purge', v_dev, v_purged,
            jsonb_build_object('action', p_kind, 'payload', p - 'action_id'));
    return finish_action(p, p_kind, jsonb_build_object('status', 'rejected', 'reason', 'sale purged'));
  end if;
  perform set_config('app.action_outlet', coalesce(app.resolve_action_outlet(p, p_kind)::text, ''), true);
  perform app.check_action_permission(p, p_kind);
  return null;
end
$function$;

CREATE OR REPLACE FUNCTION app.resolve_action_outlet(p jsonb, p_kind text)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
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
    select s.outlet_id into v_o from shifts s where s.shop_id = v_shop and s.id = v_sid and s.device_id = v_dev;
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
$function$;

-- What the server really counted for a member's sale (the tablet's own figures may differ: a tier reached meanwhile, or
-- points and credit that were short). Nothing for a sale without a member.
create function app.sale_loyalty_answer(p_shop uuid, p_sale text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select jsonb_build_object('loyalty', jsonb_build_object('points_earned', s.points_earned,
                     'points_redeemed', s.points_redeemed, 'credit_used_sen', s.credit_used_sen))
                     from sales s where s.shop_id = p_shop and s.id = p_sale and s.member_id is not null), '{}'::jsonb)
$$;
revoke all on function app.sale_loyalty_answer(uuid, text) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_push_sale(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_json_checked_1 boolean := app.check_json(p::jsonb);
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  s jsonb := p->'sale';
  v_code text;
  v_status text := 'none';
  v_used integer := null;
  vch vouchers;
  v_po preorders;
  v_prior text;
  v_review text[];
  v_seq bigint;
  v_max bigint;
  v_sid text;
  v_sdev text;
  v_sshop uuid;
  v_sopen timestamptz;
  v_sclosed timestamptz;
  v_more text[] := '{}';
begin
  v_dev := require_device();
  if jsonb_typeof(p -> 'buyer') = 'array' then
    p := jsonb_set(p, '{buyer}', 'false');
  end if;
  v_dup := begin_action(p, 'sale');
  if v_dup is not null then
    return v_dup;
  end if;

  if coalesce(s->>'receipt_no', '') !~ '^[A-Z0-9]{1,8}-[0-9]{6,}$' then
    raise exception 'rejected: bad payload';
  end if;
  if split_part(s->>'receipt_no', '-', 1) <> v_dev then
    raise exception 'rejected: wrong device';
  end if;
  -- A number far above the last one would use up the range. (A tablet new to the server may arrive with a long history.)
  v_seq := split_part(s->>'receipt_no', '-', 2)::bigint;
  select max_seq into v_max from device_receipt_seq where shop_id = v_shop and device_id = v_dev;
  if v_seq > coalesce(v_max + 100000, 10000000) then
    raise exception 'rejected: bad receipt number';
  end if;
  if jsonb_typeof(s) is distinct from 'object'
     or jsonb_typeof(coalesce(p->'lines', '[]')) <> 'array'
     or jsonb_typeof(coalesce(p->'movements', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  if exists (
    select 1 from jsonb_array_elements(coalesce(p->'lines', '[]')) l where (l->>'sale_id') is distinct from s->>'id'
  ) then
    raise exception 'rejected: bad payload';
  end if;
  perform check_sale_totals(s, p->'lines');
  -- Before the voucher is touched. A sale that happened is kept: no shift of its own means no drawer count includes it.
  v_sid := nullif(s->>'shift_id', '');
  select device_id, shop_id, opened_at, closed_at into v_sdev, v_sshop, v_sopen, v_sclosed from shifts where id = v_sid for share;
  if v_sshop <> v_shop then
    raise exception 'rejected: shift missing';
  end if;
  if v_sshop is null then
    v_more := v_more || 'no_shift'::text;
  elsif v_sdev <> v_dev then
    v_more := v_more || 'other_shift'::text;
  end if;
  -- The tablet sends a shift's sales before its close, so one after it arrived late (or was slipped in).
  if v_sclosed is not null then
    v_more := v_more || 'closed_shift'::text;
  end if;
  if (s->>'created_at')::timestamptz < v_sopen - interval '10 minutes' then
    v_more := v_more || 'before_shift'::text;
  end if;
  if (s->>'created_at')::timestamptz > now() + interval '10 minutes' then
    v_more := v_more || 'time_ahead'::text;
  end if;
  if s->>'status' is distinct from 'completed' then
    v_more := v_more || 'status_differs'::text;
  end if;

  v_code := nullif(upper(btrim(s->>'voucher_code')), '');
  if v_code is not null then
    select * into vch from vouchers where shop_id = v_shop and code = v_code for update;
    if found and vch.active
       and (vch.expires_at is null or vch.expires_at > (s->>'created_at')::timestamptz)
       and vch.used_count < vch.max_uses then
      update vouchers set used_count = used_count + 1, updated_at = now()
      where id = vch.id returning used_count into v_used;
      v_status := 'confirmed';
    else
      v_status := 'conflict';
      v_used := vch.used_count; -- null when the code is unknown
    end if;
  end if;

  v_review := app.sale_review_flags(v_shop, s, p->'lines') || app.order_review_flags(v_shop, s, p->'lines') || app.open_order_review_flags(v_shop, s) || app.deposit_review_flags(v_shop, s) || v_more;
  -- Only a void makes a sale voided.
  s := s || jsonb_build_object('status', 'completed', 'shift_id', v_sid);
  perform set_config('app.sale_review', 'on', true);
  insert into sales
  select * from jsonb_populate_record(null::sales,
    (s - 'review_flags') || jsonb_build_object('voucher_status', v_status, 'review_flags', to_jsonb(v_review)));
  perform set_config('app.sale_review', 'off', true);
  if cardinality(v_review) > 0 then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('sale_review', v_dev, s ->> 'id',
            jsonb_build_object('flags', to_jsonb(v_review), 'receipt_no', s ->> 'receipt_no'));
  end if;
  insert into sale_lines select * from jsonb_populate_recordset(null::sale_lines, coalesce(p->'lines', '[]'));
  -- A pre-order's payment is pushed before the order itself: this goes away when the order arrives (sync_push_preorder),
  -- and stays when it never does.
  if s->>'source' = 'preorder'
     and not exists (select 1 from preorders po where po.shop_id = v_shop and po.id = s->>'preorder_id') then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('preorder_missing', v_dev, s->>'id',
            jsonb_build_object('order_id', s->>'preorder_id', 'receipt_no', s->>'receipt_no'));
  end if;
  if s->>'source' = 'preorder' and (s->>'preorder_id') is not null then
    -- Collect & pay: a sale that pays an unpaid pre-order. A sale is never dropped, since the money
    -- was taken: it collects an open or ready order, forces a cancelled one to collected, and
    -- against an order that already has a sale it is kept and flagged for a possible refund.
    select * into v_po from preorders where shop_id = v_shop and id = s->>'preorder_id' for update;
    if found and v_po.frozen_lines is not null
       and not preorder_sale_lines_match(v_po.frozen_lines, coalesce(p->'lines', '[]')) then
      -- An unpaid order is paid exactly as it was priced; only discounts may differ.
      raise exception 'rejected: preorder mismatch';
    end if;
    if not found then
      -- A paid pre-order's sale is pushed before the order: an ordinary sale push. A Collect & pay
      -- sale whose order has not arrived also carries the order's collect movements.
      perform insert_movements(
        (select coalesce(jsonb_agg(m), '[]'::jsonb) from jsonb_array_elements(coalesce(p->'movements', '[]')) m
          where m->>'type' is distinct from 'preorder_collect'),
        array['sale'], s->>'id');
      perform insert_movements(
        (select coalesce(jsonb_agg(m), '[]'::jsonb) from jsonb_array_elements(coalesce(p->'movements', '[]')) m
          where m->>'type' = 'preorder_collect'),
        array['preorder_collect'], s->>'preorder_id');
    elsif v_po.sale_id is null then
      update preorders set
        status = 'collected', sale_id = s->>'id', frozen_lines = null, due_sen = null,
        version = version + 1, updated_at = (s->>'created_at')::timestamptz
      where id = v_po.id;
      perform insert_movements(p->'movements', array['preorder_collect'], v_po.id);
      if v_po.status = 'cancelled' then
        insert into owner_flags (kind, device_id, record_id, detail)
        values ('collect_conflict', v_dev, v_po.id,
                jsonb_build_object('order_id', v_po.id, 'sale_id', s->>'id', 'prior_state', 'cancelled'));
      end if;
    else
      -- Stock left once, with the first sale: this sale's movements are not written.
      v_prior := case when v_po.status = 'collected' then 'collected' else 'paid' end;
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('collect_conflict', v_dev, v_po.id,
              jsonb_build_object('order_id', v_po.id, 'sale_id', s->>'id', 'prior_state', v_prior,
                                 'existing_sale_id', v_po.sale_id));
    end if;
  else
    perform insert_movements(p->'movements', array['sale'], s->>'id');
  end if;

  -- The stock that left, against what was sold. A paid pre-order's goods leave later, with its collection.
  if not (s->>'source' = 'preorder' and jsonb_array_length(coalesce(p->'movements', '[]')) = 0 and (s->>'preorder_id') is not null
          and not exists (select 1 from preorders po where po.shop_id = v_shop and po.id = s->>'preorder_id' and po.sale_id = s->>'id')) then
    perform app.flag_stock(v_dev, s->>'id', s->>'receipt_no',
      (select coalesce(jsonb_agg(jsonb_build_object('variant_id', l->>'variant_id',
                'qty', -coalesce((l->>'weight_g')::bigint, (l->>'qty')::bigint))), '[]') from jsonb_array_elements(coalesce(p->'lines', '[]')) l),
      coalesce(p->'movements', '[]'));
  end if;

  if v_status = 'conflict' then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('voucher_conflict', v_dev, s->>'id',
            jsonb_build_object('voucher_code', v_code, 'used_count', v_used,
                               'receipt_no', s->>'receipt_no'));
  end if;

  insert into device_receipt_seq (shop_id, device_id, max_seq)
  values (v_shop, v_dev, split_part(s->>'receipt_no', '-', 2)::integer)
  on conflict (shop_id, device_id) do update set max_seq = greatest(device_receipt_seq.max_seq, excluded.max_seq);

  perform app.ei_save_counter_buyer(v_shop, s->>'id', p -> 'buyer');
  perform app.kitchen_accept_sale(v_shop, p);
  return finish_action(p, 'sale',
    jsonb_build_object('status', 'ok', 'voucherStatus', v_status, 'voucherUsedCount', v_used)
    || app.sale_loyalty_answer(v_shop, s->>'id'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: shift missing';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$function$;

CREATE OR REPLACE FUNCTION public.sync_push_refund(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_json_checked_1 boolean := app.check_json(p::jsonb);
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  r jsonb := p->'refund';
  v_lines jsonb;
  v_sale sales;
  v_tbr bigint;
  v_adj bigint;
  v_total bigint;
  v_empties boolean;
  v_sc bigint;
  v_scs bigint;
  v_sc_differs boolean := false;
  v_dev text;
  v_flags text[] := '{}';
  v_sdev text;
  v_sshop uuid;
  v_sclosed timestamptz;
  v_so_far bigint;
  v_exact bigint;
  v_left bigint;
  v_want bigint;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'refund');
  if v_dup is not null then
    return v_dup;
  end if;

  -- An approver who may not refund is flagged (app.check_action_permission); one the shop has never had is not a refund.
  if not app.staff_known(r->>'approved_by') then
    raise exception 'rejected: approver lacks permission (refund)';
  end if;
  if jsonb_typeof(r) is distinct from 'object'
     or jsonb_typeof(coalesce(p->'refund_lines', '[]')) <> 'array'
     or jsonb_typeof(coalesce(p->'movements', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  select * into v_sale from sales where shop_id = v_shop and id = r->>'sale_id' for update;
  if not found then
    raise exception 'rejected: sale missing';
  end if;
  -- One refund names each sale line at most once.
  if exists (
    select 1 from jsonb_array_elements(p->'refund_lines') e
    group by e->>'sale_line_id' having count(*) > 1
  ) then
    raise exception 'rejected: bad payload';
  end if;

  select coalesce(jsonb_agg(e || jsonb_build_object('refund_id', r->>'id')), '[]')
    into v_lines from jsonb_array_elements(coalesce(p->'refund_lines', '[]')) e;
  if jsonb_array_length(v_lines) = 0 then
    raise exception 'rejected: bad payload';
  end if;
  -- Every line is a line of this sale, with integer amounts.
  if exists (
    select 1 from jsonb_array_elements(v_lines) e
    left join sale_lines sl on sl.id = e->>'sale_line_id' and sl.sale_id = v_sale.id
    where sl.id is null
       or not (is_int(e->'qty') and is_int(e->'net_sen') and is_int(e->'sst_sen') and is_int(e->'cost_sen'))
  ) then
    raise exception 'rejected: bad totals';
  end if;
  -- Per sale line: earlier refunds plus this one may not exceed what was sold on this sale.
  if exists (
    select 1
    from jsonb_array_elements(v_lines) e
    join sale_lines sl on sl.id = e->>'sale_line_id'
    where (e->>'qty')::bigint + coalesce((select sum(rl.qty) from refund_lines rl where rl.sale_line_id = sl.id), 0) > sl.qty
  ) then
    raise exception 'rejected: over-refund';
  end if;
  -- Amounts (src/domain/refunds.ts refundLineAmount): the tablet prorates per unit with a
  -- cumulative floor, so a refund of q more units after `already` refunded ones is
  -- floor(total x (already + q) / qty) - floor(total x already / qty), for net and SST alike;
  -- all refunds of a line then add up to exactly its net and SST. Cost = unit cost x qty.
  if exists (
    select 1
    from jsonb_array_elements(v_lines) e
    join sale_lines sl on sl.id = e->>'sale_line_id'
    cross join lateral (
      select coalesce(sum(rl.qty), 0)::bigint as already from refund_lines rl where rl.sale_line_id = sl.id
    ) a
    where (e->>'qty')::bigint < 1
       or (e->>'cost_sen')::bigint <> sl.unit_cost_sen::bigint * (e->>'qty')::bigint
       or (e->>'net_sen')::bigint <>
          (sl.net_sen::bigint * (a.already + (e->>'qty')::bigint)) / sl.qty - (sl.net_sen::bigint * a.already) / sl.qty
       or (e->>'sst_sen')::bigint <>
          (sl.sst_sen::bigint * (a.already + (e->>'qty')::bigint)) / sl.qty - (sl.sst_sen::bigint * a.already) / sl.qty
  ) then
    raise exception 'rejected: bad totals';
  end if;
  -- Refunds go back by the sale's own payment method, with cash as an option.
  if r->>'method' is distinct from v_sale.payment_method
     and app.payment_kind(v_sale.shop_id, r->>'method') is distinct from 'cash'
     and not (r->>'method' = 'credit' and v_sale.member_id is not null) then
    raise exception 'rejected: bad totals';
  end if;
  -- Totals (src/domain/refunds.ts): before rounding = sum of net + SST; total = before rounding +
  -- adjustment. Cash rounds to 5 sen (within 2 sen), except the refund that empties a cash sale,
  -- which pays exactly what is left of the cash taken. Other methods are not rounded.
  if not (is_int(r->'total_before_rounding_sen') and is_int(r->'rounding_adjustment_sen') and is_int(r->'total_sen')) then
    raise exception 'rejected: bad totals';
  end if;
  v_tbr := (r->>'total_before_rounding_sen')::bigint;
  v_adj := (r->>'rounding_adjustment_sen')::bigint;
  v_total := (r->>'total_sen')::bigint;
  if (coalesce(jsonb_typeof(r->'service_charge_sen'), 'null') <> 'null' and not is_int(r->'service_charge_sen'))
     or (coalesce(jsonb_typeof(r->'service_charge_sst_sen'), 'null') <> 'null' and not is_int(r->'service_charge_sst_sen')) then
    raise exception 'rejected: bad totals';
  end if;
  v_sc := coalesce((r->>'service_charge_sen')::bigint, 0);
  v_scs := coalesce((r->>'service_charge_sst_sen')::bigint, 0);
  -- Never more charge back than was taken.
  if v_sc < 0 or v_scs < 0
     or v_sc + coalesce((select sum(x.service_charge_sen) from refunds x where x.sale_id = v_sale.id), 0) > v_sale.service_charge_sen
     or v_scs + coalesce((select sum(x.service_charge_sst_sen) from refunds x where x.sale_id = v_sale.id), 0)
        > v_sale.service_charge_sst_sen then
    raise exception 'rejected: over-refund';
  end if;
  v_sc_differs := v_sc <> app.refund_charge_share(v_shop, v_sale.id, v_sale.service_charge_sen, v_lines)
                  or v_scs <> app.refund_charge_share(v_shop, v_sale.id, v_sale.service_charge_sst_sen, v_lines);
  if v_tbr <> v_sc + v_scs + (select coalesce(sum((e->>'net_sen')::bigint + (e->>'sst_sen')::bigint), 0) from jsonb_array_elements(v_lines) e)
     or v_total <> v_tbr + v_adj or v_total < 0 then
    raise exception 'rejected: bad totals';
  end if;
  if app.payment_kind(v_sale.shop_id, r->>'method') = 'cash' then
    v_empties := not exists (
      select 1 from sale_lines sl
      where sl.sale_id = v_sale.id
        and sl.qty <> coalesce((select sum(rl.qty) from refund_lines rl where rl.sale_line_id = sl.id), 0)
                      + coalesce((select sum((e->>'qty')::bigint) from jsonb_array_elements(v_lines) e
                                  where e->>'sale_line_id' = sl.id), 0));
    -- (Earlier cash refunds of the same sale round to 5 sen too, so the last one can be adjusted by more than 4 sen. No
    -- honest tablet comes near RM1; anything off what was due is flagged below.)
    if not (v_total % 5 = 0 and abs(v_adj) <= 100)
       and not (v_empties and app.payment_kind(v_sale.shop_id, v_sale.payment_method) = 'cash'
                and v_total = greatest(0, v_sale.total_sen
                                          - coalesce((select sum(x.total_sen) from refunds x where x.sale_id = v_sale.id), 0))) then
      raise exception 'rejected: bad totals';
    end if;
  elsif abs(v_adj) > 4 then
    raise exception 'rejected: bad totals';
  end if;

  -- What goes back (src/domain/refunds.ts): the exact value of everything refunded so far with this one, less the money
  -- already given back. A few sen apart is rounding (another device
  -- refunded part of this sale meanwhile); more than that is kept, since the money was given, and said.
  select coalesce(sum(total_sen), 0), coalesce(sum(total_before_rounding_sen), 0) + v_tbr into v_so_far, v_exact
    from refunds where shop_id = v_shop and sale_id = v_sale.id;
  v_left := greatest(0, v_sale.total_sen - v_so_far);
  if v_total > v_left + 5 then
    raise exception 'rejected: over-refund';
  end if;
  v_empties := not exists (
    select 1 from sale_lines sl
    where sl.sale_id = v_sale.id
      and sl.qty <> coalesce((select sum(rl.qty) from refund_lines rl where rl.sale_line_id = sl.id), 0)
                    + coalesce((select sum((e->>'qty')::bigint) from jsonb_array_elements(v_lines) e
                                where e->>'sale_line_id' = sl.id), 0));
  -- With everything refunded, what is due is all the money not yet given back.
  v_want := greatest(0, case when v_empties then v_left else v_exact - v_so_far end);
  -- Cash is rounded to 5 sen, so it may pass what was paid by 2 sen; nothing else may.
  v_want := case when app.payment_kind(v_sale.shop_id, r->>'method') = 'cash' then least(((v_want + 2) / 5) * 5, ((v_left + 2) / 5) * 5)
                 else least(v_want, v_left) end;
  if abs(v_total - v_want) > 5 then
    v_flags := v_flags || 'refund_amount_differs'::text;
  end if;
  -- A void gives back every unit left and all the money left; anything less is an ordinary refund.
  if (r->>'is_void')::boolean and (not v_empties or v_total < v_left - 5) then
    r := r || jsonb_build_object('is_void', false);
    v_flags := v_flags || 'refund_void_incomplete'::text;
  end if;

  -- A refund that happened is kept: without a shift of this tablet, no drawer count includes it.
  select device_id, shop_id, closed_at into v_sdev, v_sshop, v_sclosed from shifts where id = r->>'shift_id' for share;
  if v_sshop <> v_shop then
    raise exception 'rejected: shift missing';
  end if;
  if v_sshop is null then
    v_flags := v_flags || 'refund_no_shift'::text;
  elsif v_sdev <> v_dev then
    v_flags := v_flags || 'refund_other_shift'::text;
  end if;
  if v_sclosed is not null then
    v_flags := v_flags || 'refund_closed_shift'::text;
  end if;
  if (r->>'created_at')::timestamptz > now() + interval '10 minutes' then
    v_flags := v_flags || 'time_ahead'::text;
  end if;

  if exists (
    select 1
    from jsonb_array_elements(v_lines) e
    join sale_lines sl on sl.id = e->>'sale_line_id' and sl.sale_id = v_sale.id
    where sl.weight_g is not null
      and ((e->>'qty')::bigint <> sl.qty
           or (e->>'net_sen')::bigint <> sl.net_sen::bigint
           or (e->>'sst_sen')::bigint <> sl.sst_sen::bigint
           or (e->>'cost_sen')::bigint <> sl.unit_cost_sen::bigint * sl.qty
           or exists (select 1 from refund_lines rl where rl.sale_line_id = sl.id))
  ) then
    raise exception 'rejected: bad totals';
  end if;
  -- The grams that go back to stock are exactly the grams of the weighed lines refunded with restock, per variant.
  if exists (
    select 1
    from (
      select coalesce(w.variant_id, m.variant_id) as variant_id, coalesce(w.grams, 0) as grams, coalesce(m.qty, 0) as moved
      from (
        select sl.variant_id,
               sum(case when coalesce((e->>'restock')::boolean, false) then sl.weight_g else 0 end)::bigint as grams
        from jsonb_array_elements(v_lines) e
        join sale_lines sl on sl.id = e->>'sale_line_id' and sl.sale_id = v_sale.id and sl.weight_g is not null
        group by sl.variant_id
      ) w
      full join (
        select mm->>'variant_id' as variant_id, sum((mm->>'qty')::bigint) as qty
        from jsonb_array_elements(coalesce(p->'movements', '[]')) mm
        join variants vv on vv.shop_id = v_shop and vv.id = mm->>'variant_id' and vv.sold_by <> 'unit'
        where mm->>'type' = 'refund_return'
        group by mm->>'variant_id'
      ) m on m.variant_id = w.variant_id
    ) x
    where x.grams <> x.moved
  ) then
    raise exception 'rejected: bad totals';
  end if;
  insert into refunds select * from jsonb_populate_record(null::refunds, r);
  insert into refund_lines select * from jsonb_populate_recordset(null::refund_lines, v_lines);
  perform insert_movements(p->'movements', array['refund_return', 'disposal'], r->>'id');
  -- The goods that came back, against the lines. (A pre-order cancelled before collection never left stock.)
  if not (v_sale.source = 'preorder' and jsonb_array_length(coalesce(p->'movements', '[]')) = 0) then
    perform app.flag_stock(v_dev, r->>'id', v_sale.receipt_no,
      (select coalesce(jsonb_agg(jsonb_build_object('variant_id', sl.variant_id, 'qty', coalesce(sl.weight_g::bigint, (e->>'qty')::bigint))), '[]')
         from jsonb_array_elements(v_lines) e join sale_lines sl on sl.id = e->>'sale_line_id' and sl.sale_id = v_sale.id
        where coalesce((e->>'restock')::boolean, false)),
      coalesce(p->'movements', '[]'));
  end if;
  if (r->>'is_void')::boolean then
    -- The voucher's used_count is not given back: a used voucher stays used.
    update sales set status = 'voided' where id = v_sale.id;
  end if;

  if v_sc_differs then
    v_flags := v_flags || 'refund_service_charge_differs'::text;
  end if;
  if cardinality(v_flags) > 0 then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('sale_review', v_dev, v_sale.id, jsonb_build_object('flags', to_jsonb(v_flags), 'receipt_no', v_sale.receipt_no));
  end if;
  return finish_action(p, 'refund', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$function$;

CREATE OR REPLACE FUNCTION public.sync_push_shift(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_json_checked_1 boolean := app.check_json(p::jsonb);
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  v_dev text;
  v_new shifts;
  v_old shifts;
  v_open shifts;
  v_base integer;
  v_constraint text;
  v_calc bigint;
  v_last timestamptz;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'shift');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'shift') is distinct from 'object'
     or coalesce(jsonb_typeof(p->'base_version'), 'null') not in ('null', 'number') then
    raise exception 'rejected: bad payload';
  end if;
  v_new := jsonb_populate_record(null::shifts, p->'shift');
  v_base := (p->>'base_version')::integer;
  -- The newest thing this shift's own tablet rang into it: a close cannot be earlier than that.
  select greatest(
      (select max(created_at) from sales where shop_id = v_shop and shift_id = v_new.id and device_id = v_dev),
      (select max(created_at) from refunds where shop_id = v_shop and shift_id = v_new.id and device_id = v_dev),
      (select max(created_at) from cash_movements where shop_id = v_shop and shift_id = v_new.id and device_id = v_dev))
    into v_last;
  if v_new.closed_at is not null
     and not exists (select 1 from shifts x where x.shop_id = v_shop and x.id = v_new.id and x.closed_at is not null)
     and exists (select 1 from open_orders oo where oo.shop_id = v_shop and oo.status = 'open' and oo.created_at <= greatest(v_new.closed_at, v_new.opened_at, v_last)
                   and oo.outlet_id = coalesce((select x.outlet_id from shifts x where x.shop_id = v_shop and x.id = v_new.id),
                                               nullif(current_setting('app.action_outlet', true), '')::uuid)) then
    if not coalesce(app.staff_can(p ->> 'orders_override_by', 'refund')
         and app.verify_approval(p || jsonb_build_object('approval_proof', p -> 'orders_override_proof'), 'shift', p ->> 'orders_override_by'), false) then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('shift_open_orders', v_new.device_id, v_new.id, jsonb_build_object('closed_by', v_new.closed_by));
    end if;
    perform app.audit_write(v_shop, 'shift.close_with_open_orders', 'shift', v_new.id, null, null,
      v_new.closed_by, p ->> 'orders_override_by');
  end if;
  select * into v_old from shifts where shop_id = v_shop and id = v_new.id for update;
  if not found then
    v_new.version := coalesce(v_new.version, 1);
    if v_new.closed_at is null then
      select * into v_open from shifts where shop_id = v_shop and closed_at is null
        and outlet_id = nullif(current_setting('app.action_outlet', true), '')::uuid for update;
      if found then
        -- (A tablet that has been unpaired cannot close its own shift any more.)
        if v_open.device_id <> v_dev and exists (select 1 from app_users u where u.shop_id = v_shop and u.role = 'device'
               and u.device_id = v_open.device_id and u.revoked_at is null) then
          raise exception 'rejected: shift already open';
        end if;
        -- This device's own old shift never got its close here (a lost close, a restored
        -- backup): close it at the new shift's start, uncounted, and tell the owner.
        update shifts set closed_at = greatest(v_open.opened_at, v_new.opened_at), counted_cash_sen = null,
                          version = v_open.version + 1
        where id = v_open.id;
        insert into owner_flags (kind, device_id, record_id, detail)
        values ('auto_closed_shift', v_open.device_id, v_open.id,
                jsonb_build_object('new_shift_id', v_new.id, 'unpaired', v_open.device_id <> v_dev));
      end if;
    end if;
    insert into shifts select v_new.*;
    v_calc := app.shift_expected_cash(v_shop, v_new.id, v_dev, v_new.opening_float_sen);
  else
    -- Compare-and-swap: the update must be built from the server's current version. A push that
    -- names no base version is applied only while the server's shift is still open.
    if (v_base is null and v_old.closed_at is not null) or (v_base is not null and v_base <> v_old.version) then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('shift_conflict', v_dev, v_old.id, jsonb_build_object('local', p->'shift', 'server', to_jsonb(v_old)));
      return finish_action(p, 'shift', jsonb_build_object('status', 'conflict', 'server', to_jsonb(v_old)));
    end if;
    if v_old.closed_at is not null and v_new.closed_at is null then
      raise exception 'rejected: shift reopened';
    end if;
    v_calc := app.shift_expected_cash(v_shop, v_old.id, v_old.device_id, v_new.opening_float_sen);
    -- The float is owner-only at any time; a closed shift's counted cash too, and its expected cash unless the shift's
    -- own records agree with the new figure.
    if v_new.opening_float_sen is distinct from v_old.opening_float_sen
       or (v_old.closed_at is not null and v_new.counted_cash_sen is distinct from v_old.counted_cash_sen)
       or (v_old.closed_at is not null and v_new.expected_cash_sen is distinct from v_old.expected_cash_sen
           and v_new.expected_cash_sen is distinct from v_calc) then
      if not exists (select 1 from staff where shop_id = v_shop and id = v_new.edited_by and role = 'owner') then
        raise exception 'rejected: approver not owner';
      end if;
      perform app.flag_staff(v_new.edited_by, null, 'shift_edit', v_new.id);
      -- The edit already happened on the tablet: without the owner's proof it is kept, and said.
      if not app.verify_approval(p, 'shift', v_new.edited_by) then
        perform app.flag_unproven(v_new.edited_by, 'shift_edit', v_new.id);
      end if;
    end if;
    update shifts set
      opened_at = v_new.opened_at,
      opened_by = v_new.opened_by,
      opening_float_sen = v_new.opening_float_sen,
      closed_at = v_new.closed_at,
      closed_by = v_new.closed_by,
      counted_cash_sen = v_new.counted_cash_sen,
      expected_cash_sen = v_new.expected_cash_sen,
      edited_by = v_new.edited_by,
      version = greatest(coalesce(v_new.version, 0), v_old.version + 1)
    where id = v_new.id;
  end if;

  -- The tablet's expected cash is kept as it sent it, and compared with what the shift's own records add up to.
  if v_new.closed_at is not null and v_new.expected_cash_sen is distinct from v_calc
     and not exists (select 1 from owner_flags f where f.shop_id = v_shop and f.kind = 'expected_differs' and f.record_id = v_new.id
                       and f.detail ->> 'tablet_sen' is not distinct from v_new.expected_cash_sen::text
                       and f.detail ->> 'server_sen' = v_calc::text) then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('expected_differs', v_dev, v_new.id, jsonb_build_object('tablet_sen', v_new.expected_cash_sen, 'server_sen', v_calc));
  end if;
  -- Times that do not fit together: a wrong clock, or times that were made up.
  if v_new.opened_at > now() + interval '10 minutes' or v_new.closed_at > now() + interval '10 minutes'
     or v_new.closed_at < greatest(v_new.opened_at, v_last) - interval '10 minutes' then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('shift_time', v_dev, v_new.id, jsonb_build_object('opened_at', v_new.opened_at, 'closed_at', v_new.closed_at));
  end if;

  return finish_action(p, 'shift', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'one_open_shift' then
      raise exception 'rejected: shift already open';
    end if;
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$function$;

CREATE OR REPLACE FUNCTION public.sync_push_preorder(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_json_checked_1 boolean := app.check_json(p::jsonb);
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  v_new preorders;
  v_old preorders;
  v_result jsonb;
  v_exists boolean;
  v_review text[];
  v_priced jsonb;
  v_sold jsonb;
  v_receipt text;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'preorder');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'preorder') is distinct from 'object'
     or jsonb_typeof(coalesce(p->'movements', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  v_new := jsonb_populate_record(null::preorders, p->'preorder');
  v_new.shop_id := v_shop; -- (a shop_id in the payload is never used; this also keeps the row comparison below honest)
  v_new.outlet_id := (select o.outlet_id from preorders o where o.shop_id = v_shop and o.id = v_new.id);
  v_new.cancel_reason := coalesce(v_new.cancel_reason, '');
  if btrim(coalesce(v_new.phone, '')) = '' then
    raise exception 'rejected: phone required';
  end if;
  -- Stock leaves only on collect.
  if jsonb_array_length(coalesce(p->'movements', '[]')) > 0 and v_new.status <> 'collected' then
    raise exception 'rejected: bad payload';
  end if;
  select * into v_old from preorders where shop_id = v_shop and id = v_new.id for update;
  v_exists := found;
  if v_exists and v_old.device_id = 'BO' then
    -- A tablet only moves a back-office order along: what was sold, the payment and who took it
    -- stay as the owner entered them.
    v_new.lines := v_old.lines;
    v_new.sale_id := v_old.sale_id;
    v_new.created_at := v_old.created_at;
    v_new.staff_id := v_old.staff_id;
  end if;
  -- Cancelling an unpaid order is logged against the cashier, who must be one of the shop's staff (one switched off
  -- since is flagged by app.check_action_permission).
  if v_new.sale_id is null and v_new.status = 'cancelled'
     and not exists (select 1 from staff where id = v_new.cancelled_by and shop_id = v_shop) then
    raise exception 'rejected: bad staff';
  end if;
  -- One sale pays for one order.
  if v_new.sale_id is not null and (not v_exists or v_old.sale_id is distinct from v_new.sale_id)
     and (exists (select 1 from preorders o where o.shop_id = v_shop and o.sale_id = v_new.sale_id and o.id <> v_new.id)
          or exists (select 1 from sales x where x.shop_id = v_shop and x.id = v_new.sale_id and x.preorder_id <> v_new.id)) then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('preorder_sale_reused', v_dev, v_new.id, jsonb_build_object('sale_id', v_new.sale_id));
  end if;
  if not v_exists then
    -- A new id may already be cancelled or collected (the tablet can merge an order's queued changes into one push).
    if v_new.sale_id is null then
      -- Not paid: priced lines frozen at key-in, and no sale. It can be collected only by a sale.
      if v_new.status = 'collected' then
        raise exception 'rejected: bad payload';
      end if;
      perform check_frozen_lines(v_new.frozen_lines, v_new.due_sen);
      -- The prices are compared now, while they should still be today's: at collection they are paid as frozen.
      select jsonb_agg(e || jsonb_build_object('open_price',
               coalesce((select v.open_price from variants v where v.shop_id = v_shop and v.id = e->>'variant_id'), false)))
        into v_priced from jsonb_array_elements(v_new.frozen_lines) e;
      -- (The promotion discount is checked on its own, below: a frozen line need not name the bill promotion it shares.)
      v_review := app.sale_review_flags(v_shop, jsonb_build_object('created_at', v_new.created_at, 'promotion_discount_sen', 0), v_priced)
        || app.promotion_flags(v_shop, v_new.created_at, v_priced,
             (select coalesce(sum((e->>'promotion_discount_sen')::bigint), 0) from jsonb_array_elements(v_priced) e)::bigint,
             (select coalesce(sum((e->>'unit_price_sen')::bigint * (e->>'qty')::bigint), 0) from jsonb_array_elements(v_priced) e)::bigint,
             null, false, true);
      if cardinality(v_review) > 0 then
        insert into owner_flags (kind, device_id, record_id, detail)
        values ('preorder_price', v_dev, v_new.id, jsonb_build_object('flags', to_jsonb(v_review)));
      end if;
    else
      if not exists (select 1 from sales where id = v_new.sale_id and shop_id = v_shop) then
        raise exception 'rejected: sale missing';
      end if;
      v_new.frozen_lines := null;
      v_new.due_sen := null;
      -- What was ordered is what was paid for.
      select jsonb_agg(jsonb_build_object('variant_id', l.variant_id, 'qty', l.qty)) into v_sold
        from sale_lines l where l.shop_id = v_shop and l.sale_id = v_new.sale_id;
      if v_sold is not null and app.line_totals(v_sold) <> app.line_totals(v_new.lines) then
        insert into owner_flags (kind, device_id, record_id, detail)
        values ('preorder_lines_differ', v_dev, v_new.id, jsonb_build_object('sale_id', v_new.sale_id));
      end if;
    end if;
    insert into preorders select v_new.*;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    if v_new.sale_id is null and v_new.status = 'cancelled' then
      perform raise_unpaid_cancel_flag(v_dev, v_new);
    end if;
    v_result := jsonb_build_object('status', 'ok', 'server', null);
  elsif v_new.version = v_old.version + 1 and preorder_moves_forward(v_old.status, v_new.status) then
    if v_old.sale_id is not null and v_new.sale_id is null then
      raise exception 'rejected: bad payload';
    end if;
    if v_new.sale_id is null then
      -- Still not paid: what was sold and what is due stay as keyed in, and only a sale collects it.
      if v_new.status = 'collected' then
        raise exception 'rejected: bad payload';
      end if;
      v_new.lines := v_old.lines;
      v_new.frozen_lines := v_old.frozen_lines;
      v_new.due_sen := v_old.due_sen;
    else
      if v_new.sale_id is distinct from v_old.sale_id
         and not exists (select 1 from sales where id = v_new.sale_id and shop_id = v_shop) then
        raise exception 'rejected: sale missing';
      end if;
      v_new.frozen_lines := null;
      v_new.due_sen := null;
    end if;
    -- A paid order stays as it was sold (the app never changes its lines).
    if v_old.sale_id is not null then
      if app.line_totals(v_old.lines) <> app.line_totals(v_new.lines) then
        insert into owner_flags (kind, device_id, record_id, detail)
        values ('preorder_lines_differ', v_dev, v_new.id, jsonb_build_object('sale_id', v_old.sale_id));
      end if;
      v_new.lines := v_old.lines;
    end if;
    update preorders set
      customer_name = v_new.customer_name,
      phone = v_new.phone,
      pickup_at = v_new.pickup_at,
      notes = v_new.notes,
      status = v_new.status,
      lines = v_new.lines,
      sale_id = v_new.sale_id,
      version = v_new.version,
      created_at = v_new.created_at,
      updated_at = v_new.updated_at,
      staff_id = v_new.staff_id,
      frozen_lines = v_new.frozen_lines,
      due_sen = v_new.due_sen,
      cancel_reason = v_new.cancel_reason,
      cancelled_by = v_new.cancelled_by,
      cancelled_at = v_new.cancelled_at
    where id = v_new.id;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    if v_old.sale_id is null and v_new.sale_id is null and v_new.status = 'cancelled' then
      perform raise_unpaid_cancel_flag(v_dev, v_new);
    end if;
    v_result := jsonb_build_object('status', 'ok', 'server', null);
  elsif v_new.version = v_old.version and v_old.status = 'collected' and v_new.status = 'collected'
        and v_new.sale_id is not distinct from v_old.sale_id then
    -- Collect & pay already marked it collected when its sale arrived: nothing left to apply.
    v_result := jsonb_build_object('status', 'duplicate', 'server', null);
  elsif v_new.version <= v_old.version and v_new is not distinct from v_old then
    v_result := jsonb_build_object('status', 'duplicate', 'server', null);
  else
    -- Stale or backwards: the server row stands, and the owner is told.
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('preorder_conflict', v_dev, v_old.id,
            jsonb_build_object('local', p->'preorder', 'server', to_jsonb(v_old)));
    v_result := jsonb_build_object('status', 'conflict', 'server', to_jsonb(v_old));
  end if;

  if v_result ->> 'status' = 'ok' and v_new.sale_id is not null then
    -- The order its payment was waiting for.
    delete from owner_flags where shop_id = v_shop and kind = 'preorder_missing' and record_id = v_new.sale_id
       and detail ->> 'order_id' = v_new.id;
    -- The goods handed over, against what was sold.
    if v_new.status = 'collected' and (not v_exists or v_old.status <> 'collected') then
      select receipt_no into v_receipt from sales where shop_id = v_shop and id = v_new.sale_id;
      select jsonb_agg(jsonb_build_object('variant_id', l.variant_id, 'qty', -coalesce(l.weight_g, l.qty)::bigint)) into v_sold
        from sale_lines l where l.shop_id = v_shop and l.sale_id = v_new.sale_id;
      if v_sold is null then
        select jsonb_agg(jsonb_build_object('variant_id', e->>'variant_id', 'qty', -(e->>'qty')::bigint)) into v_sold
          from jsonb_array_elements(v_new.lines) e;
      end if;
      perform app.flag_stock(v_dev, v_new.id, v_receipt, coalesce(v_sold, '[]'), coalesce(p->'movements', '[]'));
    end if;
  end if;

  if v_result ->> 'status' = 'ok' and v_new.sale_id is not null then
    v_result := v_result || app.sale_loyalty_answer(v_shop, v_new.sale_id);
  end if;
  return finish_action(p, 'preorder', v_result);
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$function$;

CREATE OR REPLACE FUNCTION public.sync_push_stock(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_json_checked_1 boolean := app.check_json(p::jsonb);
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  ms jsonb := coalesce(p->'movements', '[]');
  m_out jsonb;
  m_in jsonb;
  v_on_hand integer;
  m jsonb;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'stock');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(ms) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;

  if exists (select 1 from jsonb_array_elements(ms) e where e->>'type' in ('markdown_out', 'markdown_in')) then
    select e into m_out from jsonb_array_elements(ms) e where e->>'type' = 'markdown_out' limit 1;
    select e into m_in from jsonb_array_elements(ms) e where e->>'type' = 'markdown_in' limit 1;
    if jsonb_array_length(ms) <> 2 or m_out is null or m_in is null
       or (m_out->>'qty')::integer >= 0
       or (m_in->>'qty')::integer <> -(m_out->>'qty')::integer
       -- The clearance variant is the source's own (src/counter/services/stock.ts markDown) and
       -- belongs to the same item.
       or not exists (select 1 from variants c join variants src on src.id = c.clearance_of_variant_id
                      where c.id = m_in->>'variant_id' and src.id = m_out->>'variant_id'
                        and c.shop_id = v_shop and src.shop_id = v_shop
                        and c.item_id = src.item_id) then
      raise exception 'rejected: bad markdown';
    end if;
    -- The tablet enforced on-hand when it happened, and wins; the owner is told.
    select coalesce(sum(qty), 0) into v_on_hand from stock_movements where shop_id = v_shop and variant_id = m_out->>'variant_id';
    if -(m_out->>'qty')::integer > v_on_hand then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('markdown_over_on_hand', v_dev, m_out->>'id',
              jsonb_build_object('variant_id', m_out->>'variant_id', 'qty', -(m_out->>'qty')::integer,
                                 'on_hand', v_on_hand));
    end if;
  elsif jsonb_array_length(ms) <> 1 then
    raise exception 'rejected: bad payload';
  end if;

  -- 'adjustment' is owner-only (back office); devices have no adjustment flow.
  perform insert_movements(ms, array['supplier_in', 'baked_in', 'disposal',
                                     'markdown_out', 'markdown_in'], null);

  if exists (select 1 from jsonb_array_elements(ms) e where (e->>'created_at')::timestamptz > now() + interval '10 minutes') then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('time_ahead', v_dev, ms->0->>'id', jsonb_build_object('what', 'stock'));
  end if;

  m := ms->0;
  if m->>'type' = 'supplier_in' and coalesce((m->>'unit_cost_sen')::integer, 0) > 0 then
    update variants set cost_sen = (m->>'unit_cost_sen')::integer, updated_at = now()
    where shop_id = v_shop and id = m->>'variant_id' and cost_sen <> (m->>'unit_cost_sen')::integer
      -- A delivery that syncs late does not put its old cost over a newer one.
      and not exists (select 1 from stock_movements x where x.shop_id = v_shop and x.variant_id = m->>'variant_id'
                        and x.type = 'supplier_in' and x.unit_cost_sen > 0 and x.created_at > (m->>'created_at')::timestamptz
                        -- (One dated ahead by a wrong clock does not count: it would stop every later cost change.)
                        and x.created_at <= now() + interval '10 minutes');
  end if;

  return finish_action(p, 'stock', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$function$;

CREATE OR REPLACE FUNCTION app.sales_loyalty_before()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  ls loyalty_settings;
  m members;
  v_points bigint;
  v_credit bigint;
  v_problems text[] := '{}';
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  new.points_discount_sen := coalesce(new.points_discount_sen, 0);
  new.points_redeemed := coalesce(new.points_redeemed, 0);
  new.credit_used_sen := coalesce(new.credit_used_sen, 0);
  if new.member_id is null then
    -- Points and store credit need a member.
    if new.points_discount_sen <> 0 or new.points_redeemed <> 0 or new.credit_used_sen <> 0 or new.payment_method = 'credit' then
      raise exception 'rejected: a member is required';
    end if;
    new.points_earned := 0;
    return new;
  end if;
  if not exists (select 1 from members where shop_id = new.shop_id and id = new.member_id) then
    raise exception 'rejected: unknown member';
  end if;
  -- A tablet's sale already happened: points and credit are taken as far as the member has them, and the owner is told.
  if app.caller_device() is not null then
    if new.points_redeemed = 0 and new.points_discount_sen <> 0 then
      raise exception 'rejected: bad points discount';
    end if;
    if new.payment_method = 'credit' and new.credit_used_sen <> new.total_sen then
      raise exception 'rejected: store credit must pay the whole sale';
    end if;
    if new.payment_method <> 'credit' and new.credit_used_sen <> 0 then
      raise exception 'rejected: bad store credit amount';
    end if;
    select * into m from members where shop_id = new.shop_id and id = new.member_id for update;
    select * into ls from loyalty_settings where shop_id = new.shop_id;
    v_points := new.points_redeemed;
    v_credit := new.credit_used_sen;
    if v_points > 0 then
      if not coalesce(ls.enabled, false) then
        v_problems := v_problems || 'loyalty_off'::text;
      elsif v_points < ls.min_redeem_points then
        v_problems := v_problems || 'below_minimum'::text;
      elsif new.points_discount_sen <> (v_points * 100) / ls.redeem_points_per_rm then
        v_problems := v_problems || 'points_value'::text;
      end if;
      new.points_redeemed := least(v_points, greatest(m.points_balance, 0));
    end if;
    new.credit_used_sen := least(v_credit, greatest(m.credit_balance_sen, 0));
    if cardinality(v_problems) > 0 or new.points_redeemed < v_points or new.credit_used_sen < v_credit then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('loyalty_short', new.device_id, new.id,
              jsonb_build_object('receipt_no', new.receipt_no, 'member_id', m.id, 'problems', to_jsonb(v_problems),
                                 'points_short', v_points - new.points_redeemed, 'credit_short_sen', v_credit - new.credit_used_sen));
    end if;
  end if;
  -- The server's figure is the one that counts (the tablet's own is only what its receipt showed).
  new.points_earned := app.loyalty_earn(new.shop_id, new.member_id, new.total_before_rounding_sen::bigint - new.sst_sen - new.service_charge_sen);
  return new;
end
$function$;

CREATE OR REPLACE FUNCTION app.sales_loyalty_after()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  ls loyalty_settings;
  m members;
  v_exp timestamptz;
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  if new.member_id is null then
    return null;
  end if;
  select * into m from members where shop_id = new.shop_id and id = new.member_id for update;
  select * into ls from loyalty_settings where shop_id = new.shop_id;

  -- A tablet's sale was settled before the insert (app.sales_loyalty_before): what was there was taken, the rest flagged.
  if app.caller_device() is not null then
    if new.points_redeemed > 0 then
      insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, note, device_id)
      values (gen_random_uuid()::text, new.shop_id, new.member_id, new.request_id || ':redeem', 'redeem', -new.points_redeemed,
              new.id, 'Redeemed on ' || new.receipt_no, new.device_id);
    end if;
  elsif new.points_redeemed > 0 then
    if not coalesce(ls.enabled, false) then
      raise exception 'rejected: loyalty is not switched on';
    end if;
    if new.points_redeemed < ls.min_redeem_points then
      raise exception 'rejected: below the minimum points to redeem';
    end if;
    -- floor(points x 100 / points per RM): src/domain/loyalty.ts pointsValueSen.
    if new.points_discount_sen <> (new.points_redeemed::bigint * 100) / ls.redeem_points_per_rm then
      raise exception 'rejected: bad points discount';
    end if;
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, note, device_id)
    values (gen_random_uuid()::text, new.shop_id, new.member_id, new.request_id || ':redeem', 'redeem', -new.points_redeemed,
            new.id, 'Redeemed on ' || new.receipt_no, new.device_id);
  elsif new.points_discount_sen <> 0 then
    raise exception 'rejected: bad points discount';
  end if;

  if new.payment_method = 'credit' then
    if app.caller_device() is null and new.credit_used_sen <> new.total_sen then
      raise exception 'rejected: store credit must pay the whole sale';
    end if;
    if new.credit_used_sen > 0 then
      insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, sale_id, note, device_id)
      values (gen_random_uuid()::text, new.shop_id, new.member_id, new.request_id || ':credit', 'spend', -new.credit_used_sen,
              new.id, 'Paid ' || new.receipt_no, new.device_id);
    end if;
  elsif new.credit_used_sen <> 0 then
    raise exception 'rejected: bad store credit amount';
  end if;

  if new.points_earned > 0 then
    v_exp := case when ls.expiry_months is null then null else new.created_at + make_interval(months => ls.expiry_months) end;
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, expires_at, note, device_id)
    values (gen_random_uuid()::text, new.shop_id, new.member_id, new.request_id || ':earn', 'earn', new.points_earned,
            new.id, v_exp, 'Earned on ' || new.receipt_no, new.device_id);
  end if;

  -- Spend counts toward the tier (net of discounts, before SST); tiers only go up.
  update members set lifetime_spend_sen = lifetime_spend_sen + greatest(0, new.total_before_rounding_sen - new.sst_sen - new.service_charge_sen)
  where shop_id = new.shop_id and id = new.member_id;
  perform app.loyalty_refresh_tiers(new.shop_id, new.member_id);
  return null;
end
$function$;

CREATE OR REPLACE FUNCTION app.sales_loyalty_void()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_left bigint;
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  -- What the void's own refund lines have not given back already (app.refund_lines_loyalty).
  v_left := new.points_redeemed - coalesce((select sum(points) from points_ledger
      where shop_id = new.shop_id and sale_id = new.id and kind = 'restore'), 0);
  if new.member_id is not null and v_left > 0 then
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, note, device_id, expires_at)
    values (gen_random_uuid()::text, new.shop_id, new.member_id, 'void:' || new.id, 'restore', v_left, new.id,
            'Returned: ' || new.receipt_no || ' voided', new.device_id, app.restore_expiry(new.shop_id))
    on conflict (shop_id, request_id) do nothing;
  end if;
  return null;
end
$function$;

CREATE OR REPLACE FUNCTION app.refund_lines_loyalty()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  r record;
  s sales;
  v_sale_net bigint;
  v_already bigint;
  v_rev bigint;
  v_sold bigint;
  v_back bigint;
  v_give bigint;
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  for r in
    select nr.shop_id, nr.refund_id, rf.sale_id, sum(nr.net_sen)::bigint as net
    from new_rows nr join refunds rf on rf.shop_id = nr.shop_id and rf.id = nr.refund_id
    group by nr.shop_id, nr.refund_id, rf.sale_id
  loop
    select * into s from sales where shop_id = r.shop_id and id = r.sale_id;
    if not found or s.member_id is null then
      continue;
    end if;
    select coalesce(sum(sl.net_sen), 0) into v_sale_net from sale_lines sl where sl.shop_id = s.shop_id and sl.sale_id = s.id;
    select coalesce(sum(rl.net_sen), 0) into v_already
    from refund_lines rl join sale_lines sl on sl.shop_id = rl.shop_id and sl.id = rl.sale_line_id
    where sl.shop_id = s.shop_id and sl.sale_id = s.id and rl.refund_id <> r.refund_id;
    -- Cumulative flooring: src/domain/loyalty.ts reversePoints.
    v_rev := 0;
    if s.points_earned > 0 and v_sale_net > 0 and r.net > 0 then
      v_rev := (s.points_earned::bigint * least(v_sale_net, v_already + r.net)) / v_sale_net
             - (s.points_earned::bigint * least(v_sale_net, v_already)) / v_sale_net;
    end if;
    -- Points of this sale that have already expired are gone: they are not taken a second time.
    if v_rev > 0 then
      v_rev := least(v_rev, greatest(0, s.points_earned
        - coalesce((select sum(x.points) from app.points_expired x where x.shop_id = s.shop_id and x.sale_id = s.id), 0)
        + coalesce((select sum(l.points) from points_ledger l where l.shop_id = s.shop_id and l.sale_id = s.id and l.kind = 'reverse'), 0)));
    end if;
    -- The whole reversal of what is left is taken, even when the member has spent the points since: the balance goes negative
    -- ("points owed") and is paid off by what they earn next. Nothing is silently dropped.
    if v_rev > 0 then
      insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, refund_id, note)
      values (gen_random_uuid()::text, s.shop_id, s.member_id, 'refund:' || r.refund_id || ':points', 'reverse', -v_rev,
              s.id, r.refund_id, 'Refund on ' || s.receipt_no);
    end if;
    -- Points spent come back in proportion to what is refunded, and all of them with the last unit.
    if s.points_redeemed > 0 then
      select coalesce(sum(sl.qty), 0), coalesce(sum((select sum(rl.qty) from refund_lines rl where rl.shop_id = sl.shop_id and rl.sale_line_id = sl.id)), 0)
        into v_sold, v_back from sale_lines sl where sl.shop_id = s.shop_id and sl.sale_id = s.id;
      v_give := case when v_back >= v_sold then s.points_redeemed
                     when v_sale_net > 0 then (s.points_redeemed::bigint * least(v_sale_net, v_already + r.net)) / v_sale_net
                     else 0 end
                - coalesce((select sum(points) from points_ledger where shop_id = s.shop_id and sale_id = s.id and kind = 'restore'), 0);
      if v_give > 0 then
        insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, refund_id, note, expires_at)
        values (gen_random_uuid()::text, s.shop_id, s.member_id, 'refund:' || r.refund_id || ':restore', 'restore', v_give,
                s.id, r.refund_id, 'Points back: refund on ' || s.receipt_no, app.restore_expiry(s.shop_id));
      end if;
    end if;
    update members set lifetime_spend_sen = greatest(0, lifetime_spend_sen - least(r.net, 2147483647)::integer)
    where shop_id = s.shop_id and id = s.member_id;
  end loop;
  return null;
end
$function$;

CREATE OR REPLACE FUNCTION app.refunds_credit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  s sales;
  v_sen bigint := new.total_sen;
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  if new.method <> 'credit' then
    return null;
  end if;
  select * into s from sales where shop_id = new.shop_id and id = new.sale_id;
  if not found or s.member_id is null then
    raise exception 'rejected: the sale has no member to refund to';
  end if;
  -- A sale that was short of credit gets back only what was really taken.
  if s.payment_method = 'credit' then
    v_sen := least(v_sen, greatest(0, s.credit_used_sen - coalesce((select sum(amount_sen) from credit_ledger
        where shop_id = new.shop_id and sale_id = s.id and kind = 'refund'), 0)));
  end if;
  if v_sen > 0 then
    insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, sale_id, refund_id, note, device_id)
    values (gen_random_uuid()::text, new.shop_id, s.member_id, 'refund:' || new.id || ':credit', 'refund', v_sen,
            s.id, new.id, 'Refund on ' || s.receipt_no, new.device_id);
  end if;
  return null;
end
$function$;

CREATE OR REPLACE FUNCTION app.books_post_sale(p_shop uuid, p_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  s sales;
  l record;
  v_deposit_key text := 'deposits';
  v_short bigint := 0;
begin
  select * into s from sales where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  select coalesce(sum(x.gross_sen), 0)::bigint as gross, coalesce(sum(x.net_sen), 0)::bigint as net,
         coalesce(sum(x.unit_cost_sen::bigint * x.qty) filter (where not coalesce(v.made_to_order, false)), 0)::bigint as cost_stock,
         coalesce(sum(x.unit_cost_sen::bigint * x.qty) filter (where coalesce(v.made_to_order, false)), 0)::bigint as cost_made
    into l
    from sale_lines x left join variants v on v.shop_id = p_shop and v.id = x.variant_id
   where x.shop_id = p_shop and x.sale_id = p_id;
  -- A deposit that was no longer there to use (two tablets offline) is money still to be sorted out.
  if s.deposit_sen > 0 and not exists (select 1 from deposit_events e
       where e.shop_id = p_shop and e.id = s.deposit_id || ':applied:' || s.id and not e.conflict) then
    v_deposit_key := 'suspense';
  end if;
  -- Store credit the member did not have: nothing the shop owed was used up for that part.
  if s.payment_method = 'credit' then
    v_short := s.total_sen::bigint - s.credit_used_sen;
  end if;
  perform app.books_put(p_shop, s.business_date, 'sale', s.id, 'Sale ' || s.receipt_no, jsonb_build_array(
    app.books_line(case when s.device_id = 'BO' then app.books_office_key(p_shop, s.payment_method, s.business_date)
                        else app.books_method_key(p_shop, s.payment_method) end, s.total_sen::bigint - s.deposit_sen - v_short),
    app.books_line('suspense', v_short),
    app.books_line(v_deposit_key, s.deposit_sen),
    app.books_line('discounts', l.gross - l.net),
    app.books_line('sales', -l.gross),
    app.books_line('sst', -s.sst_sen::bigint),
    app.books_line('service_charge', -s.service_charge_sen::bigint),
    app.books_line('rounding', -s.rounding_adjustment_sen::bigint),
    app.books_line('cogs', l.cost_stock + l.cost_made),
    app.books_line('inventory', -l.cost_stock),
    app.books_line('made', -l.cost_made)));
end
$function$;

CREATE OR REPLACE FUNCTION app.books_post_refund(p_shop uuid, p_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  r refunds;
  l record;
  v_short bigint := 0;
begin
  select * into r from refunds where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  select coalesce(sum(x.net_sen), 0)::bigint as net, coalesce(sum(x.sst_sen), 0)::bigint as sst,
         coalesce(sum(x.cost_sen), 0)::bigint as cost,
         coalesce(sum(x.cost_sen) filter (where x.restock and not coalesce(v.made_to_order, false)), 0)::bigint as back_stock,
         coalesce(sum(x.cost_sen) filter (where x.restock and coalesce(v.made_to_order, false)), 0)::bigint as back_made
    into l
    from refund_lines x
    join sale_lines sl on sl.shop_id = p_shop and sl.id = x.sale_line_id
    left join variants v on v.shop_id = p_shop and v.id = sl.variant_id
   where x.shop_id = p_shop and x.refund_id = p_id;
  -- Credit given back is only what was really taken (app.refunds_credit).
  if r.method = 'credit' and exists (select 1 from sales s where s.shop_id = p_shop and s.id = r.sale_id
       and s.payment_method = 'credit' and s.credit_used_sen < s.total_sen) then
    v_short := r.total_sen - coalesce((select sum(amount_sen) from credit_ledger
        where shop_id = p_shop and refund_id = r.id and kind = 'refund'), 0);
  end if;
  perform app.books_put(p_shop, app.books_day(r.created_at), 'refund', r.id,
    case when r.is_void then 'Void of sale ' else 'Refund of sale ' end
      || coalesce((select receipt_no from sales where shop_id = p_shop and id = r.sale_id), ''),
    jsonb_build_array(
      app.books_line('refunds', l.net),
      app.books_line('sst', l.sst + r.service_charge_sst_sen),
      app.books_line('service_charge', r.service_charge_sen::bigint),
      app.books_line('rounding', r.rounding_adjustment_sen::bigint),
      app.books_line(case when r.device_id = 'BO' then app.books_office_key(p_shop, r.method, app.books_day(r.created_at))
                          else app.books_method_key(p_shop, r.method) end, v_short - r.total_sen::bigint),
      app.books_line('suspense', -v_short),
      app.books_line('cogs', -l.cost),
      app.books_line('inventory', l.back_stock),
      app.books_line('made', l.back_made),
      app.books_line('wastage', l.cost - l.back_stock - l.back_made)));
end
$function$;

-- A tablet that was unpaired cannot close its open shift, and that shift would stop the other tablets of its outlet. It is
-- closed uncounted, as a lost close is. Deferred: a tablet paired again under the same id in the same transaction keeps it.
create function app.close_unpaired_shift() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  sh shifts;
begin
  if exists (select 1 from app_users where shop_id = new.shop_id and role = 'device' and device_id = new.device_id and revoked_at is null) then
    return null;
  end if;
  for sh in select * from shifts where shop_id = new.shop_id and device_id = new.device_id and closed_at is null for update loop
    update shifts set closed_at = greatest(sh.opened_at, new.revoked_at), counted_cash_sen = null, version = sh.version + 1 where id = sh.id;
    insert into owner_flags (shop_id, kind, device_id, record_id, detail)
    values (new.shop_id, 'auto_closed_shift', new.device_id, sh.id, jsonb_build_object('unpaired', true));
  end loop;
  return null;
exception when others then
  -- Unpairing is never blocked by this; sync_push_shift closes the shift when the next one opens.
  return null;
end
$$;
revoke all on function app.close_unpaired_shift() from public, anon, authenticated;

create constraint trigger zz_close_unpaired_shift after update on app_users deferrable initially deferred
  for each row when (new.role = 'device' and new.revoked_at is not null and old.revoked_at is null)
  execute function app.close_unpaired_shift();

-- The refund no longer refuses an approver without the permission (it is kept and flagged), so re-applying the gates must not
-- look for the old refusal to put it back.
select app.patch_function_text('app.apply_permission_gates()'::regprocedure, $f$  perform app.patch_function_text('public.sync_push_refund(jsonb)'::regprocedure,
    E'if not is_active_owner_staff(r->>''approved_by'') then\n    raise exception ''rejected: approver not owner'';',
    E'if not app.staff_can(r->>''approved_by'', ''refund'') then\n    raise exception ''rejected: approver lacks permission (refund)'';');
$f$,
  $f$  -- (public.sync_push_refund checks its approver itself: app.check_action_permission flags a missing permission.)
$f$);

-- A reservation step or a deposit taken or given back offline is kept after the person's role, PIN or status changed
-- (it is flagged); only a staff id the shop never had is refused. The live body comes from 20261224700000 and later.
do $do$
declare
  v_def text := pg_get_functiondef('public.sync_push_reservation(jsonb)'::regprocedure);
  r record;
begin
  for r in select * from (values
    (1, $f$  if v_by is not null and not app.verify_approval(p, 'reservation', v_by) then
    raise exception 'rejected: approval proof invalid';
  end if;
  v_who := coalesce(v_by, v_staff);$f$,
     $f$  v_who := coalesce(v_by, v_staff);
  perform set_config('app.unproven_approval', 'off', true);
  if v_op in ('take', 'settle', 'no_show', 'cancel') then
    if (v_by is not null and not app.staff_known(v_by)) or not app.staff_known(v_who) then
      raise exception 'rejected: bad staff';
    end if;
    perform app.flag_staff(v_who, 'reservations', 'reservation', v_id);
    perform app.flag_staff(v_staff, null, 'reservation', v_id);
    if v_by is not null and not app.verify_approval(p, 'reservation', v_by) then
      perform app.flag_unproven(v_by, 'reservation', v_id);
      perform set_config('app.unproven_approval', 'on', true);
    end if;
  elsif v_by is not null and not app.verify_approval(p, 'reservation', v_by) then
    raise exception 'rejected: approval proof invalid';
  end if;$f$),
    (2, $f$  elsif not app.staff_can(v_who, 'reservations') then$f$,
     $f$  elsif v_op = 'save' and not app.staff_can(v_who, 'reservations') then$f$),
    (3, $f$    if v_by is null or not app.staff_can(v_by, 'reservations') or not app.staff_can(v_by, 'refund') then
      raise exception 'rejected: no permission (a manager must allow it)';
    end if;$f$,
     $f$    if v_by is null or not app.staff_known(v_by) then
      raise exception 'rejected: no permission (a manager must allow it)';
    end if;
    perform app.flag_staff(v_by, 'refund', 'reservation', v_id);$f$)
  ) as x(n, find, new) order by n loop
    if (length(v_def) - length(replace(v_def, r.find, ''))) / length(r.find) <> 1 then
      raise exception 'sync_push_reservation: change % does not match', r.n;
    end if;
    v_def := replace(v_def, r.find, r.new);
  end loop;
  -- An approval that could not be proven is not recorded as verified.
  v_def := replace(v_def, 'v_by, v_by is not null);',
                   $f$v_by, v_by is not null and current_setting('app.unproven_approval', true) is distinct from 'on');$f$);
  execute v_def;
end
$do$;

select app.patch_function_text('app.deposit_settle(uuid,text,text,text,text,text,text,text,timestamptz)'::regprocedure,
  $f$p_staff, p_approver, p_approver is not null);$f$,
  $f$p_staff, p_approver,
    p_approver is not null and current_setting('app.unproven_approval', true) is distinct from 'on');$f$);
