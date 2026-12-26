-- The database itself keeps a deposit at its reservation's outlet, and a deposit id that comes again with other details is
-- not dropped without a word (the first stays; the owner is told).

-- A trigger, not a third column in a foreign key: references between tenant tables are (shop_id, id) pairs.
create function app.deposits_outlet_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from reservations r
                 where r.shop_id = new.shop_id and r.id = new.reservation_id and r.outlet_id = new.outlet_id) then
    raise exception 'a deposit is at its reservation''s outlet' using errcode = 'foreign_key_violation';
  end if;
  return new;
end
$$;
revoke all on function app.deposits_outlet_guard() from public, anon, authenticated;
create trigger deposits_outlet_guard before insert or update of shop_id, reservation_id, outlet_id on deposits
  for each row execute function app.deposits_outlet_guard();

select app.patch_function_text('public.sync_push_reservation(jsonb)'::regprocedure,
$f$    if not exists (select 1 from deposits d where d.shop_id = v_shop and d.id = x ->> 'id') then$f$,
$f$    if exists (select 1 from deposits d where d.shop_id = v_shop and d.id = x ->> 'id'
               and (d.reservation_id, d.sen, d.method) is distinct from (v_id, (x ->> 'sen')::integer, x ->> 'method')) then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('deposit_conflict', v_dev, x ->> 'id', jsonb_build_object('action', 'taken', 'sen', (x ->> 'sen')::integer));
    end if;
    if not exists (select 1 from deposits d where d.shop_id = v_shop and d.id = x ->> 'id') then$f$);

select app.apply_permission_gates();
