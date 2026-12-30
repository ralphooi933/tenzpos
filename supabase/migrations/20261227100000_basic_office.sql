-- Fixes to the basic back office.

-- The back office says which shop is on screen (header x-shop-id). If that is no longer the active shop,
--    refuse, so an old window never writes into another shop. The header can only refuse, never grant.
--    No header (tablets, Solo, jobs) behaves as before. Runs inside row security, so it stays stable and cheap.
create or replace function app.active_shop_id() returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid;
  v_head text;
  v_sent text;
begin
  if auth.uid() is null then
    return null;
  end if;
  v_shop := coalesce(
    app.device_shop_id(),
    (select p.active_shop_id from user_prefs p join shop_members m on m.shop_id = p.active_shop_id and m.user_id = p.user_id and m.role in ('owner','manager') where p.user_id = auth.uid()),
    (select m.shop_id from shop_members m where m.user_id = auth.uid() and m.role in ('owner','manager') order by m.created_at, m.shop_id limit 1));
  v_head := current_setting('request.headers', true);
  if strpos(v_head, 'x-shop-id') > 0 then
    v_sent := v_head::json ->> 'x-shop-id';
    if v_sent is not null and lower(v_sent) is distinct from v_shop::text then
      raise exception 'rejected: shop_changed';
    end if;
  end if;
  return v_shop;
end
$$;

-- Audit what was not logged: catalogue rows added, removed or changed. Updates that already write a line
--    (item fields, variant price and pricing mode) are left as they are. An import writes one summary line.
create trigger zz_audit_new after insert or delete on items for each row
  when (current_setting('app.catalog_import', true) is distinct from 'on')
  execute function app.audit_generic('item', 'item', 'id,name,active,category_id');
create trigger zz_audit_new after insert or delete on variants for each row
  when (current_setting('app.catalog_import', true) is distinct from 'on')
  execute function app.audit_generic('variant', 'variant', 'id,item_id,name,sku,price_sen,cost_sen,active');
create trigger zz_audit_other after update on variants for each row
  when ((old.name, old.sku, old.active) is distinct from (new.name, new.sku, new.active)
        and current_setting('app.catalog_import', true) is distinct from 'on')
  execute function app.audit_generic('variant', 'variant', 'name,sku,active');
create trigger zz_audit_new after insert or delete on item_addons for each row
  when (current_setting('app.catalog_import', true) is distinct from 'on')
  execute function app.audit_generic('addon', 'addon', 'id,item_id,name,price_sen,active');
create trigger zz_audit after update on item_addons for each row
  when ((old.name, old.price_sen, old.active) is distinct from (new.name, new.price_sen, new.active)
        and current_setting('app.catalog_import', true) is distinct from 'on')
  execute function app.audit_generic('addon', 'addon', 'name,price_sen,active');
create trigger zz_audit_new after insert or delete on categories for each row
  when (current_setting('app.catalog_import', true) is distinct from 'on')
  execute function app.audit_generic('category', 'category', 'id,name,active');
create trigger zz_audit after update on categories for each row
  when ((old.name, old.active) is distinct from (new.name, new.active)
        and current_setting('app.catalog_import', true) is distinct from 'on')
  execute function app.audit_generic('category', 'category', 'name,active');

create function app.audit_device_revoked() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.audit_write(new.shop_id, 'device.revoke', 'device', new.device_id, null, jsonb_build_object('device_id', new.device_id));
  return null;
end
$$;
revoke all on function app.audit_device_revoked() from public, anon, authenticated;
create trigger zz_audit_revoked after update on app_users for each row
  when (old.revoked_at is null and new.revoked_at is not null)
  execute function app.audit_device_revoked();

select app.patch_function_text('public.bo_cancel_preorder(jsonb)'::regprocedure,
$f$    perform raise_unpaid_cancel_flag('BO', v_new);$f$,
$f$    perform raise_unpaid_cancel_flag('BO', v_new);
    perform app.audit_write(v_shop, 'preorder.cancel', 'preorder', v_id, null, jsonb_build_object('reason', v_reason, 'paid', false), v_staff);$f$);
