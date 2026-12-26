-- The manager's proof covers the amount the tablet names, while the whole deposit is refunded or forfeited. An amount
-- that is not the deposit's own is no approval.
select app.patch_function_text('public.sync_push_reservation(jsonb)'::regprocedure,
$f$  -- A tablet only moves money in its own drawer$f$,
$f$  if jsonb_typeof(st) = 'object' and exists (select 1 from deposits d where d.shop_id = v_shop and d.id = st ->> 'id'
       and d.reservation_id = h ->> 'id' and d.sen is distinct from app.int_or_zero(st -> 'sen')) then
    raise exception 'rejected: approval proof invalid';
  end if;

  -- A tablet only moves money in its own drawer$f$);

-- A booking time has to be a real one: 'infinity' stores fine and then breaks every tablet's pull.
create function app.assert_booking_time(p_at timestamptz) returns void
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_at < timestamptz '2020-01-01' or p_at > now() + interval '2 years' then
    raise exception 'rejected: check the date of the booking';
  end if;
end
$$;
revoke all on function app.assert_booking_time(timestamptz) from public, anon, authenticated;

select app.patch_function_text('public.sync_push_reservation(jsonb)'::regprocedure,
$f$    if not is_int(h -> 'party_size') then$f$,
$f$    perform app.assert_booking_time((h ->> 'at')::timestamptz);
    if not is_int(h -> 'party_size') then$f$);
select app.patch_function_text('public.bo_save_reservation(jsonb)'::regprocedure,
$f$  if v_phone is not null and v_phone !~$f$,
$f$  perform app.assert_booking_time((p ->> 'at')::timestamptz);
  if v_phone is not null and v_phone !~$f$);

-- A sale is never refused over its buyer details. When they cannot be kept, the sale says so.
-- (Text with U+0000 or half a surrogate pair is not valid JSON to Postgres at all: the tablet removes it before sending.)
select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$f$v_dup := begin_action(p, 'sale');$f$,
$f$if jsonb_typeof(p -> 'buyer') = 'array' then
    p := jsonb_set(p, '{buyer}', 'false');
  end if;
  v_dup := begin_action(p, 'sale');$f$);

create function app.ei_buyer_dropped(p_shop uuid, p_sale text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_was text := coalesce(current_setting('app.sale_review', true), '');
begin
  -- Only the server writes review flags (app.sales_review_guard).
  perform set_config('app.sale_review', 'on', true);
  update sales set review_flags = array_append(review_flags, 'buyer_dropped')
  where shop_id = p_shop and id = p_sale and not ('buyer_dropped' = any(review_flags));
  perform set_config('app.sale_review', v_was, true);
end
$$;
revoke all on function app.ei_buyer_dropped(uuid, text) from public, anon, authenticated;

select app.patch_function_text('app.ei_save_counter_buyer(uuid,text,jsonb)'::regprocedure,
$f$  if jsonb_typeof(b) is distinct from 'object' then
    return;$f$,
$f$  if jsonb_typeof(b) is distinct from 'object' then
    if jsonb_typeof(b) <> 'null' then
      perform app.ei_buyer_dropped(p_shop, p_sale);
    end if;
    return;$f$);
select app.patch_function_text('app.ei_save_counter_buyer(uuid,text,jsonb)'::regprocedure,
$f$  raise warning 'buyer details of sale % skipped: %', p_sale, sqlstate;$f$,
$f$  raise warning 'buyer details of sale % skipped: %', p_sale, sqlstate;
  perform app.ei_buyer_dropped(p_shop, p_sale);$f$);

select app.apply_permission_gates();
