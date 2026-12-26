-- A synced sale is kept and flagged, never refused for a catalog change.
--
-- A sale pushed by a tablet has already happened: the customer has paid. If the owner changed a price, an open-price limit, a
-- bill limit, a sold-by unit, an add-on price or switched a payment type off while the tablet was offline, the server must not
-- reject the sale. It stores it with server-owned `sales.review_flags` (text[]) naming what differs, and adds an owner_flags row
-- of kind 'sale_review' (same table and shape as 'approval_unverified'), which the dashboard lists under
-- "Needs attention". A payload that is internally inconsistent (totals that do not add up) is still rejected, as before.
--
-- Flags: price_differs, addon_price_differs, sold_by_differs, open_price_outside_limits, qty_outside_limits,
--        payment_type_inactive, variant_missing.
--
-- Operations the owner does ONLINE from the back office (bo_cancel_preorder's refund method, bo_member_credit's top-up method)
-- reject an inactive payment type; the one exception is a refund back to the original sale's own type. A tablet's member
-- top-up is a synced action (the customer has paid): it is accepted for any known type and flagged when the type is inactive.

alter table sales add column review_flags text[] not null default '{}';
create index sales_review_idx on sales (shop_id, created_at desc) where cardinality(review_flags) > 0;

-- review_flags are the server's: the insert path sets them with app.sale_review = 'on'; anything else (a tablet payload, the back
-- office) starts empty and can never change them.
create function app.sales_review_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if current_setting('app.sale_review', true) = 'on' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.review_flags := '{}';
  elsif new.review_flags is distinct from old.review_flags then
    raise exception 'rejected: review flags are set by the server';
  end if;
  return new;
end
$$;
revoke all on function app.sales_review_guard() from public, anon, authenticated;
create trigger ad_sales_review_guard before insert or update on sales for each row execute function app.sales_review_guard();

-- What differs between a pushed sale and the shop's catalog now. Never raises on odd values (the insert that follows is the
-- judge of the payload); lines of a pre-order sale were priced when the order was made, so their prices are not compared.
create function app.sale_review_flags(p_shop uuid, s jsonb, ls jsonb) returns text[]
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  l jsonb;
  a jsonb;
  v variants;
  n_flags text[] := '{}';
  v_pre boolean := coalesce(s ->> 'source', '') = 'preorder';
  v_addons bigint;
  v_unit bigint;
  v_typed bigint;
  v_cur integer;
  v_sold text;
  v_weighed boolean;
  r record;
  v_active boolean;
begin
  for l in select e from jsonb_array_elements(case when jsonb_typeof(ls) = 'array' then ls else '[]'::jsonb end) e loop
    select * into v from variants where shop_id = p_shop and id = l ->> 'variant_id';
    if not found then
      n_flags := array_append(n_flags, 'variant_missing');
      continue;
    end if;
    v_addons := 0;
    if addons_valid(coalesce(l -> 'addons', '[]'::jsonb)) then
      for a in select e from jsonb_array_elements(coalesce(l -> 'addons', '[]'::jsonb)) e loop
        v_addons := v_addons + (a ->> 'priceSen')::bigint;
        if not v_pre then
          select ia.price_sen into v_cur from item_addons ia where ia.shop_id = p_shop and ia.item_id = v.item_id and ia.id = a ->> 'addonId';
          if not found or v_cur <> (a ->> 'priceSen')::integer then
            n_flags := array_append(n_flags, 'addon_price_differs');
          end if;
        end if;
      end loop;
    end if;
    v_unit := case when is_int(l -> 'unit_price_sen') then (l ->> 'unit_price_sen')::bigint end;
    v_weighed := is_int(l -> 'weight_g');
    v_sold := case when jsonb_typeof(l -> 'sold_by') = 'string' then l ->> 'sold_by' else 'unit' end;

    if v_weighed or v_sold <> 'unit' then
      if v_sold is distinct from v.sold_by then
        n_flags := array_append(n_flags, 'sold_by_differs');
      end if;
      if not v_pre and (not is_int(l -> 'rate_sen') or (l ->> 'rate_sen')::bigint <> v.price_sen) then
        n_flags := array_append(n_flags, 'price_differs');
      end if;
    elsif v.sold_by <> 'unit' then
      n_flags := array_append(n_flags, 'sold_by_differs');
    elsif not v_pre and v_unit is not null then
      if jsonb_typeof(l -> 'open_price') = 'boolean' and (l ->> 'open_price')::boolean then
        -- An open-price line: the typed price (unit price less add-ons) must sit inside the variant's current limits.
        if not v.open_price then
          n_flags := array_append(n_flags, 'price_differs');
        else
          v_typed := v_unit - v_addons;
          if (v.open_price_min_sen is not null and v_typed < v.open_price_min_sen)
             or (v.open_price_max_sen is not null and v_typed > v.open_price_max_sen) then
            n_flags := array_append(n_flags, 'open_price_outside_limits');
          end if;
        end if;
      elsif v.open_price or v_unit <> v.price_sen + v_addons then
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
     where i.min_qty is not null or i.max_qty is not null
     group by i.id, i.min_qty, i.max_qty
  loop
    if (r.min_qty is not null and r.units < r.min_qty) or (r.max_qty is not null and r.units > r.max_qty) then
      n_flags := array_append(n_flags, 'qty_outside_limits');
    end if;
  end loop;

  select t.active into v_active from payment_types t where t.shop_id = p_shop and t.id = s ->> 'payment_method';
  if found and not v_active then
    n_flags := array_append(n_flags, 'payment_type_inactive');
  end if;

  return coalesce((select array_agg(distinct f order by f) from unnest(n_flags) f), '{}'::text[]);
