-- ---------------------------------------------------------------------------
-- Table orders need a staff member who may do the thing: an unknown or empty id is refused. There are no older
-- payloads to allow for. The one round without a person is a QR order a tablet accepts
-- by itself (auto-accept): qr_decide says so in a setting that ends with its own transaction.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.sync_push_order(jsonb)'::regprocedure,
$f$    if app.staff_known(e ->> 'staff_id') and not app.staff_can(e ->> 'staff_id', 'sell') then$f$,
$f$    if current_setting('app.qr_auto_accept', true) is distinct from 'on' and not app.staff_can(e ->> 'staff_id', 'sell') then$f$);
select app.patch_function_text('public.sync_push_order(jsonb)'::regprocedure,
$f$    if app.staff_known(v_by) and not app.staff_can(v_by, 'void_line') then$f$,
$f$    if not app.staff_known(e ->> 'staff_id') or not app.staff_can(v_by, 'void_line') then$f$);

select app.patch_function_text('public.qr_decide(jsonb)'::regprocedure,
$f$  if app.staff_known(v_staff) and not app.staff_can(v_staff, 'sell') then
    raise exception 'rejected: no permission (sell)';
  end if;$f$,
$f$  if not app.staff_can(v_staff, 'sell') then
    if not (v_staff = '' and v_accept
            and coalesce((select q.auto_accept from qr_settings q where q.shop_id = v_shop), false)) then
      raise exception 'rejected: no permission (sell)';
    end if;
    perform set_config('app.qr_auto_accept', 'on', true);
  end if;$f$);
select app.patch_function_text('public.qr_decide(jsonb)'::regprocedure,
$f$    'voids', '[]'::jsonb));$f$,
$f$    'voids', '[]'::jsonb));
  perform set_config('app.qr_auto_accept', 'off', true);$f$);

-- ---------------------------------------------------------------------------
-- A price the tablet sent on a table order reaches the review flags of the sale that pays it.
--   * A table payment is never a pre-order sale: its prices are always compared.
--   * A weighed line keeps the price it was ordered at, so it need not be today's rate times its weight. The money was taken:
--     the sale is kept and flagged (any other sale with such a line is still refused).
-- ---------------------------------------------------------------------------
select app.patch_function_text('app.sale_review_flags(uuid,jsonb,jsonb)'::regprocedure,
$f$  v_pre boolean := coalesce(s ->> 'source', '') = 'preorder';$f$,
$f$  v_pre boolean := coalesce(s ->> 'source', '') = 'preorder' and coalesce(s ->> 'open_order_id', '') = '';$f$);
select app.patch_function_text('app.sale_review_flags(uuid,jsonb,jsonb)'::regprocedure,
$f$      if not v_pre and (not is_int(l -> 'rate_sen') or (l ->> 'rate_sen')::bigint <> v.price_sen) then$f$,
$f$      if not v_pre and v_weighed and v_unit is not null and is_int(l -> 'rate_sen')
         and v_unit <> (((l ->> 'rate_sen')::bigint * (l ->> 'weight_g')::bigint + (case when v_sold = 'kg' then 500 else 50 end))
                        / (case when v_sold = 'kg' then 1000 else 100 end) + v_addons) then
        n_flags := array_append(n_flags, 'price_differs');
      end if;
      if not v_pre and (not is_int(l -> 'rate_sen') or (l ->> 'rate_sen')::bigint <> v.price_sen) then$f$);

create or replace function app.check_sale_line_weight() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_unit integer;
  v_addons bigint;
begin
  if new.weight_g is null then
    if new.sold_by in ('kg', '100g') then
      raise exception 'rejected: bad totals';
    end if;
    return new;
  end if;
  if new.sold_by not in ('kg', '100g') or new.rate_sen is null or new.qty <> 1 or coalesce(new.open_price, false) then
    raise exception 'rejected: bad totals';
  end if;
  v_unit := case new.sold_by when 'kg' then 1000 else 100 end;
  select coalesce(sum((e ->> 'priceSen')::bigint), 0) into v_addons from jsonb_array_elements(coalesce(new.addons, '[]'::jsonb)) e;
  if new.unit_price_sen::bigint <> ((new.rate_sen::bigint * new.weight_g + v_unit / 2) / v_unit) + v_addons
     and not exists (select 1 from sales s where s.shop_id = new.shop_id and s.id = new.sale_id and s.open_order_id is not null) then
    raise exception 'rejected: bad totals';
  end if;
  return new;
end
$$;

select app.apply_permission_gates();
