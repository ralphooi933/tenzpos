-- Order types (takeaway, dine in, delivery), the service charge and queue numbers.
--
-- Every shop starts with only takeaway on and no service charge, so nothing changes until the owner changes it. The charge is its
-- own column on the sale and on the refund; sales.sst_sen is all the SST on the bill (the lines' plus the charge's), so
--   total_before_rounding = lines' net + lines' SST + service charge + SST on the service charge.
-- A sale or refund from a tablet that knows nothing of this is stored as takeaway with no charge. A synced sale is never refused
-- over these fields beyond its totals adding up: a difference from the shop's settings is flagged, as price differences are.
-- The same service charge rule in the app: src/domain/serviceCharge.ts.

alter table settings
  add column order_types text[] not null default '{takeaway}'
    check (order_types <@ array['takeaway', 'dine_in', 'delivery'] and cardinality(order_types) > 0),
  add column service_charge_bp integer not null default 0 check (service_charge_bp between 0 and 10000),
  add column service_charge_order_types text[] not null default '{dine_in}'
    check (service_charge_order_types <@ array['takeaway', 'dine_in', 'delivery']),
  add column sst_on_service_charge boolean not null default false;

alter table sales
  add column order_type text not null default 'takeaway' check (order_type in ('takeaway', 'dine_in', 'delivery')),
  add column service_charge_sen integer not null default 0 check (service_charge_sen >= 0),
  add column service_charge_sst_sen integer not null default 0 check (service_charge_sst_sen >= 0),
  add column queue_no text null;

alter table refunds
  add column service_charge_sen integer not null default 0 check (service_charge_sen >= 0),
  add column service_charge_sst_sen integer not null default 0 check (service_charge_sst_sen >= 0);

-- Rows are inserted with jsonb_populate_record, which puts null for a key the payload lacks. Named "aa_" so it runs before the
-- loyalty trigger, which reads the charge.
create function app.sales_order_defaults() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.order_type is null or new.order_type not in ('takeaway', 'dine_in', 'delivery') then
    new.order_type := 'takeaway';
  end if;
  new.service_charge_sen := coalesce(new.service_charge_sen, 0);
  new.service_charge_sst_sen := coalesce(new.service_charge_sst_sen, 0);
  new.queue_no := left(new.queue_no, 20);
  return new;
end
$$;
revoke all on function app.sales_order_defaults() from public, anon, authenticated;
create trigger aa_sales_order_defaults before insert on sales for each row execute function app.sales_order_defaults();

create function app.refunds_order_defaults() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  new.service_charge_sen := coalesce(new.service_charge_sen, 0);
  new.service_charge_sst_sen := coalesce(new.service_charge_sst_sen, 0);
  return new;
end
$$;
revoke all on function app.refunds_order_defaults() from public, anon, authenticated;
create trigger aa_refunds_order_defaults before insert on refunds for each row execute function app.refunds_order_defaults();

-- Totals: the charge and its SST are part of the bill.
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$pts bigint := 0; tbr bigint;$f$,
$f$pts bigint := 0; sc bigint := 0; scs bigint := 0; tbr bigint;$f$);
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$  tbr := (s->>'total_before_rounding_sen')::bigint;$f$,
$f$  foreach k in array array['service_charge_sen', 'service_charge_sst_sen'] loop
    if coalesce(jsonb_typeof(s->k), 'null') <> 'null' and (not is_int(s->k) or (s->>k)::bigint < 0) then
      raise exception 'rejected: bad totals';
    end if;
  end loop;
  sc := coalesce((s->>'service_charge_sen')::bigint, 0);
  scs := coalesce((s->>'service_charge_sst_sen')::bigint, 0);
  tbr := (s->>'total_before_rounding_sen')::bigint;$f$);
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$(s->>'sst_sen')::bigint <> t_sum$f$,
$f$(s->>'sst_sen')::bigint <> t_sum + scs$f$);
select app.patch_function_text('public.check_sale_totals(jsonb,jsonb)'::regprocedure,
$f$tbr <> n_sum + t_sum or$f$,
$f$tbr <> n_sum + t_sum + scs + sc or$f$);

-- What differs between a pushed sale's order fields and the shop's settings now. Never raises; a payload without the fields
-- (an older tablet) is not compared.
create function app.order_review_flags(p_shop uuid, s jsonb, ls jsonb) returns text[]
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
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
  if not (s ? 'order_type' or s ? 'service_charge_sen') then
    return n_flags;
  end if;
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
$$;
revoke all on function app.order_review_flags(uuid, jsonb, jsonb) from public, anon, authenticated;

select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$f$v_review := app.sale_review_flags(v_shop, s, p->'lines');$f$,
$f$v_review := app.sale_review_flags(v_shop, s, p->'lines') || app.order_review_flags(v_shop, s, p->'lines');$f$);

