-- ---------------------------------------------------------------------------
-- Moving and merging need a staff member who may sell (the permission adding to an order needs).
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.order_move(jsonb)'::regprocedure,
$f$  select * into o from open_orders where shop_id = v_shop and id = p ->> 'order_id' for update;$f$,
$f$  if not app.staff_can(p ->> 'staff_id', 'sell') then
    raise exception 'rejected: no permission (sell)';
  end if;
  select * into o from open_orders where shop_id = v_shop and id = p ->> 'order_id' for update;$f$);
select app.patch_function_text('public.order_merge(jsonb)'::regprocedure,
$f$  if p ->> 'source_id' = p ->> 'target_id' then$f$,
$f$  if not app.staff_can(p ->> 'staff_id', 'sell') then
    raise exception 'rejected: no permission (sell)';
  end if;
  if p ->> 'source_id' = p ->> 'target_id' then$f$);

-- ---------------------------------------------------------------------------
-- A tablet says "printed" only for a ticket of the outlet it is at now.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.kitchen_ack_print(jsonb)'::regprocedure,
$f$s.id = t.station_id and s.printer_device_id = v_dev);$f$,
$f$s.id = t.station_id and s.outlet_id = t.outlet_id and s.printer_device_id = v_dev)
    and t.outlet_id = app.device_outlet(v_shop, v_dev);$f$);

-- ---------------------------------------------------------------------------
-- A voided sale tells each station what this void takes back, not the whole sale again: a line refunded before was not
-- voided by it. The refund's lines are written after the refund, so the trigger waits for the end of the transaction.
-- ---------------------------------------------------------------------------
create or replace function app.kitchen_sale_voided() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  v_ticket text;
begin
  if not coalesce(new.is_void, false) then
    return null;
  end if;
  for r in
    select k.outlet_id, k.station_id, l.line_id, l.name, x.qty, l.addons
    from kitchen_tickets k
    join kitchen_ticket_lines l on l.shop_id = new.shop_id and l.ticket_id = k.id and l.kind = 'new'
    join lateral (select sum(rl.qty)::integer as qty from refund_lines rl
                  where rl.shop_id = new.shop_id and rl.refund_id = new.id and rl.sale_line_id = l.line_id) x on x.qty > 0
    where k.shop_id = new.shop_id and k.sale_id = new.sale_id and k.kind = 'new'
    order by k.station_id, l.position
  loop
    v_ticket := app.kitchen_server_ticket(new.shop_id, r.outlet_id, r.station_id, null, new.sale_id, 'void', new.staff_id, new.created_at);
    insert into kitchen_ticket_lines (shop_id, ticket_id, src, line_id, kind, position, name, qty, addons)
    select new.shop_id, v_ticket, 'sale', r.line_id, 'void', count(*), r.name, r.qty, r.addons
    from kitchen_ticket_lines y where y.shop_id = new.shop_id and y.ticket_id = v_ticket;
  end loop;
  return null;
exception when others then
  raise warning 'kitchen void of sale % skipped: %', new.sale_id, sqlerrm;
  return null;
end
$$;
drop trigger zz_kitchen on refunds;
create constraint trigger zz_kitchen after insert on refunds
  deferrable initially deferred for each row execute function app.kitchen_sale_voided();

select app.apply_permission_gates();