select app.patch_function_text('public.bo_cancel_preorder(jsonb)'::regprocedure,
$f$  return jsonb_build_object('status', 'ok', 'refundId', v_rid$f$,
$f$  perform app.audit_write(v_shop, 'preorder.cancel', 'preorder', v_id, null,
    jsonb_build_object('reason', v_reason, 'paid', true, 'total_sen', v_total, 'method', v_method), v_staff);
  return jsonb_build_object('status', 'ok', 'refundId', v_rid$f$);

-- 8 and 9. A back-office pre-order: dated by the server, priced as the catalogue says (someone who may change
-- prices can still give a special price, which is flagged), and logged.
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$f$  v_receipt text;
begin$f$,
$f$  v_receipt text;
  v_review text[];
begin$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$f$v_created := preorder_ts(s ->> 'created_at');$f$,
$f$v_created := now();$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$f$  insert into device_receipt_seq $f$,
$f$  -- No manual discount exists on a pre-order.
  if (s ->> 'manual_discount_sen')::bigint <> 0 then
    raise exception 'rejected: bad totals';
  end if;
  -- (Also checks that a promotion discount names promotions running now.)
  v_review := app.sale_review_flags(v_shop, (s - 'source') || jsonb_build_object('created_at', v_created), v_sls);
  if cardinality(v_review) > 0 and not app.has_bo_permission('catalog') then
    raise exception 'rejected: price differs from the catalogue';
  end if;

  insert into device_receipt_seq $f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$f$  insert into sales
  select * from jsonb_populate_record(null::sales, s || jsonb_build_object($f$,
$f$  perform set_config('app.sale_review', 'on', true);
  insert into sales
  select * from jsonb_populate_record(null::sales, (s - 'review_flags') || jsonb_build_object(
    'review_flags', to_jsonb(v_review),$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$f$  insert into sale_lines select * from jsonb_populate_recordset(null::sale_lines, v_sls);$f$,
$f$  perform set_config('app.sale_review', 'off', true);
  if cardinality(v_review) > 0 then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('sale_review', 'BO', s ->> 'id', jsonb_build_object('flags', to_jsonb(v_review), 'receipt_no', v_receipt));
  end if;
  insert into sale_lines select * from jsonb_populate_recordset(null::sale_lines, v_sls);$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$f$  return jsonb_build_object('status', 'ok', 'preorderId'$f$,
$f$  perform app.audit_write(v_shop, 'preorder.create', 'preorder', v_id, null,
    jsonb_build_object('receipt_no', v_receipt, 'total_sen', s -> 'total_sen', 'review_flags', to_jsonb(v_review)), v_staff);
  return jsonb_build_object('status', 'ok', 'preorderId'$f$);

-- 10 and 11. What pricing and recording a pre-order needs, for someone who has only the pre-order permission:
-- row security hides settings, promotions and staff from them, and a hidden table reads as empty.
create function bo_preorder_pricing() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid;
begin
  perform require_owner();
  perform app.assert_bo_permission('edit_preorders');
  v_shop := app.active_shop_id();
  return jsonb_build_object(
    'sst', (select jsonb_build_object('enabled', s.sst_enabled, 'rateBp', s.sst_rate_bp) from settings s where s.shop_id = v_shop and s.id = 'settings'),
    'campaigns', (select coalesce(jsonb_agg(to_jsonb(c) order by c.name, c.id), '[]'::jsonb) from campaigns c where c.shop_id = v_shop),
    'promotions', (select coalesce(jsonb_agg(to_jsonb(p) order by p.name, p.id), '[]'::jsonb) from promotions p where p.shop_id = v_shop),
    'owners', (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) order by t.id), '[]'::jsonb)
                 from staff t where t.shop_id = v_shop and t.role = 'owner' and t.active));
end
$$;

create function bo_preorder_payment(p_sale_id text) returns text
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform require_owner();
  perform app.assert_bo_permission('edit_preorders');
  return (select s.payment_method from preorders o join sales s on s.shop_id = o.shop_id and s.id = o.sale_id
           where o.shop_id = app.active_shop_id() and o.sale_id = p_sale_id);
end
$$;
revoke all on function bo_preorder_pricing(), bo_preorder_payment(text) from public, anon;
grant execute on function bo_preorder_pricing(), bo_preorder_payment(text) to authenticated;

-- 8 and 16. Import: one audit line, and no two variants of an item with one name.
select app.patch_function_text('public.bo_import_items(jsonb)'::regprocedure,
$f$  for r in select e from jsonb_array_elements(p_rows) e loop$f$,
$f$  perform set_config('app.catalog_import', 'on', true);
  for r in select e from jsonb_array_elements(p_rows) e loop$f$);
select app.patch_function_text('public.bo_import_items(jsonb)'::regprocedure,
$f$      -- The SKU, item and category of an existing variant are never changed by an import.$f$,
$f$      if lower(v_variant) <> lower(btrim(v_base.name)) and exists (
        select 1 from variants where shop_id = v_shop and item_id = v_base.item_id and id <> v_base.id
           and not is_clearance and active and lower(btrim(name)) = lower(v_variant)
      ) then
        raise exception 'rejected: line %: that variant already exists', v_line;
      end if;
      -- The SKU, item and category of an existing variant are never changed by an import.$f$);
select app.patch_function_text('public.bo_import_items(jsonb)'::regprocedure,
$f$  return jsonb_build_object('created', v_created, 'updated', v_updated);$f$,
$f$  perform set_config('app.catalog_import', 'off', true);
  if v_created + v_updated > 0 then
    perform app.audit_write(v_shop, 'item.import', 'item', null, null, jsonb_build_object('created', v_created, 'updated', v_updated));
  end if;
  return jsonb_build_object('created', v_created, 'updated', v_updated);$f$);

-- Amounts too large for the database get a plain message.
select app.patch_function_text('public.bo_save_item(jsonb)'::regprocedure,
$f$  perform app.validate_item_catalog_fields(p_item);$f$,
$f$  if exists (select 1 from jsonb_array_elements(p_item -> 'variants') e,
                    lateral (values (e ->> 'price_sen'), (e ->> 'cost_sen'), (e ->> 'low_stock_threshold')) x(n)
              where x.n::numeric > 2000000000)
     or exists (select 1 from jsonb_array_elements(p_item -> 'addons') e where (e ->> 'price_sen')::numeric > 2000000000) then
    raise exception 'rejected: That amount is too large (RM 20,000,000 at most)';
  end if;
  perform app.validate_item_catalog_fields(p_item);$f$);

-- The accountant export: money a deposit brought in or gave back (row security hides the deposit tables).
create function bo_export_deposits(p_from timestamptz, p_to timestamptz, p_outlet uuid default null) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid;
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  v_shop := app.active_shop_id();
  return (select coalesce(jsonb_agg(jsonb_build_object('kind', e.kind, 'sen', e.sen, 'method', e.method,
                                    'receiptNo', d.receipt_no, 'at', e.created_at) order by e.created_at, e.id), '[]'::jsonb)
            from deposit_events e join deposits d on d.shop_id = e.shop_id and d.id = e.deposit_id
           where e.shop_id = v_shop and e.kind in ('taken', 'refunded') and e.created_at >= p_from and e.created_at < p_to
             and (p_outlet is null or e.outlet_id = p_outlet));
end
$$;
revoke all on function bo_export_deposits(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function bo_export_deposits(timestamptz, timestamptz, uuid) to authenticated;

-- Lost answers: a repeated request says it was already saved, and when.
select app.patch_function_text('public.bo_member_points_adjust(jsonb)'::regprocedure,
$f$    raise exception 'rejected: request id reused';
  end if;$f$,
$f$    raise exception 'rejected: request id reused';
  end if;
  if not found then
    return jsonb_build_object('duplicate', true,
      'balance', (select points_balance from members where shop_id = v_shop and id = p->>'member_id'),
      'at', (select created_at from points_ledger where shop_id = v_shop and request_id = v_req));
  end if;$f$);
select app.patch_function_text('public.bo_member_credit(jsonb)'::regprocedure,
$f$    raise exception 'rejected: request id reused';
  end if;$f$,
$f$    raise exception 'rejected: request id reused';
  end if;
  if not found then
    return jsonb_build_object('duplicate', true,
      'balance', (select credit_balance_sen from members where shop_id = v_shop and id = p->>'member_id'),
      'at', (select created_at from credit_ledger where shop_id = v_shop and request_id = v_req));
  end if;$f$);
select app.patch_function_text('public.bo_adjust_stock(jsonb)'::regprocedure,
$f$    return jsonb_build_object('status', 'duplicate');$f$,
$f$    return (select jsonb_build_object('status', 'duplicate', 'qty', m.qty, 'at', m.created_at)
              from stock_movements m where m.shop_id = v_shop and m.request_id = v_req limit 1);$f$);
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$f$'receiptNo', v_prior.receipt_no);$f$,
$f$'receiptNo', v_prior.receipt_no, 'at', v_prior.created_at);$f$);

-- One audit line per save: the item is written with all its fields at once.
select app.patch_function_text('public.bo_save_item(jsonb)'::regprocedure,
$f$  insert into items (id, name, category_id, sort_order, active, ingredients, sst_applicable, photo_url, updated_at)
  values (v_id,$f$,
$f$  insert into items (id, name, category_id, sort_order, active, ingredients, sst_applicable, photo_url, updated_at,
                     description, internal_name, name_alt, min_qty, max_qty)
  values (v_id,$f$);
select app.patch_function_text('public.bo_save_item(jsonb)'::regprocedure,
$f$          now())
  on conflict (id) do update set$f$,
$f$          now(),
          case when p_item ? 'description' then nullif(btrim(coalesce(p_item ->> 'description', '')), '') else v_cur.description end,
          case when p_item ? 'internal_name' then nullif(btrim(coalesce(p_item ->> 'internal_name', '')), '') else v_cur.internal_name end,
          case when p_item ? 'name_alt' then nullif(btrim(coalesce(p_item ->> 'name_alt', '')), '') else v_cur.name_alt end,
          case when p_item ? 'min_qty' then (p_item ->> 'min_qty')::integer else v_cur.min_qty end,
          case when p_item ? 'max_qty' then (p_item ->> 'max_qty')::integer else v_cur.max_qty end)
  on conflict (id) do update set
    description = excluded.description, internal_name = excluded.internal_name, name_alt = excluded.name_alt,
    min_qty = excluded.min_qty, max_qty = excluded.max_qty,$f$);

-- The few fields a screen needs, for people row security hides the whole table from.
select app.patch_function_text('public.bo_whoami()'::regprocedure,
$f$    'shopName', s.name,$f$,
$f$    'shopName', s.name,
    'edition', (select t.edition from settings t where t.shop_id = v_shop and t.id = 'settings'),$f$);

create function bo_shop_header() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  return (select jsonb_build_object('business_name', s.business_name, 'ssm_no', s.ssm_no, 'address', s.address, 'phone', s.phone,
                   'sst_enabled', s.sst_enabled, 'sst_no', s.sst_no, 'footer_message', s.footer_message,
                   'receipt_width', s.receipt_width, 'show_name_alt', s.show_name_alt,
                   'receipt_logo_url', s.receipt_logo_url, 'receipt_qr_text', s.receipt_qr_text)
            from settings s where s.shop_id = app.active_shop_id() and s.id = 'settings');
end
$$;

-- Who a stock change can be recorded under: names and ids only, never the PIN.
create function bo_stock_owners() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  return (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) order by t.name, t.id), '[]'::jsonb)
            from staff t where t.shop_id = app.active_shop_id() and t.role = 'owner' and t.active);
