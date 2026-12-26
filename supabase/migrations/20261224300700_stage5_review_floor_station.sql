-- The floor says which station each line was sent to, so that a tablet voiding it calls back that station, not the one
-- the routing names today.
select app.patch_function_text('public.sync_floor()'::regprocedure,
$f$jsonb_agg(to_jsonb(l) - 'shop_id' - 'order_id' order by l.added_at, l.id)$f$,
$f$jsonb_agg((to_jsonb(l) - 'shop_id' - 'order_id') || jsonb_build_object('station_id', (
                             select k.station_id from kitchen_ticket_lines kl
                             join kitchen_tickets k on k.shop_id = v_shop and k.id = kl.ticket_id
                             where kl.shop_id = v_shop and kl.src = 'order' and kl.line_id = l.id and kl.kind = 'new' limit 1))
                             order by l.added_at, l.id)$f$);

select app.apply_permission_gates();