end
$$;
revoke all on function app.sale_review_flags(uuid, jsonb, jsonb) from public, anon, authenticated;

-- sync_push_sale: compute the flags, store them with the sale, tell the owner.
select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$old$  v_prior text;
begin$old$,
$new$  v_prior text;
  v_review text[];
begin$new$);

select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$old$  insert into sales
  select * from jsonb_populate_record(null::sales, s || jsonb_build_object('voucher_status', v_status));$old$,
$new$  v_review := app.sale_review_flags(v_shop, s, p->'lines');
  perform set_config('app.sale_review', 'on', true);
  insert into sales
  select * from jsonb_populate_record(null::sales,
    (s - 'review_flags') || jsonb_build_object('voucher_status', v_status, 'review_flags', to_jsonb(v_review)));
  perform set_config('app.sale_review', 'off', true);
  if cardinality(v_review) > 0 then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('sale_review', v_dev, s ->> 'id',
            jsonb_build_object('flags', to_jsonb(v_review), 'receipt_no', s ->> 'receipt_no'));
  end if;$new$);

-- The sales list can show only the flagged ones: p_status = 'flagged'.
select app.patch_function_text('public.bo_search_sales(date,date,text,boolean,integer,integer,text,text)'::regprocedure,
$old$        and (p_status is null or x.status = p_status)$old$,
$new$        and (p_status is null
             or (p_status = 'flagged' and cardinality(x.review_flags) > 0)
             or (p_status <> 'flagged' and x.status = p_status))$new$);

-- A refund method chosen online must be active, unless it is the original sale's own type.
select app.patch_function_text('public.bo_cancel_preorder(jsonb)'::regprocedure,
$old$  if app.payment_kind(v_shop, v_method) is distinct from 'cash' and v_method <> v_sale.payment_method then
    raise exception 'rejected: bad method';
  end if;$old$,
$new$  if app.payment_kind(v_shop, v_method) is distinct from 'cash' and v_method <> v_sale.payment_method then
    raise exception 'rejected: bad method';
  end if;
  if v_method <> v_sale.payment_method
     and not exists (select 1 from payment_types pt where pt.shop_id = v_shop and pt.id = v_method and pt.active) then
    raise exception 'rejected: payment type is switched off';
  end if;$new$);

-- A pre-order paid in the back office is a new sale made online: its payment type must be active.
select app.patch_function_text('public.bo_create_preorder(jsonb)'::regprocedure,
$old$  perform check_sale_totals(s, v_sls);
  -- The order carries no voucher$old$,
$new$  perform check_sale_totals(s, v_sls);
  if exists (select 1 from payment_types pt where pt.shop_id = v_shop and pt.id = s ->> 'payment_method' and not pt.active) then
    raise exception 'rejected: payment type is switched off';
  end if;
  -- The order carries no voucher$new$);

-- Member top-ups. Online (bo_member_credit) keeps app.valid_payment_method (active types only). A tablet's top-up already
-- happened: accepted for any known type, flagged when that type has since been switched off.
create function app.known_payment_method(p_shop uuid, p_method text) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from payment_types t where t.shop_id = p_shop and t.id = p_method and t.kind <> 'store_credit')
$$;
revoke all on function app.known_payment_method(uuid, text) from public, anon, authenticated;

select app.patch_function_text('public.sync_push_member_topup(jsonb)'::regprocedure,
$old$not app.valid_payment_method(v_shop, t->>'method')$old$,
$new$not app.known_payment_method(v_shop, t->>'method')$new$);
select app.patch_function_text('public.sync_push_member_topup(jsonb)'::regprocedure,
$old$  return finish_action(p, 'member_topup', jsonb_build_object('status', 'ok'));
exception$old$,
$new$  if not app.valid_payment_method(v_shop, t->>'method') then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('topup_payment_type_inactive', v_dev, t->>'id',
            jsonb_build_object('member_id', t->>'member_id', 'method', t->>'method', 'amount_sen', (t->>'amount_sen')::bigint));
  end if;
  return finish_action(p, 'member_topup', jsonb_build_object('status', 'ok'));
exception$new$);

select app.apply_permission_gates();