end
$$;

-- When each tablet last synced and what it still holds, for the stock screens. No e-mail, no sign-in ids.
create function bo_device_sync() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  return (select coalesce(jsonb_agg(jsonb_build_object('deviceId', a.device_id, 'role', a.role, 'revokedAt', a.revoked_at,
                   'reportedAt', s.reported_at, 'pendingActions', s.pending_actions, 'problems', s.problems) order by a.device_id), '[]'::jsonb)
            from app_users a
            left join device_status s on s.shop_id = a.shop_id and s.device_id = a.device_id
           where a.role in ('device', 'kitchen') and a.shop_id = v_shop);
end
$$;
revoke all on function bo_shop_header(), bo_stock_owners(), bo_device_sync() from public, anon;
grant execute on function bo_shop_header(), bo_stock_owners(), bo_device_sync() to authenticated;

-- "Stock" may change a variant's low-stock level, and nothing else of it.
select app.patch_function_text('app.bo_permission_trigger()'::regprocedure,
$f$and not (tg_table_name = 'stock_movements'$f$,
$f$and not (tg_table_name = 'variants' and tg_op = 'UPDATE' and app.has_bo_permission('stock')
              and to_jsonb(new) - array['low_stock_threshold', 'updated_at'] = to_jsonb(old) - array['low_stock_threshold', 'updated_at'])
     and not (tg_table_name = 'stock_movements'$f$);
