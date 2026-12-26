-- The full phone number of a booking needs `reservations`, not only `sell` (a cashier without it can ask a
-- manager, as for the other reservation actions on the tablet).

create or replace function reservation_phone(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  r reservations;
begin
  v_dev := require_device();
  if not app.staff_can(p ->> 'staff_id', 'sell') then
    raise exception 'rejected: no permission (sell)';
  end if;
  if not app.staff_can(p ->> 'staff_id', 'reservations') then
    raise exception 'rejected: no permission (reservations)';
  end if;
  select * into r from reservations where shop_id = v_shop and id = p ->> 'reservation_id';
  if not found or r.outlet_id is distinct from app.device_outlet(v_shop, v_dev) then
    raise exception 'rejected: unknown reservation';
  end if;
  if app.shop_can_sync(v_shop) then
    perform app.audit_write(v_shop, 'reservation.phone_lookup', 'reservation', r.id, null, null, p ->> 'staff_id');
  end if;
  return jsonb_build_object('phone', r.phone);
end
$$;
revoke all on function reservation_phone(jsonb) from public, anon, authenticated;
grant execute on function reservation_phone(jsonb) to authenticated;

select app.apply_permission_gates();
