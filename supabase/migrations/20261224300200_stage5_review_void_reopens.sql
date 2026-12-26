-- Voiding the sale that paid a table order takes its payment off the order, which opens again so the bill can be taken
-- anew. A refund that is not a void leaves it closed. No kitchen ticket: the food was already sent.
create function app.sales_void_open_order() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_orders text[];
  v_order text;
begin
  -- By the lines paid, so that a merge since the payment does not matter.
  select array_agg(distinct l.order_id order by l.order_id) into v_orders
  from open_order_payments x join open_order_lines l on l.shop_id = x.shop_id and l.id = x.line_id
  where x.shop_id = new.shop_id and x.sale_id = new.id;
  if v_orders is null then
    return null;
  end if;
  perform 1 from open_orders where shop_id = new.shop_id and id = any (v_orders) order by id for update;
  delete from open_order_payments where shop_id = new.shop_id and sale_id = new.id;
  foreach v_order in array v_orders loop
    perform app.settle_order(new.shop_id, v_order);
  end loop;
  return null;
end
$$;
revoke all on function app.sales_void_open_order() from public, anon, authenticated;
create trigger zy_void_open_order after update of status on sales
  for each row when (new.status = 'voided' and old.status is distinct from new.status)
  execute function app.sales_void_open_order();
