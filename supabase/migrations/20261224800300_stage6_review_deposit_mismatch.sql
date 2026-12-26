-- A deposit belongs to its own reservation's bill. The sale is still accepted and the deposit used (the
-- money was taken), but it is flagged when the sale is at another outlet, the party was not seated, or the reservation has
-- a table and the sale did not pay that table's order.

create or replace function app.deposit_review_flags(p_shop uuid, s jsonb) returns text[]
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d deposits;
  r reservations;
  v_sen bigint := case when is_int(s -> 'deposit_sen') then (s ->> 'deposit_sen')::bigint else 0 end;
  v_outlet uuid;
  v_order text;
  v_mismatch boolean;
begin
  if coalesce(s ->> 'deposit_id', '') = '' then
    return '{}';
  end if;
  select * into d from deposits where shop_id = p_shop and id = s ->> 'deposit_id' for update;
  if not found then
    return array['deposit_unknown'];
  end if;
  select * into r from reservations where shop_id = p_shop and id = d.reservation_id;
  -- The outlet the sale will be stamped with (app.outlet_stamp).
  v_outlet := coalesce(nullif(current_setting('app.action_outlet', true), '')::uuid,
                       app.device_outlet(p_shop, app.caller_device()));
  v_mismatch := d.outlet_id is distinct from v_outlet or r.status <> 'seated';
  if r.table_id is not null then
    if coalesce(s ->> 'open_order_id', '') = '' then
      v_mismatch := true;
    else
      -- An order the server does not know is flagged as open_order_unknown already.
      v_order := app.live_order(p_shop, s ->> 'open_order_id');
      v_mismatch := v_mismatch or exists (select 1 from open_orders o
        where o.shop_id = p_shop and o.id = v_order and o.table_id <> r.table_id);
    end if;
  end if;
  return case when d.status <> 'held' or v_sen > d.sen then array['deposit_used_twice'] else '{}'::text[] end
      || case when v_mismatch then array['deposit_mismatch'] else '{}'::text[] end;
end
$$;
revoke all on function app.deposit_review_flags(uuid, jsonb) from public, anon, authenticated;
