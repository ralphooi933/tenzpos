-- Limits on the two public QR reads. qr_place_order already limits itself; the menu and the order status are called
-- straight from a customer's phone, so only the database can limit them. Counted per table token, and only for a token
-- that stands for a table, so made-up tokens add no rows. The functions that do the work move out of the API's reach.

alter function public.qr_menu(text) set schema app;
alter function public.qr_order_status(text, text) set schema app;
revoke all on function app.qr_menu(text), app.qr_order_status(text, text) from public, anon, authenticated, service_role;

-- One minute's allowance: a table's phones load the menu a few times and ask for the status every five seconds each.
create function app.qr_allowed(p_kind text, p_token text, p_limit integer) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from app.qr_resolve(p_token)) then
    return true; -- the function behind answers "unavailable"
  end if;
  return app.rate_hit('qr:' || p_kind || ':' || p_token, p_limit, 60);
end
$$;
revoke all on function app.qr_allowed(text, text, integer) from public, anon, authenticated, service_role;

create function public.qr_menu(p_token text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not app.qr_allowed('menu', p_token, 60) then
    return jsonb_build_object('ok', false, 'error', 'rate_limited');
  end if;
  return app.qr_menu(p_token);
end
$$;

create function public.qr_order_status(p_token text, p_request_id text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not app.qr_allowed('status', p_token, 120) then
    return jsonb_build_object('ok', false, 'error', 'rate_limited');
  end if;
  return app.qr_order_status(p_token, p_request_id);
end
$$;

revoke all on function public.qr_menu(text), public.qr_order_status(text, text) from public, anon, authenticated;
grant execute on function public.qr_menu(text), public.qr_order_status(text, text) to anon;