-- The service charge that goes back with a refund (src/domain/serviceCharge.ts refundServiceCharge): the sale's charge shared
-- over its lines by net value (src/domain/allocate.ts), each share over the line's units with a cumulative floor.
-- p_lines is the refund's lines, before they are stored.
create function app.refund_charge_share(p_shop uuid, p_sale text, p_total bigint, p_lines jsonb) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with l as (
    select id, qty::bigint as qty, net_sen::bigint as w, line_index,
           coalesce(sum(net_sen) over (), 0)::bigint as total_w,
           row_number() over (order by line_index, id) as pos
    from sale_lines where shop_id = p_shop and sale_id = p_sale
  ),
  f as (
    select l.*, case when total_w = 0 then case when pos = 1 then p_total else 0 end else p_total * w / total_w end as share,
           row_number() over (order by w desc, pos) as rank
    from l
  ),
  a as (
    select id, qty,
           share + case when rank <= p_total - (select sum(share) from f) then 1 else 0 end as share
    from f
  )
  select coalesce(sum(
           a.share * (b.already + (e ->> 'qty')::bigint) / a.qty - a.share * b.already / a.qty), 0)::bigint
  from jsonb_array_elements(p_lines) e
  join a on a.id = e ->> 'sale_line_id'
  cross join lateral (
    select coalesce(sum(rl.qty), 0)::bigint as already from refund_lines rl where rl.shop_id = p_shop and rl.sale_line_id = a.id
  ) b
$$;
revoke all on function app.refund_charge_share(uuid, text, bigint, jsonb) from public, anon, authenticated;

select app.patch_function_text('public.sync_push_refund(jsonb)'::regprocedure,
$f$  v_empties boolean;
begin$f$,
$f$  v_empties boolean;
  v_sc bigint;
  v_scs bigint;
  v_sc_differs boolean := false;
begin$f$);
select app.patch_function_text('public.sync_push_refund(jsonb)'::regprocedure,
$f$  if v_tbr <> (select coalesce(sum((e->>'net_sen')::bigint + (e->>'sst_sen')::bigint), 0) from jsonb_array_elements(v_lines) e)$f$,
$f$  if (coalesce(jsonb_typeof(r->'service_charge_sen'), 'null') <> 'null' and not is_int(r->'service_charge_sen'))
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
  if v_tbr <> v_sc + v_scs + (select coalesce(sum((e->>'net_sen')::bigint + (e->>'sst_sen')::bigint), 0) from jsonb_array_elements(v_lines) e)$f$);
select app.patch_function_text('public.sync_push_refund(jsonb)'::regprocedure,
$f$  return finish_action(p, 'refund', jsonb_build_object('status', 'ok'));$f$,
$f$  if v_sc_differs then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('sale_review', v_sale.device_id, v_sale.id,
            jsonb_build_object('flags', jsonb_build_array('refund_service_charge_differs'), 'receipt_no', v_sale.receipt_no));
  end if;
  return finish_action(p, 'refund', jsonb_build_object('status', 'ok'));$f$);

-- Loyalty: the service charge earns no points and does not count toward a tier.
select app.patch_function_text('app.sales_loyalty_before()'::regprocedure,
$f$new.total_before_rounding_sen::bigint - new.sst_sen);$f$,
$f$new.total_before_rounding_sen::bigint - new.sst_sen - new.service_charge_sen);$f$);
select app.patch_function_text('app.sales_loyalty_after()'::regprocedure,
$f$greatest(0, new.total_before_rounding_sen - new.sst_sen)$f$,
$f$greatest(0, new.total_before_rounding_sen - new.sst_sen - new.service_charge_sen)$f$);

-- Reports: the service charge is its own figure, sstSen includes the SST on it.
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$x.total_sen, x.sst_sen,
               x.rounding_adjustment_sen, x.promotion_discount_sen,$f$,
$f$x.total_sen, x.sst_sen, x.service_charge_sen as sc,
               x.rounding_adjustment_sen, x.promotion_discount_sen,$f$);
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$coalesce(l.cost, 0) as cost, coalesce(l.sst, 0) as sst
        from refunds x$f$,
$f$coalesce(l.cost, 0) as cost, coalesce(l.sst, 0) + x.service_charge_sst_sen as sst,
               x.service_charge_sen as sc
        from refunds x$f$);
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$sum(sst_sen)::bigint as sst, sum(rounding_adjustment_sen)::bigint as rounding,$f$,
$f$sum(sst_sen)::bigint as sst, sum(rounding_adjustment_sen)::bigint as rounding, sum(sc)::bigint as sc,$f$);
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$sum(sst) as sst, sum(rounding_adjustment_sen)::bigint as rounding
        from r group by d$f$,
$f$sum(sst) as sst, sum(rounding_adjustment_sen)::bigint as rounding, sum(sc)::bigint as sc
        from r group by d$f$);
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$          'roundingSen', coalesce(sd.rounding, 0) - coalesce(rd.rounding, 0),$f$,
$f$          'serviceChargeSen', coalesce(sd.sc, 0) - coalesce(rd.sc, 0),
          'roundingSen', coalesce(sd.rounding, 0) - coalesce(rd.rounding, 0),$f$);

select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$'sstSen', 0, 'roundingSen', 0,$f$,
$f$'sstSen', 0, 'serviceChargeSen', 0, 'roundingSen', 0,$f$);
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$'sstSen', s.sst_sen, 'roundingSen', s.rounding_adjustment_sen,$f$,
$f$'sstSen', s.sst_sen, 'serviceChargeSen', s.service_charge_sen, 'roundingSen', s.rounding_adjustment_sen,$f$);
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$'sstSen', -coalesce((select sum(rl.sst_sen) from refund_lines rl where rl.refund_id = r.id), 0)::bigint,$f$,
$f$'sstSen', -coalesce((select sum(rl.sst_sen) from refund_lines rl where rl.refund_id = r.id), 0)::bigint - r.service_charge_sst_sen,
                   'serviceChargeSen', -r.service_charge_sen,$f$);

select app.apply_permission_gates();
